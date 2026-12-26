/**
 * Intercepteur pour capturer l'usage de tous les outils MCP
 *
 * Pattern: Middleware/Decorator
 * Responsabilités:
 * 1. Refresher le cache de conversations (via scanDiskForNewTasks)
 * 2. Vérifier la boîte de réception RooSync (background interval, never on hot path)
 * 3. Émettre un événement de notification si pertinent
 * 4. Exécuter l'outil original sans blocage
 *
 * FIX #1356: Inbox check moved entirely to background interval (60s).
 * Previous fire-and-forget still saturated GDrive FUSE I/O on the event loop.
 *
 * #3226(a): the background tick also checks the `global` dashboard against the
 * reader's lastGlobalSeenAt cursor and builds a second [NOTIF] footer line per
 * the §4 filter (ERROR unmatched >15min, ASK/PROPOSAL/BLOCKED/WAKE-*, one
 * CLUSTER-HEALTH per tour; never INFO/ACK/DONE). The cursor advances ONLY on an
 * effective global read — see GlobalNotifState.
 *
 * #5139: the same tick also checks the reader's OWN machine dashboard (the
 * canonical `machine-<machineId>` key, never another machine, never an alias)
 * against the reader's lastMachineSeenAt cursor and builds its own [NOTIF]
 * line — the §4 filter plus HANDOVER, the reader's own lane excluded. It is
 * emitted in the same footer block as the global line: at most one block per
 * tool response. The cursor advances ONLY on an effective read of that
 * dashboard.
 *
 * @module ToolUsageInterceptor
 * @version 4.1.0 — #5139 machine dashboard [NOTIF] footer
 */

import { NotificationService, NotificationEvent } from './NotificationService.js';
import { MessageManager, type MessageListItem } from '../services/MessageManager.js';
import { scanDiskForNewTasks } from '../tools/task/disk-scanner.js';
import { SkeletonHeader } from '../types/conversation.js';
import { getLocalWorkspaceId } from '../utils/message-helpers.js';
import { isSharedPathAccessible } from '../utils/shared-state-path.js';
import { isOwnMachineDashboardRead } from './GlobalNotifState.js';

/**
 * Fields the notification path consumes from an inbox item. MessageListItem
 * satisfies this structurally — the tick builds the footer and the
 * notification payload straight from the readInbox result.
 */
type InboxNotificationItem = Pick<MessageListItem, 'id' | 'from' | 'subject' | 'priority' | 'timestamp'>;

/** Background inbox check interval (ms) */
const BACKGROUND_CHECK_INTERVAL_MS = 60_000;
/** Initial delay before first background check (ms) */
const BACKGROUND_CHECK_INITIAL_DELAY_MS = 5_000;
/**
 * Window asked by the tick: with a page, the reader applies the `unread`
 * filter in SQL instead of transferring the whole mailbox.
 *
 * #5431 volet 2 (a) — 50 rows, not 1,000. The page is only the base of the
 * id-diff (which ids the tick has not announced yet). The numbers the footer
 * displays come from ONE aggregate row (`getUnreadPriorityCounts`), asked for
 * ONLY when the page comes back FULL: a page that is not full holds every
 * unread message, so its own numbers are already the truth and the aggregate
 * would be a second query for the same figures (measured on ai-01, 25/12).
 * Reading 1,000 rows every minute was the cost the issue measured — 26 400
 * background reads/day on ai-01 (17/12) — and above 1,000 unread the counts
 * derived from that page were a lower bound, not the truth.
 *
 * Trade-off, as decided on the issue: if more than 50 messages arrive within
 * one minute, the overflow gets no push notification from the tick — the page
 * only ever holds the 50 newest — but it is still counted in the footer.
 */
export const BACKGROUND_UNREAD_PAGE_SIZE = 50;
/** Max unread count displayed in footer before capping */
const DEFAULT_MAX_COUNT = 5;

/**
 * Configuration de l'intercepteur
 */
export interface InterceptorConfig {
  /** Activer le système d'interception */
  enabled?: boolean;

  /** ID de la machine courante (pour filtrer les messages inbox) */
  machineId: string;

  /** Activer la vérification de l'inbox RooSync */
  checkInbox: boolean;

  /** #3226(a): activer la vérification du dashboard global (footer [NOTIF]) */
  checkGlobal?: boolean;

  /** #5139: activer la vérification du dashboard machine du lecteur (footer [NOTIF] machine) */
  checkMachine?: boolean;

  /** Activer le refresh du cache de conversations */
  refreshCache: boolean;

  /** Priorité minimale pour déclencher une notification */
  minPriority?: 'LOW' | 'MEDIUM' | 'HIGH' | 'URGENT';
}

/**
 * Intercepteur d'usage d'outils MCP
 *
 * FIX #1356 v2: Inbox check runs on a background interval (every 60s).
 * interceptToolCall is completely I/O-free for inbox — no GDrive reads on the hot path.
 */
export class ToolUsageInterceptor {
  private notificationService: NotificationService;
  private messageManager: MessageManager;
  private conversationCache: Map<string, SkeletonHeader>;
  private config: InterceptorConfig;

  private backgroundCheckInterval: ReturnType<typeof setInterval> | null = null;
  private inboxCheckInFlight = false;
  private notifiedMessageIds: Set<string> = new Set();
  /** Pre-built footer string from background check, annexed to next tool response */
  private pendingFooter: string | null = null;
  /** Total unread count from last background check */
  private lastUnreadCount = 0;
  /** #3226(a): pre-built global-dashboard footer, annexed to next tool response */
  private pendingGlobalFooter: string | null = null;
  /** #5139: pre-built machine-dashboard footer, annexed to the next tool response (same block as the global one) */
  private pendingMachineFooter: string | null = null;

  constructor(
    notificationService: NotificationService,
    messageManager: MessageManager,
    conversationCache: Map<string, SkeletonHeader>,
    config: InterceptorConfig
  ) {
    this.notificationService = notificationService;
    this.messageManager = messageManager;
    this.conversationCache = conversationCache;
    this.config = config;

    console.error('🔧 [ToolUsageInterceptor] Initialized with config:', {
      machineId: config.machineId,
      checkInbox: config.checkInbox,
      refreshCache: config.refreshCache,
      minPriority: config.minPriority
    });

    if (config.checkInbox || config.checkGlobal || config.checkMachine) {
      this.startBackgroundCheck();
    }
  }

  /**
   * Intercepter l'exécution d'un outil MCP
   *
   * Zero I/O for inbox check — the background interval handles it.
   */
  async interceptToolCall<T>(
    toolName: string,
    args: any,
    execute: () => Promise<T>
  ): Promise<T> {
    console.error(`🔍 [ToolUsageInterceptor] Intercepting tool: ${toolName}`);

    // 1. Refresh conversation cache (non-blocking, fire-and-forget)
    if (this.config.refreshCache) {
      this.refreshConversationCache().catch(error => {
        console.error('⚠️ [ToolUsageInterceptor] Error refreshing cache:', error);
      });
    }

    // 2. Inbox check is done by background interval — zero I/O on hot path.

    // 3. Execute the tool
    console.error(`▶️ [ToolUsageInterceptor] Executing tool: ${toolName}`);
    const result = await execute();

    // 4. Annex notification footer if pending (#2192)
    // Never annex on roosync_messages: that tool just read or mutated the inbox
    // (action: inbox / mark_read / send), so the pendingFooter — computed at the
    // last 60s background tick — is already stale by the time we annotate its own
    // response. It is also useless there: the agent just looked at its mail. Drop
    // it; the next background tick rebuilds an accurate count if anything is
    // genuinely still unread. Fixes the stale "[NOTIF] N non lus" banner observed
    // in the very response of a mark_read that had just cleared the inbox.
    if (this.pendingFooter && toolName === 'roosync_messages') {
      this.pendingFooter = null;
    }
    // #3226(a): same staleness rule for the global footer — the agent just READ
    // the global dashboard (execute() advanced the cursor), annexing "N nouveaux
    // depuis ta dernière lecture" onto that very response would be nonsense.
    // Other roosync_dashboard calls (e.g. a workspace read) keep the footer:
    // that push is the feature working.
    if (
      this.pendingGlobalFooter &&
      toolName === 'roosync_dashboard' &&
      args?.action === 'read' &&
      args?.type === 'global'
    ) {
      this.pendingGlobalFooter = null;
    }
    // #5139: same staleness rule for the machine footer, narrowed to a read of
    // the reader's OWN machine dashboard — another machine's dashboard is not
    // the reader's mail, that read keeps the footer (the push stays).
    // Guarded by the pending flag: the predicate is only consulted when a
    // machine footer is actually waiting.
    if (
      this.pendingMachineFooter &&
      toolName === 'roosync_dashboard' &&
      isOwnMachineDashboardRead(args ?? {}, this.config.machineId)
    ) {
      this.pendingMachineFooter = null;
    }
    // #3459: fail-closed banner. When the shared store is unreachable, the
    // counts cached from an earlier tick are STALE — publishing them would
    // assert a read the very same tool cannot honor (the exact contradiction
    // that made an agent skip a HIGH message). Silence the banner instead and
    // drop the counters so nothing reposts them on the next call.
    if (!isSharedPathAccessible()) {
      this.pendingFooter = null;
      this.pendingGlobalFooter = null;
      this.pendingMachineFooter = null;
    }
    let footers = '';
    if (this.pendingFooter) {
      footers += this.pendingFooter;
      this.pendingFooter = null;
    }
    if (this.pendingGlobalFooter) {
      footers += this.pendingGlobalFooter;
      this.pendingGlobalFooter = null;
    }
    // #5139: appended straight after the global one — no separator, so global
    // and machine news land in ONE footer block, two [NOTIF] lines.
    if (this.pendingMachineFooter) {
      footers += this.pendingMachineFooter;
      this.pendingMachineFooter = null;
    }
    if (footers) {
      return this.appendFooter(result, footers);
    }

    return result;
  }
  
  /**
   * Refresher le cache de conversations
   * @private
   */
  private async refreshConversationCache(): Promise<void> {
    try {
      // FIX: Actually integrate discovered tasks into the cache
      // Previously, scanDiskForNewTasks return value was discarded
      const newTasks = await scanDiskForNewTasks(this.conversationCache as any);
      if (newTasks.length > 0) {
        for (const task of newTasks) {
          this.conversationCache.set(task.taskId, task);
        }
        console.error(`✅ [ToolUsageInterceptor] Cache refresh: added ${newTasks.length} new tasks`);
      }
    } catch (error) {
      console.error('❌ [ToolUsageInterceptor] Cache refresh failed:', error);
      throw error;
    }
  }
  
  /**
   * Start the background inbox check interval.
   * FIX #1356 v2: Completely removes inbox I/O from the tool execution hot path.
   * @private
   */
  private startBackgroundCheck(): void {
    // First check after a short delay (let MCP initialize first)
    setTimeout(() => this.backgroundInboxCheck(), BACKGROUND_CHECK_INITIAL_DELAY_MS);

    this.backgroundCheckInterval = setInterval(
      () => this.backgroundInboxCheck(),
      BACKGROUND_CHECK_INTERVAL_MS
    );

    console.error(`📬 [ToolUsageInterceptor] Background inbox check started (interval: ${BACKGROUND_CHECK_INTERVAL_MS}ms)`);
  }

  /**
   * Background inbox check — runs on interval, never blocks tool execution.
   * #3226(a): also runs the global dashboard check in the same tick.
   * @private
   */
  private async backgroundInboxCheck(): Promise<void> {
    if (this.inboxCheckInFlight) return;
    this.inboxCheckInFlight = true;

    try {
      if (this.config.checkInbox) {
        // jsboige/Maintenance#28: the tick used to resolve every unread item
        // through getMessage right after readInbox had served the same items
        // from inboxFullCache — existsSync x3 + readFile per unread message
        // per 60s tick, the sustained DriveFS flood measured by ProcMon
        // (~9.5 req/s/instance on `.shared-state/messages/inbox/msg-*.json`).
        // The list items already carry every field the footer and the
        // notification payload consume, so the per-item round-trip bought
        // nothing but I/O.
        const messages: InboxNotificationItem[] = await this.messageManager.readInbox(
          this.config.machineId,
          'unread',
          undefined,
          getLocalWorkspaceId(),
          1,
          BACKGROUND_UNREAD_PAGE_SIZE
        );

        // #5431 volet 2 (a) — the exact counts, from ONE aggregate row — but
        // ONLY when the page above came back FULL. A page that is not full
        // holds every unread message, so its own numbers are already exact
        // and the aggregate would be a second query for the same figures.
        // Measured on ai-01 (25/12): the aggregate costs what the legacy count
        // costs (a second query on every tick), and `LIMIT 50` changes the
        // page plan when the mailbox is quiet — a full page is the case where
        // the aggregate brings something.
        let priorityCounts: { unread: number; urgent: number; high: number } | null = null;
        if (messages.length >= BACKGROUND_UNREAD_PAGE_SIZE) {
          try {
            priorityCounts = await this.messageManager.getUnreadPriorityCounts(
              this.config.machineId,
              getLocalWorkspaceId()
            );
          } catch (error) {
            console.error('⚠️ [ToolUsageInterceptor] Unread priority count failed:', error);
          }
        }

        // Only notify about messages we haven't already notified about
        const newToNotify = messages.filter(m => !this.notifiedMessageIds.has(m.id));

        if (newToNotify.length > 0) {
          for (const m of newToNotify) {
            this.notifiedMessageIds.add(m.id);
          }
          console.error(`📬 [ToolUsageInterceptor] Background check: ${newToNotify.length} new unread messages`);
          await this.notifyNewMessages(newToNotify, 'background-check');
        }

        // Build footer for all unread messages (not just new ones) — #2192
        this.updatePendingFooter(messages, priorityCounts);
      }

      // #3226(a): global dashboard notification check — same tick, one extra
      // dashboard read. Fails soft: a GDrive hiccup clears the footer for this
      // tick only, the next tick retries.
      if (this.config.checkGlobal) {
        await this.backgroundGlobalCheck();
      }
      // #5139: the reader's own machine dashboard — same tick, right after the
      // global one, so both lines are ready for the same response. Fails soft
      // the same way.
      if (this.config.checkMachine) {
        await this.backgroundMachineCheck();
      }
    } catch (error) {
      console.error('⚠️ [ToolUsageInterceptor] Background inbox check failed:', error);
    } finally {
      this.inboxCheckInFlight = false;
    }
  }

  /**
   * #3226(a): background global dashboard check.
   * Reads the global intercom snapshot, filters per §4 against the reader's
   * lastGlobalSeenAt cursor, and builds the [NOTIF] global footer.
   * Heavy imports are dynamic — deferred to the first tick, off the startup path.
   * @private
   */
  private async backgroundGlobalCheck(): Promise<void> {
    try {
      const { getGlobalSeenCursor, filterNotifiableGlobalMessages, buildGlobalFooter } =
        await import('./GlobalNotifState.js');
      const { readGlobalIntercomMessages } = await import('../tools/roosync/dashboard.js');

      const messages = await readGlobalIntercomMessages();
      if (!messages) return; // no global dashboard yet — nothing to notify

      const workspace = getLocalWorkspaceId();
      const cursor = await getGlobalSeenCursor(this.config.machineId, workspace);
      const errorDelayMin = parseInt(process.env.GLOBAL_NOTIF_ERROR_DELAY_MIN || '15', 10);
      const summary = filterNotifiableGlobalMessages(messages, cursor, Date.now(), {
        selfMachineId: this.config.machineId,
        errorDelayMin: Number.isFinite(errorDelayMin) ? errorDelayMin : undefined
      });
      this.pendingGlobalFooter = buildGlobalFooter(summary);
    } catch (error) {
      console.error('⚠️ [ToolUsageInterceptor] Global dashboard check failed:', error);
      this.pendingGlobalFooter = null;
    }
  }

  /**
   * #5139: background machine-dashboard check.
   * Reads the intercom snapshot of the reader's OWN machine dashboard — the
   * canonical `machine-<machineId>` key only (readMachineIntercomMessages never
   * serves an alias twin, and no other machine is ever asked for) — filters
   * per §4 (+ HANDOVER) against the reader's lastMachineSeenAt cursor, the
   * reader's own lane excluded, and builds the [NOTIF] machine footer.
   * The §4 grace period is the global one (GLOBAL_NOTIF_ERROR_DELAY_MIN): one
   * filter, one setting.
   * Heavy imports are dynamic — deferred to the first tick, off the startup path.
   * @private
   */
  private async backgroundMachineCheck(): Promise<void> {
    try {
      const { getMachineSeenCursor, filterNotifiableMachineMessages, buildMachineFooter } =
        await import('./GlobalNotifState.js');
      const { readMachineIntercomMessages } = await import('../tools/roosync/dashboard.js');

      // #5139 (review nit): `buildDashboardKey` builds `machine-<id>` from the
      // id VERBATIM (it does not lowercase), while the store identity and the
      // cursor key are lowercase. An upper-case env id would therefore read a
      // dashboard file that never exists and the footer would vanish silently.
      // Fold the read key here, at the call site — the shared key derivation is
      // left untouched (other callers depend on its exact normalisation).
      const machineKey = this.config.machineId.trim().toLowerCase();
      const messages = await readMachineIntercomMessages(machineKey);
      // No (canonical) machine dashboard to read: a footer kept from an earlier
      // tick would urge a read the tool cannot honor — drop it (#3459 rule).
      if (!messages) {
        this.pendingMachineFooter = null;
        return;
      }

      const workspace = getLocalWorkspaceId();
      const cursor = await getMachineSeenCursor(this.config.machineId, workspace);
      const errorDelayMin = parseInt(process.env.GLOBAL_NOTIF_ERROR_DELAY_MIN || '15', 10);
      const summary = filterNotifiableMachineMessages(messages, cursor, Date.now(), {
        selfMachineId: this.config.machineId,
        selfWorkspace: workspace,
        errorDelayMin: Number.isFinite(errorDelayMin) ? errorDelayMin : undefined
      });
      this.pendingMachineFooter = buildMachineFooter(summary, this.config.machineId);
    } catch (error) {
      console.error('⚠️ [ToolUsageInterceptor] Machine dashboard check failed:', error);
      this.pendingMachineFooter = null;
    }
  }

  /**
   * Build the notification footer string from unread messages.
   * Called from background check — never on hot path.
   *
   * #5431 volet 2 (a) — `counts` carries the exact unread/URGENT/HIGH
   * numbers from the aggregate row; without it the page's own numbers are
   * used — exact while the page is not full (it then holds every unread
   * message), a LOWER bound when the aggregate failed on a full page.
   * @private
   */
  private updatePendingFooter(
    messages: InboxNotificationItem[],
    counts?: { unread: number; urgent: number; high: number } | null
  ): void {
    const footerEnabled = process.env.NOTIFICATIONS_FOOTER_ENABLED !== 'false';
    const unread = counts ? counts.unread : messages.length;
    if (!footerEnabled || unread === 0) {
      this.pendingFooter = null;
      this.lastUnreadCount = 0;
      return;
    }

    // #3488: an env var is always a string — a non-numeric or undefined-typed
    // value must fall back to the default, not disable the cap silently
    // (NaN makes every `count > maxCount` comparison false).
    const parsedMaxCount = parseInt(process.env.NOTIFICATIONS_MAX_COUNT || String(DEFAULT_MAX_COUNT), 10);
    const maxCount = Number.isFinite(parsedMaxCount) && parsedMaxCount > 0 ? parsedMaxCount : DEFAULT_MAX_COUNT;
    const workspace = getLocalWorkspaceId();
    const machineId = this.config.machineId;
    const count = unread;
    this.lastUnreadCount = count;

    const urgentCount = counts ? counts.urgent : messages.filter(m => m.priority === 'URGENT').length;
    const highCount = counts ? counts.high : messages.filter(m => m.priority === 'HIGH').length;
    const capped = count > maxCount;
    const displayCount = capped ? `${maxCount}+` : String(count);

    let footer = `\n[NOTIF] ${displayCount} message(s) non lu(s) en inbox`;
    if (urgentCount > 0) {
      footer += ` (${urgentCount} URGENT)`;
    } else if (highCount > 0) {
      footer += ` (${highCount} HIGH)`;
    }
    // #3488: name what the footer counts, or it contradicts every other organ.
    // The tick reads the same recent-slice base as a non-deep inbox call (so it
    // can legitimately differ from a deep read), and "N+" is a display cap, not
    // a count. Three numbers under one word with no scope is the incident.
    const scopeParts: string[] = [];
    if (this.messageManager.isInboxCachePartial()) {
      scopeParts.push('base : tranche récente du cache — pool complet non scanné, deep: true pour mesurer');
    }
    if (capped) {
      scopeParts.push(`${maxCount}+ = plafond d'affichage, pas un compte exact`);
    }
    if (scopeParts.length > 0) {
      footer += ` — ${scopeParts.join(' ; ')}`;
    }
    footer += `. ${machineId}:${workspace}. Use roosync_messages action:"inbox".`;

    this.pendingFooter = footer;
  }

  /**
   * Append footer string to tool result.
   * Handles string, array (text content), and object results.
   * @private
   */
  private appendFooter<T>(result: T, footer: string): T {
    if (typeof result === 'string') {
      return (result + footer) as T;
    }

    if (Array.isArray(result)) {
      // MCP text content array: [{type: "text", text: "..."}]
      if (result.length > 0 && typeof result[0] === 'object' && result[0].type === 'text' && typeof result[0].text === 'string') {
        const copy = [...result] as any[];
        copy[copy.length - 1] = { ...copy[copy.length - 1], text: copy[copy.length - 1].text + footer };
        return copy as T;
      }
      // Generic array — append footer element
      return [...result, { type: 'text' as const, text: footer }] as T;
    }

    if (typeof result === 'object' && result !== null) {
      // Object result — append footer to content field if it exists
      const obj = result as Record<string, any>;
      if (typeof obj.content === 'string') {
        return { ...obj, content: obj.content + footer } as T;
      }
      if (Array.isArray(obj.content)) {
        const contentCopy = [...obj.content];
        if (contentCopy.length > 0 && typeof contentCopy[contentCopy.length - 1]?.text === 'string') {
          contentCopy[contentCopy.length - 1] = { ...contentCopy[contentCopy.length - 1], text: contentCopy[contentCopy.length - 1].text + footer };
        } else {
          contentCopy.push({ type: 'text', text: footer });
        }
        return { ...obj, content: contentCopy } as T;
      }
    }

    // Fallback: can't append, skip footer
    return result;
  }

  /**
   * Stop the background interval and clean up.
   */
  dispose(): void {
    if (this.backgroundCheckInterval) {
      clearInterval(this.backgroundCheckInterval);
      this.backgroundCheckInterval = null;
    }
    this.notifiedMessageIds.clear();
    this.pendingFooter = null;
    this.pendingGlobalFooter = null;
    this.pendingMachineFooter = null;
  }
  
  /**
   * Émettre une notification pour les nouveaux messages
   * @param messages Liste des nouveaux messages
   * @param toolName Nom de l'outil en cours d'exécution
   * @private
   */
  private async notifyNewMessages(messages: InboxNotificationItem[], toolName: string): Promise<void> {
    // Calculer la priorité maximale des messages
    const highestPriority = this.calculateHighestPriority(messages);
    
    // Vérifier si la priorité atteint le seuil minimum
    if (!this.meetsPriorityThreshold(highestPriority)) {
      console.error(`🔕 [ToolUsageInterceptor] Priority ${highestPriority} below threshold ${this.config.minPriority}`);
      return;
    }
    
    // Créer l'événement de notification
    const event: NotificationEvent = {
      type: 'new_message',
      source: 'roosync_inbox',
      priority: highestPriority,
      payload: {
        count: messages.length,
        messages: messages.map(m => ({
          id: m.id,
          from: m.from,
          subject: m.subject,
          priority: m.priority,
          timestamp: m.timestamp
        })),
        triggeredBy: toolName
      },
      timestamp: new Date().toISOString()
    };
    
    // Émettre via le service de notifications
    await this.notificationService.notify(event);
  }
  
  /**
   * Calculer la priorité maximale d'une liste de messages
   * @param messages Liste de messages
   * @returns Priorité la plus élevée
   * @private
   */
  private calculateHighestPriority(messages: InboxNotificationItem[]): 'LOW' | 'MEDIUM' | 'HIGH' | 'URGENT' {
    const priorities: Array<'LOW' | 'MEDIUM' | 'HIGH' | 'URGENT'> = ['LOW', 'MEDIUM', 'HIGH', 'URGENT'];
    const priorityValues = { LOW: 0, MEDIUM: 1, HIGH: 2, URGENT: 3 };

    let maxValue = 0;
    for (const msg of messages) {
      const value = priorityValues[msg.priority as keyof typeof priorityValues];
      if (value > maxValue) {
        maxValue = value;
      }
    }
    
    return priorities[maxValue];
  }
  
  /**
   * Vérifier si une priorité atteint le seuil minimum
   * @param priority Priorité à vérifier
   * @returns True si la priorité est suffisante
   * @private
   */
  private meetsPriorityThreshold(priority: string): boolean {
    const priorityValues = { LOW: 0, MEDIUM: 1, HIGH: 2, URGENT: 3 };
    const currentValue = priorityValues[priority as keyof typeof priorityValues];
    const minPriority = this.config.minPriority || 'MEDIUM';
    const thresholdValue = priorityValues[minPriority];
    
    return currentValue >= thresholdValue;
  }
  
  /**
   * Mettre à jour la configuration de l'intercepteur
   * @param config Nouvelle configuration (partielle)
   */
  updateConfig(config: Partial<InterceptorConfig>): void {
    const wasChecking = this.config.checkInbox || this.config.checkGlobal || this.config.checkMachine;
    this.config = { ...this.config, ...config };
    console.error('⚙️ [ToolUsageInterceptor] Config updated:', this.config);

    const isChecking = this.config.checkInbox || this.config.checkGlobal || this.config.checkMachine;
    if (!wasChecking && isChecking) {
      this.startBackgroundCheck();
    } else if (wasChecking && !isChecking) {
      this.dispose();
    }
  }
  
  /**
   * Obtenir les statistiques de l'intercepteur
   * @returns Statistiques et configuration actuelle
   */
  getStats(): {
    config: InterceptorConfig;
    isActive: boolean;
  } {
    return {
      config: this.config,
      isActive: this.config.checkInbox || this.config.refreshCache
    };
  }
}