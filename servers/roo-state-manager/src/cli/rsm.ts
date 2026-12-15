/**
 * `rsm` — read-only CLI pilot for conversation_browser (pilot F3 of roo-extensions#5344).
 *
 * @module cli/rsm
 * @issue roo-extensions#5344
 *
 * Entry point of the CLI. `runCli` returns the exit code and touches nothing
 * but the two streams and the journal, so tests drive it without spawning a
 * process; `bin/rsm.mjs` and a direct `node …/cli/rsm.js` both end in
 * `runCli`, then `process.exit` — the run leaves background work behind by
 * design (the list handler's disk scan, the store's pool) and must not wait
 * for it.
 *
 * Order of a run: parse and refuse (no server module loaded for a usage error)
 * → bootstrap (environment, skeleton index) → the tool's own handler → stdout →
 * journal. stdout carries the tool's text and nothing else: for the life of the
 * process, whatever the server modules write to stdout is sent to stderr.
 */

import { createRequire } from 'module';
import { dirname, resolve } from 'path';
import { fileURLToPath } from 'url';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { StoredConversation } from '../services/unified-store/types.js';
import { bootstrapConversationCache, evictGhostsInMemory, runConversationBrowser } from './conversation-browser.js';
import { appendJournal, JournalError, type JournalEntry } from './journal.js';
import { parseArgs, usageText, type ListArgs, type ViewArgs } from './parse-args.js';

export const EXIT_OK = 0;
export const EXIT_TOOL_ERROR = 1;
export const EXIT_USAGE = 2;
export const EXIT_JOURNAL = 3;

export type CliAction = 'list' | 'view';

export interface RunDependencies {
    /** Tool text sink. Default: process.stdout, as it was before the run claimed it. */
    stdout?(text: string): void;
    /** Diagnostics sink. Default: process.stderr. */
    stderr?(text: string): void;
    journalPath?: string;
    /** Directory that holds `.env` and `package.json`. Default: two levels up from this module. */
    serverRoot?: string;
    version?: string;
    now?(): number;
    /** Time already spent by the process when the run begins. Default: performance.now(). */
    startupMs?(): number;
    bootstrap?(serverRoot: string): Promise<{ cache: Map<string, StoredConversation> }>;
    /** In-memory ghost eviction (#3721), list only. Default: evictGhostsInMemory. */
    evictGhosts?(cache: Map<string, StoredConversation>): Promise<number>;
    run?(action: CliAction, args: ListArgs | ViewArgs, cache: Map<string, StoredConversation>): Promise<CallToolResult>;
    /** Give stdout back when the run ends — for a caller that keeps living. A real run exits with it claimed. */
    restoreStdout?: boolean;
}

function packageVersion(serverRoot: string): string {
    try {
        // Read through the server root, not relative to this module: a published
        // vintage (build-<hash>/) carries no package.json of its own.
        return createRequire(import.meta.url)(resolve(serverRoot, 'package.json')).version as string;
    } catch {
        return 'unknown';
    }
}

export function defaultServerRoot(): string {
    return resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
}

/**
 * Sends everything written to stdout — `console.log` included, which ends
 * there — to stderr, and returns the write function the tool text goes through.
 */
function claimStdout(): { write(text: string): void; restore(): void } {
    // Kept as the very reference that is there, not a bound copy: restore()
    // puts back exactly what the host had installed.
    const original = process.stdout.write;
    process.stdout.write = ((chunk: Uint8Array | string) => process.stderr.write(chunk)) as typeof process.stdout.write;
    return {
        write: (text: string) => { original.call(process.stdout, text); },
        restore: () => { process.stdout.write = original; }
    };
}

export async function runCli(argv: readonly string[], deps: RunDependencies = {}): Promise<number> {
    // The tool text goes through the real stdout; whatever the server modules
    // write there is sent to stderr instead, until the process exits.
    const claimed = deps.stdout ? { write: deps.stdout, restore: () => {} } : claimStdout();
    try {
        return await execute(argv, { ...deps, stdout: claimed.write });
    } finally {
        if (deps.restoreStdout) {
            claimed.restore();
        }
    }
}

async function execute(
    argv: readonly string[],
    deps: RunDependencies & { stdout: (text: string) => void }
): Promise<number> {
    const { stdout: out } = deps;
    const err = deps.stderr ?? ((text: string) => process.stderr.write(text));
    const parsed = parseArgs(argv);
    const serverRoot = deps.serverRoot ?? defaultServerRoot();
    const version = deps.version ?? packageVersion(serverRoot);

    if (!parsed.ok) {
        err(`rsm: ${parsed.message}\n\n${usageText(version)}\n`);
        return EXIT_USAGE;
    }
    if (parsed.kind === 'help') {
        out(`${usageText(version, parsed.topic)}\n`);
        return EXIT_OK;
    }
    if (parsed.kind === 'version') {
        out(`${version}\n`);
        return EXIT_OK;
    }

    const entry: JournalEntry = {
        ts: new Date((deps.now ?? Date.now)()).toISOString(),
        command: parsed.command,
        // Only the flags given are set — parseArgs writes no undefined value.
        args: parsed.args as unknown as JournalEntry['args'],
        duration_ms: 0,
        bootstrap_ms: 0,
        startup_ms: Math.round((deps.startupMs ?? (() => performance.now()))()),
        cache_size: 0,
        ghosts_evicted: 0,
        exit: EXIT_OK,
        output_bytes: 0,
        pid: process.pid,
        version
    };

    let exit = EXIT_OK;
    let text = '';
    let phase: 'bootstrap' | 'handler' = 'bootstrap';
    let phaseStarted = performance.now();
    try {
        const { cache } = await (deps.bootstrap ?? ((root: string) => bootstrapConversationCache(root)))(serverRoot);
        entry.bootstrap_ms = Math.round(performance.now() - phaseStarted);
        entry.cache_size = cache.size;
        // A one-shot process has no background worker to build the index: an
        // empty cache is said before the answer, never left to pass for
        // "there is no conversation".
        if (cache.size === 0) {
            err(
                'rsm: 0 conversation loaded from the skeleton index — the answer below is built on an empty cache '
                    + '(index missing or unreadable, or no storage location found).\n'
            );
        }

        phase = 'handler';
        phaseStarted = performance.now();
        // Same hygiene as the host's list, in memory only, and before the answer:
        // a one-shot has no "next call" to serve a pruned cache from.
        if (parsed.kind === 'list') {
            entry.ghosts_evicted = await (deps.evictGhosts ?? evictGhostsInMemory)(cache);
        }
        const result = await (deps.run ?? runConversationBrowser)(parsed.kind, parsed.args, cache);
        entry.duration_ms = Math.round(performance.now() - phaseStarted);

        text = result.content
            .map((item) => (item.type === 'text' ? item.text : ''))
            .filter((part) => part !== '')
            .join('\n');
        exit = result.isError === true ? EXIT_TOOL_ERROR : EXIT_OK;
        out(`${text}\n`);
    } catch (error) {
        exit = EXIT_TOOL_ERROR;
        entry.error = error instanceof Error ? error.message : String(error);
        // The phase that failed is timed under its own name — never left reading "instant".
        if (phase === 'bootstrap') {
            entry.bootstrap_ms = Math.round(performance.now() - phaseStarted);
        } else {
            entry.duration_ms = Math.round(performance.now() - phaseStarted);
        }
        err(`rsm: ${entry.error}\n`);
    }

    entry.exit = exit;
    entry.output_bytes = Buffer.byteLength(text, 'utf8');

    // The journal is mandatory: a run that escapes it is reported, not passed as normal.
    try {
        await appendJournal(entry, deps.journalPath);
    } catch (error) {
        // Review pt 3: every error of the journal step stays inside the exit-code
        // contract. A stray error used to be rethrown — runCli rejected, and the
        // process left through an unhandled rejection (exit 1) with a printed
        // result the journal cannot vouch for.
        const journalError = error instanceof JournalError ? error : undefined;
        const message = journalError?.message
            ?? `call journal: unexpected error: ${error instanceof Error ? error.message : String(error)}`;
        const outcome = journalError === undefined
            ? 'whether the line was written is unknown'
            : journalError.lineWritten === true
                ? 'journaled, but its mode was NOT asserted'
                : 'NOT journaled';
        err(`rsm: ${message} (exit 3 — ${outcome})\n`);
        exit = EXIT_JOURNAL;
    }
    return exit;
}

export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
    return runCli(argv, { serverRoot: defaultServerRoot() });
}
