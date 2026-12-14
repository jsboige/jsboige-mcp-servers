/**
 * `rsm` journal — the pilot's measuring instrument is mandatory (#5344).
 *
 * @module cli/__tests__/journal
 * @issue roo-extensions#5344
 */

import { promises as fsPromises } from 'fs';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'fs/promises';
import { homedir, tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { JournalError, appendJournal, defaultJournalPath, type JournalEntry } from '../journal.js';

function entry(n: number): JournalEntry {
    return {
        ts: '2026-12-13T00:00:00.000Z',
        command: 'conversation-browser list',
        args: { limit: n },
        duration_ms: 12 * n,
        bootstrap_ms: 0,
        startup_ms: 0,
        cache_size: 10 * n,
        ghosts_evicted: n,
        exit: 0,
        output_bytes: 100 * n,
        pid: 4242,
        version: 'test'
    };
}

describe('rsm journal', () => {
    let dir: string;

    beforeEach(async () => {
        // Out of the repo tree: a leftover must never dirty a checkout.
        dir = await mkdtemp(join(tmpdir(), 'rsm-journal-'));
    });

    afterEach(async () => {
        await rm(dir, { recursive: true, force: true });
    });

    it('the default path is ~/.roo-state-manager/cli-calls.jsonl', () => {
        expect(defaultJournalPath({})).toBe(join(homedir(), '.roo-state-manager', 'cli-calls.jsonl'));
        expect(defaultJournalPath({ RSM_CLI_JOURNAL: '' })).toBe(join(homedir(), '.roo-state-manager', 'cli-calls.jsonl'));
        expect(defaultJournalPath({ RSM_CLI_JOURNAL: '   ' })).toBe(join(homedir(), '.roo-state-manager', 'cli-calls.jsonl'));
    });

    it('RSM_CLI_JOURNAL moves the file — the only override, there is no opt-out', () => {
        expect(defaultJournalPath({ RSM_CLI_JOURNAL: ' D:/measures/cli-calls.jsonl ' })).toBe('D:/measures/cli-calls.jsonl');
    });

    it('appends one JSON line per call, in order, creating the directory', async () => {
        const file = join(dir, 'nested', 'deeper', 'cli-calls.jsonl');

        await appendJournal(entry(1), file);
        await appendJournal(entry(2), file);

        const raw = await readFile(file, 'utf8');
        const lines = raw.split('\n');
        expect(lines).toHaveLength(3);
        expect(lines[2]).toBe('');
        expect(JSON.parse(lines[0])).toEqual(entry(1));
        expect(JSON.parse(lines[1])).toEqual(entry(2));
        expect(raw).not.toContain('undefined');
    });

    it('a line carries the five fields the pilot protocol asks for, and what reads the durations', () => {
        for (const field of ['ts', 'command', 'duration_ms', 'exit', 'output_bytes', 'bootstrap_ms', 'startup_ms', 'cache_size', 'ghosts_evicted']) {
            expect(entry(1)).toHaveProperty(field);
        }
        expect(entry(1)).not.toHaveProperty('error');
    });

    it('throws JournalError, naming the path, when the line cannot be written', async () => {
        // A directory cannot be appended to: the journal is "not writable".
        const file = join(dir, 'is-a-directory');
        await mkdir(file);

        const failure = await appendJournal(entry(1), file).catch((error: unknown) => error);

        expect(failure).toBeInstanceOf(JournalError);
        const journalError = failure as JournalError;
        expect(journalError.name).toBe('JournalError');
        expect(journalError.journalPath).toBe(file);
        expect(journalError.message).toContain('journal not written');
        expect(journalError.message).toContain(file);
    });

    // Windows: chmod maps the read-only bit and says nothing about ACLs — there
    // the journal relies on the ACLs of the profile directory it lives in.
    it.skipIf(process.platform === 'win32')('re-asserts 0600 on an existing file — the mode given at creation is not enough', async () => {
        const file = join(dir, 'cli-calls.jsonl');
        await writeFile(file, `${JSON.stringify(entry(0))}\n`, 'utf8');
        await chmod(file, 0o666);
        expect((await stat(file)).mode & 0o777).toBe(0o666);

        await appendJournal(entry(1), file);

        expect((await stat(file)).mode & 0o777).toBe(0o600);
        // The line was written, then the mode was asserted.
        expect((await readFile(file, 'utf8')).split('\n').filter((line) => line !== '')).toHaveLength(2);
    });

    it('a mode that cannot be asserted is a JournalError that says the line WAS written', async () => {
        const file = join(dir, 'cli-calls.jsonl');
        const chmodSpy = vi.spyOn(fsPromises, 'chmod').mockRejectedValue(new Error('EPERM: operation not permitted, chmod'));

        try {
            const failure = await appendJournal(entry(1), file).catch((error: unknown) => error);

            expect(failure).toBeInstanceOf(JournalError);
            const journalError = failure as JournalError;
            expect(journalError.lineWritten).toBe(true);
            expect(journalError.message).toContain('mode was not asserted');
            expect(journalError.message).toContain(file);
            // Not "not written": the line is there.
            expect(journalError.message).not.toContain('journal not written');
            expect((await readFile(file, 'utf8')).split('\n').filter((line) => line !== '')).toHaveLength(1);
        } finally {
            chmodSpy.mockRestore();
        }
    });

    it('a JournalError says "not written" when the line never reached the file', async () => {
        const file = join(dir, 'is-a-directory');
        await mkdir(file);

        const failure = await appendJournal(entry(1), file).catch((error: unknown) => error);

        expect(failure).toBeInstanceOf(JournalError);
        expect((failure as JournalError).lineWritten).toBe(false);
    });
});
