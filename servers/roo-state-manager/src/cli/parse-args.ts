/**
 * Argument parsing for the `rsm` read-only CLI (pilot F3 of roo-extensions#5344).
 *
 * @module cli/parse-args
 * @issue roo-extensions#5344
 *
 * The CLI exposes exactly two commands — `conversation-browser list` and
 * `conversation-browser view` — and, for each, a whitelist of the flags of the
 * MCP tool `conversation_browser`. Everything else is REFUSED (exit 2) before
 * any server module is loaded: the other actions, `--output-file` (the only
 * write of the view path) and the Tier-3 archive flags (they belong to a
 * long-lived server process). The whitelist IS the read-only guarantee; it is
 * not a convenience. Nothing here reads the environment, the disk or the store.
 */

export type ListArgs = {
    limit?: number;
    page?: number;
    per_page?: number;
    sortBy?: 'lastActivity' | 'messageCount' | 'totalSize';
    sortOrder?: 'asc' | 'desc';
    workspace?: string;
    workspacePathMatch?: 'exact' | 'normalized' | 'substring';
    pendingSubtaskOnly?: boolean;
    contentPattern?: string;
    source?: 'roo' | 'claude' | 'all' | 'condensation';
    startDate?: string;
    endDate?: string;
    machineId?: string;
};

export type ViewArgs = {
    task_id: string;
    workspace?: string;
    current_task_id?: string;
    view_mode?: 'single' | 'chain' | 'cluster';
    detail_level?: 'skeleton' | 'summary' | 'full';
    truncate?: number;
    max_output_length?: number;
    smart_truncation?: boolean;
    messageStart?: number;
    messageEnd?: number;
};

type FlagKind = 'string' | 'number' | 'boolean';

interface FlagSpec {
    kind: FlagKind;
    /** MCP parameter name when it differs from the kebab-case flag. */
    field?: string;
    /** Accepted values, once parsed (string flags only). */
    values?: readonly string[];
}

export const LIST_FLAGS: Readonly<Record<string, FlagSpec>> = {
    'limit': { kind: 'number' },
    'page': { kind: 'number' },
    'per-page': { kind: 'number', field: 'per_page' },
    'sort-by': { kind: 'string', field: 'sortBy', values: ['lastActivity', 'messageCount', 'totalSize'] },
    'sort-order': { kind: 'string', field: 'sortOrder', values: ['asc', 'desc'] },
    'workspace': { kind: 'string' },
    'workspace-path-match': {
        kind: 'string',
        field: 'workspacePathMatch',
        values: ['exact', 'normalized', 'substring']
    },
    'pending-subtask-only': { kind: 'boolean', field: 'pendingSubtaskOnly' },
    'content-pattern': { kind: 'string', field: 'contentPattern' },
    // #5234 — même filtre que le tool MCP `list` (tâches synthétiques _cond-* seules).
    'source': { kind: 'string', values: ['roo', 'claude', 'all', 'condensation'] },
    'start-date': { kind: 'string', field: 'startDate' },
    'end-date': { kind: 'string', field: 'endDate' },
    'machine-id': { kind: 'string', field: 'machineId' }
};

export const VIEW_FLAGS: Readonly<Record<string, FlagSpec>> = {
    'task-id': { kind: 'string', field: 'task_id' },
    'workspace': { kind: 'string' },
    'current-task-id': { kind: 'string', field: 'current_task_id' },
    'view-mode': { kind: 'string', field: 'view_mode', values: ['single', 'chain', 'cluster'] },
    'detail-level': { kind: 'string', field: 'detail_level', values: ['skeleton', 'summary', 'full'] },
    'truncate': { kind: 'number' },
    'max-output-length': { kind: 'number', field: 'max_output_length' },
    'smart-truncation': { kind: 'boolean', field: 'smart_truncation' },
    'message-start': { kind: 'number', field: 'messageStart' },
    'message-end': { kind: 'number', field: 'messageEnd' }
};

/** Flags of the MCP tool that the read-only CLI refuses, with the reason. */
export const REFUSED_FLAGS: Readonly<Record<string, string>> = {
    'output-file':
        'refused: the rsm CLI is read-only — redirect stdout yourself (`rsm … > file.md`).',
    'include-archives':
        'refused in this pilot: the Tier-3 archive cache belongs to a long-lived server process.',
    'wait-for-archives':
        'refused in this pilot: the Tier-3 archive cache belongs to a long-lived server process.'
};

/** Actions of the MCP tool that the pilot does not expose. */
export const NOT_EXPOSED_ACTIONS: Readonly<Record<string, string>> = {
    tree: 'not exposed by the read-only CLI (pilot F3 = list, view) — use the MCP tool conversation_browser.',
    current: 'not exposed by the read-only CLI (pilot F3 = list, view) — use the MCP tool conversation_browser.',
    summarize: 'not exposed by the read-only CLI (pilot F3 = list, view) — use the MCP tool conversation_browser.',
    rebuild: 'refused: rebuild writes the caches — use the MCP tool conversation_browser.'
};

export type ParseResult =
    | { ok: true; kind: 'help'; topic: 'list' | 'view' | undefined }
    | { ok: true; kind: 'version' }
    | { ok: true; kind: 'list'; command: 'conversation-browser list'; args: ListArgs }
    | { ok: true; kind: 'view'; command: 'conversation-browser view'; args: ViewArgs }
    | { ok: false; message: string };

type CommandKind = 'list' | 'view';

type ParsedFlags = Record<string, string | number | boolean>;

type FlagsResult = { ok: true; args: ParsedFlags; help?: boolean } | { ok: false; message: string };

function usageError(message: string): { ok: false; message: string } {
    return { ok: false, message };
}

function camelCase(flag: string): string {
    return flag.replace(/-([a-z])/g, (_match, letter: string) => letter.toUpperCase());
}

function parseFlags(kind: CommandKind, tokens: readonly string[]): FlagsResult {
    const table = kind === 'list' ? LIST_FLAGS : VIEW_FLAGS;
    const command = `conversation-browser ${kind}`;
    const args: ParsedFlags = {};
    let duplicate: string | undefined;

    for (let i = 0; i < tokens.length; i += 1) {
        const token = tokens[i];
        // Help is positional: the tokens before it are validated as they
        // come, so an invalid flag or value can no longer be masked by a
        // later --help. What follows the request is not parsed. (The
        // duplicate check sits after this loop, so a flag repeated before a
        // help request is not reported — the help request wins.)
        if (token === '--help' || token === '-h') {
            return { ok: true, args, help: true };
        }
        if (!token.startsWith('--')) {
            return usageError(`unexpected argument "${token}" for "${command}" — flags start with "--".`);
        }
        const equals = token.indexOf('=');
        const name = equals === -1 ? token.slice(2) : token.slice(2, equals);
        // Own property only: `table['constructor']` answers Object, a truthy
        // value that passes for a spec (roo-extensions#5380).
        const spec = Object.hasOwn(table, name) ? table[name] : undefined;
        if (!spec) {
            const refused = Object.hasOwn(REFUSED_FLAGS, name) ? REFUSED_FLAGS[name] : undefined;
            return usageError(
                refused
                    ? `--${name}: ${refused}`
                    : `unknown flag "--${name}" for "${command}". Run "rsm ${command} --help".`
            );
        }
        const field = spec.field ?? camelCase(name);
        if (Object.prototype.hasOwnProperty.call(args, field) && duplicate === undefined) {
            duplicate = field;
        }

        let raw: string | undefined;
        if (equals !== -1) {
            raw = token.slice(equals + 1);
        } else if (spec.kind === 'boolean') {
            const next = tokens[i + 1];
            if (next === 'true' || next === 'false') {
                raw = next;
                i += 1;
            }
        } else {
            raw = tokens[i + 1];
            if (raw === undefined || raw.startsWith('--')) {
                return usageError(`--${name} expects a value.`);
            }
            i += 1;
        }

        if (spec.kind === 'boolean') {
            args[field] = raw === undefined ? true : raw === 'true';
        } else if (spec.kind === 'number') {
            // Digits only, decided before Number() gets a say: `Number('0x10')`
            // is 16 and `Number('1e2')` is 100 — neither was written as an
            // integer. A digit string too long for a double lands on Infinity,
            // which isInteger rejects.
            const value = /^[0-9]+$/.test(raw ?? '') ? Number(raw) : Number.NaN;
            if (!Number.isInteger(value) || value < 0) {
                return usageError(`--${name} expects a non-negative integer, got "${raw ?? ''}".`);
            }
            args[field] = value;
        } else {
            const value = raw ?? '';
            if (value === '') {
                return usageError(`--${name} expects a non-empty value.`);
            }
            if (spec.values && !spec.values.includes(value)) {
                return usageError(
                    `--${name}: "${value}" is not one of ${spec.values.join(', ')}.`
                );
            }
            args[field] = value;
        }
    }

    if (duplicate !== undefined) {
        return usageError(`flag for "${duplicate}" given twice for "${command}".`);
    }
    return { ok: true, args };
}

export function parseArgs(argv: readonly string[]): ParseResult {
    const tokens = [...argv];

    // No argument, or a help request in the leading position. A --help later in
    // the line is handled by parseFlags, as it reads the tokens.
    if (tokens.length === 0 || tokens[0] === '--help' || tokens[0] === '-h') {
        const topic = tokens[1] === 'list' || tokens[1] === 'view' ? tokens[1] : undefined;
        return { ok: true, kind: 'help', topic };
    }
    if (tokens[0] === '--version' || tokens[0] === '-V') {
        return { ok: true, kind: 'version' };
    }

    const [head, action, ...rest] = tokens;
    if (head !== 'conversation-browser') {
        return usageError(
            `unknown command "${head ?? ''}" — the read-only CLI exposes: conversation-browser list, conversation-browser view.`
        );
    }
    if (action === undefined) {
        return usageError('conversation-browser requires an action: list or view.');
    }
    // `conversation-browser --help`: the help request sits where the action goes.
    if (action === '--help' || action === '-h') {
        return { ok: true, kind: 'help', topic: undefined };
    }
    if (action !== 'list' && action !== 'view') {
        // Read like the flag tables: an inherited name is not a reason to refuse.
        const reason = Object.hasOwn(NOT_EXPOSED_ACTIONS, action) ? NOT_EXPOSED_ACTIONS[action] : undefined;
        return usageError(reason ?? `unknown action "${action}" for conversation-browser: list or view.`);
    }

    const flags = parseFlags(action, rest);
    if (!flags.ok) {
        return flags;
    }
    if (flags.help === true) {
        return { ok: true, kind: 'help', topic: action };
    }
    if (action === 'view' && typeof flags.args.task_id !== 'string') {
        return usageError('conversation-browser view requires --task-id <id>.');
    }
    // The flag table has already typed and validated every value; the cast only
    // names that result (kebab-case flag → MCP field) for the caller.
    if (action === 'list') {
        return {
            ok: true,
            kind: 'list',
            command: 'conversation-browser list',
            args: flags.args as unknown as ListArgs
        };
    }
    return {
        ok: true,
        kind: 'view',
        command: 'conversation-browser view',
        args: flags.args as unknown as ViewArgs
    };
}

function flagLines(table: Readonly<Record<string, FlagSpec>>): string {
    const rows = Object.entries(table).map(([name, spec]) => ({
        flag: `--${name}`,
        // A boolean is true when bare; every other flag takes a value.
        value: spec.kind === 'boolean'
            ? '[true|false]'
            : `<${spec.values ? spec.values.join('|') : spec.kind}>`,
        field: spec.field ?? camelCase(name)
    }));
    const flagWidth = Math.max(...rows.map((row) => row.flag.length));
    const valueWidth = Math.max(...rows.map((row) => row.value.length));
    return rows
        .map((row) => `  ${row.flag.padEnd(flagWidth)}  ${row.value.padEnd(valueWidth)}  → ${row.field}`)
        .join('\n');
}

export function usageText(version: string, topic?: 'list' | 'view'): string {
    const head =
        `rsm ${version} — read-only CLI pilot for conversation_browser (roo-extensions#5344)\n\n` +
        'Usage:\n' +
        '  rsm conversation-browser list [flags]\n' +
        '  rsm conversation-browser view --task-id <id> [flags]\n' +
        '  rsm --help | rsm conversation-browser <list|view> --help | rsm --version\n\n' +
        'Every list/view call appends one JSON line to ~/.roo-state-manager/cli-calls.jsonl\n' +
        '(ts, command, args, duration_ms, bootstrap_ms, startup_ms, cache_size, exit, output_bytes).\n' +
        'Environment: RSM_ENV_FILE=<path>  server .env to read (default: <server>/.env)\n' +
        '              RSM_CLI_JOURNAL=<path> journal file (default: path above)\n\n' +
        'Exit codes: 0 ok · 1 tool error · 2 usage · 3 the call journal is missing or its mode was not asserted.\n' +
        'Not exposed (use the MCP tool): tree, current, summarize, rebuild,\n' +
        '--output-file, --include-archives, --wait-for-archives, --smart-truncation-config.\n' +
        '"view" requires --task-id: the CLI never picks "the latest conversation" for you.';
    if (topic === undefined) {
        return head;
    }
    return (
        `${head}\n\n` +
        `Flags of "conversation-browser ${topic}":\n` +
        flagLines(topic === 'list' ? LIST_FLAGS : VIEW_FLAGS)
    );
}
