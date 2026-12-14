/**
 * Mandatory JSONL journal of the `rsm` CLI (pilot F3 of roo-extensions#5344).
 *
 * @module cli/journal
 * @issue roo-extensions#5344
 *
 * One line per call, appended to `~/.roo-state-manager/cli-calls.jsonl`. The
 * journal is the pilot's measuring instrument: a call that cannot be journaled
 * is reported as such (exit 3) instead of passing for a normal one. There is no
 * opt-out — only a path override (`RSM_CLI_JOURNAL`), for tests and for a seat
 * that keeps its measures elsewhere.
 *
 * The record carries the fields the pilot protocol asks for (timestamp,
 * command, duration, exit, output size) plus what reads the durations:
 * `duration_ms` is the handler alone, i.e. what the MCP tool times on a warm
 * host, while `bootstrap_ms` (environment, module imports, skeleton index) is
 * what a server pays once at boot and a one-shot process pays on every call, and
 * `cache_size` is what that bootstrap bought. `ghosts_evicted` says how much of
 * that cache the hosts would have pruned already. Arguments are the whitelisted
 * flags of the command, never raw argv.
 */

import { promises as fs } from 'fs';
import { homedir } from 'os';
import { dirname, join } from 'path';

export interface JournalEntry {
    /** ISO-8601, UTC. */
    ts: string;
    /** e.g. `conversation-browser list`. */
    command: string;
    /** Whitelisted flags only. */
    args: Record<string, string | number | boolean>;
    /** Handler time alone — comparable with the MCP tool's own timing. */
    duration_ms: number;
    /** Environment load + module imports + skeleton index load. */
    bootstrap_ms: number;
    /** Node start + entry imports, before the run began. */
    startup_ms: number;
    /** Conversations loaded from the skeleton index — what `bootstrap_ms` bought. */
    cache_size: number;
    /**
     * Cache entries dropped before the answer because their backing file is gone
     * (#3721) — what the shared skeleton index carries beyond the live set. The
     * pruning is in-memory only; `view` writes 0.
     */
    ghosts_evicted: number;
    exit: number;
    output_bytes: number;
    pid: number;
    version: string;
    /** Present only when the run raised before a tool result existed. */
    error?: string;
}

export class JournalError extends Error {
    constructor(
        message: string,
        readonly journalPath: string,
        options?: { cause?: unknown; lineWritten?: boolean }
    ) {
        super(message, options);
        this.name = 'JournalError';
        this.lineWritten = options?.lineWritten === true;
    }

    /**
     * True when the line reached the file and only its privacy could not be
     * asserted — the caller says that outcome differently from "not written".
     */
    readonly lineWritten: boolean;
}

export function defaultJournalPath(env: Readonly<Record<string, string | undefined>> = process.env): string {
    const override = env.RSM_CLI_JOURNAL?.trim();
    return override || join(homedir(), '.roo-state-manager', 'cli-calls.jsonl');
}

export async function appendJournal(
    entry: JournalEntry,
    journalPath: string = defaultJournalPath()
): Promise<void> {
    try {
        await fs.mkdir(dirname(journalPath), { recursive: true });
        // One write per line: concurrent callers on the same seat append whole lines.
        await fs.appendFile(journalPath, `${JSON.stringify(entry)}\n`, { encoding: 'utf8', mode: 0o600 });
    } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        throw new JournalError(`journal not written: ${journalPath}: ${reason}`, journalPath, { cause: error });
    }
    // `mode:` above only applies when the file is created: a journal created
    // earlier (another tool, an older CLI) would keep its own mode forever.
    // Re-assert 0600 on every call. POSIX: the mode is real and enforced;
    // Windows: chmod maps the read-only bit and proves nothing about ACLs —
    // there the file relies on the ACLs of the profile directory it lives in.
    try {
        await fs.chmod(journalPath, 0o600);
    } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        throw new JournalError(
            `journal written but its mode was not asserted (0600): ${journalPath}: ${reason}`,
            journalPath,
            { cause: error, lineWritten: true }
        );
    }
}
