/**
 * `rsm` argument parser — the whitelist IS the read-only guarantee (#5344).
 *
 * @module cli/__tests__/parse-args
 * @issue roo-extensions#5344
 */

import { describe, it, expect } from 'vitest';
import { LIST_FLAGS, NOT_EXPOSED_ACTIONS, REFUSED_FLAGS, VIEW_FLAGS, parseArgs, usageText } from '../parse-args.js';

function message(argv: string[]): string {
    const parsed = parseArgs(argv);
    if (parsed.ok) {
        throw new Error(`expected a usage error for ${JSON.stringify(argv)}, got ${parsed.kind}`);
    }
    return parsed.message;
}

/** The rows of the "Flags of …" table of a topic: flag, what it takes, the MCP field. */
function flagRows(topic: 'list' | 'view'): { flag: string; type: string; field: string }[] {
    const section = usageText('1', topic).split(`Flags of "conversation-browser ${topic}":\n`)[1] ?? '';
    return section.split('\n').flatMap((line) => {
        const match = /^\s+(--\S+)\s+(\S+)\s+→ (\S+)$/.exec(line);
        return match ? [{ flag: match[1], type: match[2], field: match[3] }] : [];
    });
}

describe('rsm parseArgs', () => {
    describe('help and version', () => {
        it('no argument is help', () => {
            expect(parseArgs([])).toEqual({ ok: true, kind: 'help', topic: undefined });
        });

        it('--help names its topic when the command is given', () => {
            expect(parseArgs(['--help'])).toEqual({ ok: true, kind: 'help', topic: undefined });
            expect(parseArgs(['conversation-browser', 'view', '--help'])).toEqual({ ok: true, kind: 'help', topic: 'view' });
            // Positional (review pt 1b): an action that is refused stays refused —
            // a trailing -h does not mask the refusal any more.
            expect(message(['conversation-browser', 'tree', '-h'])).toBe(NOT_EXPOSED_ACTIONS.tree);
            expect(message(['conversation-browser', 'rebuild', '--help'])).toBe(NOT_EXPOSED_ACTIONS.rebuild);
        });

        it('--help is positional: tokens before it are validated, what follows is not parsed', () => {
            expect(parseArgs(['conversation-browser', 'list', '--limit', '3', '--help']))
                .toEqual({ ok: true, kind: 'help', topic: 'list' });
            expect(parseArgs(['conversation-browser', 'view', '--task-id', 'a', '-h']))
                .toEqual({ ok: true, kind: 'help', topic: 'view' });
            // "What follows is not parsed" (review N6): a bad token after the
            // request does not turn help into a usage error.
            expect(parseArgs(['conversation-browser', 'list', '--help', '--bogus']))
                .toEqual({ ok: true, kind: 'help', topic: 'list' });
            // An invalid token BEFORE the request still fails: help no longer
            // short-circuits validation.
            expect(message(['conversation-browser', 'list', '--bogus', '--help'])).toContain('unknown flag "--bogus"');
            expect(message(['conversation-browser', 'list', '--limit', 'x', '--help'])).toContain('non-negative integer');
            // A value position is a value position, not a help request.
            expect(message(['conversation-browser', 'list', '--limit', '--help'])).toBe('--limit expects a value.');
        });

        it('--version', () => {
            expect(parseArgs(['--version'])).toEqual({ ok: true, kind: 'version' });
            expect(parseArgs(['-V'])).toEqual({ ok: true, kind: 'version' });
        });
    });

    describe('list', () => {
        it('maps every kebab-case flag to the MCP field name', () => {
            expect(parseArgs([
                'conversation-browser', 'list',
                '--limit', '20',
                '--page', '2',
                '--per-page', '10',
                '--sort-by', 'messageCount',
                '--sort-order', 'asc',
                '--workspace', 'roo-extensions',
                '--workspace-path-match', 'exact',
                '--machine-id', 'myia-po-2028',
                '--start-date', '2026-12-01',
                '--end-date', '2026-12-13T00:00:00Z',
                '--content-pattern', 'un mot',
                '--source', 'all'
            ])).toEqual({
                ok: true,
                kind: 'list',
                command: 'conversation-browser list',
                args: {
                    limit: 20,
                    page: 2,
                    per_page: 10,
                    sortBy: 'messageCount',
                    sortOrder: 'asc',
                    workspace: 'roo-extensions',
                    workspacePathMatch: 'exact',
                    machineId: 'myia-po-2028',
                    startDate: '2026-12-01',
                    endDate: '2026-12-13T00:00:00Z',
                    contentPattern: 'un mot',
                    source: 'all'
                }
            });
        });

        it('accepts --flag=value', () => {
            expect(parseArgs(['conversation-browser', 'list', '--limit=3', '--sort-by=totalSize']))
                .toMatchObject({ ok: true, kind: 'list', args: { limit: 3, sortBy: 'totalSize' } });
        });

        it('#5234 --source condensation is whitelisted, like the MCP list filter', () => {
            expect(parseArgs(['conversation-browser', 'list', '--source=condensation']))
                .toMatchObject({ ok: true, kind: 'list', args: { source: 'condensation' } });
        });

        it('a boolean flag is true when bare, and takes true|false', () => {
            expect(parseArgs(['conversation-browser', 'list', '--pending-subtask-only']))
                .toMatchObject({ args: { pendingSubtaskOnly: true } });
            expect(parseArgs(['conversation-browser', 'list', '--pending-subtask-only', 'false', '--limit', '3']))
                .toMatchObject({ args: { pendingSubtaskOnly: false, limit: 3 } });
            // A boolean followed by another flag stays bare: the flag is not swallowed as a value.
            expect(parseArgs(['conversation-browser', 'list', '--pending-subtask-only', '--limit', '3']))
                .toMatchObject({ args: { pendingSubtaskOnly: true, limit: 3 } });
        });

        it('only the flags given are set — nothing is journaled that was not asked', () => {
            expect(parseArgs(['conversation-browser', 'list', '--limit', '1'])).toMatchObject({ args: { limit: 1 } });
            const parsed = parseArgs(['conversation-browser', 'list', '--limit', '1']);
            expect(parsed.ok && Object.keys(parsed.args)).toEqual(['limit']);
        });
    });

    describe('view', () => {
        it('maps every kebab-case flag to the MCP field name', () => {
            expect(parseArgs([
                'conversation-browser', 'view',
                '--task-id', 'abc123',
                '--workspace', 'roo-extensions',
                '--current-task-id', 'def456',
                '--view-mode', 'chain',
                '--detail-level', 'summary',
                '--truncate', '40',
                '--max-output-length', '8000',
                '--smart-truncation', 'false',
                '--message-start', '0',
                '--message-end', '12'
            ])).toEqual({
                ok: true,
                kind: 'view',
                command: 'conversation-browser view',
                args: {
                    task_id: 'abc123',
                    workspace: 'roo-extensions',
                    current_task_id: 'def456',
                    view_mode: 'chain',
                    detail_level: 'summary',
                    truncate: 40,
                    max_output_length: 8000,
                    smart_truncation: false,
                    messageStart: 0,
                    messageEnd: 12
                }
            });
        });

        it('requires --task-id: the CLI never picks "the latest conversation"', () => {
            expect(message(['conversation-browser', 'view'])).toBe('conversation-browser view requires --task-id <id>.');
        });

        it('a flag of the other command is unknown here', () => {
            expect(message(['conversation-browser', 'view', '--task-id', 'a', '--limit', '3']))
                .toBe('unknown flag "--limit" for "conversation-browser view". Run "rsm conversation-browser view --help".');
        });
    });

    describe('the read-only refusals', () => {
        it('--output-file: the only write of the view path', () => {
            // The message names the flag, then gives the reason.
            expect(message(['conversation-browser', 'view', '--task-id', 'a', '--output-file', 'out.md']))
                .toBe(`--output-file: ${REFUSED_FLAGS['output-file']}`);
            expect(message(['conversation-browser', 'view', '--task-id', 'a', '--output-file=out.md']))
                .toBe(`--output-file: ${REFUSED_FLAGS['output-file']}`);
            expect(REFUSED_FLAGS['output-file']).toContain('read-only');
        });

        it.each(['--include-archives', '--include-archives=true', '--wait-for-archives', '--wait-for-archives=true'])(
            '%s: Tier 3 belongs to a long-lived server process',
            (flag) => {
                const name = flag.slice(2, flag.indexOf('=') === -1 ? undefined : flag.indexOf('='));
                expect(message(['conversation-browser', 'list', flag])).toBe(`--${name}: ${REFUSED_FLAGS[name]}`);
            }
        );

        it('a refused flag stays refused under the other command', () => {
            expect(message(['conversation-browser', 'view', '--task-id', 'a', '--include-archives']))
                .toBe(`--include-archives: ${REFUSED_FLAGS['include-archives']}`);
        });

        it.each(['tree', 'current', 'summarize', 'rebuild'])('action %s is not exposed', (action) => {
            expect(message(['conversation-browser', action])).toBe(NOT_EXPOSED_ACTIONS[action]);
            expect(message(['conversation-browser', action])).toContain('conversation_browser');
        });

        it('rebuild says why: it writes the caches', () => {
            expect(NOT_EXPOSED_ACTIONS.rebuild).toContain('writes');
        });
    });

    describe('malformed input', () => {
        it('unknown command', () => {
            expect(message(['dashboard', 'read'])).toContain('unknown command "dashboard"');
        });

        it('action missing or unknown', () => {
            expect(message(['conversation-browser'])).toContain('requires an action');
            expect(message(['conversation-browser', 'delete'])).toContain('unknown action "delete"');
        });

        it('a bare word is not an argument', () => {
            expect(message(['conversation-browser', 'list', 'roo-extensions'])).toContain('unexpected argument "roo-extensions"');
        });

        it('a flag given twice', () => {
            expect(message(['conversation-browser', 'list', '--limit', '1', '--limit=2']))
                .toBe('flag for "limit" given twice for "conversation-browser list".');
        });

        it('a missing value', () => {
            expect(message(['conversation-browser', 'list', '--limit'])).toBe('--limit expects a value.');
            expect(message(['conversation-browser', 'list', '--limit', '--page', '2'])).toBe('--limit expects a value.');
        });

        it('an empty value', () => {
            expect(message(['conversation-browser', 'list', '--workspace='])).toBe('--workspace expects a non-empty value.');
        });

        it.each(['-1', 'abc', '1.5', '', '0x10', '1e2', ' 5', '+3', '5f', '0b11'])('a number flag refuses "%s"', (raw) => {
            expect(message(['conversation-browser', 'list', `--limit=${raw}`]))
                .toBe(`--limit expects a non-negative integer, got "${raw}".`);
        });

        it('a number flag takes digits only — no radix, no exponent, no sign (review pt 1a)', () => {
            expect(parseArgs(['conversation-browser', 'list', '--limit=007', '--page=0'])).toMatchObject({ args: { limit: 7, page: 0 } });
            // Too many digits for a double lands on Infinity: refused, like any non-integer.
            const huge = '9'.repeat(400);
            expect(message(['conversation-browser', 'list', `--limit=${huge}`]))
                .toBe(`--limit expects a non-negative integer, got "${huge}".`);
        });

        it.each([
            ['--sort-by', 'name'],
            ['--sort-order', 'up'],
            ['--source', 'archived'],
            ['--workspace-path-match', 'fuzzy']
        ])('an enum flag refuses an unknown value (%s)', (flag, value) => {
            expect(message(['conversation-browser', 'list', flag, value])).toContain(`"${value}" is not one of`);
            expect(message(['conversation-browser', 'view', '--task-id', 'a', '--view-mode', 'wide']))
                .toContain('"wide" is not one of single, chain, cluster');
        });
    });

    describe('the help text', () => {
        it('names every command, every refusal and the journal', () => {
            const text = usageText('1.2.3');
            expect(text).toContain('rsm 1.2.3');
            expect(text).toContain('rsm conversation-browser list [flags]');
            expect(text).toContain('rsm conversation-browser view --task-id <id> [flags]');
            expect(text).toContain('cli-calls.jsonl');
            expect(text).toContain('Exit codes: 0 ok · 1 tool error · 2 usage · 3 the call journal is missing or its mode was not asserted.');
            for (const flag of [...Object.keys(REFUSED_FLAGS), '--smart-truncation-config']) {
                expect(text).toContain(flag);
            }
            for (const action of ['tree', 'current', 'summarize', 'rebuild']) {
                expect(text).toContain(action);
            }
        });

        it('lists the flags of the topic asked for, with their MCP field name', () => {
            const listRows = flagRows('list');
            const viewRows = flagRows('view');

            // Every flag of the table, as a row of the table — nothing left unparsed.
            expect(listRows).toHaveLength(Object.keys(LIST_FLAGS).length);
            expect(viewRows).toHaveLength(Object.keys(VIEW_FLAGS).length);
            expect(listRows).toContainEqual({ flag: '--per-page', type: '<number>', field: 'per_page' });
            expect(listRows).toContainEqual({ flag: '--sort-by', type: '<lastActivity|messageCount|totalSize>', field: 'sortBy' });
            expect(listRows).toContainEqual({ flag: '--pending-subtask-only', type: '[true|false]', field: 'pendingSubtaskOnly' });
            expect(viewRows).toContainEqual({ flag: '--detail-level', type: '<skeleton|summary|full>', field: 'detail_level' });
            // Each topic lists its own flags only.
            expect(listRows.map((row) => row.flag)).not.toContain('--task-id');
            expect(viewRows.map((row) => row.flag)).not.toContain('--per-page');
            expect(usageText('1')).not.toContain('Flags of');
        });

        it('says that view requires --task-id and where the environment comes from', () => {
            const text = usageText('1');
            expect(text).toContain('"view" requires --task-id');
            expect(text).toContain('RSM_ENV_FILE');
            expect(text).toContain('RSM_CLI_JOURNAL');
        });
    });

    describe('the whitelist itself', () => {
        it('never produces a field the read-only contract refuses', () => {
            const produced = [...Object.entries(LIST_FLAGS), ...Object.entries(VIEW_FLAGS)].map(([name, spec]) =>
                spec.field ?? name.replace(/-([a-z])/g, (_match, letter: string) => letter.toUpperCase())
            );
            for (const field of [
                'output_file', 'includeArchives', 'waitForArchives', 'force_rebuild', 'reindex', 'task_ids', 'filePath'
            ]) {
                expect(produced).not.toContain(field);
            }
            expect(produced).toEqual(expect.arrayContaining(['limit', 'per_page', 'sortBy', 'task_id', 'view_mode']));
        });

        it('every refused flag is absent from both tables — a refusal cannot be overridden by a whitelist entry', () => {
            for (const flag of Object.keys(REFUSED_FLAGS)) {
                expect(LIST_FLAGS[flag]).toBeUndefined();
                expect(VIEW_FLAGS[flag]).toBeUndefined();
            }
        });
    });

    describe('names inherited from Object.prototype (roo-extensions#5380)', () => {
        // The tables used to answer for these names: a function or an object was
        // taken for a spec — a TypeError on --constructor, a flag accepted and
        // journaled on --toString, --__proto__ dropped without a word.
        const inherited = ['constructor', 'toString', '__proto__', 'hasOwnProperty'];

        it.each(inherited)('--%s is an unknown flag, in every form', (name) => {
            const unknown = `unknown flag "--${name}" for "conversation-browser list". Run "rsm conversation-browser list --help".`;
            expect(message(['conversation-browser', 'list', `--${name}=x`])).toBe(unknown);
            expect(message(['conversation-browser', 'list', `--${name}`, 'x'])).toBe(unknown);
            expect(message(['conversation-browser', 'list', `--${name}`])).toBe(unknown);
            // The table of the other command is read the same way.
            expect(message(['conversation-browser', 'view', '--task-id', 'a', `--${name}=x`]))
                .toBe(`unknown flag "--${name}" for "conversation-browser view". Run "rsm conversation-browser view --help".`);
        });

        it.each(inherited)('%s is an unknown action', (action) => {
            expect(message(['conversation-browser', action]))
                .toBe(`unknown action "${action}" for conversation-browser: list or view.`);
        });
    });
});
