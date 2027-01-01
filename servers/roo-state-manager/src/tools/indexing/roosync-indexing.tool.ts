/**
 * MCP Tool unifié pour les opérations d'indexation RooSync
 *
 * CONS-11: Consolidation Search/Indexing
 * - Remplace: index_task_semantic, reset_qdrant_collection, rebuild_task_index, diagnose_semantic_index
 * - Approche: Action-based dispatcher
 *
 * @version 1.0.0
 * @author CONS-11 Implementation
 */

import { Tool } from '@modelcontextprotocol/sdk/types.js';
import { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { StoredConversation } from '../../services/unified-store/types.js';
import * as path from 'path';
import { createHash } from 'crypto';

// #2766 S2+ P1 follow-up — dead-letter classification helpers used by both
// the status tool (retrofit fallback for legacy `idx.errorClass === undefined`
// failures from the pre-#886 era) and the cleanup_failed action. Imports stay
// narrow to avoid pulling the entire background-services module into the tool
// layer (registry.ts owns that wiring).
import { classifyIndexingError, reconcileErrorClass, readLeaderLockInfo, readIndexerQueueStatus, noteIndexEnqueue } from '../../services/background-services.js';
import { isStuckRetry } from '../../types/indexing.js';
import { sanitizeInt } from '@vibesync/core/utils/int-validator';
import { resolveWsWriterIdentity } from '../../services/code-index/ws-writer-identity.js';
// #4691: what ListTools actually serves — the reference for "this call could
// not resolve". Static schemas only (tool-definitions.ts imports no handlers),
// so this does not reintroduce the #1145 barrel chain.
import { allToolDefinitions } from '../tool-definitions.js';
// #4985: text → class table behind the per-class partition of a tool's errors.
import {
    classifyToolErrorText,
    ERROR_TEXT_SCAN_CHARS,
    extractToolResultText,
    getToolErrorRuleClass,
    getToolErrorRulesVersion,
    maskToolErrorText,
    normalizeToolErrorText,
    TOOL_ERROR_CLASSES,
    type ToolErrorClass,
} from './tool-error-classes.js';

// Import des handlers existants
import { indexTaskSemanticTool } from './index-task.tool.js';
import { resetQdrantCollectionTool } from './reset-collection.tool.js';
import { handleDiagnoseSemanticIndex } from './diagnose-index.tool.js';
import { handleRepairWorkspace } from './repair-workspace.js';
import { RooStorageDetector } from '../../utils/roo-storage-detector.js';
import { getSharedStatePath, ensureStoreSubdir } from '../../utils/shared-state-path.js';

/** #2336 D1: Convert ISO timestamp to YYYY-WNN week key */
function getISOWeek(timestamp: string): string {
    const d = new Date(timestamp);
    const dayNum = d.getUTCDay() || 7;
    d.setUTCDate(d.getUTCDate() + 4 - dayNum);
    const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
    const weekNo = Math.ceil(((d.getTime() - yearStart.getTime()) / 86400000 + 1) / 7);
    return `${d.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
}

/**
 * #3381 D2: minimum per-tool call count on the window for a published error rate.
 *
 * An error rate computed on a handful of calls is noise presented as signal
 * (1 errored call out of 7 publishes "57.1%"), and downstream trend arrows
 * inherit the noise. Below this count, `error_rate` is null (rendered "n/a")
 * instead of a number.
 */
export const MIN_CALLS_FOR_ERROR_RATE = 30;

/**
 * Normalize a raw tool name from a JSONL tool_use block into a canonical key.
 *
 * The same tool is recorded under different prefixes across sources:
 *   - `mcp__<server>__<tool>` (Claude Code, double-underscore)
 *   - `mcp--<server>--<tool>` (double-dash variant)
 *   - `<tool>` (bare name, typically malformed/failed calls)
 * Without normalization, tool_usage_stats counted each variant as a distinct
 * tool, fragmenting totals and inflating unique_tools (~103 vs ~15 real).
 * Fix for #2336 (reported ai-01 2026-06-10).
 *
 * Splits on the prefix separator and returns the final segment (the tool name),
 * which is robust to server names containing the separator char (e.g. `4_5v_mcp`).
 * Bare names and built-in tools (Bash, Read, …) pass through unchanged.
 */
export function normalizeToolName(rawName: string): string {
    const name = rawName.trim();
    if (name.startsWith('mcp__')) {
        const parts = name.split('__');
        return parts[parts.length - 1] || name;
    }
    if (name.startsWith('mcp--')) {
        const parts = name.split('--');
        return parts[parts.length - 1] || name;
    }
    return name;
}

// --- #753 Bug 2: incremental per-file cache for tool_usage_stats ------------
// The full-scan re-parses every JSONL on each call (~88s on ai-01). Closed files
// never change, so per-file aggregates are cached keyed by (path, mtimeMs, size);
// only new/modified files are re-parsed. Per-day buckets (po-2025 2026-07-19,
// Option A) keep arbitrary [start,end] re-filtering without a re-scan.
// Errors/retries are stored file-level: the current scan computes them over the
// WHOLE file's sequential tool_result sequence (user messages are NOT date-filtered),
// so day-bucketing them would change behavior at the window boundary.
//
// #2307 (Utility rising): that file-level storage was the measured defect — a windowed
// query divided WHOLE-FILE error totals by WINDOWED call counts, publishing rates
// above 100% (PowerShell 104.5% on web2 09/11: 393 whole-file errors / 376 windowed
// calls; CronCreate retry_rate 200%). Errors and retries are now attributed to the
// day of their own line (the tool_result for an error, the retrying tool_use for a
// retry), so the numerator honors the same window as the denominator. The scan
// itself stays whole-file sequential — retry detection ("same tool right after an
// errored call of it") needs the untruncated sequence. A tool_result line re-emitted
// for an already-counted tool_use_id counts once (duplicate error results were the
// second, smaller inflation source: 5 duplicate error ids in web2's 12 largest files).
//
// #4985: each counted error also lands in exactly one rule of the text → class
// table (errorRuleCounts), and a retry carries the rule of the error it
// follows AND that error's day (retryRuleDayCounts) — so the class partition
// of a tool's errors sums to its error count by construction, and a retry
// joins a class only when its error is in the window too (the scan is
// window-agnostic: the cache is keyed per file, without one). An error a
// retry follows is counted once, on its own day (errorRuleRetriedCounts) —
// the bounded companion of the retry count, which a parallel batch can
// inflate. Only unclassified texts are kept (unclassifiedTexts, masked, capped
// per file/day/tool), to list what no rule caught.
const NO_TS_DAY = '__untimed__';
// 5: errorRuleCounts / retryRuleDayCounts / errorRuleRetriedCounts / unclassifiedTexts in every day bucket.
const TOOL_USAGE_CACHE_VERSION = 5;
/**
 * #5333: the revision of the aggregation itself, mixed into the cache's
 * normalizer version. Bump when an unchanged file must be counted differently:
 * the per-file cache never re-reads a closed file. 1: counter maps without a
 * prototype. The code before it carries no revision; it answered a tool named
 * after an Object.prototype member with a string for a count, or not at all.
 */
const TOOL_USAGE_AGGREGATES_REVISION = 1;

/** Distinct unclassified texts kept per file/day/tool; further ones fold into one overflow key. */
const UNCLASSIFIED_TEXT_CAP = 40;
const UNCLASSIFIED_OVERFLOW_KEY = '__overflow__ (further distinct texts)';
const ERROR_TEXT_MAX_CHARS = 200;
/** Unclassified texts listed in the answer (error_texts=true). */
const UNCLASSIFIED_LIST_CAP = 50;

interface DayBucket {
    toolCounts: Record<string, number>;
    rawVariants: Record<string, Record<string, number>>;
    sourceCounts: Record<string, number>;
    downstreamActionCounts: Record<string, number>;
    /** #2307: per-day errored calls, by tool (deduped per tool_use_id). */
    errorCounts: Record<string, number>;
    /** #2307: per-day retries, by tool (attributed to the retrying call's day). */
    retryCounts: Record<string, number>;
    /** #4985: per-day errored calls, by tool, by classification rule. */
    errorRuleCounts: Record<string, Record<string, number>>;
    /** #4985: per-day retries, by tool, by rule and by the day of the error they follow. */
    retryRuleDayCounts: Record<string, Record<string, Record<string, number>>>;
    /**
     * #4985: per-day errored calls a retry followed, by tool, by rule — on the
     * error's own day, so it reads against the window like the error itself.
     */
    errorRuleRetriedCounts: Record<string, Record<string, number>>;
    /** #4985: per-day unclassified errors, by tool, by masked text. */
    unclassifiedTexts: Record<string, Record<string, number>>;
}

interface FileAggregates {
    perDay: Record<string, DayBucket>;
}

interface ToolUsageCacheEntry {
    mtimeMs: number;
    size: number;
    source: 'roo' | 'claude';
    perDay: Record<string, DayBucket>;
    /**
     * #5292: this version of the file could not be parsed at all (invalid
     * JSON). Its content is absent from the stats by construction — the entry
     * is a NEGATIVE one: it says "known hole", not "no data". `mtimeMs`/`size`
     * still describe the version the failure was measured on, so any later
     * write invalidates it and the file is parsed again.
     */
    unparsable?: boolean;
}

interface ToolUsageCacheFile {
    version: number;
    normalizer_version: string;
    files: Record<string, ToolUsageCacheEntry>;
    /**
     * #5108: when a scan last found every discovered file covered by its cache
     * entry. Optional so a cache written before this field still loads; `null`
     * only while no complete scan has finished since.
     */
    last_scan_at?: string | null;
    /**
     * jsboige-mcp-servers#2092: when the last UNBOUNDED pass ended, whatever it
     * covered. It spaces two background passes: a cache that cannot complete
     * (a live transcript, a file that cannot be read) would otherwise re-arm a
     * full pass on every call, the moment the previous one ends. Optional so a
     * cache written before this field still loads: no stamp, no cooldown.
     */
    last_refresh_at?: string | null;
}

/**
 * #5333: a counter map with no prototype. Its keys are data — a tool name, a
 * raw name — and "__proto__", "constructor" or "toString" are valid ones. On
 * an object literal, `map["constructor"]` reads the inherited `Object` (so
 * `|| 0` adds 1 to a function), `map["toString"]` reads
 * `Object.prototype.toString` itself, and `map["__proto__"] = 1` sets the
 * prototype instead of a count. A map read back from the cache is an ordinary
 * object again; there it is only ever iterated by its own keys.
 *
 * A map whose keys the code itself writes (a rule id, a day, a week) keeps an
 * ordinary object: nothing there can collide with Object.prototype.
 */
function newCounterMap<T = number>(): Record<string, T> {
    return Object.create(null);
}

function emptyDayBucket(): DayBucket {
    return {
        toolCounts: newCounterMap(), rawVariants: newCounterMap(), sourceCounts: {}, downstreamActionCounts: newCounterMap(), errorCounts: newCounterMap(), retryCounts: newCounterMap(),
        errorRuleCounts: newCounterMap(), retryRuleDayCounts: newCounterMap(), errorRuleRetriedCounts: newCounterMap(), unclassifiedTexts: newCounterMap(),
    };
}

function emptyFileAggregates(): FileAggregates {
    return { perDay: {} };
}

/** #753: day key (YYYY-MM-DD, UTC) for a message; NO_TS_DAY when untimed. */
function fmtDay(ts: Date): string {
    return ts.toISOString().slice(0, 10);
}

/**
 * #5328: day key of a timestamp as stored in a parsed file; NO_TS_DAY when it
 * is absent OR unreadable. A non-empty value `Date` cannot read is an Invalid
 * Date, not null, and `fmtDay` throws on it; a value `Date` cannot even
 * convert (`{"toString":5}`) throws inside the constructor. Either throw
 * reached the scan's `catch`, which reads any error as transient I/O: nothing
 * was cached, the file was re-read at every call, and the scan never
 * completed. An unreadable timestamp now costs the message its day, not the
 * file its counts.
 */
function dayKeyOf(rawTs: unknown): string {
    if (!rawTs) return NO_TS_DAY;
    let ts: Date;
    try {
        ts = new Date(rawTs as any);
    } catch {
        return NO_TS_DAY;
    }
    return Number.isNaN(ts.getTime()) ? NO_TS_DAY : fmtDay(ts);
}

function addCounters(dst: Record<string, number>, src: Record<string, number>): void {
    for (const [k, v] of Object.entries(src)) {
        // hasOwn: a key can be free content (an error text), and "constructor"
        // names a function on the prototype — `|| 0` would add to that function.
        dst[k] = (Object.hasOwn(dst, k) ? dst[k] : 0) + v;
    }
}

function addNestedCounters(dst: Record<string, Record<string, number>>, src: Record<string, Record<string, number>>): void {
    for (const [k, inner] of Object.entries(src)) {
        addCounters(Object.hasOwn(dst, k) ? dst[k] : (dst[k] = Object.create(null)), inner);
    }
}

function bumpNested(map: Record<string, Record<string, number>>, outer: string, inner: string): void {
    const innerMap = map[outer] || (map[outer] = {});
    innerMap[inner] = (innerMap[inner] || 0) + 1;
}

/** #4985: one retry, under the rule and the day of the error it follows. */
function bumpRetryRule(bucket: DayBucket, toolName: string, rule: string, errorDay: string): void {
    const byRule = bucket.retryRuleDayCounts[toolName] || (bucket.retryRuleDayCounts[toolName] = {});
    const byDay = byRule[rule] || (byRule[rule] = {});
    byDay[errorDay] = (byDay[errorDay] || 0) + 1;
}

/**
 * #4985: classify one counted error into its bucket and return the rule, for
 * the retry that may follow it. An unclassified error keeps its text so the
 * partition can say what no rule caught.
 */
function recordToolError(bucket: DayBucket, toolName: string, block: any): string {
    const text = normalizeToolErrorText(extractToolResultText(block));
    const { class: cls, rule } = classifyToolErrorText(text);
    bumpNested(bucket.errorRuleCounts, toolName, rule);
    if (cls === 'unclassified') {
        const texts = bucket.unclassifiedTexts[toolName] || (bucket.unclassifiedTexts[toolName] = newCounterMap());
        // Masked here, not only at render: the key is cut, and a cut can drop
        // the end of a credential before a masker ever sees its shape.
        const key = text ? maskToolErrorText(text).slice(0, ERROR_TEXT_MAX_CHARS) : '(no text)';
        // hasOwn, not `in`, for the same reason as above.
        const slot = Object.hasOwn(texts, key) ? key : (Object.keys(texts).length < UNCLASSIFIED_TEXT_CAP ? key : UNCLASSIFIED_OVERFLOW_KEY);
        texts[slot] = (Object.hasOwn(texts, slot) ? texts[slot] : 0) + 1;
    }
    return rule;
}

/**
 * #4985: the error a retry follows is "retried" — once, however many calls of
 * the tool follow it in a batch — and on its own day, so it reads against
 * the window exactly like the error it counts.
 */
function markErrorRetried(
    agg: FileAggregates,
    state: { retriedErrorKey: Record<string, string>; lastErrorKey: Record<string, string>; lastErrorDay: Record<string, string> },
    toolName: string,
    rule: string,
): void {
    if (state.retriedErrorKey[toolName] === state.lastErrorKey[toolName]) return;
    state.retriedErrorKey[toolName] = state.lastErrorKey[toolName];
    const errorDay = state.lastErrorDay[toolName];
    const errorBucket = agg.perDay[errorDay] || (agg.perDay[errorDay] = emptyDayBucket());
    bumpNested(errorBucket.errorRuleRetriedCounts, toolName, rule);
}

/**
 * #753: invalidate the whole cache if normalizeToolName's source changes.
 * #4985: or if the error classification changes — table, reader code, or the
 * numbers that bound the texts (their values, not their names) — counts
 * already classified by the previous code must not be served as the new one's.
 * #5333: or if the aggregation changes (`TOOL_USAGE_AGGREGATES_REVISION`).
 * Exported with that revision as an argument, `null` for none: the code before
 * the fix computed its version that way, and a test stamps a cache with it.
 */
export function getToolUsageNormalizerVersion(aggregatesRevision: number | null = TOOL_USAGE_AGGREGATES_REVISION): string {
    const hash = createHash('sha1')
        .update(`${normalizeToolName.toString()}\u0000tool-error-rules:${getToolErrorRulesVersion()}`)
        .update(`\u0000text-bounds:${UNCLASSIFIED_TEXT_CAP}:${ERROR_TEXT_MAX_CHARS}:${ERROR_TEXT_SCAN_CHARS}`);
    if (aggregatesRevision !== null) hash.update(`\u0000aggregates-revision:${aggregatesRevision}`);
    return hash.digest('hex').slice(0, 12);
}

/** Merge one file's cached/parsed aggregates into the running accumulation. */
function mergeFileAggregates(
    into: { perDay: Record<string, DayBucket> },
    fileAgg: FileAggregates,
): void {
    for (const [day, bucket] of Object.entries(fileAgg.perDay)) {
        const t = into.perDay[day] || (into.perDay[day] = emptyDayBucket());
        addCounters(t.toolCounts, bucket.toolCounts);
        addCounters(t.sourceCounts, bucket.sourceCounts);
        addCounters(t.downstreamActionCounts, bucket.downstreamActionCounts);
        addCounters(t.errorCounts, bucket.errorCounts);
        addCounters(t.retryCounts, bucket.retryCounts);
        addNestedCounters(t.errorRuleCounts, bucket.errorRuleCounts);
        for (const [tool, byRule] of Object.entries(bucket.retryRuleDayCounts)) {
            addNestedCounters(t.retryRuleDayCounts[tool] || (t.retryRuleDayCounts[tool] = {}), byRule);
        }
        addNestedCounters(t.errorRuleRetriedCounts, bucket.errorRuleRetriedCounts);
        addNestedCounters(t.unclassifiedTexts, bucket.unclassifiedTexts);
        for (const [tool, rawMap] of Object.entries(bucket.rawVariants)) {
            const rt = t.rawVariants[tool] || (t.rawVariants[tool] = newCounterMap());
            addCounters(rt, rawMap);
        }
    }
}

/**
 * #753: parse a Roo api_conversation_history.json into per-file aggregates. Throws on unreadable/invalid JSON.
 *
 * jsboige-mcp-servers#2092: the deadline is read after the read. The whole
 * file is read, then parsed in one synchronous call that cannot be
 * interrupted — so this bounds the pass at one file: once the read has used
 * up the budget, the parse is skipped and the file is left to the background
 * pass, instead of adding its whole parse time to an answer that is already
 * late.
 */
async function parseRooFileAggregates(apiPath: string, deadline = Infinity): Promise<FileAggregates> {
    const fs = await import('fs/promises');
    let content: string;
    try {
        content = await fs.readFile(apiPath, 'utf-8');
    } catch {
        throw new Error(`unreadable Roo file: ${apiPath}`);
    }
    if (Date.now() > deadline) {
        throw new ToolUsageBudgetExceeded(`tool_usage_stats budget expired reading ${apiPath}`);
    }
    if (content.charCodeAt(0) === 0xFEFF) content = content.slice(1);
    let messages: any[];
    try {
        const data = JSON.parse(content);
        messages = Array.isArray(data) ? data : (data?.messages || []);
    } catch {
        // #5292: the bytes themselves are invalid — a permanent property of
        // this version of the file (the cache keeps a negative entry for it).
        throw new ToolUsageFileUnparsable(`invalid Roo JSON: ${apiPath}`);
    }
    return scanRooMessages(messages);
}

function scanRooMessages(messages: any[]): FileAggregates {
    const agg = emptyFileAggregates();
    const localIdMap = new Map<string, string>();
    let lastToolName = '';
    const lastCallErrored: Record<string, boolean> = newCounterMap();
    // #4985: rule and day of the last error of each tool — the retry that
    // follows it inherits both, so the retry rate is known per class and can
    // be read against the window. The error's id tells a retry of the same
    // error from a retry of a new one.
    const lastErrorRule: Record<string, string> = newCounterMap();
    const lastErrorDay: Record<string, string> = newCounterMap();
    const lastErrorKey: Record<string, string> = newCounterMap();
    const retriedErrorKey: Record<string, string> = newCounterMap();
    const retryState = { retriedErrorKey, lastErrorKey, lastErrorDay };
    // #2307: one error per call — a tool_result line re-emitted for an already
    // counted tool_use_id must not inflate the error count again.
    const countedErrorIds = new Set<string>();
    interface ToolUseRecord { toolName: string; msgIdx: number; }
    const toolUseRecords: ToolUseRecord[] = [];

    for (let i = 0; i < messages.length; i++) {
        const msg = messages[i];
        if (!Array.isArray(msg?.content)) continue;
        const dayKey = dayKeyOf(msg.ts);

        if (msg.role === 'assistant') {
            for (const block of msg.content) {
                // #5328: a null block is ignored, not fatal — the message's
                // other blocks are still counted.
                if (block == null) continue;
                if (block.type === 'tool_use' && typeof block.name === 'string' && block.name) {
                    const toolName = normalizeToolName(block.name);
                    const bucket = agg.perDay[dayKey] || (agg.perDay[dayKey] = emptyDayBucket());
                    bucket.toolCounts[toolName] = (bucket.toolCounts[toolName] || 0) + 1;
                    const rawBucket = bucket.rawVariants[toolName] || (bucket.rawVariants[toolName] = newCounterMap());
                    rawBucket[block.name] = (rawBucket[block.name] || 0) + 1;
                    bucket.sourceCounts['roo'] = (bucket.sourceCounts['roo'] || 0) + 1;

                    if (block.id) localIdMap.set(block.id, toolName);
                    // #753: retry only when the same tool is called right after an errored call of it.
                    // #2307: attributed to the retrying call's day, not the file.
                    if (lastToolName === toolName && lastCallErrored[toolName]) {
                        bucket.retryCounts[toolName] = (bucket.retryCounts[toolName] || 0) + 1;
                        const rule = lastErrorRule[toolName];
                        if (rule) {
                            bumpRetryRule(bucket, toolName, rule, lastErrorDay[toolName]);
                            markErrorRetried(agg, retryState, toolName, rule);
                        }
                    }
                    lastToolName = toolName;
                    toolUseRecords.push({ toolName, msgIdx: i });
                }
            }
        } else if (msg.role === 'user') {
            for (const block of msg.content) {
                if (block == null) continue;
                if (block.type === 'tool_result') {
                    const toolUseId = block.tool_use_id;
                    const isError = block.is_error === true;
                    if (toolUseId) {
                        const toolName = localIdMap.get(toolUseId);
                        if (toolName) {
                            lastCallErrored[toolName] = isError;
                            if (isError && !countedErrorIds.has(toolUseId)) {
                                countedErrorIds.add(toolUseId);
                                // #2307: the error lands on the result's day, so a
                                // windowed numerator matches the windowed denominator.
                                const bucket = agg.perDay[dayKey] || (agg.perDay[dayKey] = emptyDayBucket());
                                bucket.errorCounts[toolName] = (bucket.errorCounts[toolName] || 0) + 1;
                                // #4985: one rule per counted error — the class
                                // partition sums to the error count by construction.
                                lastErrorRule[toolName] = recordToolError(bucket, toolName, block);
                                lastErrorDay[toolName] = dayKey;
                                lastErrorKey[toolName] = toolUseId;
                            }
                        }
                    }
                }
            }
        }
    }

    // #2336 D2: downstream-action = tool_use followed by a non-tool assistant message.
    for (const rec of toolUseRecords) {
        for (let j = rec.msgIdx + 1; j < messages.length; j++) {
            const nextMsg = messages[j];
            if (nextMsg?.role !== 'assistant' || !Array.isArray(nextMsg.content)) continue;
            // Only a null block is absent: 0, false or '' is content (a downstream action).
            const hasNonToolContent = nextMsg.content.some((b: any) => b != null && b.type !== 'tool_use');
            if (hasNonToolContent) {
                const key = dayKeyOf(messages[rec.msgIdx]?.ts);
                const bucket = agg.perDay[key] || (agg.perDay[key] = emptyDayBucket());
                bucket.downstreamActionCounts[rec.toolName] = (bucket.downstreamActionCounts[rec.toolName] || 0) + 1;
            }
            break;
        }
    }
    return agg;
}

/** #5108: a scan that exhausts its synchronous budget abandons the current file. */
class ToolUsageBudgetExceeded extends Error {}

/**
 * #5292: the content of this version of the file cannot be parsed at all
 * (invalid JSON). Unlike a budget cut (transient) or an I/O error (the file
 * may become readable), this failure is a property of the bytes: retrying it
 * on every call re-reads a file that will not parse.
 */
class ToolUsageFileUnparsable extends Error {}

/** #753: parse a Claude Code *.jsonl session into per-file aggregates. Throws on unreadable stream. */
async function parseClaudeFileAggregates(jsonlPath: string, deadline: number = Infinity): Promise<FileAggregates> {
    const agg = emptyFileAggregates();
    const localIdMap = new Map<string, string>();
    let lastToolName = '';
    const lastCallErrored: Record<string, boolean> = newCounterMap();
    // #2307: one error per call (duplicate tool_result lines counted once).
    const countedErrorIds = new Set<string>();
    // #4985: rule, day and id of the last error of each tool, inherited by the retry that follows.
    const lastErrorRule: Record<string, string> = newCounterMap();
    const lastErrorDay: Record<string, string> = newCounterMap();
    const lastErrorKey: Record<string, string> = newCounterMap();
    const retryState = { retriedErrorKey: newCounterMap<string>(), lastErrorKey, lastErrorDay };
    let prevAssistantToolUses: string[] = [];
    let prevAssistantTsRaw: unknown = null;

    try {
        const { createReadStream } = await import('fs');
        const readline = await import('readline');
        const fileStream = createReadStream(jsonlPath, 'utf-8');
        const rl = readline.createInterface({ input: fileStream, crlfDelay: Infinity });

        let linesRead = 0;
        for await (const line of rl) {
            // #5108: one 6 GB transcript can outlast the whole client budget, so
            // the deadline is checked inside the file too, not only between files.
            if ((++linesRead & 0xfff) === 0 && Date.now() > deadline) {
                // jsboige-mcp-servers#2092: `close()` releases the readline
                // side only — the file stream stayed open until a GC nobody
                // schedules, once per aborted file per pass. Same shape as
                // services/task-indexer/ChunkExtractor.ts.
                rl.close();
                fileStream.destroy();
                throw new ToolUsageBudgetExceeded(`tool_usage_stats budget expired inside ${jsonlPath}`);
            }
            const trimmed = line.trim();
            if (!trimmed) continue;
            let entry: any;
            try { entry = JSON.parse(trimmed); } catch { continue; }
            // #5328: a line that is literally `null` would throw on `entry.message`;
            // like a missing timestamp it is ignored, not an I/O failure of the file.
            const message = entry?.message || entry || {};

            if (message.role === 'assistant' && Array.isArray(message.content)) {
                const tsRaw = entry.timestamp || message.timestamp;
                const dayKey = dayKeyOf(tsRaw);
                // Only a null block is absent: 0, false or '' is content (a downstream action).
                const hasNonToolContent = message.content.some((b: any) => b != null && b.type !== 'tool_use');

                // #2336 D2: attribute downstream action to the previous message's tool_uses.
                if (hasNonToolContent && prevAssistantToolUses.length > 0) {
                    const prevDay = dayKeyOf(prevAssistantTsRaw);
                    const bucket = agg.perDay[prevDay] || (agg.perDay[prevDay] = emptyDayBucket());
                    for (const prevTool of prevAssistantToolUses) {
                        bucket.downstreamActionCounts[prevTool] = (bucket.downstreamActionCounts[prevTool] || 0) + 1;
                    }
                }

                const currentToolUses: string[] = [];
                for (const block of message.content) {
                    if (block == null) continue;
                    if (block.type === 'tool_use' && typeof block.name === 'string' && block.name) {
                        const toolName = normalizeToolName(block.name);
                        const bucket = agg.perDay[dayKey] || (agg.perDay[dayKey] = emptyDayBucket());
                        bucket.toolCounts[toolName] = (bucket.toolCounts[toolName] || 0) + 1;
                        const rawBucket = bucket.rawVariants[toolName] || (bucket.rawVariants[toolName] = newCounterMap());
                        rawBucket[block.name] = (rawBucket[block.name] || 0) + 1;
                        bucket.sourceCounts['claude-code'] = (bucket.sourceCounts['claude-code'] || 0) + 1;

                        const toolUseId = block.id || block.toolUse?.id;
                        if (toolUseId) localIdMap.set(toolUseId, toolName);
                        if (lastToolName === toolName && lastCallErrored[toolName]) {
                            // #2307: attributed to the retrying call's day, not the file.
                            bucket.retryCounts[toolName] = (bucket.retryCounts[toolName] || 0) + 1;
                            const rule = lastErrorRule[toolName];
                            if (rule) {
                                bumpRetryRule(bucket, toolName, rule, lastErrorDay[toolName]);
                                markErrorRetried(agg, retryState, toolName, rule);
                            }
                        }
                        lastToolName = toolName;
                        currentToolUses.push(toolName);
                    }
                }

                if (currentToolUses.length > 0 && !hasNonToolContent) {
                    prevAssistantToolUses = currentToolUses;
                    prevAssistantTsRaw = tsRaw;
                } else {
                    prevAssistantToolUses = [];
                    prevAssistantTsRaw = null;
                }
            } else if (message.role === 'user' && Array.isArray(message.content)) {
                // #2307: the error lands on the result line's day, so a windowed
                // numerator matches the windowed denominator.
                const userDayKey = dayKeyOf(entry.timestamp || message.timestamp);
                for (const block of message.content) {
                    if (block == null) continue;
                    if (block.type === 'tool_result') {
                        const toolUseId = block.tool_use_id || block.toolResult?.tool_use_id;
                        const isError = block.is_error === true || block.toolResult?.is_error === true;
                        if (toolUseId) {
                            const toolName = localIdMap.get(toolUseId);
                            if (toolName) {
                                lastCallErrored[toolName] = isError;
                                if (isError && !countedErrorIds.has(toolUseId)) {
                                    countedErrorIds.add(toolUseId);
                                    const bucket = agg.perDay[userDayKey] || (agg.perDay[userDayKey] = emptyDayBucket());
                                    bucket.errorCounts[toolName] = (bucket.errorCounts[toolName] || 0) + 1;
                                    // #4985: one rule per counted error — the class
                                    // partition sums to the error count by construction.
                                    lastErrorRule[toolName] = recordToolError(bucket, toolName, block);
                                    lastErrorDay[toolName] = userDayKey;
                                    lastErrorKey[toolName] = toolUseId;
                                }
                            }
                        }
                    }
                }
            }
        }
    } catch (error) {
        if (error instanceof ToolUsageBudgetExceeded) throw error;
        throw new Error(`unreadable Claude session: ${jsonlPath}`);
    }
    return agg;
}

/** #753: cache file path (hostname-scoped; env override for test isolation). */
function getToolUsageCacheFilePath(hostname: string, osTmpdir: string): string {
    const cacheDir = process.env.ROOSYNC_TOOL_USAGE_CACHE_DIR || path.join(osTmpdir, 'roo-state-manager-cache');
    return path.join(cacheDir, `tool-usage-cache-${hostname}.json`);
}

function isPlainRecord(v: unknown): v is Record<string, unknown> {
    return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * #753 review (ai-01 2026-09-07): shape validation at load. A readable file carrying the
 * right version but malformed entries (e.g. perDay: null) would throw inside
 * mergeFileAggregates on the cache-hit path, which has no try/catch — the tool would fail
 * on every call without ever rewriting the file (absorbing state). Rejecting the file here
 * falls back to the miss path, which rebuilds and rewrites it.
 */
function isWellFormedToolUsageCache(parsed: unknown): parsed is ToolUsageCacheFile {
    if (!isPlainRecord(parsed)) return false;
    if (typeof parsed.version !== 'number' || typeof parsed.normalizer_version !== 'string') return false;
    if (!isPlainRecord(parsed.files)) return false;
    for (const entry of Object.values(parsed.files)) {
        if (!isPlainRecord(entry)) return false;
        if (typeof entry.mtimeMs !== 'number' || typeof entry.size !== 'number') return false;
        if (!isPlainRecord(entry.perDay)) return false;
        for (const bucket of Object.values(entry.perDay)) {
            if (!isPlainRecord(bucket)) return false;
            if (
                !isPlainRecord(bucket.toolCounts) || !isPlainRecord(bucket.sourceCounts) ||
                !isPlainRecord(bucket.downstreamActionCounts) || !isPlainRecord(bucket.rawVariants) ||
                !isPlainRecord(bucket.errorCounts) || !isPlainRecord(bucket.retryCounts) ||
                !isPlainRecord(bucket.errorRuleCounts) || !isPlainRecord(bucket.retryRuleDayCounts) ||
                !isPlainRecord(bucket.errorRuleRetriedCounts) ||
                !isPlainRecord(bucket.unclassifiedTexts)
            ) return false;
            for (const rawMap of Object.values(bucket.rawVariants)) {
                if (!isPlainRecord(rawMap)) return false;
            }
            // #4985: the class-partition maps nest one record per tool
            // (two, for the retries: tool → rule → error day).
            for (const nested of [bucket.errorRuleCounts, bucket.retryRuleDayCounts, bucket.errorRuleRetriedCounts, bucket.unclassifiedTexts]) {
                for (const inner of Object.values(nested)) {
                    if (!isPlainRecord(inner)) return false;
                }
            }
            for (const byRule of Object.values(bucket.retryRuleDayCounts)) {
                if (!isPlainRecord(byRule)) return false;
                for (const byDay of Object.values(byRule)) {
                    if (!isPlainRecord(byDay)) return false;
                }
            }
        }
    }
    return true;
}

/** #753: fail-open cache load — any error / invalid version / malformed shape → empty cache (full scan). */
async function loadToolUsageCache(cachePath: string, normalizerVersion: string, fs: typeof import('fs/promises')): Promise<ToolUsageCacheFile> {
    try {
        const raw = await fs.readFile(cachePath, 'utf-8');
        const parsed: unknown = JSON.parse(raw);
        if (!isWellFormedToolUsageCache(parsed) || parsed.version !== TOOL_USAGE_CACHE_VERSION || parsed.normalizer_version !== normalizerVersion) {
            return { version: TOOL_USAGE_CACHE_VERSION, normalizer_version: normalizerVersion, files: {} };
        }
        return parsed;
    } catch {
        return { version: TOOL_USAGE_CACHE_VERSION, normalizer_version: normalizerVersion, files: {} };
    }
}

/** #753: atomic cache write (tmp+rename). Fail-open — cache must never break the scan. */
async function saveToolUsageCache(cachePath: string, cache: ToolUsageCacheFile, fs: typeof import('fs/promises')): Promise<void> {
    try {
        await fs.mkdir(path.dirname(cachePath), { recursive: true });
        const tmpPath = `${cachePath}.${process.pid}.${Date.now()}.tmp`;
        await fs.writeFile(tmpPath, JSON.stringify(cache), 'utf-8');
        await fs.rename(tmpPath, cachePath);
    } catch {
        // fail-open
    }
}

// --- #5108: freshness-aware scan orchestration ------------------------------
// Measured cause (po-2024, 05/12/2026): a cold scan of a real seat's corpus —
// 23.8 GiB of Claude transcripts over ~500 files (one of them 6.3 GB) plus the
// Roo histories, 619 files parsed — took 225.6 s, i.e. 75 % of an MCP client's
// 300 s budget on THAT seat; a larger or slower one exceeds it (po-2028 did,
// twice). The per-file cache lives in os.tmpdir(), so it is lost to a temp
// sweep, to a normalizer change, or on a seat's first call after an upgrade:
// every one of those makes the next call a full cold scan.
//
// The scan is therefore BOUNDED. It parses what it can inside a synchronous
// budget, serves whatever the cache already holds, and says what it served
// (`state`, `as_of`, `files_pending`), finishing the rest in the background.
// `save_snapshot` runs the same scan UNBOUNDED: a snapshot must be a real
// measurement, never a re-save of a previous one.

// The default is an interactive-caller budget, not a scan duration. Measured on
// the same cold corpus: the call returns after 16.4 s with state=partial (167
// files parsed inside the budget) and the pass completes in the background. An
// ordinary incremental delta (a few MB) parses in well under a second, so calls
// stay fresh; a big backlog is served from the cache as `stale`/`partial`
// instead of blocking the caller for minutes.
const TOOL_USAGE_SYNC_BUDGET_MS_DEFAULT = 15_000;

function getToolUsageSyncBudgetMs(): number {
    const raw = process.env.ROOSYNC_TOOL_USAGE_BUDGET_MS;
    if (raw === undefined || raw === '') return TOOL_USAGE_SYNC_BUDGET_MS_DEFAULT;
    const value = Number(raw);
    return Number.isFinite(value) && value >= 0 ? value : TOOL_USAGE_SYNC_BUDGET_MS_DEFAULT;
}

/**
 * jsboige-mcp-servers#2092: minimum interval between two unbounded passes.
 * The single-flight guard makes two passes mutually exclusive, never spaced:
 * a cache that cannot complete re-armed a full pass on every call the moment
 * the previous one ended (measured ~284 s over 6.3 GB, ai-01 06/12) — the
 * tool was a continuous full scan of the disk. Five minutes keeps a seat's
 * cache minutes old at most, for a handful of passes an hour instead of one
 * per call. It is a constant on purpose: not a seat tuning, the scan's own
 * contract.
 */
const TOOL_USAGE_RESCAN_COOLDOWN_MS = 5 * 60_000;

/**
 * roo-extensions#5720: an unbounded pass saves its cache as it goes. Saved only
 * at its end, a pass cut short (the host process exits with its session) lost
 * everything it had parsed, and the next one started over: on ai-01 (32.9 GiB
 * of Claude transcripts, 23/12) the cache still held 628 files of 11 285 two
 * hours after a pass had been started. A constant on purpose, like the cooldown.
 */
const TOOL_USAGE_CHECKPOINT_MS = 30_000;

interface ToolUsageSourceFile {
    path: string;
    source: 'roo' | 'claude';
    mtimeMs: number;
    size: number;
}

/** #5108: every transcript the scan would read, with its stat — the cheap pass. */
async function discoverToolUsageFiles(fs: typeof import('fs/promises')): Promise<{ files: ToolUsageSourceFile[]; filesScanned: number }> {
    const os = await import('os');
    const files: ToolUsageSourceFile[] = [];
    let filesScanned = 0;

    const storageLocations = await RooStorageDetector.detectStorageLocations();
    for (const loc of storageLocations) {
        const tasksPath = path.join(loc, 'tasks');
        let taskDirs: string[];
        try { taskDirs = await fs.readdir(tasksPath); } catch { continue; }
        for (const taskId of taskDirs) {
            const apiPath = path.join(tasksPath, taskId, 'api_conversation_history.json');
            filesScanned++;
            try {
                const st = await fs.stat(apiPath);
                files.push({ path: apiPath, source: 'roo', mtimeMs: st.mtimeMs, size: st.size });
            } catch { /* unreadable path: counted, not parsed */ }
        }
    }

    const claudeBase = path.join(os.homedir(), '.claude', 'projects');
    let projectDirs: string[] = [];
    try { projectDirs = await fs.readdir(claudeBase); } catch { projectDirs = []; }
    for (const projDir of projectDirs) {
        const projPath = path.join(claudeBase, projDir);
        let dirStat;
        try { dirStat = await fs.stat(projPath); } catch { continue; }
        if (!dirStat.isDirectory()) continue;
        let jsonlFiles: string[];
        try { jsonlFiles = (await fs.readdir(projPath)).filter(f => f.endsWith('.jsonl')); } catch { continue; }
        for (const jsonlFile of jsonlFiles) {
            const jsonlPath = path.join(projPath, jsonlFile);
            filesScanned++;
            try {
                const st = await fs.stat(jsonlPath);
                files.push({ path: jsonlPath, source: 'claude', mtimeMs: st.mtimeMs, size: st.size });
            } catch { /* unreadable path: counted, not parsed */ }
        }
    }
    return { files, filesScanned };
}

interface ToolUsageScanOutcome {
    mergedPerDay: Record<string, DayBucket>;
    filesScanned: number;
    cacheHits: number;
    cacheMisses: number;
    /** Discovered files whose cache entry is missing or outdated at return time. */
    filesPending: number;
    /** Of those, the ones with no cached aggregates at all (a coverage hole). */
    filesMissing: number;
    /** #5292: files whose content could not be parsed at all (invalid JSON):
     *  known holes, counted apart — their data is absent by construction. */
    filesUnreadable: number;
    /** `fresh`: full coverage, just computed · `stale`: full coverage, lagging
     *  entries · `partial`: coverage holes · `computing`: nothing served yet. */
    state: 'fresh' | 'stale' | 'partial' | 'computing';
    /** When the last COMPLETE scan finished; null if none has since this field existed. */
    asOf: string | null;
    /** `deferred` (#2092): a background pass was due, and the last one ended
     *  inside the cooldown — the next call past it starts one. */
    rescan: 'none' | 'started' | 'in_progress' | 'deferred';
}

/** #5108: single-flight guard — one background rescan per process at a time. */
let toolUsageRefresh: Promise<void> | null = null;

/** #5108: await the in-flight background rescan (save_snapshot needs it before its own). */
export async function settleToolUsageRefresh(): Promise<void> {
    while (toolUsageRefresh) await toolUsageRefresh;
}

/** #5108: finish a scan out of the client's budget; the next call reads its cache. */
function startToolUsageRefresh(): 'started' {
    toolUsageRefresh = (async () => {
        try { await runToolUsageScan({ complete: true }); }
        catch { /* fail-open: the cache keeps what it has */ }
        finally { toolUsageRefresh = null; }
    })();
    return 'started';
}

/**
 * #5108: one scan pass, bounded unless `complete`. Merges the per-file cache
 * (hits, plus the previous aggregates of files it could not re-parse in time),
 * persists it, and reports what the caller is actually being served.
 */
async function runToolUsageScan(opts: { complete?: boolean } = {}): Promise<ToolUsageScanOutcome> {
    const fs = await import('fs/promises');
    const os = await import('os');

    const { files, filesScanned } = await discoverToolUsageFiles(fs);
    const normalizerVersion = getToolUsageNormalizerVersion();
    const cachePath = getToolUsageCacheFilePath(os.hostname(), os.tmpdir());
    const usageCache = await loadToolUsageCache(cachePath, normalizerVersion, fs);
    const previousLastScanAt = usageCache.last_scan_at ?? null;

    // A background rescan already in flight owns the cache: an interactive call
    // must not start a second full pass beside it, so it parses nothing.
    const rescanRunning = toolUsageRefresh !== null;
    const budgetMs = opts.complete ? Infinity : (rescanRunning ? 0 : getToolUsageSyncBudgetMs());
    const deadline = budgetMs === Infinity ? Infinity : Date.now() + budgetMs;
    // jsboige-mcp-servers#2092: the cooldown is read from the cache file, not
    // from a variable, so it also spaces the passes of the several host
    // processes a seat runs — each one sees when the last pass ended.
    // ms#2319 follow-up (review, point 3): the window is [0, 5 min). A stamp in
    // the future — a clock set back, or a seat whose clock runs ahead writing
    // into the shared store — gave a negative age, which read as "inside the
    // cooldown" and deferred every rescan until that date. The lower bound at
    // 0 keeps it out of the window: it never blocks.
    const lastRefreshMs = typeof usageCache.last_refresh_at === 'string' ? Date.parse(usageCache.last_refresh_at) : NaN;
    const refreshAgeMs = Date.now() - lastRefreshMs;
    const withinCooldown = Number.isFinite(lastRefreshMs)
        && refreshAgeMs >= 0
        && refreshAgeMs < TOOL_USAGE_RESCAN_COOLDOWN_MS;

    const mergedPerDay: Record<string, DayBucket> = {};
    const absorbEntry = (fileAgg: FileAggregates): void => {
        mergeFileAggregates({ perDay: mergedPerDay }, fileAgg);
    };

    let cacheHits = 0;
    let cacheMisses = 0;
    let cacheDirty = false;
    let lastCheckpointMs = Date.now();
    const discoveredPaths = new Set<string>();

    for (const file of files) {
        discoveredPaths.add(file.path);

        const cached = usageCache.files[file.path];
        if (cached && cached.mtimeMs === file.mtimeMs && cached.size === file.size) {
            cacheHits++;
            absorbEntry({ perDay: cached.perDay });
            continue;
        }

        cacheMisses++;
        // #5108: out of budget — serve this file's previous aggregates. A
        // half-parsed file is never cached (it would be trusted as complete by
        // every later call); the background pass re-parses it whole. `>=` so a
        // zero budget means "parse nothing" even within the same millisecond.
        if (Date.now() >= deadline) {
            if (cached) absorbEntry({ perDay: cached.perDay });
            continue;
        }

        try {
            const fileAgg = file.source === 'roo'
                ? await parseRooFileAggregates(file.path, deadline)
                : await parseClaudeFileAggregates(file.path, deadline);
            usageCache.files[file.path] = { mtimeMs: file.mtimeMs, size: file.size, source: file.source, perDay: fileAgg.perDay };
            cacheDirty = true;
            absorbEntry(fileAgg);
        } catch (error) {
            if (error instanceof ToolUsageBudgetExceeded) {
                if (cached) absorbEntry({ perDay: cached.perDay });
                // budget cut → transient: nothing cached, the background pass retries
            } else if (error instanceof ToolUsageFileUnparsable) {
                // #5292: cache a NEGATIVE entry. The hole becomes a known hole
                // instead of a permanent one: the scan can reach `complete`, so
                // `state` stops describing a gap that will never close, and the
                // file is not re-read on every call. `mtimeMs`/`size` are the
                // version the failure was measured on — any later write
                // invalidates the entry (the cache-hit check) and the file is
                // parsed again.
                usageCache.files[file.path] = {
                    mtimeMs: file.mtimeMs, size: file.size, source: file.source, perDay: {}, unparsable: true,
                };
                cacheDirty = true;
            } else if (cached) {
                // jsboige-mcp-servers#2093: any other failure (the file moved
                // or became unreadable between discovery and the read) — serve
                // what was last measured for it, as the budget case does. The
                // entry stays outdated, so the file counts in `filesPending`
                // under `stale`, whose contract is full coverage with lagging
                // entries; dropped instead, it counted for zero under a label
                // that promised it.
                absorbEntry({ perDay: cached.perDay });
            }
            // unreadable (I/O), nothing cached → cache miss (fail-open)
        }

        // #5720: no `last_refresh_at` here — a pass that dies between two
        // checkpoints is no cooldown, the next call resumes it at once.
        if (opts.complete && cacheDirty && Date.now() - lastCheckpointMs >= TOOL_USAGE_CHECKPOINT_MS) {
            await saveToolUsageCache(cachePath, usageCache, fs);
            lastCheckpointMs = Date.now();
        }
    }

    // #753 GC: drop cache entries whose files no longer exist (only when discovery was real).
    if (discoveredPaths.size > 0) {
        for (const cachedPath of Object.keys(usageCache.files)) {
            if (!discoveredPaths.has(cachedPath)) {
                delete usageCache.files[cachedPath];
                cacheDirty = true;
            }
        }
    }

    let filesPending = 0;
    let filesMissing = 0;
    // #5292: files whose content is absent by construction (invalid JSON).
    // They are neither pending nor missing: the scan KNOWS them, and their
    // data will not come back on its own. They are counted apart so the
    // answer stays honest about the hole.
    let filesUnreadable = 0;
    for (const file of files) {
        const entry = usageCache.files[file.path];
        if (!entry) { filesPending++; filesMissing++; continue; }
        if (entry.mtimeMs !== file.mtimeMs || entry.size !== file.size) { filesPending++; continue; }
        if (entry.unparsable) filesUnreadable++;
    }

    const complete = filesPending === 0;
    if (complete && (cacheMisses > 0 || !previousLastScanAt)) {
        usageCache.last_scan_at = new Date().toISOString();
        cacheDirty = true;
    }
    // jsboige-mcp-servers#2092: an unbounded pass stamps its own end, complete
    // or not — a pass that ends incomplete is the very case the cooldown is
    // for. Stamped even when nothing else changed, and saved: the stamp is the
    // cooldown.
    if (opts.complete) {
        usageCache.last_refresh_at = new Date().toISOString();
        cacheDirty = true;
    }
    // The refresh owns the cache while it runs; a concurrent FOREGROUND writer
    // would drop the entries it has just parsed (atomic rename, last writer wins).
    // The refresh itself (`complete`) and save_snapshot must write.
    const foregroundBesideRefresh = rescanRunning && !opts.complete;
    if (cacheDirty && !foregroundBesideRefresh) {
        await saveToolUsageCache(cachePath, usageCache, fs);
    }

    const asOf = complete ? (usageCache.last_scan_at ?? null) : previousLastScanAt;
    let state: ToolUsageScanOutcome['state'];
    if (complete) state = 'fresh';
    else if (Object.keys(usageCache.files).length === 0) state = 'computing';
    else if (filesMissing > 0) state = 'partial';
    else state = 'stale';

    let rescan: ToolUsageScanOutcome['rescan'] = 'none';
    if (!complete && !opts.complete) {
        if (rescanRunning) rescan = 'in_progress';
        else if (withinCooldown) rescan = 'deferred';
        else rescan = startToolUsageRefresh();
    }

    return { mergedPerDay, filesScanned, cacheHits, cacheMisses, filesPending, filesMissing, filesUnreadable, state, asOf, rescan };
}

/** #753: reduce merged per-day buckets back into the global tool_usage_stats aggregates. */
function aggregateToolUsage(
    perDay: Record<string, DayBucket>,
    startDate: Date,
    endDate: Date,
): {
    toolCounts: Record<string, number>;
    weeklyBuckets: Record<string, Record<string, number>>;
    rawVariants: Record<string, Record<string, number>>;
    sourceCounts: Record<string, number>;
    downstreamActionCounts: Record<string, number>;
    errorCounts: Record<string, number>;
    retryCounts: Record<string, number>;
    /** #4985: tool → rule → errored calls (sums to errorCounts per tool). */
    errorRuleCounts: Record<string, Record<string, number>>;
    /**
     * #4985: tool → rule → retries that followed an error of that rule, the
     * error being in the window (an untimed error always is).
     */
    retryRuleCounts: Record<string, Record<string, number>>;
    /** #4985: tool → rule → errored calls a retry followed (≤ the rule's errors). */
    errorRuleRetriedCounts: Record<string, Record<string, number>>;
    /** #4985: tool → text → errored calls no rule classified. */
    unclassifiedTexts: Record<string, Record<string, number>>;
    totalCalls: number;
} {
    const toolCounts: Record<string, number> = newCounterMap();
    const weeklyBuckets: Record<string, Record<string, number>> = {};
    const rawVariants: Record<string, Record<string, number>> = newCounterMap();
    const sourceCounts: Record<string, number> = {};
    const downstreamActionCounts: Record<string, number> = newCounterMap();
    const errorCounts: Record<string, number> = newCounterMap();
    const retryCounts: Record<string, number> = newCounterMap();
    const errorRuleCounts: Record<string, Record<string, number>> = newCounterMap();
    const retryRuleCounts: Record<string, Record<string, number>> = newCounterMap();
    const errorRuleRetriedCounts: Record<string, Record<string, number>> = newCounterMap();
    const unclassifiedTexts: Record<string, Record<string, number>> = newCounterMap();
    const startDay = fmtDay(startDate);
    const endDay = fmtDay(endDate);
    let totalCalls = 0;

    for (const [day, bucket] of Object.entries(perDay)) {
        // NO_TS_DAY is never date-filtered (matches the current scan, which skips the
        // date check when a message has no timestamp).
        //
        // Day-key comparison makes the window inclusive of the WHOLE end day. Pre-#753 the
        // filter compared timestamps against a midnight-UTC endDate, excluding any end-day
        // event after 00:00. This is intentional and documented (PR body, tool schema,
        // CHANGELOG): per-day buckets cannot express sub-day bounds.
        if (day !== NO_TS_DAY && (day < startDay || day > endDay)) continue;
        addCounters(toolCounts, bucket.toolCounts);
        addCounters(sourceCounts, bucket.sourceCounts);
        addCounters(downstreamActionCounts, bucket.downstreamActionCounts);
        // #2307: errors and retries ride the same window as calls — a file-level
        // total here is what published 104.5% error rates.
        addCounters(errorCounts, bucket.errorCounts);
        addCounters(retryCounts, bucket.retryCounts);
        addNestedCounters(errorRuleCounts, bucket.errorRuleCounts);
        // #4985: a retry joins its error's class only when that error is in
        // the window too. The scan is window-agnostic, so each retry carries
        // the day of the error it follows; the retries whose error falls
        // outside are left out here and the caller publishes the difference.
        for (const [tool, byRule] of Object.entries(bucket.retryRuleDayCounts)) {
            for (const [rule, byDay] of Object.entries(byRule)) {
                for (const [errorDay, n] of Object.entries(byDay)) {
                    if (errorDay !== NO_TS_DAY && (errorDay < startDay || errorDay > endDay)) continue;
                    const ruleCounts = retryRuleCounts[tool] || (retryRuleCounts[tool] = {});
                    ruleCounts[rule] = (ruleCounts[rule] || 0) + n;
                }
            }
        }
        addNestedCounters(errorRuleRetriedCounts, bucket.errorRuleRetriedCounts);
        addNestedCounters(unclassifiedTexts, bucket.unclassifiedTexts);
        for (const [tool, rawMap] of Object.entries(bucket.rawVariants)) {
            const rt = rawVariants[tool] || (rawVariants[tool] = newCounterMap());
            addCounters(rt, rawMap);
        }
        totalCalls += Object.values(bucket.toolCounts).reduce((s, c) => s + c, 0);
        if (day !== NO_TS_DAY) {
            const weekKey = getISOWeek(`${day}T00:00:00Z`);
            if (!weeklyBuckets[weekKey]) weeklyBuckets[weekKey] = newCounterMap();
            addCounters(weeklyBuckets[weekKey], bucket.toolCounts);
        }
    }
    return {
        toolCounts, weeklyBuckets, rawVariants, sourceCounts, downstreamActionCounts, errorCounts, retryCounts,
        errorRuleCounts, retryRuleCounts, errorRuleRetriedCounts, unclassifiedTexts, totalCalls,
    };
}

/**
 * Arguments du tool roosync_indexing unifié
 */
export interface RooSyncIndexingArgs {
    /** Action d'indexation */
    action: 'index' | 'reset' | 'rebuild' | 'diagnose' | 'archive' | 'status' | 'cleanup' | 'garbage_scan' | 'cleanup_orphans' | 'repair_gaps' | 'repair_workspace' | 'cleanup_failed' | 'tool_usage_stats' | 'save_snapshot' | 'trend_report' | 'index_code_supplement' | 'probe_code_index' | 'index_code_ws' | 'ws_refresh_status';

    /**
     * #4352 (a3) — action=index_code_supplement: the workspace whose supplement
     * collection (`sup-<hash of the normalised origin URL>`) is built. Resolved
     * like codebase_search resolves it when omitted.
     */
    workspace?: string;

    /**
     * #4352 (a3) — action=index_code_supplement: claim a collection currently held
     * by another lane. One writer per collection is enforced in code; this is the
     * only way past the sentinel, and it records who was taken over from.
     */
    takeover?: boolean;

    /** #4352 (a3): cap on files selected per run (0/absent = all). */
    max_files?: number;

    /** #4352 (a3): chunks per embedding/upsert batch. Default 32. */
    batch_size?: number;

    /**
     * #4736 P3 — action=index_code_ws: the ABSOLUTE writer path prefix Zoo's
     * scanner hashed under (on this corpus: `d:\dev\roo-extensions`). Zoo's
     * segmentHash embeds the absolute path, so point-id parity is only possible
     * under the exact historical prefix. REQUIRED for index_code_ws; a wrong
     * prefix is refused by evidence (stored hashes fail to recompute).
     */
    hash_path_prefix?: string;

    /**
     * #5197 — action=index_code_ws: when nothing resolves, create only the
     * workspace's missing primary ws- collection. Default false. Dry run still
     * defaults to true; existing corpora and foreign writers are refusals.
     */
    bootstrap?: boolean;

    /** ID de la tâche à indexer (requis pour action=index) */
    task_id?: string;

    /**
     * #4352 g3 — action=index: mettre la tâche en file d'indexation et rendre
     * la main immédiatement au lieu d'indexer en ligne (une session de 5,5 Mo
     * mesurée meurt au timeout outil de 300 s). La progression se lit via
     * action=status (queue_size, queued_task_ids); un échec atterrit dans le
     * rapport dead-letter.
     *
     * Défaut: **true** (règle user 27/10 : le correctif est le défaut, le flag
     * n'est qu'un kill-switch). `queued: false` restaure le chemin en ligne.
     * Sur un processus suiveur, la requête est persistée et consommée par le
     * tick du leader (mode "delegated-to-leader").
     */
    queued?: boolean;

    /**
     * #4352 g8 — action=index + repair:"headless": armer le bypass une-fois des
     * sauts success/TTL/inchangé pour une tâche nommée par le scan g7 (têtes
     * manquantes). Sans lui, la remise en file d'une tâche `success` est un
     * NO-OP mesuré (les 2 tâches `was_failed:false` de l'échantillon 28/10
     * n'ont pas bougé d'un point). Le marqueur est consommé à la complétion,
     * succès OU échec.
     */
    repair?: 'headless';

    /** Confirmation pour reset (requis pour action=reset) */
    confirm?: boolean;

    /** #873: force=true wipe même une collection PEUPLÉE (> RESET_SAFETY_FLOOR) ou un count indéterminé (pour action=reset). Défaut: false */
    force?: boolean;

    /** Filtre par workspace (pour action=rebuild) */
    workspace_filter?: string;

    /** Nombre max de tâches (pour action=rebuild) */
    max_tasks?: number;

    /** Mode simulation (pour action=rebuild) */
    dry_run?: boolean;

    /** Filtre par machine (pour action=archive sans task_id) */
    machine_id?: string;

    /** Archiver les sessions Claude Code (pour action=archive) */
    claude_code_sessions?: boolean;

    /** Nombre max de sessions Claude Code à archiver (pour action=archive avec claude_code_sessions=true) */
    max_sessions?: number;

    /** #604: Source de la conversation (pour action=index, détermine l'extracteur de chunks) */
    source?: 'roo' | 'claude-code';

    /** #1658: Âge maximum en jours pour la rétention (pour action=cleanup). Défaut: 90 */
    max_age_days?: number;

    /** #1658: Filtre optionnel par workspace_name (pour action=cleanup) */
    workspace_name_filter?: string;

    /** #1244: Activer le diagnostic approfondi (scroll sample, distribution source/workspace) — pour action=diagnose */
    deep?: boolean;

    /** #1244: Taille de l'échantillon scroll (pour action=diagnose avec deep=true). Défaut 1000, max 5000 */
    sample_size?: number;

    /** #1244: Nombre de top workspaces à reporter (pour action=diagnose avec deep=true). Défaut 20, max 100 */
    top_n_workspaces?: number;

    /** #1786: Catégorie de garbage à scanner (pour action=garbage_scan) */
    garbage_category?: 'death_spiral' | 'duplicate' | 'low_value' | 'all';

    /** #1786: Nombre minimum de messages pour être scanné (pour action=garbage_scan). Défaut: 10 */
    min_messages?: number;

    /** #1786: Nombre max de résultats (pour action=garbage_scan). Défaut: 100 */
    max_results?: number;

    /** #1786: Supprimer les skeletons (pour action=garbage_scan avec dry_run=false). Défaut: false — opt-in explicite (#3984) */
    remove_skeletons?: boolean;

    /** #1786: Supprimer les vecteurs Qdrant (pour action=garbage_scan avec dry_run=false). Défaut: false — opt-in explicite (#3984) */
    remove_vectors?: boolean;

    /** #1821: Confirmation pour suppression orphelins (requis pour action=cleanup_orphans avec dry_run=false). Défaut: false */
    confirm_orphan_cleanup?: boolean;

    /** #2246: Max tasks to repair per call (pour action=repair_gaps). Défaut: 50 */
    max_repair_tasks?: number;

    /** #3344: Max points to scan per repair_workspace call. Défaut: 20000 */
    max_scan_points?: number;

    /** #3344: Max points to repair per repair_workspace call. Défaut: 5000 */
    max_repair_points?: number;

    /**
     * #2766 S2+ P1 follow-up — `cleanup_failed` action: filter by error class.
     * Use 'all' to clean every perm-failed + stuck-retry task; otherwise narrow
     * to one of the 16 IndexingErrorClass values (e.g. 'claude_session_not_found'
     * for the typical orphaned-JSONL case). Resetting `auth_failed` without
     * fixing the underlying key rotates the task back into the queue only to
     * re-fail — see the doc comment on the case below.
     */
    error_class?: 'all' | 'claude_session_not_found' | 'file_not_found' | 'access_denied' | 'permission_denied' | 'invalid_format' | 'corrupted_data' | 'quota_exceeded' | 'auth_failed' | 'network_timeout' | 'service_503' | 'rate_limit' | 'connection_reset' | 'dns_failure' | 'embedding_timeout' | 'embedding_incomplete' | 'qdrant_upsert_failed' | 'zero_points_written' | 'unknown';

    /** #2766 S2+ P1 follow-up — `cleanup_failed` action: cap on skeletons to reset per call (defensive against huge backlogs). Défaut: 100 */
    max_cleanup_tasks?: number;

    /** #3984: Confirmation requise pour cleanup_failed error_class=auth_failed avec dry_run=false — atteste que la clé API a été corrigée/rotatée (garde anti-self-helix #1767). Défaut: false */
    confirm_auth_failed_reset?: boolean;

    /** #2336 D1: Start date for tool_usage_stats (ISO 8601 or YYYY-MM-DD). Default: 4 weeks ago */
    start_date?: string;

    /** #2336 D1: End date for tool_usage_stats (ISO 8601 or YYYY-MM-DD). Default: now */
    end_date?: string;

    /** #2336 D3/D5: For trend_report — aggregate all machines' snapshots into a
     * fleet-wide view (per-machine cycle-over-cycle + merged fleet trend) instead
     * of comparing the two most recent snapshots of a single machine. */
    fleet?: boolean;

    /** #4985: For tool_usage_stats — list the text of every error no
     * classification rule caught. Default: false (a tool result text is session
     * content; the weekly snapshot this tool feeds is written to shared storage). */
    error_texts?: boolean;

    /** #4985: For tool_usage_stats — narrow to this tool (bare or
     * `mcp__<server>__` name): adds its errors by rule, and with error_texts
     * its unclassified texts. The corpus-wide text list is capped, so a small
     * tool's leftovers are otherwise drowned out. */
    tool_name?: string;

    /**
     * #5108: internal, not part of the MCP schema. `save_snapshot` sets it so its
     * recursive tool_usage_stats call runs the scan UNBOUNDED — a weekly snapshot
     * must be a real measurement, never a re-save of the cached answer an
     * interactive budget allowed.
     */
    requireCompleteScan?: boolean;
}

/**
 * Définition du tool MCP roosync_indexing
 */
export const roosyncIndexingTool: Tool = {
    name: 'roosync_indexing',
    description: 'Manage semantic index, cache, and archiving (index, reset, rebuild, diagnose, archive, status, cleanup, garbage_scan, cleanup_orphans, repair_gaps)',
    inputSchema: {
        type: 'object',
        properties: {
            action: {
                type: 'string',
                enum: ['index', 'reset', 'rebuild', 'diagnose', 'archive', 'status', 'cleanup', 'garbage_scan', 'cleanup_orphans', 'repair_gaps', 'repair_workspace', 'cleanup_failed', 'tool_usage_stats', 'save_snapshot', 'trend_report', 'index_code_supplement', 'probe_code_index', 'index_code_ws', 'ws_refresh_status'],
                description: 'Action: index (Qdrant), reset (collection), rebuild (SQLite index), diagnose (health check), archive (GDrive), status (metrics), cleanup (old vectors), garbage_scan (detect junk), cleanup_orphans (remove orphaned vectors), repair_gaps (detect and fix missing/stale index entries), repair_workspace (backfill workspace_name on existing points #3344), cleanup_failed (operator dead-letter by error class), tool_usage_stats (fleet-wide tool usage aggregation), save_snapshot (persist weekly stats to shared storage), trend_report (compare snapshots with ↑/↓ arrows), index_code_supplement (#4352: build the sup- collection for files Zoo never indexes — .ps1, .sh, .yml, .mjs/.cjs and hidden dirs; dry_run defaults to TRUE here), probe_code_index (#4736: read-only probe of the ws-* collections a workspace resolves to — naming ladder, content-match fallback, vector size/distance; never writes), index_code_ws (#4736 P3: guarded INCREMENTAL writer for the SERVED ws- collection — Zoo-parity markdown point ids, per-file hash cache verified against actual content points (#4938: a hit whose blocks are gone is replanned), write-then-collect old generation by id; NEVER bootstraps a collection, NEVER recreates config; one writer per collection; dry_run defaults to TRUE here; hash_path_prefix is REQUIRED — the absolute prefix Zoo hashed under, e.g. d:\\dev\\roo-extensions), ws_refresh_status (#4736 P4: read-only observability of the post-commit refresh loop — whether the loop runs on THIS host, the env-resolved config, the indexed HEAD, the last run and the ANNOUNCED delay; read-only, never writes)'
            },
            task_id: {
                type: 'string',
                description: 'Task ID to index (required for action=index)'
            },
            queued: {
                type: 'boolean',
                description: 'For action=index (#4352 g3): enqueue the task on the background indexing queue and return immediately instead of indexing inline (large sessions die at the 300s tool timeout). Resets the task indexing state and dead-letter entry first so the worker re-indexes it. On a non-leader process the request is persisted and consumed by the leader\'s tick (mode: delegated-to-leader). Progress via action=status (queue_size, queued_task_ids); failures land in the dead-letter report. Default: true — this IS the fix, the flag is only a kill-switch: pass false to restore the legacy inline path.',
                default: true
            },
            repair: {
                type: 'string',
                enum: ['headless'],
                description: 'For action=index (#4352 g8): arm the one-shot headless-repair bypass for a task the g7 scan named (missing head pages, min(chunk_index)>1). A plain requeue is a NO-OP on a success task — shouldIndex skips it on TTL/unchanged-content — so the consumer arms repair:\'headless\' instead of resetting: the task keeps its success state, the skips are bypassed exactly once, and the marker is deleted on completion (success OR failure). Only for scan-named tasks; never a global force.'
            },
            confirm: {
                type: 'boolean',
                description: 'Required confirmation for action=reset',
                default: false
            },
            force: {
                type: 'boolean',
                description: 'For action=reset. Force: wipe even a populated collection above the safety floor, or when the point count cannot be determined (transient Qdrant error). Default: false.',
                default: false
            },
            workspace_filter: {
                type: 'string',
                description: 'Workspace filter (for rebuild)'
            },
            workspace: {
                type: 'string',
                description: 'For index_code_supplement (#4352), probe_code_index (#4736) and index_code_ws (#4736 P3): workspace whose code collections are resolved. Resolved like codebase_search when omitted.'
            },
            hash_path_prefix: {
                type: 'string',
                description: 'For index_code_ws (#4736 P3), REQUIRED: the ABSOLUTE writer path prefix Zoo Code hashed under (on this corpus: d:\\dev\\roo-extensions). Zoo\'s segmentHash embeds the absolute path, so point-id parity is only possible under the exact historical prefix. Forward slashes are normalized to backslashes; a wrong prefix is refused by evidence (stored segmentHashes fail to recompute under it).'
            },
            takeover: {
                type: 'boolean',
                description: 'For index_code_supplement (#4352) and index_code_ws (#4736 P3). One writer per collection is enforced in code by a sentinel record: set this ONLY to take ownership from another lane (the previous writer is recorded). A takeover does NOT cross an embedding-model change. Default: false.',
                default: false
            },
            max_files: {
                type: 'number',
                description: 'For index_code_supplement (#4352): cap on files selected per run (0 = all). Default: 0.',
                default: 0
            },
            batch_size: {
                type: 'number',
                description: 'For index_code_supplement (#4352): chunks per embedding/upsert batch. Default: 32.',
                default: 32
            },
            max_tasks: {
                type: 'number',
                description: 'Max tasks to process (for rebuild, 0 = all)',
                default: 0
            },
            dry_run: {
                type: 'boolean',
                description: 'Simulation mode (for rebuild, garbage_scan, cleanup_orphans, repair_workspace). INVERTED default for index_code_supplement (#4352) and index_code_ws (#4736 P3): omitting it means dry_run=TRUE — those actions write to Qdrant only when dry_run is explicitly false.',
                default: false
            },
            machine_id: {
                type: 'string',
                description: 'Machine filter (for archive, list archives for this machine)'
            },
            claude_code_sessions: {
                type: 'boolean',
                description: 'For action=archive. Archive Claude Code JSONL sessions to GDrive as cloud copies (#1747, RX46: sanctuary = access). Sessions that grew since their last archive are re-archived.',
                default: false
            },
            max_sessions: {
                type: 'number',
                description: 'For action=archive with claude_code_sessions=true. Max sessions to process (0 = all).',
                default: 0
            },
            source: {
                type: 'string',
                enum: ['roo', 'claude-code'],
                description: 'Conversation source for action=index. "roo" (default) or "claude-code".'
            },
            max_age_days: {
                type: 'number',
                description: 'For cleanup. Max age in days of vectors to keep (default: 90, minimum: 1).',
                default: 90,
                minimum: 1
            },
            workspace_name_filter: {
                type: 'string',
                description: 'For cleanup. Optional workspace_name filter.'
            },
            deep: {
                type: 'boolean',
                description: 'For diagnose. Enable deep diagnostic (scroll sample, source/workspace distribution, field coverage).',
                default: false
            },
            sample_size: {
                type: 'number',
                description: 'For diagnose with deep=true. Qdrant scroll sample size. Default 1000, max 5000.',
                default: 1000
            },
            top_n_workspaces: {
                type: 'number',
                description: 'For diagnose with deep=true. Top workspace_name count to report. Default 20, max 100.',
                default: 20
            },
            garbage_category: {
                type: 'string',
                enum: ['death_spiral', 'duplicate', 'low_value', 'all'],
                description: 'For garbage_scan. Category: death_spiral, duplicate, low_value, all. Default: all'
            },
            min_messages: {
                type: 'number',
                description: 'For garbage_scan. Min messages for a task to be scanned. Default: 10.',
                default: 10
            },
            max_results: {
                type: 'number',
                description: 'For garbage_scan. Max results returned. Default: 100.',
                default: 100
            },
            remove_skeletons: {
                type: 'boolean',
                description: 'For garbage_scan with dry_run=false. Delete garbage skeleton files. Default: false — opt in explicitly (#3984).',
                default: false
            },
            remove_vectors: {
                type: 'boolean',
                description: 'For garbage_scan with dry_run=false. Delete garbage Qdrant vectors. Default: false — opt in explicitly (#3984).',
                default: false
            },
            confirm_orphan_cleanup: {
                type: 'boolean',
                description: 'For cleanup_orphans with dry_run=false. Required confirmation. Default: false.',
                default: false
            },
            confirm_auth_failed_reset: {
                type: 'boolean',
                description: 'For cleanup_failed with error_class=auth_failed and dry_run=false. Required confirmation that the API key was fixed/rotated (anti-self-helix #1767, enforced #3984). Default: false.',
                default: false
            },
            max_repair_tasks: {
                type: 'number',
                description: 'For repair_gaps. Max tasks to scan per call. Default: 50.',
                default: 50
            },
            max_scan_points: {
                type: 'number',
                description: 'For repair_workspace. Max points to scan per call. Default: 20000.',
                default: 20000
            },
            max_repair_points: {
                type: 'number',
                description: 'For repair_workspace. Max points to repair per call. Default: 5000.',
                default: 5000
            },
            start_date: {
                type: 'string',
                description: 'For tool_usage_stats. Start date (ISO 8601 or YYYY-MM-DD). Default: 4 weeks ago.'
            },
            end_date: {
                type: 'string',
                description: 'For tool_usage_stats. End date (ISO 8601 or YYYY-MM-DD). Default: now.'
            },
            fleet: {
                type: 'boolean',
                description: 'For trend_report. Fleet-wide aggregate: per-machine cycle-over-cycle table PLUS a merged fleet view (only machines with ≥2 snapshots contribute to deltas). Default: false (single-machine comparison).',
                default: false
            },
            error_texts: {
                type: 'boolean',
                description: 'For tool_usage_stats. List the text of every error no classification rule caught (credential shapes masked). Default: false — a tool result text is session content, and the weekly snapshot this tool feeds goes to shared storage.',
                default: false
            },
            tool_name: {
                type: 'string',
                description: 'For tool_usage_stats. Narrow to this one tool (bare name or mcp__<server>__<tool>): adds tool_error_rules — its window\'s errors by classification rule — and, with error_texts=true, its unclassified texts and their total. The text listing is capped at 50 rows across all tools, so a small tool\'s leftovers are otherwise drowned out.'
            }
        },
        required: ['action']
    }
};

/**
 * Handler unifié pour roosync_indexing
 * Dispatche vers le handler approprié selon l'action
 */
export interface IndexingState {
    qdrantIndexQueue: Set<string>;
    qdrantIndexInterval: NodeJS.Timeout | null;
    isQdrantIndexingEnabled: boolean;
    indexingMetrics: {
        totalTasks: number;
        skippedTasks: number;
        indexedTasks: number;
        failedTasks: number;
        retryTasks: number;
        bandwidthSaved: number;
        lastIndexedAt?: string;
    };
    // #2766 S2+: dead-letter queue lives on ServerState (in background-services)
    // and is passed through to this tool's IndexingState so the status output can
    // expose size + by-class breakdown. Optional for backward compatibility with
    // any callers that build IndexingState manually.
    deadLetterQueue?: Set<string>;
    deadLetterDetails?: Map<string, {
        taskId: string;
        error: string;
        errorClass: string;
        retryCount: number;
        lastAttempt: string;
        movedAt: string;
    }>;
    // #3279: same pass-through as the dead-letter fields above, for the #3014
    // leader-observability output. #3014 added is_leader / leader_pid /
    // leader_lock_age_ms to the status payload but reached these two values by
    // casting the parameter (`(state as { machineId?: string }).machineId`)
    // instead of declaring them here — so the call site in registry.ts was never
    // told to forward them, and could not have: adding `machineId` to that
    // literal was a TS2353 excess-property error for as long as this interface
    // omitted it. Net effect in production, on every machine: `is_leader` was
    // `undefined === true` (constant false, leader included), leader_pid and
    // leader_lock_age_ms constant null, and the follower hint never fired.
    // Optional for the same reason as the dead-letter pair — callers that build
    // this object by hand (tests, out-of-host status reads) may omit them, and
    // the reads below degrade to "unknown" rather than lying.
    machineId?: string;
    isIndexLeader?: boolean;
    // #4352 W4: optional marker stamped by noteIndexEnqueue before every
    // enqueue (leader-published queue observability). Optional for the same
    // reason as the fields above — hand-built IndexingState may omit it.
    qdrantIndexOldestEnqueuedAt?: number | null;
}

export async function handleRooSyncIndexing(
    args: RooSyncIndexingArgs,
    conversationCache: Map<string, StoredConversation>,
    ensureCacheFreshCallback: () => Promise<boolean>,
    saveSkeletonCallback: (skeleton: StoredConversation) => Promise<void>,
    qdrantIndexQueue: Set<string>,
    setQdrantIndexingEnabled: (enabled: boolean) => void,
    rebuildHandler: (args: any) => Promise<CallToolResult>,
    indexingState?: IndexingState
): Promise<CallToolResult> {
    // Validation de l'action
    if (!args.action) {
        return {
            isError: true,
            content: [{ type: 'text', text: 'Le paramètre "action" est requis. Valeurs possibles: index, reset, rebuild, diagnose, archive, status, cleanup, probe_code_index' }]
        };
    }

    if (!['index', 'reset', 'rebuild', 'diagnose', 'archive', 'status', 'cleanup', 'garbage_scan', 'cleanup_orphans', 'repair_gaps', 'repair_workspace', 'cleanup_failed', 'tool_usage_stats', 'save_snapshot', 'trend_report', 'index_code_supplement', 'probe_code_index', 'index_code_ws', 'ws_refresh_status'].includes(args.action)) {
        return {
            isError: true,
            content: [{ type: 'text', text: `Action "${args.action}" invalide. Valeurs possibles: index, reset, rebuild, diagnose, archive, status, cleanup, garbage_scan, cleanup_orphans, repair_gaps, repair_workspace, cleanup_failed, tool_usage_stats, save_snapshot, trend_report, index_code_supplement, probe_code_index, index_code_ws, ws_refresh_status` }]
        };
    }

    switch (args.action) {
        case 'index': {
            if (!args.task_id) {
                return {
                    isError: true,
                    content: [{ type: 'text', text: 'Le paramètre "task_id" est requis pour action=index' }]
                };
            }
            // #4352 g3 — queued mode (DEFAULT): index a LARGE session without
            // dying at the 300 s tool timeout. Same machinery a collection reset
            // uses (reset-collection.tool.ts): reset the skeleton's indexing
            // state, drop any dead-letter entry, enqueue on the background queue
            // and let the interval worker drain it. Returns at once; progress is
            // readable through action=status. Kill-switch: queued=false restores
            // the legacy inline path.
            //
            // FOLLOWER path (g3 review, ai-01 27/10): the queue and dead-letter
            // are per-process in-memory Sets and ONLY the leader drains. A
            // follower enqueueing locally lies to the caller — its delete() empties
            // a Set the leader never reads, the leader's pin survives, and the
            // task is never indexed. So a follower PERSISTS the request
            // (requestQueuedIndex, machine-local file next to the leader lock) and
            // the leader's tick consumes it: it lifts ITS pin and enqueues on the
            // queue it actually drains. The skeleton reset above is shared state
            // (cache + disk), correct from any process.
            if (args.queued !== false) {
                if (!indexingState) {
                    return {
                        isError: true,
                        content: [{ type: 'text', text: 'queued (défaut) exige le state du processus hôte (indexingState) — indisponible dans ce contexte. Utilisez l\'indexation en ligne (queued=false).' }]
                    };
                }
                const refreshed = await ensureCacheFreshCallback();
                const skeleton = conversationCache.get(args.task_id);
                if (!skeleton) {
                    return {
                        isError: true,
                        content: [{ type: 'text', text: `Tâche ${args.task_id} absente du cache ${refreshed ? 'après rafraîchissement' : '(rafraîchissement impossible)'} — vérifiez task_id.` }]
                    };
                }
                const wasFailed = skeleton.metadata?.indexingState?.indexStatus === 'failed';
                const { IndexingDecisionService } = await import('../../services/indexing-decision.js');
                // Instance fraîche légitime : le service est stateless côté
                // décisions (constructor = lectures env figées) et
                // resetIndexingState écrit dans le skeleton, état partagé.
                const decisionService = new IndexingDecisionService();
                // #4352 g8: a headless repair ARMS the one-shot bypass instead of
                // resetting — the task keeps its success state (the ms#1546
                // review guard deliberately withholds resets from healthy tasks),
                // and the marker rides the request line so the LEADER's consume
                // arms its own cache too (same hole g6 fixed for failed tasks).
                if (args.repair === 'headless') {
                    decisionService.armHeadlessRepair(skeleton);
                } else {
                    decisionService.resetIndexingState(skeleton);
                }
                await saveSkeletonCallback(skeleton);
                const hints: string[] = [];
                // Suiveur : seule une requête persistée atteindra le leader.
                const isFollower = indexingState.isIndexLeader === false;
                let mode: 'in-process' | 'delegated-to-leader' = 'in-process';
                let deadLetterRemoved: boolean | null = null;
                let leaderPid: number | null = null;
                if (isFollower) {
                    const { requestQueuedIndex, readLeaderLockInfo } = await import('../../services/background-services.js');
                    const machineId = indexingState.machineId ?? 'local';
                    // 2-arg shape preserved for the unmarked case: the line
                    // contract is what existing callers and tests pin.
                    if (args.repair === 'headless') {
                        await requestQueuedIndex(args.task_id, machineId, 'headless');
                    } else {
                        await requestQueuedIndex(args.task_id, machineId);
                    }
                    mode = 'delegated-to-leader';
                    const lock = await readLeaderLockInfo(machineId);
                    leaderPid = lock?.leaderPid ?? null;
                    if (leaderPid !== null) {
                        hints.push(`Requête persistée pour le leader d'indexation (PID ${leaderPid}) — consommée à son prochain tick (≤ 5 min).`);
                    } else {
                        hints.push('Requête persistée ; aucun leader lisible pour l\'instant — elle sera consommée dès qu\'un processus prend le leadership.');
                    }
                } else {
                    // Un dead-letter épinglé ferait re-skiper la tâche au prochain
                    // cycle du worker (background-services #2766 S2+) — lever l'épingle,
                    // et rapporter le retour RÉEL de delete() (review ai-01 : pas de
                    // true codé en dur).
                    deadLetterRemoved = indexingState.deadLetterQueue?.delete(args.task_id) ?? false;
                    indexingState.deadLetterDetails?.delete(args.task_id);
                    // #4352 W4 (review ms#1690 W2): operator-triggered enqueues
                    // stamp the oldest-enqueued marker too.
                    noteIndexEnqueue(indexingState);
                    qdrantIndexQueue.add(args.task_id);
                    // Réactiver le service s'il était désactivé — clamp à l'env,
                    // même garde que reset-collection (#985 review finding 2).
                    if (process.env.ROO_INDEXING_ENABLED !== 'false') {
                        setQdrantIndexingEnabled(true);
                    }
                    // Le worker de fond vit sur le ServerState réel et démarre au
                    // boot (background-services initializeQdrantIndexingService) ;
                    // la file passée ici EST sa file (même référence Set) — il la
                    // draine. On ne le (re)démarre JAMAIS depuis le tool :
                    // indexingState est un littéral par-appel (registry.ts), un
                    // interval posé dessus serait orphelin et fuirait à chaque appel.
                    if (!indexingState.qdrantIndexInterval) {
                        hints.push('Aucun worker d\'indexation détecté sur ce processus (initialisation boot incomplète) — la file ne drainera pas d\'elle-même.');
                    }
                }
                if (process.env.ROO_INDEXING_ENABLED === 'false') {
                    hints.push('Kill-switch ROO_INDEXING_ENABLED=false — la file ne drainera pas tant qu\'il est posé.');
                }
                return {
                    content: [{
                        type: 'text',
                        text: JSON.stringify({
                            queued: true,
                            mode,
                            task_id: args.task_id,
                            // g8: with repair:"headless" nothing is reset — the
                            // one-shot bypass is ARMED and the success state kept.
                            reset_indexing_state: args.repair !== 'headless',
                            repair: args.repair ?? null,
                            repair_armed: args.repair === 'headless',
                            was_failed: wasFailed,
                            // null = délégué : c'est la dead-letter du LEADER qui est
                            // levée à la consommation, non observable d'ici.
                            dead_letter_entry_removed: deadLetterRemoved,
                            leader_pid: leaderPid,
                            queue_size: qdrantIndexQueue.size,
                            queue_size_scope: 'this-process',
                            worker_running: Boolean(indexingState.qdrantIndexInterval),
                            hints,
                            next: 'roosync_indexing(action:"status") — queue_size, queued_task_ids, metrics.failed; échec visible dans le dead-letter.'
                        }, null, 2)
                    }]
                };
            }
            return await indexTaskSemanticTool.handler(
                { task_id: args.task_id, source: args.source },
                conversationCache,
                ensureCacheFreshCallback
            );
        }

        case 'reset': {
            return await resetQdrantCollectionTool.handler(
                { confirm: args.confirm, force: args.force },
                conversationCache,
                saveSkeletonCallback,
                qdrantIndexQueue,
                setQdrantIndexingEnabled,
                indexingState // #4352 W4: lets the reindex enqueues stamp the marker
            );
        }

        case 'rebuild': {
            return await rebuildHandler({
                workspace_filter: args.workspace_filter,
                max_tasks: args.max_tasks,
                dry_run: args.dry_run
            });
        }

        /**
         * #4352 (a3) — the supplement index: the second collection (`sup-<hash of the
         * normalised origin URL>`) for the text files Zoo never indexes (.ps1, .sh,
         * .yml, .mjs/.cjs, and everything under a hidden directory).
         *
         * Three guard rails live here rather than in the service:
         *  - DRY RUN IS THE DEFAULT. `dry_run` is omitted far more often than it is
         *    set, and this action writes vectors: the only way to write is an explicit
         *    `dry_run: false`. (Every other action keeps its own convention.)
         *  - The template collection is resolved through the SAME variant list
         *    `codebase_search` probes and the LARGEST one wins — the new collection
         *    must mirror the vectors of the collection searches actually serve.
         *  - The writer identity is the lane (`machine:workspace`), the same key the
         *    issue-claim registry uses, so the sentinel names a lane a human can find.
         */
        case 'index_code_supplement': {
            const { resolveWorkspace } = await import('../../utils/workspace-resolver.js');
            const { getQdrantClient } = await import('../../services/qdrant.js');
            const { embedCodebaseTexts, getCodebaseEmbeddingModel, getCodebaseEmbeddingEndpoint } = await import('../../services/code-index/embedding-client.js');
            const {
                runSupplementIndex,
                pickLargestCollection,
            } = await import('../../services/code-index/supplement-index.js');
            const { getWorkspaceCollectionVariants } = await import('../search/search-codebase.tool.js');

            try {
                const { workspace: workspaceRoot, source } = await resolveWorkspace(args.workspace);
                const client: any = getQdrantClient();
                const templateCollection = await pickLargestCollection(
                    client,
                    getWorkspaceCollectionVariants(workspaceRoot),
                );
                // Review ms#1782, B1: the writer identity comes from ONE shared
                // helper (state machineId first, everything lowercased) — the
                // refresh loop derives it the exact same way, so the sentinel
                // never sees two spellings of the same seat.
                const writer = resolveWsWriterIdentity(workspaceRoot, indexingState?.machineId);
                const report = await runSupplementIndex({
                    client,
                    workspaceRoot,
                    writer,
                    // INVERTED default — see the block comment above.
                    dryRun: args.dry_run !== false,
                    takeover: args.takeover === true,
                    templateCollection,
                    // Recorded in the sentinel; a later run under a different model
                    // refuses instead of mixing two embedding spaces (ms#1514 fix 2).
                    embeddingModelId: getCodebaseEmbeddingModel(),
                    // Same fingerprint for the ENDPOINT (review ms#1514, Hermes pt 2):
                    // same model name on another EMBEDDING_API_BASE_URL = another space.
                    embeddingEndpoint: getCodebaseEmbeddingEndpoint(),
                    embed: embedCodebaseTexts,
                    batchSize: args.batch_size,
                    maxFiles: args.max_files,
                });
                return {
                    // Review ms#1545 CHANGES: a run where every batch failed used to
                    // come back isError:false with zero points — the caller read a
                    // total failure as a healthy run. 'failed' (and only it) is an
                    // error; 'partial' still returns data that landed.
                    isError: report.status === 'failed',
                    content: [{
                        type: 'text',
                        text: JSON.stringify({
                            workspace: workspaceRoot,
                            workspace_source: source,
                            template_collection: templateCollection,
                            ...report,
                            ...(report.dry_run
                                ? { hint: 'DRY RUN — nothing was written. Pass dry_run: false to write (one writer per collection is enforced; use takeover: true only to take ownership from another lane).' }
                                : {}),
                        }, null, 2)
                    }]
                };
            } catch (error) {
                return {
                    isError: true,
                    content: [{
                        type: 'text',
                        text: JSON.stringify({
                            status: 'supplement_index_failed',
                            message: error instanceof Error ? error.message : String(error),
                            hint: 'index_code_supplement needs: a workspace with an origin remote (the collection is keyed on it), a served ws- collection to mirror the vector size from, and no foreign writer on the sup- collection.',
                        }, null, 2)
                    }]
                };
            }
        }

        /**
         * #4736 P1 — probe_code_index: the READ-ONLY ws-* contract probe.
         *
         * RSM takes over the ws-* code indexing Zoo Code left behind (user decision,
         * 14/11/2026). Before any writer exists, this action pins the shared contract:
         * the naming/resolution functions live in services/code-index/collection-naming.ts
         * (imported by codebase_search — one function set for reader and future writer),
         * and this probe replays that resolution end-to-end WITHOUT WRITING. It returns,
         * per path-spelling variant: existence, points_count and the VECTOR CONFIG
         * (size, distance) the future writer must mirror and never recreate (risk 2),
         * plus the collection the reader serves today (hash ladder or content-match,
         * risk 1) and the sup-* supplement name for the same workspace.
         */
        case 'probe_code_index': {
            const { resolveWorkspace } = await import('../../utils/workspace-resolver.js');
            const { getQdrantClient } = await import('../../services/qdrant.js');
            const { probeWorkspaceCollections } = await import('../../services/code-index/collection-naming.js');
            const { supplementCollectionName } = await import('../../services/code-index/supplement-index.js');
            const { readOriginUrl } = await import('../../services/code-index/git-visible.js');

            try {
                const { workspace: workspaceRoot, source } = await resolveWorkspace(args.workspace);
                const client: any = getQdrantClient();
                const probe = await probeWorkspaceCollections(client, workspaceRoot);
                // Honest instrument: every variant failing on the transport means
                // Qdrant was never reached — "resolved: null" would then read as
                // "no collection exists", which was not measured.
                if (probe.variants.length > 0 && probe.variants.every(v => v.error)) {
                    return {
                        isError: true,
                        content: [{
                            type: 'text',
                            text: JSON.stringify({
                                status: 'probe_code_index_unreachable',
                                workspace: workspaceRoot,
                                first_error: probe.variants[0].error,
                                hint: 'Qdrant did not answer a single getCollection — this is a transport failure, not an absent collection. The probe wrote nothing.',
                            }, null, 2)
                        }]
                    };
                }
                let supplementCollection: string | null = null;
                try {
                    const remote = await readOriginUrl(workspaceRoot);
                    supplementCollection = supplementCollectionName(remote);
                } catch {
                    // not a git workspace — no supplement, reported as null
                }
                return {
                    isError: false,
                    content: [{
                        type: 'text',
                        text: JSON.stringify({
                            action: 'probe_code_index',
                            workspace: workspaceRoot,
                            workspace_source: source,
                            writes: probe.writes,
                            contract: {
                                collection_prefix: 'ws-',
                                formula: 'ws- + sha256(fsPath)[0:16] — shared functions in services/code-index/collection-naming.ts, imported by the reader (codebase_search) and the future writer',
                            },
                            primary_hash: probe.primary,
                            resolved: probe.resolved,
                            resolved_by: probe.resolved_by,
                            resolved_vectors: probe.resolved_vectors,
                            hash_resolution: probe.hash_resolution,
                            content_match: probe.content_match,
                            // #5825: the git ancestors tried, and the one whose collection served.
                            git_ancestry: probe.git_ancestry,
                            collection_variants: probe.variants,
                            supplement_collection: supplementCollection,
                            next: probe.resolved_by === 'git-ancestor'
                                ? `resolved is reached only through a git ancestor (${probe.git_ancestry?.match?.root}) — what codebase_search serves for this path, but NEVER a write target for it: index_code_ws with bootstrap:true creates this path's own collection (primary_hash), and the reader then serves it by hash.`
                                : '#4736 P2/P3 — the writer targets `resolved` and mirrors `resolved_vectors` exactly; with no resolution, explicit index_code_ws bootstrap:true creates only `primary_hash` (#5197).',
                        }, null, 2)
                    }]
                };
            } catch (error) {
                return {
                    isError: true,
                    content: [{
                        type: 'text',
                        text: JSON.stringify({
                            status: 'probe_code_index_failed',
                            message: error instanceof Error ? error.message : String(error),
                            hint: 'probe_code_index needs a workspace (explicit or resolvable) and a reachable Qdrant. It never writes.',
                        }, null, 2)
                    }]
                };
            }
        }

        /**
         * #4736 P3 — index_code_ws: the guarded incremental writer for the
         * SERVED ws- collection (the one probe_code_index resolves). Zoo-parity
         * markdown point ids (zoo-parity.ts), per-file hash cache verified
         * against real content (a hit at the current hash with no content point
         * is replanned, #4938), write-then-collect by id, mono-writer sentinel.
         * Refuses to bootstrap a collection that does not resolve (risk 2) and
         * to write under a hash-path prefix the stored points contradict (id
         * parity). dry_run is INVERTED like index_code_supplement: omit = TRUE.
         */
        case 'index_code_ws': {
            const { resolveWorkspace } = await import('../../utils/workspace-resolver.js');
            const { getQdrantClient } = await import('../../services/qdrant.js');
            const { embedCodebaseTexts, getCodebaseEmbeddingModel, getCodebaseEmbeddingEndpoint } = await import('../../services/code-index/embedding-client.js');
            const { runWsIndexWriter } = await import('../../services/code-index/ws-index-writer.js');

            // The prefix is the id-parity parameter — refusing without it is
            // cheaper than minting a whole corpus of twin points.
            if (!args.hash_path_prefix || typeof args.hash_path_prefix !== 'string') {
                return {
                    isError: true,
                    content: [{
                        type: 'text',
                        text: JSON.stringify({
                            status: 'ws_writer_refused',
                            message: "hash_path_prefix is REQUIRED for index_code_ws: Zoo's segmentHash embeds the absolute writer path, so point-id parity is only possible under the exact historical prefix (on this corpus: d:\\dev\\roo-extensions, recovered by replay in #4736 P2).",
                            hint: 'Run probe_code_index first, and pass hash_path_prefix with the absolute prefix Zoo hashed under. A wrong prefix is refused by evidence (stored segmentHashes fail to recompute).',
                        }, null, 2)
                    }]
                };
            }

            try {
                const { workspace: workspaceRoot, source } = await resolveWorkspace(args.workspace);
                const client: any = getQdrantClient();
                // Review ms#1782, B1: same shared derivation as the refresh
                // loop (ws-writer-identity.ts) — one spelling per seat.
                const writer = resolveWsWriterIdentity(workspaceRoot, indexingState?.machineId);
                const report = await runWsIndexWriter({
                    client,
                    workspaceRoot,
                    writer,
                    hashPathPrefix: args.hash_path_prefix,
                    // INVERTED default — same contract as index_code_supplement.
                    dryRun: args.dry_run !== false,
                    takeover: args.takeover === true,
                    bootstrap: args.bootstrap === true,
                    // Recorded in the sentinel; a later run under a different
                    // model or endpoint refuses instead of mixing embedding
                    // spaces into the shared collection.
                    embeddingModelId: getCodebaseEmbeddingModel(),
                    embeddingEndpoint: getCodebaseEmbeddingEndpoint(),
                    embed: embedCodebaseTexts,
                    batchSize: args.batch_size,
                    maxFiles: args.max_files,
                });
                return {
                    // Same convention as index_code_supplement (ms#1545): only
                    // 'failed' is an error; 'partial' still returns data that landed.
                    isError: report.status === 'failed',
                    content: [{
                        type: 'text',
                        text: JSON.stringify({
                            workspace: workspaceRoot,
                            workspace_source: source,
                            ...report,
                            ...(report.dry_run
                                ? { hint: 'DRY RUN — nothing was written. Pass dry_run: false to write (one writer per collection is enforced; use takeover: true only to take ownership from another lane — it does NOT cross an embedding-model change).' }
                                : {}),
                        }, null, 2)
                    }]
                };
            } catch (error) {
                return {
                    isError: true,
                    content: [{
                        type: 'text',
                        text: JSON.stringify({
                            status: 'ws_writer_failed',
                            message: error instanceof Error ? error.message : String(error),
                            hint: 'index_code_ws needs: a workspace whose ws- collection RESOLVES (or explicit bootstrap: true for a missing PRIMARY collection, #5197), a hash_path_prefix, no existing corpus and no foreign writer. Dry run defaults to TRUE; a foreign writer on any sibling refuses bootstrap.',
                        }, null, 2)
                    }]
                };
            }
        }

        case 'ws_refresh_status': {
            // #4736 P4 — read-only observability of the post-commit refresh
            // loop: what THIS host runs, what it indexed, and the announced
            // delay. Never writes anywhere.
            const { isWsRefreshLoopRunning, readWsRefreshState, defaultWsRefreshStatePath, WS_REFRESH_DEGRADED_AFTER_FAILURES } = await import(
                '../../services/code-index/ws-refresh-loop.js'
            );
            const { parseWsRefreshTargets, wsRefreshStatePathFor, parseSupplementRefreshMode, supplementRefreshStatePathFor } = await import(
                '../../services/code-index/ws-refresh-targets.js'
            );
            const { targets, error: configError } = parseWsRefreshTargets(process.env);
            // With several workspaces (#5655) no single state speaks for the
            // host: each one is reported under `workspaces`.
            const several = targets.length > 1;
            const state = several ? null : readWsRefreshState(defaultWsRefreshStatePath());
            const workspaces = !several ? [] : targets.map(({ workspaceRoot, hashPathPrefix }) => {
                const own = readWsRefreshState(wsRefreshStatePathFor(workspaceRoot, targets.length));
                return {
                    workspace: workspaceRoot,
                    hash_path_prefix: hashPathPrefix,
                    announced_delay_s: own?.announced_delay_s ?? null,
                    state: own,
                };
            });
            const hasState = state !== null || workspaces.some((entry) => entry.state !== null);
            const envConfig = {
                enabled: process.env.WS_INDEX_REFRESH_ENABLED === 'true',
                workspace: process.env.WS_INDEX_REFRESH_WORKSPACE ?? null,
                hash_path_prefix: process.env.WS_INDEX_REFRESH_HASH_PREFIX ?? null,
                // Same clamp as the loop itself (initializeWsRefreshLoop) —
                // the status must report the cadence that actually runs, not
                // the raw env value (review ms#1782, same-push item).
                poll_seconds: Math.max(
                    10,
                    parseInt(process.env.WS_INDEX_REFRESH_POLL_SECONDS || '120', 10) || 120,
                ),
            };
            const loopRunning = isWsRefreshLoopRunning();
            // #5821 — the supplement collection has its own check, state file
            // and escalation ids when armed (WS_INDEX_REFRESH_SUPPLEMENT).
            const supplementMode = parseSupplementRefreshMode(process.env);
            const supplementStates = targets.map(({ workspaceRoot }) => ({
                workspace: workspaceRoot,
                state: readWsRefreshState(supplementRefreshStatePathFor(workspaceRoot, targets.length)),
            }));
            const supplementRefresh = {
                mode: supplementMode,
                meaning:
                    'mode own/takeover: the same loop also refreshes the sup- collection (Zoo blind spots: .ps1, .mjs, .sql, ' +
                    'hidden dirs…) of this workspace, with its own state file and its own sup-refresh-* escalation ids. ' +
                    'off: nothing refreshes it. takeover names the ownership decision (moves the sup- sentinel to this seat); ' +
                    'own only refreshes a sup- this seat already writes.',
                ...(several
                    ? { workspaces: supplementStates }
                    : { state: supplementStates[0]?.state ?? null }),
            };
            return {
                isError: false,
                content: [{
                    type: 'text',
                    text: JSON.stringify({
                        loop_running: loopRunning,
                        host_config: envConfig,
                        supplement_refresh: supplementRefresh,
                        announced_delay_s: state?.announced_delay_s ?? null,
                        announced_delay_meaning:
                            'a commit is served at worst one poll after it lands plus one incremental ' +
                            'run: poll_seconds + ceil(last successful run seconds). Check it against ' +
                            'last_refresh_ms, which measures detection→served.' +
                            (several ? ' With several workspaces, the last run time of each of the others is added.' : ''),
                        state,
                        ...(several ? { workspaces } : {}),
                        ...(envConfig.enabled && configError ? { config_error: configError } : {}),
                        degraded_after_failures: WS_REFRESH_DEGRADED_AFTER_FAILURES,
                        degraded_meaning:
                            'from this many consecutive_failures on, the loop posts [DEGRADED] on the dashboard of ' +
                            'its writer lane (state.degraded_escalation) and closes it with a scoped [REPAIRED] on its first full success.',
                        ...(loopRunning ? {} : {
                            hint: hasState
                                ? 'the loop is NOT running in this host (a restart since the last run?) — the state file survives and the next armed host resumes from indexed_head'
                                : 'the loop is NOT running in this host. To arm it (writer seat only): WS_INDEX_REFRESH_ENABLED=true + WS_INDEX_REFRESH_WORKSPACE + WS_INDEX_REFRESH_HASH_PREFIX in the host env, then restart the host.',
                        }),
                    }, null, 2)
                }]
            };
        }

        case 'diagnose': {
            return await handleDiagnoseSemanticIndex(conversationCache, {
                deep: args.deep,
                sample_size: args.sample_size,
                top_n_workspaces: args.top_n_workspaces,
            });
        }

        case 'archive': {
            const { TaskArchiver } = await import('../../services/task-archiver/index.js');
            const { RooStorageDetector } = await import('../../utils/roo-storage-detector.js');

            // #1747 (ruling user RX46, 24/09): le sanctuaire des sessions est l'ACCÈS, pas le
            // confinement — la copie cloud est la voie voulue. Le garde-fou #1621 qui bloquait
            // ce chemin est levé; l'action reste un opt-in explicite (claude_code_sessions=true)
            // et n'écrit jamais sur la source (gzip vers GDrive uniquement).
            if (args.claude_code_sessions) {
                const os = await import('os');
                const claudeProjectsPath = path.join(os.homedir(), '.claude', 'projects');
                const result = await TaskArchiver.archiveClaudeCodeSessions(
                    claudeProjectsPath,
                    args.max_sessions || 0
                );
                return {
                    isError: false,
                    content: [{
                        type: 'text',
                        text: `Sessions Claude Code archivées: ${result.archived} écrites, ${result.skipped} ignorées (inchangées/vides), ${result.failed} échecs`
                    }]
                };
            }

            // Archivage de tâches Roo existant
            if (args.task_id) {
                // Archiver une tache specifique
                const conversation = await RooStorageDetector.findConversationById(args.task_id);
                if (!conversation) {
                    return {
                        isError: true,
                        content: [{ type: 'text', text: `Tâche ${args.task_id} non trouvée localement` }]
                    };
                }
                const skeleton = conversationCache.get(args.task_id);
                if (!skeleton) {
                    return {
                        isError: true,
                        content: [{ type: 'text', text: `Squelette de la tâche ${args.task_id} non trouvé dans le cache` }]
                    };
                }
                await TaskArchiver.archiveTask(args.task_id, conversation.path, skeleton);
                return {
                    isError: false,
                    content: [{ type: 'text', text: `Tâche ${args.task_id} archivée avec succès sur GDrive` }]
                };
            } else {
                // Lister les archives
                const taskIds = await TaskArchiver.listArchivedTasks(args.machine_id);
                return {
                    isError: false,
                    content: [{ type: 'text', text: JSON.stringify({
                        action: 'archive_list',
                        machine_filter: args.machine_id || 'all',
                        total: taskIds.length,
                        task_ids: taskIds.slice(0, 100)
                    }, null, 2) }]
                };
            }
        }

        case 'status': {
            const state = indexingState || {
                qdrantIndexQueue,
                qdrantIndexInterval: null,
                isQdrantIndexingEnabled: false,
                indexingMetrics: { totalTasks: 0, skippedTasks: 0, indexedTasks: 0, failedTasks: 0, retryTasks: 0, bandwidthSaved: 0, lastIndexedAt: undefined },
                // #2766 S2+: dead-letter fallback to empty when indexingState
                // is missing (status tool used outside of MCP host process).
                deadLetterQueue: new Set<string>(),
                deadLetterDetails: new Map<string, never>(),
            };
            // Diagnostic hints
            const hints: string[] = [];
            if (!state.isQdrantIndexingEnabled) {
                // #985 review finding 3: le kill-switch env est une cause probable —
                // le lister évite de faussement investiguer les credentials.
                if (process.env.ROO_INDEXING_ENABLED === 'false') {
                    hints.push('Indexation Qdrant désactivée. Cause: ROO_INDEXING_ENABLED=false (kill-switch actif sur cette machine).');
                } else {
                    hints.push('Indexation Qdrant désactivée. Vérifiez les variables d\'environnement: QDRANT_URL, QDRANT_API_KEY, EMBEDDING_API_KEY');
                }
            }
            if (state.qdrantIndexQueue.size > 0 && !state.qdrantIndexInterval) {
                hints.push('Queue non vide mais worker non démarré. Le serveur MCP peut ne pas avoir initialisé les services background.');
            }

            // #2307: Collect per-task failure details from cache.
            // #2766 S2+ P1 follow-up: include BOTH perm-failed tasks AND stuck-retry
            // tasks (the latter from the pre-#886 livelock era — retry budget exhausted
            // but indexStatus never flipped to 'failed'). Both kinds belong in the
            // operator-visible failure list. Use the shared `isStuckRetry` helper so
            // the MAX_RETRY_ATTEMPTS threshold has a single source of truth.
            // #4531: `last_attempt_written` separates "failing" from "progressing" —
            // a row carrying points on its last attempt is moving even while it
            // still errors. It is the same number the free-retry rule spends.
            const failedTasks: Array<{ task_id: string; error: string; error_class: string; retry_count: number; last_attempt: string | undefined; last_attempt_written: number }> = [];
            // #4440: rows whose stored class contradicted their message (a
            // stale class from an earlier attempt). Counted so the repair is
            // visible to the operator instead of silently applied.
            let repairedClassCount = 0;
            for (const [taskId, skeleton] of conversationCache) {
                const idx = skeleton.metadata?.indexingState;
                const isFailed = idx?.indexStatus === 'failed';
                const isStuck = isStuckRetry(idx);
                if (isFailed || isStuck) {
                    // #2766 S2+ P1 follow-up retrofit: if the worker never set
                    // `idx.errorClass` (legacy failures from the pre-#886 era —
                    // 26 tasks observed firsthand on po-2026), run the message
                    // through the 15-class classifier so the operator gets the
                    // same triage quality as fresh failures. Falls back to
                    // 'unknown' when the message is empty or doesn't match any
                    // pattern (intentional, see ERROR_PATTERNS in
                    // background-services.ts).
                    const errorMessage = idx?.indexError || 'unknown error';
                    // #4440: `idx.errorClass` describes the message it was
                    // written WITH — a stored class can survive a later attempt
                    // that only rewrote `indexError`, so precedence must not be
                    // "stored wins". reconcileErrorClass keeps a timeout from
                    // inheriting an HTTP class it cannot have.
                    const reconciled = reconcileErrorClass(errorMessage, idx?.errorClass);
                    const errorClass = reconciled.errorClass;
                    if (reconciled.repairedFrom) {
                        repairedClassCount++;
                    }
                    failedTasks.push({
                        task_id: taskId,
                        error: errorMessage,
                        error_class: errorClass,
                        retry_count: idx?.indexRetryCount ?? 0,
                        last_attempt: idx?.lastIndexAttempt,
                        last_attempt_written: idx?.lastAttemptWritten ?? 0,
                    });
                }
            }

            // #2766 S2+: Cluster failed tasks by error_class so the root-cause
            // distribution is visible at a glance (e.g. "5× claude_session_not_found,
            // 2× embedding_timeout"). The breakdown is sorted by count desc so the
            // top offender is first.
            const failedByClass = new Map<string, number>();
            for (const t of failedTasks) {
                failedByClass.set(t.error_class, (failedByClass.get(t.error_class) ?? 0) + 1);
            }
            const failedClassBreakdown = Array.from(failedByClass.entries())
                .map(([error_class, count]) => ({ error_class, count }))
                .sort((a, b) => b.count - a.count);

            // #2766 S2+: dead-letter queue lives on ServerState (parallel to
            // qdrantIndexQueue). When state.deadLetterQueue is missing (older
            // snapshots via `indexingState || {...}` fallback above), the field
            // is undefined and we render a safe empty shape — never throw.
            const deadLetterSize = state.deadLetterQueue?.size ?? 0;
            const deadLetterBreakdown = new Map<string, number>();
            if (state.deadLetterDetails) {
                for (const entry of state.deadLetterDetails.values()) {
                    deadLetterBreakdown.set(entry.errorClass, (deadLetterBreakdown.get(entry.errorClass) ?? 0) + 1);
                }
            }
            const deadLetterByClass = Array.from(deadLetterBreakdown.entries())
                .map(([error_class, count]) => ({ error_class, count }))
                .sort((a, b) => b.count - a.count);

            if (failedTasks.length > 0) {
                hints.push(`${failedTasks.length} tâches en échec permanent (détails dans failed_task_details ci-dessous).`);
            }
            if (repairedClassCount > 0) {
                // #4440: the class shown for these rows was DERIVED from their
                // message, not the stale value persisted with an earlier
                // attempt. Say it, so the operator does not re-triage rows that
                // were already repaired on read.
                hints.push(`${repairedClassCount} tâche(s) portaient une classe d'échec antérieure (ex. auth_failed) sous un message de délai — reclassée(s) embedding_timeout à la lecture (#4440).`);
            }
            if (deadLetterSize > 0) {
                // Distinct hint so operators can spot dead-letter growth vs
                // freshly-failed tasks in `failed_task_details`.
                hints.push(`${deadLetterSize} tâches en dead-letter — séparées de la queue active pour éviter le livelock (#2766 S2+).`);
            }
            // #2766 S2+ P1 follow-up — operator nudge: when the queue is fully drained
            // BUT failures linger (legacy perm-fails or stuck retries), point at
            // `cleanup_failed` so the operator has an obvious next step. Without
            // this hint, an operator inspecting status sees "queue=0, all fine" and
            // may not realize there's an actionable pileup sitting in dead-letter.
            if (state.qdrantIndexQueue.size === 0 && (deadLetterSize > 0 || failedTasks.length > 0)) {
                hints.push(`Queue vide mais dead-letter / failed non-vide : utilisez \`cleanup_failed\` (dry_run par défaut) pour purger ou re-queue par classe d'erreur.`);
            }

            // #2963 (rule #1): distinguish "measured zero" from "counter never populated".
            // The lifetime metrics (totalTasks/indexedTasks/etc.) live in indexingState and
            // are only incremented by the background indexer when running in the MCP host
            // process. When `status` is invoked outside that host (or before any indexing
            // cycle completes), every counter reads 0 — which previously rendered as a
            // real "0/0 indexed" measurement. Now: when ALL lifetime counters are 0 AND
            // the live cache carries real data (failedTasks or conversationCache non-empty),
            // we surface the lifetime metrics as `null` rather than `0`, with a hint.
            const m = state.indexingMetrics;
            const allLifetimeCountersZero =
                m.totalTasks === 0 && m.indexedTasks === 0 && m.skippedTasks === 0 &&
                m.failedTasks === 0 && m.retryTasks === 0;
            const liveCacheHasData = failedTasks.length > 0 || conversationCache.size > 0;
            const lifetimeMetricsUnpopulated = allLifetimeCountersZero && liveCacheHasData;

            // #2963 (rule #3): make incoherent counters fail rather than publishing both.
            // `metrics.failed` is the lifetime counter (worker-incremented); `failedTasks`
            // is computed from the live conversation cache scanning skeletons flagged
            // 'failed' or stuck-retry. When the cache scan finds MORE failures than the
            // counter — historically 12 vs 26 — both were rendered, leaving the consumer
            // to pick a number. The cache-derived count captures stuck-retry tasks (pre-#886
            // livelock era — retries exhausted but indexStatus never flipped to 'failed'),
            // which the lifetime counter never saw. When cache > counter, the cache is the
            // source of truth on a running host: we publish it AND surface the divergence.
            // Counter > cache is normal churn (failed-then-succeeded retries) — leave the
            // lifetime counter intact.
            //
            // When lifetime counters are entirely unpopulated, the cache scan is the ONLY
            // source we have for the failure count — so `failed` is published from cache,
            // while the other metrics (total/indexed/skipped/retry/bandwidth) become null
            // because we have no live source of truth for them.
            const liveFailedTotal = failedTasks.length;
            const counterMissesStuckTasks = !lifetimeMetricsUnpopulated &&
                liveFailedTotal > state.indexingMetrics.failedTasks;
            const publishedFailed = lifetimeMetricsUnpopulated
                ? liveFailedTotal
                : (counterMissesStuckTasks ? liveFailedTotal : state.indexingMetrics.failedTasks);

            if (lifetimeMetricsUnpopulated) {
                hints.push(`Lifetime metrics à zéro alors que le cache live contient ${conversationCache.size} skeletons (${failedTasks.length} en échec). Les compteurs total/indexed/etc. ne sont pas alimentés — probable appel hors host-process MCP ou indexer non démarré. Les champs total/indexed/skipped/retry/bandwidth sont publiés à null (pas mesurés), pas à 0 (mesurés) ; failed reste dérivé du cache live.`);
            }
            if (counterMissesStuckTasks) {
                hints.push(`Incohérence compteur : metrics.failed (lifetime)=${state.indexingMetrics.failedTasks} < failed_by_class total (cache live)=${liveFailedTotal}. Le cache live capture les stuck-retry tasks que le compteur lifetime n'a jamais vus ; metrics.failed est aligné sur ${liveFailedTotal}.`);
            }

            // #3014: Expose leader-election state so a healthy non-leader (queue
            // plateau is normal — the drain is carried by the leader elsewhere on
            // this machine) is distinguishable from a blocked leader. Before this,
            // `is_running` (a setInterval handle exists) was the only signal, so a
            // follower and a stuck leader produced identical status output — the
            // diagnostic trap that cost ai-01 5 reads / 4 cycles on a working system.
            // #3279: read through the declared fields, not casts. A cast asserts a
            // shape without checking it — which is precisely how these two went
            // unwired from #3014 until 2026-08-27 while their unit tests stayed green.
            const leaderMachineId = state.machineId;
            const isLeader = state.isIndexLeader === true;
            const leaderInfo = leaderMachineId ? await readLeaderLockInfo(leaderMachineId) : null;
            // #4352 W4: the leader's PUBLISHED queue state — the one that drains.
            const leaderQueue = leaderMachineId ? await readIndexerQueueStatus(leaderMachineId) : null;
            if (leaderMachineId && !isLeader) {
                const holder = leaderInfo ? `PID ${leaderInfo.leaderPid}` : 'un autre process';
                const ageClause = leaderInfo ? ` (âge du verrou ${Math.round(leaderInfo.lockAgeMs / 1000)}s)` : ' (verrou illisible/absent)';
                hints.push(`Ce process n'est PAS le leader d'indexation (is_leader=false) — une file plate est normale, le drain est porté par ${holder}${ageClause}. Si le leader est réellement bloqué, investiguez ce verrou (stale > 15 min = devrait être volé au prochain cycle).`);
            }
            // #4352: the leader alone drains the queue, so ITS policy decides whether this
            // machine's Claude sessions reach Qdrant; the per-task skip line never reaches a log.
            if (leaderInfo?.claudeIndexing === false) {
                hints.push(`Le leader d'indexation (PID ${leaderInfo.leaderPid}) n'indexe PAS les sessions Claude Code en arrière-plan (ROO_INDEX_CLAUDE_SESSIONS=false ou 0 dans son environnement) : tant qu'il tient le verrou, aucune session Claude de cette machine n'est indexée automatiquement. L'indexation manuelle (action: "index", source: "claude-code") reste possible.`);
            }

            const status = {
                background_indexer: {
                    is_running: state.qdrantIndexInterval !== null,
                    is_enabled: state.isQdrantIndexingEnabled,
                    // #3014: distinguishes healthy follower from blocked leader.
                    is_leader: isLeader,
                    leader_pid: leaderInfo?.leaderPid ?? null,
                    leader_lock_age_ms: leaderInfo?.lockAgeMs ?? null,
                    // #4352: the lock holder's Claude-session policy; null = unknown (older leader build).
                    leader_claude_indexing: leaderInfo?.claudeIndexing ?? null,
                    // #3286: queue_size and metrics are PROCESS-LOCAL magnitudes —
                    // qdrantIndexQueue is an in-memory per-process Set and indexedTasks is
                    // incremented in this same process only. With ~62 concurrent roo-state-manager
                    // processes fleet-wide, two reads from two sessions return different numbers
                    // with no state change: they interrogated two different processes. pid identifies
                    // the process serving THIS response (making two sessions distinguishable), and
                    // *_scope names the scope so e.g. indexed:0 on a follower reads as nominal.
                    pid: process.pid,
                    queue_size: state.qdrantIndexQueue.size,
                    queue_size_scope: 'this-process',
                    // #4352 W4: the leader publishes queue_size / oldest_enqueued_at /
                    // last_indexed_at to a machine-local status file every tick —
                    // readable from ANY process on the machine, so a follower's
                    // status answers "is this machine's queue moving?". null =
                    // no status file (leader on an older build, or none since boot);
                    // stale=true = updatedAt older than 3× the publish interval.
                    leader_queue: leaderQueue,
                    // #4352 g3 — the queue CONTENT makes queued re-indexing
                    // observable: an operator watching action=index (queued=true)
                    // sees the task_id sit in this list, then leave it. Bounded
                    // so a fleet-wide reset can't blow the payload.
                    queued_task_ids: Array.from(state.qdrantIndexQueue.values()).slice(0, 25),
                    queued_task_ids_truncated: state.qdrantIndexQueue.size > 25,
                    metrics_scope: 'this-process',
                    // #2766 S2+: dead-letter size is exposed at the top level
                    // so dashboards can chart the separation. Operators who
                    // see queue_size plateau + dead_letter_size growing know
                    // the fix is working as intended.
                    dead_letter_size: deadLetterSize,
                    metrics: {
                        total_tasks: lifetimeMetricsUnpopulated ? null : state.indexingMetrics.totalTasks,
                        indexed: lifetimeMetricsUnpopulated ? null : state.indexingMetrics.indexedTasks,
                        skipped: lifetimeMetricsUnpopulated ? null : state.indexingMetrics.skippedTasks,
                        failed: publishedFailed,
                        retry: lifetimeMetricsUnpopulated ? null : state.indexingMetrics.retryTasks,
                        bandwidth_saved_bytes: lifetimeMetricsUnpopulated ? null : state.indexingMetrics.bandwidthSaved,
                        last_indexed_at: state.indexingMetrics.lastIndexedAt
                    }
                },
                // #2766 S2+: dead-letter detail broken down by error class.
                dead_letter_by_class: deadLetterByClass.length > 0 ? deadLetterByClass : undefined,
                // #2766 S2+: failed-task cluster so the distribution of root
                // causes is visible without parsing raw messages. Sorted desc.
                failed_by_class: failedClassBreakdown.length > 0 ? failedClassBreakdown : undefined,
                failed_task_details: failedTasks.length > 0 ? failedTasks : undefined,
                diagnostic_hints: hints.length > 0 ? hints : undefined
            };
            return {
                isError: false,
                content: [{ type: 'text', text: JSON.stringify(status, null, 2) }]
            };
        }

        case 'cleanup': {
            const { cleanupOldVectors } = await import('../../services/task-indexer/VectorIndexer.js');
            // #3983: `|| 90` laissait passer un max_age_days négatif (truthy) — le cutoff
            // basculait dans le futur et le filtre {lt: futur} matchait TOUS les vecteurs.
            // #4002 — schema bounds max_age_days to [1, 3650]. Runtime guard
            // also rejects NaN/0/negative/float that the schema bypass could
            // pass through. Default stays 90 days.
            const ageCheck = sanitizeInt('max_age_days', args.max_age_days, { min: 1, max: 3650, fallback: 90 });
            if (!ageCheck.ok) {
                return { isError: true, content: [{ type: 'text', text: `roosync_indexing: ${ageCheck.error} (#3983)` }] };
            }
            const maxAgeDays = ageCheck.value;
            const isDryRun = args.dry_run ?? false;

            try {
                const result = await cleanupOldVectors(maxAgeDays, isDryRun, args.workspace_name_filter);

                const mode = isDryRun ? '[DRY RUN]' : '[EXECUTED]';
                return {
                    isError: false,
                    content: [{
                        type: 'text',
                        text: JSON.stringify({
                            action: 'cleanup',
                            mode: isDryRun ? 'dry_run' : 'executed',
                            max_age_days: maxAgeDays,
                            cutoff_date: result.cutoffDate,
                            workspace_filter: result.workspaceFilter || null,
                            vectors_affected: result.deletedCount,
                            summary: `${mode} ${result.deletedCount} vecteurs ${isDryRun ? 'seraient supprimés' : 'supprimés'} (antérieurs au ${result.cutoffDate})`
                        }, null, 2)
                    }]
                };
            } catch (error: any) {
                return {
                    isError: true,
                    content: [{
                        type: 'text',
                        text: `Erreur lors du cleanup: ${error.message}`
                    }]
                };
            }
        }

        case 'garbage_scan': {
            const { scanForGarbage, cleanupGarbage } = await import('./garbage-scanner.js');
            const isDryRun = args.dry_run !== false; // default true for safety

            try {
                // Phase 1: Scan
                const scanResult = await scanForGarbage(conversationCache, {
                    dry_run: isDryRun,
                    category: args.garbage_category || 'all',
                    min_messages: args.min_messages,
                    max_results: args.max_results,
                    remove_skeletons: args.remove_skeletons,
                    remove_vectors: args.remove_vectors
                });

                // Phase 2: Cleanup (only if dry_run=false)
                let cleanupResult = null;
                if (!isDryRun && scanResult.flagged.length > 0) {
                    cleanupResult = await cleanupGarbage(conversationCache, scanResult.flagged, {
                        dry_run: false,
                        // #3984: défauts inversés — sans opt-in explicite, dry_run=false
                        // scan+rapporte mais ne supprime NI skeletons NI vecteurs.
                        remove_skeletons: args.remove_skeletons === true,
                        remove_vectors: args.remove_vectors === true,
                        category: args.garbage_category || 'all',
                        min_messages: args.min_messages,
                        max_results: args.max_results
                    });
                }

                const mode = isDryRun ? '[DRY RUN]' : '[EXECUTED]';
                const summary = isDryRun
                    ? `${mode} ${scanResult.flagged.length} tâches garbage détectées (scan seulement, aucun nettoyage)`
                    : `${mode} ${cleanupResult?.skeletons_removed || 0} skeletons supprimés, ~${cleanupResult?.vectors_deleted || 0} vecteurs retirés`;

                return {
                    isError: false,
                    content: [{
                        type: 'text',
                        text: JSON.stringify({
                            action: 'garbage_scan',
                            mode: isDryRun ? 'dry_run' : 'executed',
                            scan: {
                                total_scanned: scanResult.total_scanned,
                                flagged_count: scanResult.flagged.length,
                                by_category: scanResult.by_category,
                                total_size_flagged: scanResult.total_size_flagged,
                                estimated_vectors_flagged: scanResult.estimated_vectors_flagged
                            },
                            cleanup: cleanupResult ? {
                                skeletons_removed: cleanupResult.skeletons_removed,
                                vectors_deleted: cleanupResult.vectors_deleted,
                                space_freed_bytes: cleanupResult.space_freed_bytes,
                                errors: cleanupResult.errors.length > 0 ? cleanupResult.errors : undefined
                            } : null,
                            top_flagged: scanResult.flagged.slice(0, 20).map(f => ({
                                task_id: f.task_id,
                                category: f.category,
                                score: f.score,
                                size: f.details.total_size,
                                messages: f.details.message_count,
                                assistant_ratio: f.details.assistant_ratio,
                                error_ratio: f.details.error_ratio,
                                death_spiral_count: f.details.death_spiral_count,
                                duplicate_group_size: f.details.duplicate_group_size
                            })),
                            summary
                        }, null, 2)
                    }]
                };
            } catch (error: any) {
                return {
                    isError: true,
                    content: [{
                        type: 'text',
                        text: `Erreur lors du garbage scan: ${error.message}\n${error.stack || ''}`
                    }]
                };
            }
        }

        case 'cleanup_orphans': {
            const { detectAndCleanupOrphans } = await import('./cleanup-orphans.js');
            const isDryRun = args.dry_run !== false; // default true for safety
            const isConfirmed = args.confirm_orphan_cleanup === true;

            try {
                const result = await detectAndCleanupOrphans(
                    conversationCache,
                    isDryRun,
                    isConfirmed
                );

                const mode = result.fleet_safety_abort
                    ? '[FLEET-SAFETY ABORT]'
                    : (isDryRun ? '[DRY RUN]' : (isConfirmed ? '[EXECUTED]' : '[NEEDS CONFIRM]'));
                const summary = result.fleet_safety_abort
                    ? `${mode} ${result.orphans.length} orphelins détectés sur ${result.total_task_ids_in_qdrant} task_ids — SUPPRESSION REFUSÉE (>50%, artefact mono-machine probable sur collection fleet-shared)`
                    : (isDryRun
                        ? `${mode} ${result.orphans.length} orphelins détectés sur ${result.total_task_ids_in_qdrant} task_ids Qdrant (aucune suppression)`
                        : (isConfirmed
                            ? `${mode} ${result.vectors_deleted} vecteurs supprimés pour ${result.orphans.length} task_ids orphelins`
                            : `${mode} ${result.orphans.length} orphelins détectés — confirmation requise (confirm_orphan_cleanup=true)`));

                return {
                    isError: false,
                    content: [{
                        type: 'text',
                        text: JSON.stringify({
                            action: 'cleanup_orphans',
                            mode: result.fleet_safety_abort ? 'fleet_safety_abort' : (isDryRun ? 'dry_run' : (isConfirmed ? 'executed' : 'needs_confirm')),
                            fleet_safety_abort: result.fleet_safety_abort || undefined,
                            abort_reason: result.abort_reason,
                            scan: {
                                total_task_ids_in_qdrant: result.total_task_ids_in_qdrant,
                                in_cache: result.in_cache,
                                on_disk: result.on_disk,
                                in_archive: result.in_archive,
                                orphans_detected: result.orphans.length,
                            },
                            cleanup: !isDryRun && isConfirmed && !result.fleet_safety_abort ? {
                                vectors_deleted: result.vectors_deleted,
                            } : null,
                            orphan_task_ids: result.orphans.slice(0, 50),
                            errors: result.errors.length > 0 ? result.errors : undefined,
                            summary
                        }, null, 2)
                    }]
                };
            } catch (error: any) {
                return {
                    isError: true,
                    content: [{
                        type: 'text',
                        text: `Erreur lors du cleanup orphelins: ${error.message}\n${error.stack || ''}`
                    }]
                };
            }
        }

        case 'repair_workspace': {
            // #3344: backfill workspace_name on existing points (derive from `workspace`
            // when present; resolve by local task/session lookup otherwise). Non-destructive:
            // setPayload only adds the workspace fields.
            return await handleRepairWorkspace({
                dryRun: args.dry_run,
                maxScanPoints: args.max_scan_points,
                maxRepairPoints: args.max_repair_points,
            });
        }

        case 'repair_gaps': {
            // #2246: One-shot gap-repair — detect tasks missing from Qdrant or stale
            // #2307: Optimized — pre-filter from metadata before Qdrant queries, then batch
            const isDryRun = args.dry_run !== false;
            const maxTasks = args.max_repair_tasks || 50;
            const { getQdrantClient } = await import('../../services/qdrant.js');
            const { IndexingDecisionService } = await import('../../services/indexing-decision.js');
            const { indexTask } = await import('../../services/task-indexer.js');
            const { RooStorageDetector } = await import('../../utils/roo-storage-detector.js');
            const decisionService = new IndexingDecisionService();
            const collectionName = process.env.QDRANT_COLLECTION_NAME || 'roo_tasks_semantic_index';

            try {
                const qdrant = getQdrantClient();
                const gaps: Array<{ task_id: string; reason: string; points_in_qdrant: number }> = [];
                const repaired: string[] = [];
                const errors: string[] = [];

                // Phase 1: Pre-filter candidates from metadata (no Qdrant calls)
                const candidates: Array<{ taskId: string; checkReason: string; needQdrantCount: boolean }> = [];
                for (const [taskId, skeleton] of conversationCache) {
                    if (candidates.length >= maxTasks * 3) break; // over-sample to account for false positives
                    const metadata = skeleton.metadata;
                    if (!metadata) continue;

                    const indexingState = metadata.indexingState;
                    const lastActivity = metadata.lastActivity;
                    const lastIndexedAt = indexingState?.lastIndexedAt;

                    // Stale: lastActivity > lastIndexedAt + 60s — always needs Qdrant count
                    if (lastActivity && lastIndexedAt) {
                        const activityTime = new Date(lastActivity).getTime();
                        const indexedTime = new Date(lastIndexedAt).getTime();
                        if (activityTime > indexedTime + 60_000) {
                            candidates.push({ taskId, checkReason: `lastActivity > lastIndexedAt (${lastActivity} > ${lastIndexedAt})`, needQdrantCount: true });
                            continue;
                        }
                    }

                    // Never indexed — always needs Qdrant count
                    if (!indexingState?.indexStatus && !metadata.qdrantIndexedAt) {
                        candidates.push({ taskId, checkReason: 'never_indexed', needQdrantCount: true });
                        continue;
                    }

                    // Indexed success but might have 0 points — needs Qdrant count
                    if (indexingState?.indexStatus === 'success') {
                        candidates.push({ taskId, checkReason: 'indexed_success_verify_points', needQdrantCount: true });
                    }
                }

                // Phase 2: Batch Qdrant count queries with concurrency=10
                const BATCH_CONCURRENCY = 10;
                const candidatesNeedingCount = candidates.filter(c => c.needQdrantCount).slice(0, maxTasks);

                for (let i = 0; i < candidatesNeedingCount.length; i += BATCH_CONCURRENCY) {
                    if (gaps.length >= maxTasks) break;
                    const batch = candidatesNeedingCount.slice(i, i + BATCH_CONCURRENCY);
                    const results = await Promise.all(batch.map(async (candidate) => {
                        try {
                            // #2699/#2700: exact:false (cardinality estimate) instead of exact:true.
                            // Gap-detection only tests `pointsCount === 0` below; an estimate cannot
                            // turn a real 0 into >0 (or vice-versa), so presence/absence is reliable.
                            // Measured 5ms vs 20-30s for exact:true on ~889k points without a payload
                            // index (the index build is itself blocked behind the write queue).
                            const countResult = await qdrant.count(collectionName, {
                                filter: { must: [{ key: 'task_id', match: { value: candidate.taskId } }] },
                                exact: false
                            });
                            const pointsCount = (countResult as any).count ?? 0;
                            return { ...candidate, pointsCount, error: null as string | null };
                        } catch {
                            return { ...candidate, pointsCount: -1, error: `${candidate.taskId}: Qdrant count query failed` };
                        }
                    }));

                    for (const r of results) {
                        if (gaps.length >= maxTasks) break;
                        if (r.error) { errors.push(r.error); continue; }

                        if (r.pointsCount === 0 && r.checkReason === 'indexed_success_verify_points') {
                            gaps.push({ task_id: r.taskId, reason: 'indexed_success_but_zero_points', points_in_qdrant: 0 });
                        } else if (r.checkReason === 'never_indexed') {
                            gaps.push({ task_id: r.taskId, reason: 'never_indexed', points_in_qdrant: r.pointsCount });
                        } else if (r.checkReason.startsWith('lastActivity')) {
                            gaps.push({ task_id: r.taskId, reason: r.checkReason, points_in_qdrant: r.pointsCount });
                        }
                    }
                }

                if (!isDryRun && gaps.length > 0) {
                    for (const gap of gaps.slice(0, maxTasks)) {
                        try {
                            const taskSkeleton = conversationCache.get(gap.task_id);
                            if (!taskSkeleton) { errors.push(`${gap.task_id}: not in cache`); continue; }

                            decisionService.resetIndexingState(taskSkeleton);

                            const conversation = await RooStorageDetector.findConversationById(gap.task_id);
                            const taskPath = conversation?.path;
                            if (!taskPath) { errors.push(`${gap.task_id}: path not found`); continue; }

                            await indexTask(gap.task_id, taskPath, 'roo');
                            decisionService.markIndexingSuccess(taskSkeleton);
                            repaired.push(gap.task_id);
                        } catch (err: any) {
                            errors.push(`${gap.task_id}: repair failed — ${err.message}`);
                        }
                    }
                }

                const mode = isDryRun ? '[DRY RUN]' : '[EXECUTED]';
                const summary = isDryRun
                    ? `${mode} ${gaps.length} gaps detected (scan only, no repair)`
                    : `${mode} ${repaired.length}/${gaps.length} tasks repaired, ${errors.length} errors`;

                return {
                    isError: false,
                    content: [{
                        type: 'text',
                        text: JSON.stringify({
                            action: 'repair_gaps',
                            mode: isDryRun ? 'dry_run' : 'executed',
                            total_cached_tasks: conversationCache.size,
                            candidates_prefiltered: candidates.length,
                            qdrant_queries: candidatesNeedingCount.slice(0, maxTasks).length,
                            gaps_detected: gaps.length,
                            repaired: repaired.length,
                            errors: errors.length > 0 ? errors : undefined,
                            gap_details: gaps.slice(0, 20).map(g => ({
                                task_id: g.task_id,
                                reason: g.reason,
                                points_in_qdrant: g.points_in_qdrant
                            })),
                            summary
                        }, null, 2)
                    }]
                };
            } catch (error: any) {
                return {
                    isError: true,
                    content: [{ type: 'text', text: `Error during repair_gaps: ${error.message}` }]
                };
            }
        }

        case 'cleanup_failed': {
            // #2766 S2+ P1 follow-up — operator-facing dead-letter tool.
            //
            // The automatic dead-letter in #886 (#886 background-services.ts)
            // moves perm-failed tasks to state.deadLetterQueue and prevents the
            // active queue from livelocking. But it does NOT solve the legacy
            // backlog (26 failures observed firsthand on po-2026 that pre-date
            // #886 — many with retryCount >= 3 and stale indexError strings).
            // This action lets the operator:
            //   1. dry_run=true  (DEFAULT) — see what WOULD be reset, by class.
            //   2. dry_run=false — actually reset matching skeletons' indexingState
            //      back to {indexVersion} via the existing decisionService, AND
            //      move them to state.deadLetterQueue so they leave the active
            //      queue. After reset they re-enter the queue on the next refresh
            //      cycle IF the underlying condition is transient (network_timeout,
            //      embedding_timeout, rate_limit, …) — and skip cleanly if it's
            //      still permanent (auth_failed stays in dead-letter until the
            //      operator fixes the key, etc.).
            //
            // The reset path is intentionally narrow: we touch ONLY
            // `metadata.indexingState` (via resetIndexingState) and the dead-letter
            // map. NO Qdrant vector writes, NO queue mutations beyond marking the
            // task dead-lettered — the refresh worker picks up the rest.
            //
            // Anti-#1767-self-helix guard: resetting `auth_failed` without fixing
            // the underlying API key rotates the task back into the queue only to
            // re-fail. The operator should fix the key FIRST and run
            // cleanup_failed error_class=auth_failed SECOND.
            const errorClassFilter = args.error_class ?? 'all';
            const isDryRun = args.dry_run !== false; // default true for safety
            const maxCleanup = args.max_cleanup_tasks ?? 100;

            // #3984: enforcement de la garde anti-self-helix (#1767). L'outil ne peut
            // pas observer la rotation de clé — l'opérateur l'affirme explicitement
            // via confirm_auth_failed_reset=true. Sans elle : refus (isError) avec
            // la guidance, au lieu du simple `note` post-hoc.
            if (!isDryRun && errorClassFilter === 'auth_failed' && args.confirm_auth_failed_reset !== true) {
                return {
                    isError: true,
                    content: [{
                        type: 'text',
                        text: `cleanup_failed error_class=auth_failed refusé sans confirm_auth_failed_reset=true (#3984, garde #1767). Resettter des squelettes auth_failed sans avoir corrigé/rotaté la clé API les fait re-échouer en boucle. 1) Corriger la clé (rotation + roosync_diagnose action=reload si clés lazily-read). 2) Relancer avec confirm_auth_failed_reset=true. Le mode dry_run (défaut) reste libre pour l'inspection.`
                    }]
                };
            }

            try {
                const { IndexingDecisionService } = await import('../../services/indexing-decision.js');
                const decisionService = new IndexingDecisionService();

                // Same scan as status — same retrofit fallback — so the operator
                // sees the SAME picture whether they call status or cleanup_failed.
                const candidates: Array<{
                    task_id: string;
                    error_class: string;
                    error: string;
                    retry_count: number;
                    // #4531: > 0 = the last attempt wrote points, so resetting
                    // this task is a repair of something that moves, not a retry
                    // of something stuck.
                    last_attempt_written: number;
                    is_permanent: boolean;
                }> = [];
                for (const [taskId, skeleton] of conversationCache) {
                    if (candidates.length >= maxCleanup) break;
                    const idx = skeleton.metadata?.indexingState;
                    const isFailed = idx?.indexStatus === 'failed';
                    const isStuck = isStuckRetry(idx);
                    if (!isFailed && !isStuck) continue;

                    const errorMessage = idx?.indexError || 'unknown error';
                    // #2766 S3: classify the message → { errorClass, isPermanent }.
                    // #4440: the old comment here claimed `idx.errorClass` and the
                    // message were "consistent by construction" — they are not:
                    // `markIndexingFailure()` rewrote `indexError` on every attempt
                    // while a class from an earlier failure could survive. The
                    // `idx.errorClass ?? classify` precedence therefore let a
                    // "timeout 300000ms" row be selected as `auth_failed` and
                    // presented for a key rotation that cannot repair it. Reconcile
                    // instead — isPermanent follows the MESSAGE, so a timeout never
                    // enters the dead-letter as a permanent HTTP failure.
                    const messageClassification = classifyIndexingError({ message: errorMessage });
                    const errorClass = reconcileErrorClass(errorMessage, idx?.errorClass).errorClass;
                    const isPermanent = messageClassification.isPermanent;

                    if (errorClassFilter !== 'all' && errorClass !== errorClassFilter) continue;
                    candidates.push({
                        task_id: taskId,
                        error_class: errorClass,
                        error: errorMessage,
                        retry_count: idx?.indexRetryCount ?? 0,
                        // #4531: > 0 means the last attempt wrote points — the
                        // task is progressing, not stalled.
                        last_attempt_written: idx?.lastAttemptWritten ?? 0,
                        is_permanent: isPermanent,
                    });
                }

                const byClass: Record<string, number> = {};
                for (const c of candidates) {
                    byClass[c.error_class] = (byClass[c.error_class] ?? 0) + 1;
                }

                let reset = 0;
                let deadLettered = 0;
                let resetForRetry = 0;
                // #4352 g6b (ms#1546 review): two distinct lists. `resetIds` is
                // what we DELEGATE to the leader (transient classes only — a
                // parked task must not be requeued). `locallyResetIds` is what
                // this call actually reset in its own cache, which is what the
                // receipt's `reset_task_ids` reports (permanent classes are
                // reset AND parked, so they are not delegated but they ARE
                // reset).
                const resetIds: string[] = [];
                const locallyResetIds: string[] = [];
                if (!isDryRun && candidates.length > 0) {
                    for (const c of candidates) {
                        const skeleton = conversationCache.get(c.task_id);
                        if (!skeleton) continue;
                        decisionService.resetIndexingState(skeleton);
                        // #2766 S3: dead-letter mirror is now class-conditional. Permanent
                        // errors (auth_failed, file_not_found, …) are parked so they leave
                        // the active queue and show up in status.dead_letter_by_class —
                        // operator action is required before they can index. Transient errors
                        // (network_timeout, rate_limit, …) are reset-only: they stay out of
                        // dead-letter and re-enter the queue on the next refresh cycle to
                        // retry, matching the documented intent (comment above, L927-931).
                        if (c.is_permanent && indexingState?.deadLetterQueue && indexingState.deadLetterDetails) {
                            indexingState.deadLetterQueue.add(c.task_id);
                            indexingState.deadLetterDetails.set(c.task_id, {
                                taskId: c.task_id,
                                error: c.error,
                                errorClass: c.error_class,
                                retryCount: c.retry_count,
                                lastAttempt: new Date().toISOString(),
                                movedAt: new Date().toISOString(),
                            });
                            deadLettered++;
                            // #4352 g6b (ms#1546 review): a parked task is NOT
                            // handed to the leader — the leader would lift its
                            // pin and requeue it, defeating the #2766 S3
                            // parking for auth_failed / file_not_found. Only
                            // transient classes go into resetIds below.
                        } else {
                            resetForRetry++;
                            resetIds.push(c.task_id);
                        }
                        // Persist the reset so the next MCP host restart still sees
                        // the dead-letter state. Save through the callback (the
                        // registry wires this to saveSkeletonToDisk) — direct disk
                        // I/O would bypass the cache freshness protocol.
                        // NOTE #4352 g6: for claude-* skeletons this callback
                        // SILENTLY NO-OPS (guard #1325: header-only skeleton, no
                        // per-task file on disk) — the durable path for those is
                        // the request-file append below.
                        await saveSkeletonCallback(skeleton);
                        reset++;
                        locallyResetIds.push(c.task_id);
                    }
                }

                // #4352 g6 — make the reset REACH THE LEADER. The loop above only
                // mutated THIS process's cache; the leader rewrites
                // `_skeleton_index.json` from ITS OWN cache, where these tasks are
                // still `failed` (measured 28/10, ai-01 c.6460088328: [EXECUTED]
                // reset=100, only 1 retried, retry_count stuck at 3-6). The resets
                // are therefore ALSO persisted as requests in the machine-local
                // request file (same transport and same request type as g3 index
                // requests): the leader's tick consumes each one, resets its OWN
                // cache copy, persists, and enqueues the retry. When the requests
                // cannot be persisted, the receipt reports `not_persisted`
                // instead of a clean [EXECUTED].
                let notPersisted = 0;
                let persisted = 0;
                let persistenceMode: 'request-file' | 'unavailable' = 'request-file';
                if (!isDryRun && resetIds.length > 0) {
                    if (!indexingState) {
                        // No host-process state: no machineId to key the request
                        // file, no leadership to fall back on — the reset lives in
                        // this process's memory only, exactly the g6 defect.
                        persistenceMode = 'unavailable';
                        notPersisted = resetIds.length;
                    } else {
                        try {
                            const { requestQueuedIndexBatch } = await import('../../services/background-services.js');
                            const machineId = indexingState.machineId ?? 'local';
                            await requestQueuedIndexBatch(resetIds, machineId);
                            persisted = resetIds.length;
                        } catch {
                            notPersisted = resetIds.length;
                        }
                    }
                }

                const permanentCandidateCount = candidates.filter(c => c.is_permanent).length;
                const transientCandidateCount = candidates.length - permanentCandidateCount;
                const mode = isDryRun ? '[DRY RUN]' : (notPersisted > 0 ? '[EXECUTED — NOT PERSISTED]' : '[EXECUTED]');
                const summary = isDryRun
                    ? `${mode} ${candidates.length} candidats détectés pour cleanup_failed (error_class=${errorClassFilter}, max=${maxCleanup}, ${permanentCandidateCount} permanent / ${transientCandidateCount} transient). Lancez avec dry_run=false pour exécuter.`
                    : `${mode} ${reset}/${candidates.length} squelettes réinitialisés (${deadLettered} dead-letterés permanent, ${resetForRetry} reset pour retry transient) (error_class=${errorClassFilter})${notPersisted > 0 ? ` — ⚠️ ${notPersisted} reset NON persistés (fichier de requêtes indisponible) : le leader ne les verra pas.` : ` — ${persisted} reset+retry délégués au leader (consommés à son prochain tick, ≤ 5 min).`}`;

                return {
                    isError: !isDryRun && notPersisted > 0,
                    content: [{
                        type: 'text',
                        text: JSON.stringify({
                            action: 'cleanup_failed',
                            mode: isDryRun ? 'dry_run' : 'executed',
                            error_class: errorClassFilter,
                            max_cleanup_tasks: maxCleanup,
                            candidates_count: candidates.length,
                            by_class: byClass,
                            permanent_candidates: permanentCandidateCount,
                            transient_candidates: transientCandidateCount,
                            reset_count: isDryRun ? 0 : reset,
                            dead_lettered_count: isDryRun ? 0 : deadLettered,
                            reset_for_retry_count: isDryRun ? 0 : resetForRetry,
                            persistence_mode: isDryRun ? undefined : persistenceMode,
                            persisted: isDryRun ? undefined : persisted,
                            not_persisted: isDryRun ? undefined : notPersisted,
                            reset_task_ids: isDryRun ? undefined : (locallyResetIds.length > 0 ? locallyResetIds : undefined),
                            note: errorClassFilter === 'auth_failed' && !isDryRun
                                ? 'auth_failed tasks were reset. They will re-fail until the API key is fixed — rotate the key BEFORE running cleanup_failed error_class=auth_failed to avoid churn.'
                                : undefined,
                            summary,
                        }, null, 2)
                    }]
                };
            } catch (error: any) {
                return {
                    isError: true,
                    content: [{ type: 'text', text: `Erreur lors du cleanup_failed: ${error.message}` }]
                };
            }
        }

        case 'tool_usage_stats': {
            // #2336 D2: Parse tool calls directly from the JSONL transcripts (Roo + Claude Code)
            // Previous implementation queried Qdrant for chunk_type=tool_interaction which
            // returned 0 results (ChunkExtractor never populates msg.tool_calls).
            // #5108: the scan itself lives in runToolUsageScan — bounded synchronous
            // pass, honest freshness state, background completion.
            try {
                // Resolve date range
                const endDate = args.end_date ? new Date(args.end_date) : new Date();
                const defaultStart = new Date(endDate);
                // UTC arithmetic, matching the UTC formatting below
                // (toISOString().slice(0,10)). Local setDate() here produced a
                // 29-day window whenever the span straddled a DST transition and
                // the call ran before the local/UTC day boundary agreed — the
                // start formatted one UTC day earlier (CI red on 28/10, 01:0x
                // local, window 30/09→28/10).
                defaultStart.setUTCDate(defaultStart.getUTCDate() - 28); // 4 weeks
                const startDate = args.start_date ? new Date(args.start_date) : defaultStart;

                if (isNaN(startDate.getTime()) || isNaN(endDate.getTime())) {
                    return { isError: true, content: [{ type: 'text', text: 'Invalid start_date or end_date format. Use ISO 8601 or YYYY-MM-DD.' }] };
                }

                // #5108: save_snapshot asks for a complete pass and must not re-save
                // a previous measurement, so it waits for any background rescan first.
                if (args.requireCompleteScan) await settleToolUsageRefresh();
                const scan = await runToolUsageScan({ complete: args.requireCompleteScan === true });
                const mergedPerDay = scan.mergedPerDay;
                const filesScanned = scan.filesScanned;
                const cacheHits = scan.cacheHits;
                const cacheMisses = scan.cacheMisses;
                let totalCalls = 0;

                // --- Finalize aggregates from the merged per-day buckets ---
                const agg = aggregateToolUsage(mergedPerDay, startDate, endDate);
                const toolCounts = agg.toolCounts;
                const weeklyBuckets = agg.weeklyBuckets;
                const rawVariants = agg.rawVariants;
                const sourceCounts = agg.sourceCounts;
                const downstreamActionCounts = agg.downstreamActionCounts;
                const errorCounts = agg.errorCounts;
                const retryCounts = agg.retryCounts;
                totalCalls = agg.totalCalls;

                // #4985: fold the rule counts into the class partition. The sum of
                // the classes is the tool's error count by construction (one rule
                // per counted error). Two retry figures, because one number
                // cannot say both things: `retries` counts the calls that came
                // right after an error — retry_rate_after_error is per 100 errors
                // of the class and has no upper bound (a parallel batch of N
                // calls of the tool after one error counts N retries);
                // `errors_retried` counts the errors a retry followed, at most
                // once each, so its share is bounded by 100.
                type ClassRow = {
                    errors: number;
                    retries: number;
                    retry_rate_after_error: number;
                    errors_retried: number;
                    errors_retried_pct: number;
                };
                const partitionByClass = (
                    ruleErrors: Record<string, number>,
                    ruleRetries: Record<string, number>,
                    ruleRetried: Record<string, number>,
                ): { classes: Partial<Record<ToolErrorClass, ClassRow>>; sum: number; retries: number } => {
                    const errorsByClass: Partial<Record<ToolErrorClass, number>> = {};
                    const retriesByClass: Partial<Record<ToolErrorClass, number>> = {};
                    const retriedByClass: Partial<Record<ToolErrorClass, number>> = {};
                    let sum = 0;
                    let retries = 0;
                    for (const [rule, n] of Object.entries(ruleErrors)) {
                        const cls = getToolErrorRuleClass(rule);
                        errorsByClass[cls] = (errorsByClass[cls] || 0) + n;
                        retriesByClass[cls] = (retriesByClass[cls] || 0) + (ruleRetries[rule] || 0);
                        // An error is retried at most once: the clamp is a guard
                        // the scan never needs, not a correction.
                        retriedByClass[cls] = (retriedByClass[cls] || 0) + Math.min(ruleRetried[rule] || 0, n);
                        sum += n;
                        retries += ruleRetries[rule] || 0;
                    }
                    const classes: Partial<Record<ToolErrorClass, ClassRow>> = {};
                    for (const cls of TOOL_ERROR_CLASSES) {
                        const errors = errorsByClass[cls] || 0;
                        if (!errors) continue;
                        const classRetries = retriesByClass[cls] || 0;
                        const classRetried = retriedByClass[cls] || 0;
                        classes[cls] = {
                            errors,
                            retries: classRetries,
                            retry_rate_after_error: +((classRetries / errors) * 100).toFixed(1),
                            errors_retried: classRetried,
                            errors_retried_pct: +((classRetried / errors) * 100).toFixed(1),
                        };
                    }
                    return { classes, sum, retries };
                };

                // Sort tools by count descending
                const sortedTools = Object.entries(toolCounts)
                    .sort((a, b) => b[1] - a[1])
                    .map(([name, count]) => ({
                        tool_name: name,
                        calls: count,
                        raw_variants: Object.entries(rawVariants[name] || {})
                            .sort((a, b) => b[1] - a[1])
                            .map(([rawName, rawCount]) => ({ raw_name: rawName, calls: rawCount })),
                        errors: errorCounts[name] || 0,
                        // #3381 D2: no error rate published below MIN_CALLS_FOR_ERROR_RATE
                        // calls on the window — a rate on a tiny sample is noise (1/7 → "57.1%").
                        error_rate: count >= MIN_CALLS_FOR_ERROR_RATE ? +((errorCounts[name] || 0) / count * 100).toFixed(1) : null,
                        retries: retryCounts[name] || 0,
                        retry_rate: count > 0 ? +((retryCounts[name] || 0) / count * 100).toFixed(1) : 0,
                        downstream_actions: downstreamActionCounts[name] || 0,
                        downstream_action_rate: count > 0 ? +((downstreamActionCounts[name] || 0) / count * 100).toFixed(1) : 0,
                        // #4985: partition of THIS tool's errors by class.
                        ...(() => {
                            const { classes, sum, retries } = partitionByClass(
                                agg.errorRuleCounts[name] || {}, agg.retryRuleCounts[name] || {}, agg.errorRuleRetriedCounts[name] || {},
                            );
                            if (sum <= 0) return {};
                            // A retry whose error falls outside the window is
                            // in the tool's own retry count and in no class:
                            // the difference is published, not hidden.
                            return { error_classes: classes, error_class_sum: sum, retries_unattributed: Math.max(0, (retryCounts[name] || 0) - retries) };
                        })(),
                    }));

                // #4985: fleet-wide partition, and the rules behind it. Summed per
                // rule across tools first — a rule shared by several tools adds up.
                const globalRuleErrors: Record<string, number> = {};
                const globalRuleRetries: Record<string, number> = {};
                const globalRuleRetried: Record<string, number> = {};
                for (const ruleMap of Object.values(agg.errorRuleCounts)) {
                    for (const [rule, n] of Object.entries(ruleMap)) globalRuleErrors[rule] = (globalRuleErrors[rule] || 0) + n;
                }
                for (const ruleMap of Object.values(agg.retryRuleCounts)) {
                    for (const [rule, n] of Object.entries(ruleMap)) globalRuleRetries[rule] = (globalRuleRetries[rule] || 0) + n;
                }
                for (const ruleMap of Object.values(agg.errorRuleRetriedCounts)) {
                    for (const [rule, n] of Object.entries(ruleMap)) globalRuleRetried[rule] = (globalRuleRetried[rule] || 0) + n;
                }
                const globalPartition = partitionByClass(globalRuleErrors, globalRuleRetries, globalRuleRetried);
                const errorClassTotals: Record<string, ClassRow> = {};
                for (const cls of TOOL_ERROR_CLASSES) {
                    const errors = globalPartition.classes[cls]?.errors || 0;
                    const retries = globalPartition.classes[cls]?.retries || 0;
                    const retried = globalPartition.classes[cls]?.errors_retried || 0;
                    errorClassTotals[cls] = {
                        errors,
                        retries,
                        retry_rate_after_error: errors > 0 ? +((retries / errors) * 100).toFixed(1) : 0,
                        errors_retried: retried,
                        errors_retried_pct: errors > 0 ? +((retried / errors) * 100).toFixed(1) : 0,
                    };
                }
                const retriesUnattributedTotal = Math.max(
                    0,
                    Object.values(retryCounts).reduce((s, n) => s + n, 0) - globalPartition.retries,
                );
                const errorRuleTotals = Object.entries(globalRuleErrors)
                    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
                    .map(([rule, errors]) => ({
                        rule,
                        class: getToolErrorRuleClass(rule),
                        errors,
                        retries: globalRuleRetries[rule] || 0,
                        errors_retried: globalRuleRetried[rule] || 0,
                    }));

                // #4985: tool_name also asks for ONE tool's errors by rule — the
                // evidence behind its class partition.
                const textScope = args.tool_name ? normalizeToolName(args.tool_name) : '';
                const toolErrorRules = textScope
                    ? Object.entries(agg.errorRuleCounts[textScope] || {})
                        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
                        .map(([rule, errors]) => ({
                            rule,
                            class: getToolErrorRuleClass(rule),
                            errors,
                            retries: agg.retryRuleCounts[textScope]?.[rule] || 0,
                            errors_retried: agg.errorRuleRetriedCounts[textScope]?.[rule] || 0,
                        }))
                    : [];

                // #4985: the texts no rule classified. Opt-in (error_texts): a tool
                // result text is session content, and the weekly snapshot this tool
                // feeds is written to shared storage — texts stay out of it by
                // default, and the credential shapes are masked in any case. The
                // listing is capped, so tool_name narrows it to one tool's texts
                // (and the total it reports follows the same scope).
                const unclassifiedRows = Object.entries(agg.unclassifiedTexts)
                    .filter(([toolName]) => !textScope || toolName === textScope)
                    .flatMap(([toolName, textMap]) => Object.entries(textMap).map(([text, count]) => ({ tool_name: toolName, text, count })))
                    .sort((a, b) => b.count - a.count || a.tool_name.localeCompare(b.tool_name) || a.text.localeCompare(b.text));
                const unclassifiedErrorsTotal = Object.entries(agg.unclassifiedTexts)
                    .filter(([toolName]) => !textScope || toolName === textScope)
                    .reduce((s, [, textMap]) => s + Object.values(textMap).reduce((t, n) => t + n, 0), 0);
                const unclassifiedErrorsListed = args.error_texts === true
                    ? unclassifiedRows.slice(0, UNCLASSIFIED_LIST_CAP).map(r => ({ ...r, text: maskToolErrorText(r.text) }))
                    : [];
                // A capped listing must never read as the whole population, and
                // neither must a listing where a guard folded texts into the
                // overflow key: the flag says at least one unclassified error
                // has no text line of its own.
                const unclassifiedErrorsTruncated = args.error_texts === true && (
                    unclassifiedRows.length > unclassifiedErrorsListed.length
                    || unclassifiedRows.some(r => r.text === UNCLASSIFIED_OVERFLOW_KEY)
                );

                // #4691: signal calls to a tool that does not exist on this server.
                // normalizeToolName drops the server prefix (and must stay untouched — its
                // source keys the per-file cache, #753), so a call to
                // `mcp__roo-state-manager__CronList` — no such tool here — folds into the
                // `CronList` counts as if the built-in tool had been called, and nothing in
                // the output says the call could not resolve. Raw names survive in
                // rawVariants: flag every raw name under this server's prefix whose tool
                // part is absent from allToolDefinitions. Detection lives at render time;
                // counting is unchanged.
                // #5914 (#2190, step 4): the server is split into two entry points, so the
                // same tools are served under `mcp__vibesync__*` and
                // `mcp__vibe-conversations__*` once a seat has switched. The prefix is read
                // from the raw name itself: one list of server prefixes, the tool part is
                // what follows the prefix the raw name carries.
                const SERVER_TOOL_PREFIXES = [
                    'mcp__vibesync__',
                    'mcp__vibe-conversations__',
                    'mcp__roo-state-manager__',
                ] as const;
                const knownServerToolNames = new Set(allToolDefinitions.map((d) => d.name));
                const unknownServerToolCounts: Record<string, number> = {};
                for (const rawMap of Object.values(rawVariants)) {
                    for (const [rawName, rawCount] of Object.entries(rawMap)) {
                        const serverPrefix = SERVER_TOOL_PREFIXES.find((prefix) => rawName.startsWith(prefix));
                        if (!serverPrefix) continue;
                        if (knownServerToolNames.has(rawName.slice(serverPrefix.length))) continue;
                        unknownServerToolCounts[rawName] = (unknownServerToolCounts[rawName] || 0) + rawCount;
                    }
                }
                const unknownServerTools = Object.entries(unknownServerToolCounts)
                    .sort((a, b) => b[1] - a[1])
                    .map(([rawName, calls]) => ({ raw_name: rawName, calls }));
                const unknownServerToolsTotal = unknownServerTools.reduce((s, t) => s + t.calls, 0);

                // Sort weeks chronologically
                const sortedWeeks = Object.entries(weeklyBuckets)
                    .sort((a, b) => a[0].localeCompare(b[0]))
                    .map(([week, tools]) => ({
                        week,
                        total_calls: Object.values(tools).reduce((s, c) => s + c, 0),
                        top_tools: Object.entries(tools)
                            .sort((a, b) => b[1] - a[1])
                            .slice(0, 10)
                            .map(([name, count]) => ({ tool_name: name, calls: count })),
                    }));

                return {
                    isError: false,
                    content: [{
                        type: 'text',
                        text: JSON.stringify({
                            action: 'tool_usage_stats',
                            method: 'jsonl_scan',
                            date_range: {
                                start: startDate.toISOString().slice(0, 10),
                                end: endDate.toISOString().slice(0, 10),
                                weeks: sortedWeeks.length,
                            },
                            files_scanned: filesScanned,
                            cache_hits: cacheHits,
                            cache_misses: cacheMisses,
                            // #5108: what this answer is. `fresh` = every discovered
                            // file matched its cache entry at call time; `stale` =
                            // full coverage from a previous pass, some entries
                            // outdated; `partial` = some files have no cached
                            // aggregates at all (a total here UNDERCOUNTS);
                            // `computing` = nothing served yet. `as_of` is when the
                            // last complete scan finished. A background rescan
                            // (`rescan`) completes the pass either way.
                            state: scan.state,
                            as_of: scan.asOf,
                            files_pending: scan.filesPending,
                            files_missing: scan.filesMissing,
                            // #5292: files known to be unreadable as a whole
                            // (invalid JSON). Their content is absent from the
                            // totals by construction — `state` stays `fresh`,
                            // this count says why.
                            files_unreadable: scan.filesUnreadable,
                            rescan: scan.rescan,
                            total_tool_calls: totalCalls,
                            unique_tools: Object.keys(toolCounts).length,
                            source_distribution: sourceCounts,
                            unknown_server_tools: unknownServerTools,
                            unknown_server_tools_total: unknownServerToolsTotal,
                            // #4985: the partition of the window's errors by class,
                            // and the rules behind it.
                            error_class_totals: errorClassTotals,
                            error_class_sum: globalPartition.sum,
                            // Retries in the window whose error is outside it.
                            retries_unattributed_total: retriesUnattributedTotal,
                            errors_total: Object.values(errorCounts).reduce((s, c) => s + c, 0),
                            error_rule_totals: errorRuleTotals,
                            tool_error_rules_scope: textScope || null,
                            tool_error_rules: toolErrorRules,
                            unclassified_errors_total: unclassifiedErrorsTotal,
                            unclassified_errors_scope: textScope || 'all tools',
                            unclassified_errors_listed: unclassifiedErrorsListed,
                            unclassified_errors_truncated: unclassifiedErrorsTruncated,
                            tools: sortedTools,
                            weekly_trend: sortedWeeks,
                            summary: `${totalCalls} tool calls across ${Object.keys(toolCounts).length} tools, ${sortedWeeks.length} weeks (${startDate.toISOString().slice(0, 10)} → ${endDate.toISOString().slice(0, 10)}). Errors: ${Object.values(errorCounts).reduce((s, c) => s + c, 0)}, Retries: ${Object.values(retryCounts).reduce((s, c) => s + c, 0)}, Downstream actions: ${Object.values(downstreamActionCounts).reduce((s, c) => s + c, 0)}, Unknown server tools: ${unknownServerToolsTotal}` +
                                (scan.state === 'fresh'
                                    ? ''
                                    : ` [${scan.state}: ${scan.filesPending} file(s) pending, ${scan.filesMissing} never scanned; as of ${scan.asOf ?? 'never'}; a background rescan ${scan.rescan === 'none' ? 'was not started' : scan.rescan === 'deferred' ? 'is deferred: the last one ended under 5 min ago' : scan.rescan}]`) +
                                // #5292: `fresh` describes what CAN be read; a file
                                // whose content is absent by construction still
                                // undercounts the totals, and the text says so.
                                (scan.filesUnreadable > 0
                                    ? ` [${scan.filesUnreadable} file(s) unreadable as a whole: their content is absent from the totals]`
                                    : ''),
                        }, null, 2)
                    }]
                };
            } catch (error: any) {
                return {
                    isError: true,
                    content: [{ type: 'text', text: `Error during tool_usage_stats: ${error.message}` }]
                };
            }
        }

        // #2336 D3: Persist weekly tool_usage_stats snapshot to shared storage
        case 'save_snapshot': {
            const fs = await import('fs/promises');
            const os = await import('os');

            try {
                // 1. Compute tool_usage_stats by recursing into the handler.
                // #5108: requireCompleteScan — a snapshot is a measurement, never a
                // re-save of a stale (or empty) answer the interactive budget allowed.
                const statsResult = await handleRooSyncIndexing(
                    { action: 'tool_usage_stats', start_date: args.start_date, end_date: args.end_date, requireCompleteScan: true },
                    conversationCache, ensureCacheFreshCallback, saveSkeletonCallback, qdrantIndexQueue, setQdrantIndexingEnabled, rebuildHandler, indexingState,
                );
                if (statsResult.isError) return statsResult;

                // 2. Determine snapshot path
                const sharedPath = getSharedStatePath();
                const snapshotsDir = path.join(sharedPath, 'tool-usage-snapshots');
                ensureStoreSubdir(sharedPath, 'tool-usage-snapshots');

                // #3027: lowercase the hostname so filenames (and the per-machine
                // grouping in trend_report) are case-insensitive. Pre-fix, ai-01
                // wrote `MyIA-AI-01-*` (os.hostname mixed case) which ASCII-sorts
                // BEFORE lowercase prefixes — making every ai-01 snapshot invisible
                // to trend_report's slice(-2). trend_report still tolerates legacy
                // mixed-case filenames at read time.
                const hostname = os.hostname().toLowerCase();
                const now = new Date();
                const dateStr = now.toISOString().slice(0, 10);
                const filename = `${hostname}-${dateStr}.json`;
                const snapshotPath = path.join(snapshotsDir, filename);

                // 3. Enrich with metadata — safely extract text from CallToolResult
                const textContent = statsResult.content.find((c: any) => c.type === 'text');
                if (!textContent || !('text' in textContent)) {
                    return { isError: true, content: [{ type: 'text', text: 'tool_usage_stats returned no text content' }] };
                }
                const parsed = JSON.parse((textContent as any).text);
                // jsboige-mcp-servers#2091: an unbounded pass is not always a
                // complete one — a file nobody can read stays pending. Saved as
                // `saved`/`weekly_baseline`, such a snapshot undercounts and, as
                // a baseline, turns the next cycle's real count into growth. The
                // numbers are still kept (a seat's only measurement of the
                // week), under their own status and type, the state echoed;
                // trend_report leaves them out of its comparisons.
                const scanState: string = typeof parsed.state === 'string' ? parsed.state : 'fresh';
                const scanFresh = scanState === 'fresh';
                const snapshot = {
                    ...parsed,
                    snapshot_metadata: {
                        machine: hostname,
                        captured_at: now.toISOString(),
                        snapshot_type: scanFresh ? 'weekly_baseline' : 'partial_measurement',
                        state: scanState,
                        as_of: parsed.as_of ?? null,
                    },
                };

                // ms#2319 follow-up (review, point 2): the file name is per machine
                // and per day, so a second save_snapshot the same day overwrites the
                // first. A partial scan must not replace a complete snapshot — the
                // seat would lose its weekly comparison point. The state is read as
                // trend_report reads it (declared state, else legacy = fresh); a
                // file that cannot be read is not known to be complete, so the
                // partial is written, as before.
                let keptExisting: { filename: string; state: string; captured_at: string | null } | null = null;
                if (!scanFresh) {
                    try {
                        const existing = JSON.parse(await fs.readFile(snapshotPath, 'utf-8'));
                        const declared = existing?.snapshot_metadata?.state ?? existing?.state;
                        const existingState = typeof declared === 'string' ? declared : 'fresh';
                        if (existingState === 'fresh') {
                            keptExisting = {
                                filename,
                                state: existingState,
                                captured_at: typeof existing?.snapshot_metadata?.captured_at === 'string'
                                    ? existing.snapshot_metadata.captured_at
                                    : null,
                            };
                        }
                    } catch { /* no same-day snapshot (ENOENT) or unreadable: the partial is written, as before */ }
                }

                if (!keptExisting) {
                    // roo-extensions#6053: two processes saving the same day write
                    // the same file. In place, the shorter document left the tail of
                    // the longer one behind it: no longer JSON. Written aside, then
                    // renamed: a reader sees one whole document or the other.
                    const tmpPath = `${snapshotPath}.${(await import('crypto')).randomUUID()}.tmp`;
                    try {
                        await fs.writeFile(tmpPath, JSON.stringify(snapshot, null, 2), 'utf-8');
                        await fs.rename(tmpPath, snapshotPath);
                    } catch (writeError) {
                        await fs.unlink(tmpPath).catch(() => { /* never created, or already renamed */ });
                        throw writeError;
                    }
                }

                // 4. List existing snapshots
                let existingFiles: string[] = [];
                try { existingFiles = (await fs.readdir(snapshotsDir)).filter(f => f.endsWith('.json')).sort(); } catch { /* empty */ }

                return {
                    isError: false,
                    content: [{
                        type: 'text',
                        text: JSON.stringify({
                            action: 'save_snapshot',
                            status: scanFresh ? 'saved' : 'saved-partial',
                            path: snapshotPath,
                            filename,
                            state: scanState,
                            as_of: parsed.as_of ?? null,
                            files_pending: parsed.files_pending ?? null,
                            files_missing: parsed.files_missing ?? null,
                            total_tool_calls: parsed.total_tool_calls,
                            unique_tools: parsed.unique_tools,
                            date_range: parsed.date_range,
                            total_snapshots: existingFiles.length,
                            all_snapshots: existingFiles,
                            kept_existing: keptExisting,
                            ...(keptExisting ? {
                                note: `Kept the complete snapshot already saved for ${dateStr} (${keptExisting.filename}): the scan was ${scanState}, and a partial snapshot does not replace a complete one.`,
                            } : {}),
                        }, null, 2),
                    }],
                };
            } catch (error: any) {
                return {
                    isError: true,
                    content: [{ type: 'text', text: `Error during save_snapshot: ${error.message}` }],
                };
            }
        }

        // #2336 D3: Generate trend report comparing snapshots
        case 'trend_report': {
            const fs = await import('fs/promises');

            try {
                const sharedPath = getSharedStatePath();
                const snapshotsDir = path.join(sharedPath, 'tool-usage-snapshots');

                // Load all snapshot filenames.
                let files: string[];
                try { files = (await fs.readdir(snapshotsDir)).filter(f => f.endsWith('.json')); } catch {
                    return {
                        isError: true,
                        content: [{ type: 'text', text: 'No snapshots found. Run save_snapshot first.' }],
                    };
                }

                if (files.length < 1) {
                    return {
                        isError: true,
                        content: [{ type: 'text', text: 'No snapshots found. Run save_snapshot first.' }],
                    };
                }

                // jsboige-mcp-servers#2091: a snapshot whose scan was not fresh
                // undercounts — as a comparison point it turns the next cycle's
                // real count into growth. Read before the filename selection:
                // a machine whose only snapshots are partial has NO comparable
                // points at all, rather than two points one of which is later
                // dropped. An absent field is a snapshot from before #2091:
                // legacy, treated as fresh, as today.
                // roo-extensions#6053: a file that cannot be read or parsed is no
                // comparison point either. Selected, it failed the whole report —
                // one damaged file of one seat hid the eight others.
                const isComparableSnapshot = async (f: string): Promise<{ filename: string; state: string; fresh: boolean }> => {
                    try {
                        const raw = JSON.parse(await fs.readFile(path.join(snapshotsDir, f), 'utf-8'));
                        const declared = raw?.snapshot_metadata?.state ?? raw?.state;
                        const state = typeof declared === 'string' ? declared : 'fresh';
                        return { filename: f, state, fresh: state === 'fresh' };
                    } catch {
                        return { filename: f, state: 'unreadable', fresh: false };
                    }
                };
                const freshness = new Map((await Promise.all(files.map(isComparableSnapshot))).map((r) => [r.filename, r]));
                const skippedSnapshots = files.filter((f) => !freshness.get(f)!.fresh)
                    .map((f) => `${f} (state=${freshness.get(f)!.state})`);
                const skippedLine = skippedSnapshots.length > 0
                    ? `**Not comparable (scan state, #2091):** ${skippedSnapshots.join(', ')}`
                    : null;

                // #3027: select the two most recent snapshots OF THE SAME MACHINE.
                // The previous logic sorted filenames lexicographically then took
                // slice(-2). Because the filename starts with the machineId, that
                // sorted by machine first (and was further defeated by `os.hostname()`
                // mixed case — `MyIA-AI-01` ASCII-sorts before lowercase prefixes,
                // so ai-01 snapshots were never in slice(-2)). On the 7-file corpus
                // observed on ai-01 at cycle 111, that picked 06-04 → 06-17 (the
                // two OLDEST) instead of any 08-03 snapshot. Fix: parse machineId
                // and date from the filename, group by machineId (lowercased so
                // legacy mixed-case files still cluster), sort each group
                // chronologically, and pick the machine whose latest snapshot is
                // the newest among machines with ≥2 snapshots.
                type ParsedFile = { filename: string; machineId: string; date: string };
                const filenameRe = /^(.+)-(\d{4}-\d{2}-\d{2})\.json$/;
                const parsed: ParsedFile[] = [];
                const unparsed: string[] = [];
                for (const f of files) {
                    const m = f.match(filenameRe);
                    if (m) {
                        if (freshness.get(f)?.fresh) parsed.push({ filename: f, machineId: m[1].toLowerCase(), date: m[2] });
                        // else: dated, read, not comparable — listed below, never a comparison point
                    } else unparsed.push(f);
                }

                const byMachine = new Map<string, ParsedFile[]>();
                for (const p of parsed) {
                    const list = byMachine.get(p.machineId) ?? [];
                    list.push(p);
                    byMachine.set(p.machineId, list);
                }
                for (const list of byMachine.values()) {
                    list.sort((a, b) => a.date.localeCompare(b.date));
                }

                // #2336 D3/D5: fleet-wide aggregate view — per-machine cycle-over-
                // cycle table PLUS a merged fleet trend, so ONE artifact answers
                // "did tool usage and utility go up fleet-wide since last cycle".
                // Only machines with ≥2 snapshots contribute to the fleet delta
                // (like-for-like machine set); single-snapshot machines are listed
                // as baseline-only instead of silently inflating the fleet trend.
                if (args.fleet) {
                    type MachineSnapshot = { machineId: string; latestFile: string; previousFile?: string; latest: any; previous?: any };
                    const machineSnapshots: MachineSnapshot[] = [];
                    for (const [machineId, list] of Array.from(byMachine.entries()).sort((a, b) => a[0].localeCompare(b[0]))) {
                        const latestFile = list[list.length - 1].filename;
                        const previousFile = list.length >= 2 ? list[list.length - 2].filename : undefined;
                        const latest = JSON.parse(await fs.readFile(path.join(snapshotsDir, latestFile), 'utf-8'));
                        const previous = previousFile
                            ? JSON.parse(await fs.readFile(path.join(snapshotsDir, previousFile), 'utf-8'))
                            : undefined;
                        machineSnapshots.push({ machineId, latestFile, previousFile, latest, previous });
                    }

                    const lines: string[] = [];
                    lines.push(`# Tool Usage Trend Report — FLEET`);
                    lines.push(``);
                    lines.push(`**Generated:** ${new Date().toISOString().slice(0, 10)}`);
                    lines.push(`**Snapshots:** ${files.length} total, ${byMachine.size} machines`);
                    if (skippedLine) lines.push(skippedLine);
                    lines.push(`**Mode:** fleet aggregate — each machine compares its two most recent snapshots (trailing 4-week window each)`);
                    lines.push(``);

                    // --- Per-machine cycle-over-cycle ---
                    lines.push(`## Per-Machine Cycle-over-Cycle`);
                    lines.push(``);
                    lines.push(`| Machine | Compared snapshots | Prev calls | Latest calls | Change |`);
                    lines.push(`|---------|--------------------|-----------:|-------------:|--------|`);
                    for (const ms of machineSnapshots) {
                        const latestCalls: number | 'n/a' =
                            typeof ms.latest?.total_tool_calls === 'number' ? ms.latest.total_tool_calls : 'n/a';
                        if (ms.previous && typeof ms.previous.total_tool_calls === 'number' && typeof latestCalls === 'number') {
                            const diff = latestCalls - ms.previous.total_tool_calls;
                            const arrow = diff > 0 ? `↑+${diff}` : diff < 0 ? `↓${diff}` : `→`;
                            lines.push(`| ${ms.machineId} | ${ms.previousFile} → ${ms.latestFile} | ${ms.previous.total_tool_calls} | ${latestCalls} | ${arrow} |`);
                        } else {
                            lines.push(`| ${ms.machineId} | ${ms.latestFile} (baseline only) | — | ${latestCalls} | baseline |`);
                        }
                    }
                    lines.push(``);

                    // --- Fleet aggregate over the comparable set ---
                    // Review #1190 (minor 1): same predicate as the per-machine
                    // delta row — a `previous` without a numeric total renders
                    // "baseline only" in the table and must stay out of the sums
                    // (prevTotal += 0 would swing the fleet delta by that volume).
                    const isComparable = (ms: MachineSnapshot) =>
                        typeof ms.previous?.total_tool_calls === 'number' && typeof ms.latest?.total_tool_calls === 'number';
                    const comparable = machineSnapshots.filter(isComparable);
                    const baselineOnlyMachines = machineSnapshots.filter(ms => !isComparable(ms));
                    lines.push(`## Fleet Aggregate (${comparable.length} comparable machine${comparable.length === 1 ? '' : 's'})`);
                    lines.push(``);
                    if (comparable.length === 0) {
                        lines.push(`No machine has ≥2 snapshots yet — fleet baseline only.`);
                        lines.push(`Run save_snapshot weekly on each machine to build the trend.`);
                    } else {
                        lines.push(`Delta computed over machines with ≥2 snapshots only (like-for-like): ${comparable.map(ms => ms.machineId).join(', ')}.`);
                        if (baselineOnlyMachines.length > 0) {
                            lines.push(`Baseline-only (excluded from delta): ${baselineOnlyMachines.map(ms => ms.machineId).join(', ')}.`);
                        }
                        lines.push(``);
                        const arrow = (n: number) => n > 0 ? `↑+${n}` : n < 0 ? `↓${n}` : `→`;
                        const prevTotal = comparable.reduce((s, ms) => s + (ms.previous?.total_tool_calls ?? 0), 0);
                        const latestTotal = comparable.reduce((s, ms) => s + (ms.latest?.total_tool_calls ?? 0), 0);
                        const unionTools = (side: 'previous' | 'latest') => new Set(comparable.flatMap(ms =>
                            Array.isArray(ms[side]?.tools) ? ms[side].tools.map((t: any) => t.tool_name) : []
                        )).size;
                        lines.push(`| Metric | Previous (fleet) | Latest (fleet) | Change |`);
                        lines.push(`|--------|----------------:|---------------:|--------|`);
                        lines.push(`| Total calls | ${prevTotal} | ${latestTotal} | ${arrow(latestTotal - prevTotal)} |`);
                        lines.push(`| Unique tools (union) | ${unionTools('previous')} | ${unionTools('latest')} | ${arrow(unionTools('latest') - unionTools('previous'))} |`);
                        lines.push(``);

                        // --- Per-tool fleet trend (top 20 by latest fleet calls) ---
                        // Merge per-machine tool entries: counts summed, rates call-weighted
                        // from the sums. #3381: fleet error rate respects
                        // MIN_CALLS_FOR_ERROR_RATE on the summed calls. #2623: snapshots
                        // without a `.tools` array (older schema) are skipped, not fatal.
                        const mergeTools = (side: 'previous' | 'latest') => {
                            const acc = new Map<string, { calls: number; errors: number; retries: number; downstream: number }>();
                            for (const ms of comparable) {
                                const tools = ms[side]?.tools;
                                if (!Array.isArray(tools)) continue;
                                for (const t of tools) {
                                    if (!t || typeof t.tool_name !== 'string') continue;
                                    const e = acc.get(t.tool_name) ?? { calls: 0, errors: 0, retries: 0, downstream: 0 };
                                    e.calls += typeof t.calls === 'number' ? t.calls : 0;
                                    e.errors += typeof t.errors === 'number' ? t.errors : 0;
                                    e.retries += typeof t.retries === 'number' ? t.retries : 0;
                                    e.downstream += typeof t.downstream_actions === 'number' ? t.downstream_actions : 0;
                                    acc.set(t.tool_name, e);
                                }
                            }
                            return acc;
                        };
                        const fleetPrev = mergeTools('previous');
                        const fleetLatest = mergeTools('latest');
                        const rate = (num: number, den: number) => den > 0 ? +((num / den) * 100).toFixed(1) : 0;
                        const rows = Array.from(fleetLatest.entries())
                            .sort((a, b) => b[1].calls - a[1].calls)
                            .slice(0, 20)
                            .map(([name, l]) => {
                                const p = fleetPrev.get(name);
                                const callsArrow = p ? (l.calls > p.calls ? '↑' : l.calls < p.calls ? '↓' : '→') : '🆕';
                                const errRate = l.calls >= MIN_CALLS_FOR_ERROR_RATE ? rate(l.errors, l.calls) : null;
                                const prevErrRate = p && p.calls >= MIN_CALLS_FOR_ERROR_RATE ? rate(p.errors, p.calls) : null;
                                const errArrow = p && errRate != null && prevErrRate != null
                                    ? (errRate > prevErrRate ? '↑' : errRate < prevErrRate ? '↓' : '→')
                                    : '-';
                                const retryRate = rate(l.retries, l.calls);
                                const prevRetryRate = p ? rate(p.retries, p.calls) : null;
                                const retryArrow = p && prevRetryRate != null
                                    ? (retryRate > prevRetryRate ? '↑' : retryRate < prevRetryRate ? '↓' : '→')
                                    : '-';
                                return `| ${name} | ${l.calls} | ${callsArrow} | ${errRate ?? 'n/a'}${errRate != null ? '%' : ''} | ${errArrow} | ${retryRate}% | ${retryArrow} | ${rate(l.downstream, l.calls)}% |`;
                            });
                        lines.push(`## Per-Tool Fleet Trend (Top 20 by latest fleet calls)`);
                        lines.push(``);
                        lines.push(`| Tool | Calls | Trend | Err% | Trend | Retry% | Trend | DwnAct% |`);
                        lines.push(`|------|------:|-------|-----:|-------|-------:|-------|--------:|`);
                        lines.push(...rows);
                    }
                    lines.push(``);

                    // All snapshots
                    lines.push(`## Available Snapshots (${files.length})`);
                    lines.push(``);
                    for (const f of files) {
                        lines.push(`- ${f}`);
                    }

                    // #2336 D3: persist the fleet report as a stable MD artifact
                    // next to the snapshots — the tool result is ephemeral, the
                    // file is the "ONE artifact the user can look at", refreshed
                    // by each fleet:true call. Write failure degrades to a note
                    // (the returned report stays authoritative), never an error.
                    const reportPath = path.join(snapshotsDir, 'trend-report-fleet.md');
                    let persistNote = `**Persisted artifact:** ${reportPath} — refreshed by each fleet:true call.`;
                    try {
                        await fs.writeFile(reportPath, `${lines.join('\n')}\n${persistNote}\n`, 'utf-8');
                    } catch (persistError: any) {
                        persistNote = `⚠️ Artifact NOT persisted (${persistError.message}) — report returned, nothing written to disk.`;
                    }
                    lines.push(``);
                    lines.push(persistNote);

                    return {
                        isError: false,
                        content: [{
                            type: 'text',
                            text: lines.join('\n'),
                        }],
                    };
                }

                // Pick the machine: newest `latest-snapshot date` wins; ties broken
                // by machineId asc (deterministic). Only machines with ≥2 snapshots
                // are eligible — comparison needs two points.
                let chosenMachine: string | null = null;
                let chosen: ParsedFile[] = [];
                const candidateMachines = Array.from(byMachine.entries())
                    .filter(([, list]) => list.length >= 2)
                    .sort((a, b) => {
                        const aL = a[1][a[1].length - 1].date;
                        const bL = b[1][b[1].length - 1].date;
                        if (aL !== bL) return bL.localeCompare(aL); // newest first
                        return a[0].localeCompare(b[0]);
                    });
                if (candidateMachines.length > 0) {
                    chosenMachine = candidateMachines[0][0];
                    chosen = candidateMachines[0][1];
                }

                let toLoad: string[];
                let baselineOnly = false;
                let selectionReason: string;
                if (chosen.length >= 2) {
                    toLoad = [chosen[chosen.length - 2].filename, chosen[chosen.length - 1].filename];
                    selectionReason = `machine ${chosenMachine} (newest latest-snapshot date among machines with ≥2 snapshots)`;
                } else if (parsed.length > 0) {
                    // No machine has ≥2 snapshots — fall back to the single most recent.
                    const sortedAll = parsed.slice().sort((a, b) => b.date.localeCompare(a.date));
                    toLoad = [sortedAll[0].filename];
                    baselineOnly = true;
                    selectionReason = `baseline only — no machine has ≥2 snapshots; showing most recent (${sortedAll[0].machineId})`;
                } else {
                    // Only legacy filenames (no YYYY-MM-DD suffix) — preserve old behaviour.
                    toLoad = unparsed.slice().sort().slice(-2);
                    selectionReason = `legacy filenames (no YYYY-MM-DD suffix) — lexicographic fallback`;
                }

                if (toLoad.length === 0) {
                    // #2091: every snapshot on the store says it undercounts.
                    // Reporting a comparison from them would be a fabrication;
                    // an empty store still answers "No snapshots found".
                    const noComparable: string[] = [
                        '# Tool Usage Trend Report',
                        '',
                        'No comparable snapshot: every snapshot on the store is unreadable, or says it undercounts (its scan was not fresh).',
                        '',
                        `Available snapshots (${files.length}):`,
                        ...files.map((f) => `- ${f}${freshness.get(f)!.fresh ? '' : ` (state=${freshness.get(f)!.state})`}`),
                    ];
                    return {
                        isError: false,
                        content: [{ type: 'text', text: noComparable.join('\n') }],
                    };
                }

                const snapshots: any[] = [];
                for (const f of toLoad) {
                    const content = await fs.readFile(path.join(snapshotsDir, f), 'utf-8');
                    snapshots.push(JSON.parse(content));
                }

                const latest = snapshots[snapshots.length - 1];
                const previous = snapshots.length > 1 ? snapshots[snapshots.length - 2] : null;
                // #2623: older snapshots (pre per-tool shape) may lack `.tools`/`.weekly_trend`/`.files_scanned`.
                // Defend against schema drift instead of crashing on undefined.map().
                const previousHasTools = !!(previous && Array.isArray(previous.tools));

                // Build trend report as markdown
                const lines: string[] = [];
                lines.push(`# Tool Usage Trend Report`);
                lines.push(``);
                lines.push(`**Generated:** ${new Date().toISOString().slice(0, 10)}`);
                const compareStr = baselineOnly || toLoad.length === 1
                    ? `${toLoad[0]} (baseline only)`
                    : `${toLoad[0]} → ${toLoad[1]}`;
                lines.push(`**Snapshots:** ${files.length} total, comparing ${compareStr}`);
                if (skippedLine) lines.push(skippedLine);
                lines.push(`**Machine selected:** ${selectionReason}`);
                lines.push(``);

                // Summary comparison
                lines.push(`## Summary`);
                lines.push(``);
                if (previous) {
                    const callsDiff = latest.total_tool_calls - previous.total_tool_calls;
                    const toolsDiff = latest.unique_tools - previous.unique_tools;
                    const arrow = (n: number) => n > 0 ? `↑+${n}` : n < 0 ? `↓${n}` : `→`;
                    lines.push(`| Metric | Previous | Latest | Change |`);
                    lines.push(`|--------|----------|--------|--------|`);
                    lines.push(`| Total calls | ${previous.total_tool_calls} | ${latest.total_tool_calls} | ${arrow(callsDiff)} |`);
                    lines.push(`| Unique tools | ${previous.unique_tools} | ${latest.unique_tools} | ${arrow(toolsDiff)} |`);
                    // #2623: files_scanned may be absent on older snapshots — show only when both present.
                    if (typeof previous.files_scanned === 'number' && typeof latest.files_scanned === 'number') {
                        lines.push(`| Files scanned | ${previous.files_scanned} | ${latest.files_scanned} | ${arrow(latest.files_scanned - previous.files_scanned)} |`);
                    }
                    if (!previousHasTools) {
                        lines.push(``);
                        lines.push(`> Note: previous snapshot has no per-tool breakdown (older schema). Per-tool trend shows latest only.`);
                    }
                } else {
                    lines.push(`Baseline snapshot only — no comparison available yet.`);
                    lines.push(`- Total calls: ${latest.total_tool_calls}`);
                    lines.push(`- Unique tools: ${latest.unique_tools}`);
                    lines.push(`- Date range: ${latest.date_range?.start} → ${latest.date_range?.end}`);
                }
                lines.push(``);

                // Per-tool trend (top 20) — requires both snapshots to have a `.tools` array (#2623 schema drift guard).
                lines.push(`## Per-Tool Trend (Top 20)`);
                lines.push(``);
                if (previousHasTools) {
                    const prevMap: Map<string, any> = new Map(previous.tools.map((t: any) => [t.tool_name, t]));
                    const rows = latest.tools.slice(0, 20).map((t: any) => {
                        const p: any = prevMap.get(t.tool_name);
                        const callsArrow = p ? (t.calls > p.calls ? '↑' : t.calls < p.calls ? '↓' : '→') : '🆕';
                        const errorArrow = p && t.error_rate != null && p.error_rate != null ? (t.error_rate > p.error_rate ? '↑' : t.error_rate < p.error_rate ? '↓' : '→') : '-';
                        const retryArrow = p ? (t.retry_rate > p.retry_rate ? '↑' : t.retry_rate < p.retry_rate ? '↓' : '→') : '-';
                        return `| ${t.tool_name} | ${t.calls} | ${callsArrow} | ${t.error_rate ?? 'n/a'}${t.error_rate != null ? '%' : ''} | ${errorArrow} | ${t.retry_rate}% | ${retryArrow} | ${t.downstream_action_rate ?? '-'}% |`;
                    });
                    lines.push(`| Tool | Calls | Trend | Err% | Trend | Retry% | Trend | DwnAct% |`);
                    lines.push(`|------|-------|-------|------|-------|--------|-------|--------|`);
                    lines.push(...rows);
                } else {
                    lines.push(`| Tool | Calls | Err% | Retry% | DwnAct% |`);
                    lines.push(`|------|-------|------|--------|---------|`);
                    for (const t of latest.tools.slice(0, 20)) {
                        lines.push(`| ${t.tool_name} | ${t.calls} | ${t.error_rate ?? 'n/a'}${t.error_rate != null ? '%' : ''} | ${t.retry_rate}% | ${t.downstream_action_rate ?? '-'}% |`);
                    }
                }
                lines.push(``);

                // All snapshots
                lines.push(`## Available Snapshots (${files.length})`);
                lines.push(``);
                for (const f of files) {
                    lines.push(`- ${f}`);
                }

                return {
                    isError: false,
                    content: [{
                        type: 'text',
                        text: lines.join('\n'),
                    }],
                };
            } catch (error: any) {
                return {
                    isError: true,
                    content: [{ type: 'text', text: `Error during trend_report: ${error.message}` }],
                };
            }
        }

        default:
            return {
                isError: true,
                content: [{ type: 'text', text: `Action non supportée: ${(args as any).action}` }]

            };
    }
}
