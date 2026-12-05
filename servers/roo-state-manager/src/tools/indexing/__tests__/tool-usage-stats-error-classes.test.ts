/**
 * tool_usage_stats — the per-class partition of a tool's errors (#4985)
 *
 * The issue's acceptance criteria, as tests:
 *   - the classes sum to EXACTLY the instrument's error count for the tool;
 *   - a retry is attributed to the class of the error it follows;
 *   - nothing unclassified is hidden: its text is listed (opt-in), its total never is;
 *   - a cache hit and a miss give the same partition;
 *   - the partition rides the same window as the counts.
 *
 * @module tools/indexing/__tests__/tool-usage-stats-error-classes
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import * as os from 'os';
import * as path from 'path';
import * as fs from 'fs/promises';

const { mockDetectStorageLocations } = vi.hoisted(() => ({
    mockDetectStorageLocations: vi.fn(),
}));

const realHomedir = os.homedir;
let fakeHomedir: string;

vi.mock('../../../utils/roo-storage-detector.js', () => ({
    RooStorageDetector: {
        findConversationById: vi.fn(),
        detectStorageLocations: mockDetectStorageLocations,
    },
}));

vi.mock('../index-task.tool.js', () => ({
    indexTaskSemanticTool: { handler: vi.fn() },
}));

vi.mock('../reset-collection.tool.js', () => ({
    resetQdrantCollectionTool: { handler: vi.fn() },
}));

vi.mock('../diagnose-index.tool.js', () => ({
    handleDiagnoseSemanticIndex: vi.fn(),
}));

vi.mock('os', async (importOriginal) => {
    const actual = await importOriginal<typeof os>();
    return {
        ...actual,
        homedir: () => fakeHomedir ?? realHomedir(),
    };
});

import { handleRooSyncIndexing, roosyncIndexingTool } from '../roosync-indexing.tool.js';
import { roosyncIndexingDefinition } from '../../tool-definitions.js';

const CB = 'mcp__roo-state-manager__conversation_browser';

function use(id: string, name: string, ts: string) {
    return { type: 'assistant', timestamp: ts, message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input: {} }] } };
}
function result(id: string, content: unknown, isError = false, extra: Record<string, unknown> = {}) {
    return { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content, ...(isError ? { is_error: true } : {}), ...extra }] } };
}
const err = (id: string, text: string) => result(id, text, true);
/** A result line carries its own timestamp — the error lands on THAT day (#2307). */
const errAt = (id: string, text: string, ts: string) => ({ ...result(id, text, true), timestamp: ts });

/** The row of one class: its errors, the retries that followed, the errors a retry followed. */
const row = (errors: number, retries: number, retried: number) => ({
    errors,
    retries,
    retry_rate_after_error: +((retries / errors) * 100).toFixed(1),
    errors_retried: retried,
    errors_retried_pct: +((retried / errors) * 100).toFixed(1),
});

async function writeClaudeSession(tmpDir: string, entries: unknown[], file = 'session-classes.jsonl'): Promise<void> {
    const projDir = path.join(tmpDir, '.claude', 'projects', 'test-project');
    await fs.mkdir(projDir, { recursive: true });
    await fs.writeFile(path.join(projDir, file), entries.map((e) => JSON.stringify(e)).join('\n'), 'utf-8');
}

async function run(args: Record<string, unknown> = {}) {
    const res = await handleRooSyncIndexing(
        { action: 'tool_usage_stats', start_date: '2026-09-01', end_date: '2026-09-30', ...args },
        new Map(), vi.fn().mockResolvedValue(true), vi.fn(), new Set(), vi.fn(), vi.fn(),
    );
    expect(res.isError).toBe(false);
    return JSON.parse(res.content[0].text);
}

describe('tool_usage_stats — partition of a tool\'s errors by class (#4985)', () => {
    let tmpDir: string;

    beforeEach(async () => {
        vi.clearAllMocks();
        mockDetectStorageLocations.mockResolvedValue([]);
        tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tus-classes-'));
        fakeHomedir = tmpDir;
    });

    afterEach(async () => {
        await fs.rm(tmpDir, { recursive: true, force: true });
        fakeHomedir = realHomedir();
    });

    test('the classes sum to the error count, and a retry inherits the class of the error it follows', async () => {
        const t = (m: number) => `2026-09-10T10:${String(m).padStart(2, '0')}:00Z`;
        await writeClaudeSession(tmpDir, [
            // contract → retried once, then fine
            use('A', CB, t(0)), err('A', 'Valeur invalide pour "view_mode" : "foo". Valeurs acceptées : single, chain, cluster.'),
            use('B', CB, t(1)), result('B', 'ok'),
            // unsupported → two errors in a row, each followed by a retry
            use('C', CB, t(2)), err('C', 'SYNTHESIS_DISABLED: summarize_type "synthesis" requires LLM integration not yet available. Use "trace" or "cluster" instead. See issue #788.'),
            use('D', CB, t(3)), err('D', 'SYNTHESIS_DISABLED: summarize_type "synthesis" requires LLM integration not yet available.'),
            use('E', CB, t(4)), result('E', 'ok'),
            // tool failure → retried
            use('F', CB, t(5)), err('F', 'conversation_browser TIMEOUT after 30000ms (action: list). This is a BUG to report.'),
            use('G', CB, t(6)), result('G', 'ok'),
            // transport, in the toolResult.is_error shape with an array content → another tool follows: no retry
            use('H', CB, t(7)), result('H', [{ type: 'text', text: 'MCP error -32000: Connection closed' }], false, { toolResult: { is_error: true } }),
            use('R1', 'Read', t(8)), result('R1', 'file'),
            // unclassified → its result line is re-emitted (counts once) → retried
            use('I', CB, t(9)), err('I', 'weird text zz'),
            { ...err('I', 'weird text zz'), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'I', is_error: true, content: 'weird text zz' }] } },
            use('J', CB, t(10)), result('J', 'ok'),
        ]);

        const parsed = await run();
        const cb = parsed.tools.find((tool: any) => tool.tool_name === 'conversation_browser');

        expect(cb.calls).toBe(10);
        expect(cb.errors).toBe(6);
        expect(cb.retries).toBe(5);
        expect(cb.error_class_sum).toBe(6);
        expect(cb.error_classes).toEqual({
            contract_violation: row(1, 1, 1),
            unsupported_feature: row(2, 2, 2),
            tool_failure: row(1, 1, 1),
            transport_or_host: row(1, 0, 0),
            unclassified: row(1, 1, 1),
        });

        // A tool without errors carries no partition.
        const read = parsed.tools.find((tool: any) => tool.tool_name === 'Read');
        expect(read.errors).toBe(0);
        expect(read).not.toHaveProperty('error_classes');

        // Fleet-wide: every class is present, zeros included, and the sum is the error total.
        expect(parsed.errors_total).toBe(6);
        expect(parsed.error_class_sum).toBe(6);
        expect(Object.keys(parsed.error_class_totals)).toEqual([
            'contract_violation', 'command_nonzero_exit', 'unsupported_feature', 'tool_failure', 'transport_or_host', 'unclassified',
        ]);
        expect(Object.values(parsed.error_class_totals).reduce((s: number, c: any) => s + c.errors, 0)).toBe(6);
        expect(parsed.error_class_totals.transport_or_host).toEqual(row(1, 0, 0));
        // The bounded companion of the retry count: 5 of the 6 errors were
        // retried, and the sixth (followed by another tool) was not.
        expect(parsed.error_class_totals.contract_violation.errors_retried_pct).toBe(100);
        expect(parsed.retries_unattributed_total).toBe(0);

        // Every rule names its class.
        for (const row of parsed.error_rule_totals) {
            expect(['contract_violation', 'command_nonzero_exit', 'unsupported_feature', 'tool_failure', 'transport_or_host', 'unclassified']).toContain(row.class);
        }
        expect(parsed.error_rule_totals.map((r: any) => r.rule).sort()).toEqual([
            'connection_error', 'invalid_enum_value', 'no_rule_matched', 'synthesis_disabled', 'tool_timeout',
        ]);
    });

    test('unclassified: the total is always published, the text only on error_texts=true', async () => {
        await writeClaudeSession(tmpDir, [
            use('A', CB, '2026-09-10T10:00:00Z'), err('A', 'weird text zz'),
            use('B', CB, '2026-09-10T10:01:00Z'), err('B', 'weird text zz'),
        ]);

        const byDefault = await run();
        expect(byDefault.unclassified_errors_total).toBe(2);
        expect(byDefault.unclassified_errors_listed).toEqual([]);

        const withTexts = await run({ error_texts: true });
        expect(withTexts.unclassified_errors_total).toBe(2);
        expect(withTexts.unclassified_errors_scope).toBe('all tools');
        expect(withTexts.unclassified_errors_listed).toEqual([
            { tool_name: 'conversation_browser', text: 'weird text zz', count: 2 },
        ]);
    });

    test('tool_name narrows the listed texts and their total to one tool (bare or prefixed name)', async () => {
        await writeClaudeSession(tmpDir, [
            use('A', CB, '2026-09-10T10:00:00Z'), err('A', 'weird text zz'),
            use('B', 'Bash', '2026-09-10T10:01:00Z'), err('B', 'another weird text'),
        ]);

        const all = await run({ error_texts: true });
        expect(all.unclassified_errors_total).toBe(2);
        expect(all.unclassified_errors_listed.map((r: any) => r.tool_name).sort()).toEqual(['Bash', 'conversation_browser']);
        expect(all.tool_error_rules_scope).toBeNull();
        expect(all.tool_error_rules).toEqual([]);

        for (const name of ['conversation_browser', 'mcp__roo-state-manager__conversation_browser']) {
            const scoped = await run({ error_texts: true, tool_name: name });
            expect(scoped.unclassified_errors_scope).toBe('conversation_browser');
            expect(scoped.unclassified_errors_total).toBe(1);
            expect(scoped.unclassified_errors_listed).toEqual([
                { tool_name: 'conversation_browser', text: 'weird text zz', count: 1 },
            ]);
            // The tool's errors by rule — the evidence behind its class partition.
            expect(scoped.tool_error_rules_scope).toBe('conversation_browser');
            expect(scoped.tool_error_rules).toEqual([
                { rule: 'no_rule_matched', class: 'unclassified', errors: 1, retries: 0, errors_retried: 0 },
            ]);
        }
    });

    test('a capped listing says so: truncated is true only when texts were left out', async () => {
        // Two days: the per-file/day/tool guard keeps 40 distinct texts, so a
        // single day would fold into the overflow key before the listing cap.
        const distinct = (prefix: string, day: string, n: number) => Array.from({ length: n }, (_, i) => {
            const id = `${prefix}${i}`;
            return [use(id, CB, `${day}T10:${String(i % 60).padStart(2, '0')}:00Z`), err(id, `texte ${id} qu'aucune règle ne reconnaît`)];
        }).flat();
        await writeClaudeSession(tmpDir, distinct('a', '2026-09-10', 30));
        await writeClaudeSession(tmpDir, distinct('b', '2026-09-11', 30), 'session-classes-2.jsonl');

        const all = await run({ error_texts: true });
        expect(all.unclassified_errors_total).toBe(60);
        expect(all.unclassified_errors_listed).toHaveLength(50);
        expect(all.unclassified_errors_truncated).toBe(true);

        // The cap is a listing cap, never a counting one: the partition still sums.
        const cb = all.tools.find((tool: any) => tool.tool_name === 'conversation_browser');
        expect(cb.errors).toBe(60);
        expect(cb.error_class_sum).toBe(60);

        expect((await run({ error_texts: true, tool_name: 'Read' })).unclassified_errors_truncated).toBe(false);
        expect((await run()).unclassified_errors_truncated).toBe(false);
    });

    test('beyond 40 distinct texts in one file/day/tool, the guard folds the rest into a named key — and still counts them', async () => {
        await writeClaudeSession(tmpDir, Array.from({ length: 45 }, (_, i) => [
            use(`o${i}`, CB, `2026-09-10T10:${String(i % 60).padStart(2, '0')}:00Z`), err(`o${i}`, `texte o${i} qu'aucune règle ne reconnaît`),
        ]).flat());
        const parsed = await run({ error_texts: true });
        const rows = parsed.unclassified_errors_listed;
        expect(rows).toHaveLength(41);
        expect(rows.find((r: any) => r.text === '__overflow__ (further distinct texts)').count).toBe(5);
        expect(parsed.unclassified_errors_total).toBe(45);
        // Five errors have no text line of their own: the flag says so, even
        // though the listing itself was not capped.
        expect(parsed.unclassified_errors_truncated).toBe(true);
    });

    test('the partition covers the untimed bucket too (#2307: an untimed result is never date-filtered)', async () => {
        await writeClaudeSession(tmpDir, [
            // The call is dated inside the window; its result is not dated at all.
            use('u', CB, '2026-09-10T10:00:00Z'),
            { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'u', is_error: true, content: 'conversation_browser TIMEOUT after 30000ms (action: list).' }] } },
        ]);
        const parsed = await run();
        const cb = parsed.tools.find((tool: any) => tool.tool_name === 'conversation_browser');
        expect(cb.calls).toBe(1);
        expect(cb.errors).toBe(1);
        expect(cb.error_class_sum).toBe(1);
        expect(cb.error_classes).toEqual({ tool_failure: row(1, 0, 0) });
        expect(parsed.errors_total).toBe(1);
        expect(parsed.error_class_sum).toBe(1);

        // The same shape, but the CALL is outside the window: the untimed
        // error still counts (no window filters that bucket), so the tool's
        // error count holds an error whose call the window left out. The
        // partition follows it — the identity holds either way.
        await writeClaudeSession(tmpDir, [
            use('v', CB, '2026-08-01T10:00:00Z'),
            { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'v', is_error: true, content: 'conversation_browser TIMEOUT after 30000ms (action: list).' }] } },
        ], 'session-classes-2.jsonl');
        const parsed2 = await run();
        const cb2 = parsed2.tools.find((t: any) => t.tool_name === 'conversation_browser');
        expect(cb2.calls).toBe(1);
        expect(cb2.errors).toBe(2);
        expect(cb2.error_class_sum).toBe(2);
        expect(parsed2.errors_total).toBe(2);
        expect(parsed2.error_class_sum).toBe(2);
    });

    test('a cache written by the previous shape, or by previous rules, is not served', async () => {
        await writeClaudeSession(tmpDir, [
            use('A', CB, '2026-09-10T10:00:00Z'), err('A', 'Valeur invalide pour "view_mode" : "foo".'),
        ]);
        const first = await run();
        expect(first.cache_misses).toBeGreaterThan(0);
        const cacheFile = path.join(process.env.ROOSYNC_TOOL_USAGE_CACHE_DIR!, `tool-usage-cache-${os.hostname()}.json`);
        const original = JSON.parse(await fs.readFile(cacheFile, 'utf-8'));

        // Same version number, but day buckets of the version-3 shape: no
        // rule maps — counts classified by nothing must not be served.
        const oldShape = JSON.parse(JSON.stringify(original));
        for (const entry of Object.values<any>(oldShape.files)) {
            for (const bucket of Object.values<any>(entry.perDay)) {
                delete bucket.errorRuleCounts; delete bucket.retryRuleDayCounts; delete bucket.errorRuleRetriedCounts; delete bucket.unclassifiedTexts;
            }
        }
        await fs.writeFile(cacheFile, JSON.stringify(oldShape), 'utf-8');
        const afterOldShape = await run();
        expect(afterOldShape.cache_misses).toBe(first.cache_misses);
        expect(afterOldShape.tools).toEqual(first.tools);

        // Same shape, but a normalizer version another rule table produced.
        const otherRules = JSON.parse(JSON.stringify(original));
        otherRules.normalizer_version = '000000000000';
        await fs.writeFile(cacheFile, JSON.stringify(otherRules), 'utf-8');
        const afterOtherRules = await run();
        expect(afterOtherRules.cache_misses).toBe(first.cache_misses);
        expect(afterOtherRules.error_class_totals).toEqual(first.error_class_totals);
    });

    test('a non-zero exit is counted in its own class, and the contract class keeps only real violations (#5125)', async () => {
        await writeClaudeSession(tmpDir, [
            // A command the caller wrote, exiting non-zero. On a correct call
            // (`grep` with no match, `git diff --quiet`, `test -f`) this is an
            // ordinary outcome, NOT a violation of the call contract.
            use('A', 'Bash', '2026-09-10T10:00:00Z'), err('A', 'Exit code 1\ngrep: pattern not found'),
            use('B', 'Bash', '2026-09-10T10:01:00Z'), err('B', 'Exit code 1\ngrep: pattern not found'),
            // A real contract violation, for contrast.
            use('C', CB, '2026-09-10T10:02:00Z'), err('C', 'Valeur invalide pour "view_mode" : "foo".'),
        ]);

        const parsed = await run();
        // The class exists and is visible in the fleet totals.
        expect(parsed.error_class_totals.command_nonzero_exit).toBeDefined();
        expect(parsed.error_class_totals.command_nonzero_exit.errors).toBe(2);
        // The contract class no longer carries the shell exits.
        expect(parsed.error_class_totals.contract_violation.errors).toBe(1);
        // The sum of the classes still equals the error total: the exits are
        // counted, not dropped.
        expect(parsed.errors_total).toBe(3);
        expect(parsed.error_class_sum).toBe(3);
        expect(Object.values(parsed.error_class_totals).reduce((s: number, c: any) => s + c.errors, 0)).toBe(3);

        // Per tool, the exits land in the same class.
        const bash = parsed.tools.find((tool: any) => tool.tool_name === 'Bash');
        expect(bash.error_classes.command_nonzero_exit).toBeDefined();
        expect(bash.error_classes.contract_violation).toBeUndefined();
        expect(bash.error_class_sum).toBe(2);

        // The rule behind the class says which class it is. The second Bash
        // error follows the first one, same tool: it is one retry.
        expect(parsed.error_rule_totals.find((r: any) => r.rule === 'command_nonzero_exit')).toEqual({
            rule: 'command_nonzero_exit', class: 'command_nonzero_exit', errors: 2, retries: 1, errors_retried: 1,
        });
    });

    test('the unclassified total is the unclassified class of the fleet totals', async () => {
        await writeClaudeSession(tmpDir, [
            use('A', CB, '2026-09-10T10:00:00Z'), err('A', 'texte zz un'),
            use('B', 'Bash', '2026-09-10T10:01:00Z'), err('B', 'texte zz deux'),
            use('C', CB, '2026-09-10T10:02:00Z'), err('C', 'Valeur invalide pour "view_mode" : "foo".'),
        ]);
        const parsed = await run({ error_texts: true });
        expect(parsed.unclassified_errors_total).toBe(2);
        expect(parsed.unclassified_errors_total).toBe(parsed.error_class_totals.unclassified.errors);
        expect(parsed.errors_total).toBe(3);
        expect(Object.values(parsed.error_class_totals).reduce((s: number, c: any) => s + c.errors, 0)).toBe(3);
    });

    test('a retry whose error fell outside the window is counted by the tool, and the gap is published', async () => {
        await writeClaudeSession(tmpDir, [
            // error before the window, retry inside it: no class for that retry
            use('A', CB, '2026-08-31T23:59:00Z'), errAt('A', 'Valeur invalide pour "view_mode" : "foo".', '2026-08-31T23:59:05Z'),
            use('B', CB, '2026-09-01T00:00:00Z'), result('B', 'ok'),
            // error inside the window, retry inside it: attributed
            use('C', CB, '2026-09-01T01:00:00Z'), errAt('C', 'Valeur invalide pour "view_mode" : "foo".', '2026-09-01T01:00:05Z'),
            use('D', CB, '2026-09-01T02:00:00Z'), result('D', 'ok'),
        ]);
        const parsed = await run();
        const cb = parsed.tools.find((tool: any) => tool.tool_name === 'conversation_browser');
        expect(cb.calls).toBe(3);
        expect(cb.errors).toBe(1);
        expect(cb.retries).toBe(2);
        expect(cb.error_classes.contract_violation).toEqual(row(1, 1, 1));
        expect(cb.retries_unattributed).toBe(1);
        expect(parsed.retries_unattributed_total).toBe(1);
    });

    test('a parallel batch after one error counts N retries and ONE error retried', async () => {
        const t = (m: number) => `2026-09-10T10:${String(m).padStart(2, '0')}:00Z`;
        await writeClaudeSession(tmpDir, [
            use('A', CB, t(0)), err('A', 'Valeur invalide pour "view_mode" : "foo".'),
            // three calls of the same tool in one batch, each right after the error
            use('B', CB, t(1)), use('C', CB, t(1)), use('D', CB, t(1)),
            result('B', 'ok'), result('C', 'ok'), result('D', 'ok'),
        ]);
        const parsed = await run();
        const cb = parsed.tools.find((tool: any) => tool.tool_name === 'conversation_browser');
        expect(cb.errors).toBe(1);
        // The pre-existing retry semantics: every same-tool call that follows
        // an errored call of it is a retry.
        expect(cb.retries).toBe(3);
        expect(cb.error_classes.contract_violation).toEqual(row(1, 3, 1));
        expect(cb.error_classes.contract_violation.retry_rate_after_error).toBe(300);
        expect(cb.error_classes.contract_violation.errors_retried_pct).toBe(100);
    });

    test('a text that spells a prototype member is a text, not a function', async () => {
        await writeClaudeSession(tmpDir, [
            use('A', CB, '2026-09-10T10:00:00Z'), err('A', 'constructor'),
            use('B', CB, '2026-09-10T10:01:00Z'), err('B', 'constructor'),
            use('C', CB, '2026-09-10T10:02:00Z'), err('C', 'hasOwnProperty'),
        ]);
        const parsed = await run({ error_texts: true });
        expect(parsed.unclassified_errors_listed).toEqual([
            { tool_name: 'conversation_browser', text: 'constructor', count: 2 },
            { tool_name: 'conversation_browser', text: 'hasOwnProperty', count: 1 },
        ]);
        expect(parsed.unclassified_errors_total).toBe(3);
        // The same answer from a warm cache (the maps round-trip through JSON).
        expect((await run({ error_texts: true })).unclassified_errors_listed).toEqual(parsed.unclassified_errors_listed);
    });

    test('the static schema and the handler declare the two new arguments alike', () => {
        for (const key of ['error_texts', 'tool_name']) {
            const a = (roosyncIndexingDefinition.inputSchema as any).properties[key];
            const b = (roosyncIndexingTool.inputSchema as any).properties[key];
            expect(a, key).toBeDefined();
            expect(b, key).toBeDefined();
            expect(a.type).toBe(b.type);
            expect(a.default).toBe(b.default);
        }
        expect((roosyncIndexingDefinition.inputSchema as any).properties.error_texts.type).toBe('boolean');
        expect((roosyncIndexingDefinition.inputSchema as any).properties.tool_name.type).toBe('string');
    });

    test('a cache hit gives the same partition as the scan that built the cache', async () => {
        await writeClaudeSession(tmpDir, [
            use('A', CB, '2026-09-10T10:00:00Z'), err('A', 'Valeur invalide pour "view_mode" : "foo".'),
            use('B', CB, '2026-09-10T10:01:00Z'), err('B', 'MCP error -32000: Connection closed'),
        ]);
        const first = await run();
        expect(first.cache_misses).toBeGreaterThan(0);
        const second = await run();
        expect(second.cache_hits).toBe(first.cache_misses);
        expect(second.tools).toEqual(first.tools);
        expect(second.error_class_totals).toEqual(first.error_class_totals);
        expect(second.error_rule_totals).toEqual(first.error_rule_totals);
    });

    test('the partition rides the same window as the counts', async () => {
        await writeClaudeSession(tmpDir, [
            use('out', CB, '2026-08-27T10:00:00Z'), errAt('out', 'Valeur invalide pour "view_mode" : "foo".', '2026-08-27T10:00:05Z'),
            use('in', CB, '2026-09-10T10:00:00Z'), errAt('in', 'conversation_browser TIMEOUT after 30000ms (action: list).', '2026-09-10T10:00:05Z'),
        ]);
        const parsed = await run();
        const cb = parsed.tools.find((tool: any) => tool.tool_name === 'conversation_browser');
        expect(cb.calls).toBe(1);
        expect(cb.errors).toBe(1);
        expect(cb.error_class_sum).toBe(1);
        expect(cb.error_classes).toEqual({ tool_failure: row(1, 0, 0) });
    });

    test('a Roo task history is classified the same way', async () => {
        const taskDir = path.join(tmpDir, 'roo-storage', 'tasks', 'task-1');
        await fs.mkdir(taskDir, { recursive: true });
        await fs.writeFile(path.join(taskDir, 'api_conversation_history.json'), JSON.stringify([
            { role: 'assistant', ts: '2026-09-10T10:00:00Z', content: [{ type: 'tool_use', id: 'r1', name: CB }] },
            { role: 'user', ts: '2026-09-10T10:00:05Z', content: [{ type: 'tool_result', tool_use_id: 'r1', is_error: true, content: 'Le paramètre "conversation_id" n\'est pas honoré par l\'action "view" — utilisez "task_id".' }] },
            { role: 'assistant', ts: '2026-09-10T10:01:00Z', content: [{ type: 'tool_use', id: 'r2', name: CB }] },
            { role: 'user', ts: '2026-09-10T10:01:05Z', content: [{ type: 'tool_result', tool_use_id: 'r2', content: 'ok' }] },
        ]), 'utf-8');
        mockDetectStorageLocations.mockResolvedValue([path.join(tmpDir, 'roo-storage')]);

        const parsed = await run({ error_texts: true });
        const cb = parsed.tools.find((tool: any) => tool.tool_name === 'conversation_browser');
        expect(cb.errors).toBe(1);
        expect(cb.retries).toBe(1);
        expect(cb.error_class_sum).toBe(1);
        expect(cb.error_classes).toEqual({ contract_violation: row(1, 1, 1) });
        expect(parsed.error_rule_totals).toEqual([
            { rule: 'cb_view_with_conversation_id', class: 'contract_violation', errors: 1, retries: 1, errors_retried: 1 },
        ]);
    });
});
