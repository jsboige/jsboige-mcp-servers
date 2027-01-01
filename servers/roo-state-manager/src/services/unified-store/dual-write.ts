/**
 * Fire-and-forget dual-write of a FULL conversation body (StoredConversation) to the unified Postgres store.
 *
 * @module services/unified-store/dual-write
 * @issue #692 — the original wiring lived in SkeletonCacheService.addOrUpdate(), which
 *   has ZERO call sites (dead branch). This standalone helper is hooked directly onto the
 *   real production population paths (build-skeleton-cache, background refresh workers,
 *   loadFullSkeleton, loadClaudeCodeSessions) so the dual-write actually fires. See
 *   jsboige/jsboige-mcp-servers#692.
 *
 * Env-gate is delegated to writer-factory: when UNIFIED_STORE_DUAL_WRITE != '1' (or
 * UNIFIED_STORE_PG_URL is unset), getUnifiedStoreWriter() returns a NullUnifiedStoreWriter
 * whose upsertConversationOnly() is a no-op → zero overhead when the flag is off.
 *
 * ⚠️ MUST only be called with a COMPLETE conversation body (built by analyzeConversation
 * / archiveToSkeleton / parsed from a skeleton file with a non-empty `sequence`).
 * Header-only partials produced by `toHeader()` drop the sequence and must NOT be passed —
 * they would persist an incomplete row. Call sites that cache a `toHeader()` must dual-write
 * the in-scope full `skeleton`, not the header they cache.
 *
 * #2427 defect B: the returned promise resolves with a DualWriteResult so callers that care
 * (Worker A cursor gating, the backfill counter) can tell success from failure. The function
 * still NEVER rejects — the writer's circuit-breaker absorbs transient Postgres failures, and
 * dual-write must never block the local cache path. Fire-and-forget call sites that attach
 * `.catch(() => {})` keep working unchanged (the result is simply ignored there); callers
 * that await it read `result.ok`.
 *
 * #5616: `ok:false` now really is reported. Both writer calls returned void and swallowed
 * the outcome (withRetry discarded withRetryResult's failure), so a batch the store refused
 * answered `{ ok: true }` and the Worker A tick, which freezes its Claude cursor on
 * `ok:false`, never froze — the session was never rescanned. The result now carries the
 * writer's own `reason` (breaker-skip | deterministic | exhausted) so the tick can tell the
 * two cases apart: a store that is away (freeze, retry next tick) and a row PostgreSQL
 * refuses for good (do not freeze — see background-services.ts). A writer with no PG half
 * (NullUnifiedStoreWriter, reason 'disabled') is not a failure: there was nothing to lose.
 */

import { createPublicationMasker } from '@vibesync/core/utils/secret-redaction';
import type { ActionMetadata, MessageSkeleton } from '../../types/conversation.js';
import type { ConversationRow, Harness, MessageRow, StoredConversation } from './types.js';
import type { UnifiedStoreWriteOutcome } from './UnifiedStoreWriter.js';
import { getUnifiedStoreWriter } from './writer-factory.js';

/**
 * #5195: the unified store is a shared surface. Every lane reads it back (browse,
 * search, summarize) and from there into a model context, so a secret that once
 * showed in a tool output must not cross this boundary in clear. 48 rows in 44
 * conversations carried the store's own connection credentials (measured by web1,
 * 07/12). Same masker as every other publication boundary (dashboards, DMs):
 * `KEY=…` forms, `scheme://user:password@` userinfo, and the literal values held
 * by this process's environment. Applied to every string leaf, so the
 * `tool_calls` parameters (commands) are covered as well as the text.
 * `mask` is built once per conversation write: rebuilding the known-value index
 * per leaf cost ~0.5 ms each (web2 review, 08/12). Only plain objects and arrays
 * are walked — a Date or class instance passes through unchanged.
 */
type TextMasker = (text: string) => string;

function maskForStore<T>(value: T, mask: TextMasker): T {
  if (typeof value === 'string') return mask(value) as T;
  if (Array.isArray(value)) return value.map((leaf) => maskForStore(leaf, mask)) as T;
  if (value !== null && typeof value === 'object') {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return value;
    const out: Record<string, unknown> = {};
    for (const [key, leaf] of Object.entries(value)) out[key] = maskForStore(leaf, mask);
    return out as T;
  }
  return value;
}

/**
 * #2957 défaut 1: structural type guard distinguishing MessageSkeleton from
 * ActionMetadata in the `sequence` union. ActionMetadata carries a `type`
 * discriminant ('tool' | 'command'); MessageSkeleton carries a `role`
 * ('user' | 'assistant'). Checking `role` keeps the guard structural — it does
 * not need to import ActionMetadata and tolerates additive fields on either side.
 */
function isMessageSkeleton(
  item: StoredConversation['sequence'][number]
): item is MessageSkeleton {
  return typeof (item as MessageSkeleton).role === 'string';
}

/**
 * #2957 défaut 1: map a skeleton's `sequence` to the DB `MessageRow[]` shape.
 * Only messages become rows (ActionMetadata — tool/command actions — do not), with a
 * message-relative contiguous `seq` — stable across re-analysis even when action
 * detection varies (a message's seq does not shift if the number of interleaved
 * actions changes). MessageSkeleton carries no `message_id`, so it is null.
 *
 * #2191: an action goes into the `tool_calls` of the message row it follows — the
 * assistant entry that issued it (Claude Code writes one content block per JSONL
 * line, so a tool_use line yields its own message immediately followed by its
 * action, from the same line). Before this, actions were dropped and
 * `messages.tool_calls` stayed empty on every row (~8.2 M, measured 2026-10-06),
 * so the reader's `tool_calls @> [{name}]` filter never matched. An action with no
 * preceding message has no row to live on and is skipped.
 *
 * #5266: when every message carries a `fileOrder`, the rows follow the FILE order
 * instead of the sequence order. A Claude Code transcript is append-only, so the
 * file order is the only one that stays put: the sequence is sorted by timestamp,
 * which a compaction breaks (late entries), and a windowed skeleton is that order
 * with its middle removed — numbering it from 0 re-issued seq values the store
 * already held. `seqOffset` starts the numbering past the stored rows (heal path).
 */
function mapSequenceToMessageRows(
  taskId: string,
  sequence: StoredConversation['sequence'],
  mask: TextMasker,
  seqOffset = 0
): MessageRow[] {
  // A message and the actions that follow it move together.
  const units: Array<{ message: MessageSkeleton; actions: ActionMetadata[] }> = [];
  for (const item of sequence) {
    if (isMessageSkeleton(item)) {
      units.push({ message: item, actions: [] });
    } else {
      const last = units[units.length - 1];
      if (last) last.actions.push(item);
    }
  }
  if (units.every(unit => typeof unit.message.fileOrder === 'number')) {
    units.sort((a, b) => a.message.fileOrder! - b.message.fileOrder!);
  }

  return units.map((unit, seq) => ({
    task_id: taskId,
    message_id: null,
    seq: seqOffset + seq,
    role: unit.message.role,
    content: maskForStore(unit.message.content, mask),
    tool_calls: unit.actions.length > 0
      ? unit.actions.map(action => maskForStore({ ...action }, mask))
      : null,
    ts: unit.message.timestamp,
  }));
}

/**
 * #5266: rows of one slice of a conversation, numbered from `seqOffset`. The heal
 * of a frozen session reads its transcript in chunks (a whole long session does
 * not fit a skeleton) and writes each chunk past the rows the store already holds.
 */
export function mapConversationSliceToRows(
  taskId: string,
  sequence: StoredConversation['sequence'],
  seqOffset: number
): MessageRow[] {
  return mapSequenceToMessageRows(taskId, sequence, createPublicationMasker(), seqOffset);
}

/**
 * #5616: why a dual-write is not stored — the writer's own terminal state.
 * - `breaker-skip`: the circuit breaker was OPEN, nothing was attempted;
 * - `exhausted`: every retry failed (the store is away);
 * - `deterministic`: PostgreSQL refused the payload itself (SQLSTATE class 22):
 *   the same rows will be refused every time.
 */
export type DualWriteFailureReason = 'breaker-skip' | 'deterministic' | 'exhausted';

/** Outcome of a dual-write. The function never rejects — it reports failure via `ok: false`. */
export interface DualWriteResult {
  /** true when both the conversation row and (if present) message rows persisted. */
  ok: boolean;
  /** #5616: the writer's terminal state when `ok` is false (absent on an unexpected throw). */
  reason?: DualWriteFailureReason;
  /** Short diagnostic when `ok` is false (never a secret; writer message only). */
  error?: string;
  /**
   * #5616 review: message rows a #5312 split left to the next batch because its
   * statement budget ran out — nothing was refused about them. Set only when
   * > 0. With `ok: true` it is a success with rows still missing; with
   * `reason: 'deterministic'` the refused rows are named as well.
   */
  held?: number;
}

/**
 * #5616: `disabled` is the Null writer (no PG half on this host): nothing was
 * expected and nothing was lost. Every other `ok:false` is a real failure and
 * is carried out with the writer's `reason`. #5616 review: the `held` count
 * rides along when the writer set one.
 */
function failureOf(outcome: UnifiedStoreWriteOutcome): DualWriteResult | null {
  if (!outcome || outcome.ok !== false || outcome.reason === 'disabled') return null;
  const held = outcome.reason === 'deterministic' && typeof outcome.held === 'number' && outcome.held > 0
    ? outcome.held
    : undefined;
  return held === undefined
    ? { ok: false, reason: outcome.reason, error: outcome.detail }
    : { ok: false, reason: outcome.reason, error: outcome.detail, held };
}

/**
 * Map a conversation body (StoredConversation) to a ConversationRow and upsert it into the unified store.
 * Fire-and-forget at call sites (never rejects, env-gated to a no-op when the flag is off);
 * callers that await it read the DualWriteResult (#2427 defect B).
 */
export async function dualWriteConversationToStore(
  taskId: string,
  skeleton: StoredConversation
): Promise<DualWriteResult> {
  try {
    const writer = getUnifiedStoreWriter();
    const mask = createPublicationMasker();

    // Map skeleton.metadata.source → Harness
    const source = skeleton.metadata?.source;
    let harness: Harness = 'roo';
    if (source === 'claude-code') harness = 'claude';
    else if (source === 'zoo-code') harness = 'zoo';

    // #2957: normalize machine_id to lowercase at the write boundary. The fallback
    // chain mixes sources with inconsistent casing — skeleton.metadata.machineId
    // (often os.hostname(), preserves OS casing), ROOSYNC_MACHINE_ID (normalized
    // in roosync-config.ts but only when set), and COMPUTERNAME (Windows preserves
    // the OS casing e.g. 'MyIA-AI-01'). Without normalization the same physical
    // machine is counted twice in the unified store ('myia-ai-01' vs 'MyIA-AI-01').
    // dual-write is the single converging point before the DB write, so this one
    // line covers all three sources. 'unknown' is already lowercase.
    const rawMachineId = skeleton.metadata?.machineId
      ?? process.env.ROOSYNC_MACHINE_ID
      ?? process.env.COMPUTERNAME
      ?? 'unknown';

    const conversationRow: ConversationRow = {
      task_id: taskId,
      machine_id: rawMachineId.toLowerCase(),
      harness,
      workspace: skeleton.metadata?.workspace ?? null,
      parent_task_id: skeleton.parentTaskId ?? skeleton.metadata?.parentTaskId ?? null,
      // #5195: a title is cut from the first message, which can be a pasted command.
      title: maskForStore(skeleton.metadata?.title ?? null, mask),
      first_ts: skeleton.metadata?.createdAt ?? null,
      last_ts: skeleton.metadata?.lastActivity ?? null,
      msg_count: skeleton.metadata?.messageCount ?? 0,
      // #5195: metadata carries the same title (web2 review, 08/12) — mask the whole object.
      metadata: skeleton.metadata
        ? maskForStore({ ...skeleton.metadata } as Record<string, unknown>, mask)
        : null,
    };

    // #5616: a header the store did not take stops the write here — messages
    // follow their conversation (FK), and each call would only burn retries.
    const headerFailure = failureOf(await writer.upsertConversationOnly(conversationRow));
    if (headerFailure) return headerFailure;

    // #2957 défaut 1: also dual-write the message-level rows. The writer HAS
    // upsertMessages (PgUnifiedStoreWriter.ts:199) but production never called
    // it → the `messages` table stayed empty while conversations declared
    // sum(msg_count) in the millions (signature #692: writer method with zero
    // call site). Wired here at the single converging point, same fire-and-forget
    // contract. Conversation-first satisfies any FK; a refusal of either call is
    // reported via ok:false (#5616) instead of vanishing.
    // Single-point guard (audit reco #1): skip when the sequence is empty or
    // missing — covers header-only toHeader() partials (which drop sequence)
    // AND legitimately empty conversations, so the 9 call sites + future
    // callers never emit a spurious empty upsert. Env-gate is inherited:
    // NullUnifiedStoreWriter.upsertMessages is a no-op when the flag is off.
    const sequence = skeleton.sequence ?? [];
    const messageRows = mapSequenceToMessageRows(taskId, sequence, mask);
    if (messageRows.length > 0) {
      const messagesOutcome = await writer.upsertMessages(messageRows);
      const messagesFailure = failureOf(messagesOutcome);
      if (messagesFailure) return messagesFailure;
      // rx#6061: the header went in BEFORE these rows (FK), so the top it read
      // misses them. A windowed skeleton counts only what it read and cannot
      // make up for it: the header would stay short by this batch, for good
      // once the session is over.
      if (skeleton.metadata?.partialRead === true) await writer.raiseHeaderMessageCount(taskId);
      // #5616 review: a split that only held rows is a success — the caller
      // gets the held count so the session is named apart from a refusal.
      if (messagesOutcome && messagesOutcome.ok === true && messagesOutcome.reason === 'written'
        && typeof messagesOutcome.held === 'number' && messagesOutcome.held > 0) {
        return { ok: true, held: messagesOutcome.held };
      }
    }
    return { ok: true };
  } catch (err) {
    // Swallow all errors — dual-write must never block the caller (never rejects).
    // PgUnifiedStoreWriter has its own circuit-breaker; this catch covers the (rare)
    // case where the writer factory or row mapping itself throws. #2427 defect B:
    // the failure is reported to awaiting callers via ok:false instead of vanishing.
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, error: message };
  }
}
