/**
 * `rsm` runCli — exit codes, stdout purity, mandatory journal (#5344).
 *
 * @module cli/__tests__/rsm
 * @issue roo-extensions#5344
 *
 * The bootstrap and the tool call are injected: these tests drive the run
 * itself, not the server. The binding to the real handler has its own file
 * (conversation-browser.parity.test.ts).
 */

import { createRequire } from 'module';
import { existsSync, realpathSync } from 'fs';
import { mkdir, mkdtemp, readFile, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { StoredConversation } from '../../services/unified-store/types.js';
import { JournalError, appendJournal } from '../journal.js';
import {
    EXIT_JOURNAL,
    EXIT_OK,
    EXIT_TOOL_ERROR,
    EXIT_USAGE,
    defaultServerRoot,
    runCli,
    type RunDependencies
} from '../rsm.js';

const toolText = (text: string): CallToolResult => ({ content: [{ type: 'text', text }] });
const toolError = (text: string): CallToolResult => ({ content: [{ type: 'text', text }], isError: true });

// The ghost eviction (#3721) reads this seat's storage: a test drives it, never runs it.
const { evictSpy } = vi.hoisted(() => ({ evictSpy: vi.fn() }));

vi.mock('../../tools/task/disk-scanner.js', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../../tools/task/disk-scanner.js')>()),
    evictGoneLocalTasks: evictSpy
}));

// The real journal step, wrapped: a test can make it fail the way this file
// system would not on its own (a stray error, a mode that cannot be asserted).
vi.mock('../journal.js', async (importOriginal) => {
    const original = await importOriginal<typeof import('../journal.js')>();
    return { ...original, appendJournal: vi.fn(original.appendJournal) };
});

const noGhosts = () => ({ evicted: [], skippedRemote: 0, failOpenRoo: false, failOpenClaude: false });

function sinks() {
    const stdout: string[] = [];
    const stderr: string[] = [];
    return {
        stdout,
        stderr,
        deps: {
            stdout: (text: string) => { stdout.push(text); },
            stderr: (text: string) => { stderr.push(text); }
        }
    };
}

const JOURNAL_FIELDS = [
    'args', 'bootstrap_ms', 'cache_size', 'command', 'duration_ms', 'exit', 'ghosts_evicted', 'output_bytes', 'pid', 'startup_ms', 'ts', 'version'
];

/** A cache of `size` skeletons — a run on an empty one says so on stderr. */
function cacheOf(size: number): Map<string, StoredConversation> {
    const cache = new Map<string, StoredConversation>();
    for (let i = 0; i < size; i += 1) {
        cache.set(`t${i}`, { taskId: `t${i}`, sequence: [] } as unknown as StoredConversation);
    }
    return cache;
}

describe('rsm runCli', () => {
    let dir: string;
    let journalPath: string;

    beforeEach(async () => {
        // Out of the repo tree: a leftover must never dirty a checkout.
        dir = await mkdtemp(join(tmpdir(), 'rsm-run-'));
        journalPath = join(dir, 'cli-calls.jsonl');
        evictSpy.mockResolvedValue(noGhosts());
    });

    afterEach(async () => {
        await rm(dir, { recursive: true, force: true });
    });

    async function journalLines(): Promise<Record<string, unknown>[]> {
        const raw = await readFile(journalPath, 'utf8');
        return raw.split('\n').filter((line) => line !== '').map((line) => JSON.parse(line) as Record<string, unknown>);
    }

    describe('a successful call', () => {
        it('list: the tool text alone on stdout, exit 0, one journal line', async () => {
            const s = sinks();
            const cache = cacheOf(1);
            const bootstrap = vi.fn(async () => ({ cache }));
            const run = vi.fn<NonNullable<RunDependencies['run']>>(async () => toolText('LIST TEXT'));

            const exit = await runCli(['conversation-browser', 'list', '--limit', '3'], {
                ...s.deps,
                journalPath,
                version: '9.9.9',
                bootstrap,
                run,
                now: () => Date.UTC(2026, 11, 13, 1, 2, 3),
                startupMs: () => 4.4
            });

            expect(exit).toBe(EXIT_OK);
            expect(s.stdout).toEqual(['LIST TEXT\n']);
            expect(s.stderr).toEqual([]);
            expect(bootstrap).toHaveBeenCalledTimes(1);
            expect(run).toHaveBeenCalledWith('list', { limit: 3 }, cache);

            const lines = await journalLines();
            expect(lines).toHaveLength(1);
            expect(lines[0]).toEqual({
                ts: '2026-12-13T01:02:03.000Z',
                command: 'conversation-browser list',
                args: { limit: 3 },
                duration_ms: expect.any(Number),
                bootstrap_ms: expect.any(Number),
                startup_ms: 4,
                cache_size: 1,
                ghosts_evicted: 0,
                exit: 0,
                output_bytes: 'LIST TEXT'.length,
                pid: process.pid,
                version: '9.9.9'
            });
            expect(Object.keys(lines[0]).sort()).toEqual(JOURNAL_FIELDS);
        });

        it('view: the flags reach the handler under their MCP names', async () => {
            const s = sinks();
            const cache = new Map<string, StoredConversation>();
            const run = vi.fn<NonNullable<RunDependencies['run']>>(async () => toolText('VIEW TEXT'));

            const exit = await runCli(
                ['conversation-browser', 'view', '--task-id', 'abc', '--detail-level', 'summary', '--smart-truncation=false'],
                { ...s.deps, journalPath, version: 'test', bootstrap: async () => ({ cache }), run }
            );

            expect(exit).toBe(EXIT_OK);
            expect(run).toHaveBeenCalledWith(
                'view',
                { task_id: 'abc', detail_level: 'summary', smart_truncation: false },
                cache
            );
            expect(s.stdout).toEqual(['VIEW TEXT\n']);
            // A host prunes its cache on list calls only — the CLI does the same.
            expect(evictSpy).not.toHaveBeenCalled();
        });

        it('list: ghosts are dropped from the cache before the handler, and counted in the journal', async () => {
            const s = sinks();
            const cache = cacheOf(3);
            evictSpy.mockImplementation(async () => {
                // What the real eviction does to the Map it is given.
                cache.delete('t2');
                return { ...noGhosts(), evicted: ['t2'] };
            });
            const run = vi.fn<NonNullable<RunDependencies['run']>>(async () => toolText('LIST TEXT'));

            const exit = await runCli(['conversation-browser', 'list'], {
                ...s.deps,
                journalPath,
                version: 'test',
                bootstrap: async () => ({ cache }),
                run
            });

            expect(exit).toBe(EXIT_OK);
            expect(evictSpy).toHaveBeenCalledTimes(1);
            expect(evictSpy).toHaveBeenCalledWith(cache);
            expect(cache.has('t2')).toBe(false);
            expect(run).toHaveBeenCalledWith('list', {}, cache);
            expect(s.stderr).toEqual([]);
            const [line] = await journalLines();
            // The size is what was loaded; what was pruned is said apart.
            expect(line.cache_size).toBe(3);
            expect(line.ghosts_evicted).toBe(1);
        });

        it('the journal records only the whitelisted flags, never raw argv', async () => {
            await runCli(['conversation-browser', 'list', '--content-pattern', 'un motif', '--limit=2'], {
                ...sinks().deps,
                journalPath,
                version: 'test',
                bootstrap: async () => ({ cache: new Map() }),
                run: async () => toolText('ok')
            });

            const [line] = await journalLines();
            expect(line.args).toEqual({ contentPattern: 'un motif', limit: 2 });
        });

        it('the version defaults to the server package.json', async () => {
            const serverPackage = createRequire(import.meta.url)('../../../package.json') as { version: string };
            const s = sinks();

            const exit = await runCli(['--version'], { ...s.deps });

            expect(exit).toBe(EXIT_OK);
            expect(s.stdout).toEqual([`${serverPackage.version}\n`]);
        });

        it('defaultServerRoot is the server directory — the one that holds package.json', () => {
            const root = defaultServerRoot();
            expect(realpathSync(join(root, 'package.json')))
                .toBe(realpathSync(createRequire(import.meta.url).resolve('../../../package.json')));
            expect(existsSync(join(root, 'mcp-wrapper.cjs'))).toBe(true);
        });
    });

    describe('what a one-shot process cannot hide', () => {
        it('an empty cache is announced on stderr before the answer, and journaled as such', async () => {
            const s = sinks();

            const exit = await runCli(['conversation-browser', 'list'], {
                ...s.deps,
                journalPath,
                version: 'test',
                bootstrap: async () => ({ cache: new Map<string, StoredConversation>() }),
                run: async () => toolText('EMPTY ANSWER')
            });

            expect(exit).toBe(EXIT_OK);
            expect(s.stdout).toEqual(['EMPTY ANSWER\n']);
            expect(s.stderr).toHaveLength(1);
            expect(s.stderr[0]).toContain('0 conversation loaded');
            const [line] = await journalLines();
            expect(line.cache_size).toBe(0);
        });

        it('a loaded cache is said by its size in the journal, and by nothing on stderr', async () => {
            const s = sinks();

            await runCli(['conversation-browser', 'list'], {
                ...s.deps,
                journalPath,
                version: 'test',
                bootstrap: async () => ({ cache: cacheOf(7) }),
                run: async () => toolText('LIST TEXT')
            });

            expect(s.stderr).toEqual([]);
            const [line] = await journalLines();
            expect(line.cache_size).toBe(7);
        });
    });

    describe('failures are journaled too', () => {
        it('a tool error (isError): exit 1, the tool text is printed and the line says exit 1', async () => {
            const s = sinks();

            const exit = await runCli(['conversation-browser', 'view', '--task-id', 'ghost'], {
                ...s.deps,
                journalPath,
                version: 'test',
                bootstrap: async () => ({ cache: cacheOf(1) }),
                run: async () => toolError('Session introuvable: ghost')
            });

            expect(exit).toBe(EXIT_TOOL_ERROR);
            expect(s.stdout).toEqual(['Session introuvable: ghost\n']);
            expect(s.stderr).toEqual([]);
            const [line] = await journalLines();
            expect(line).toMatchObject({ exit: 1, output_bytes: 'Session introuvable: ghost'.length });
            expect(line).not.toHaveProperty('error');
        });

        it('the handler throws: exit 1, the message on stderr, the line carries error and duration_ms', async () => {
            const s = sinks();

            const exit = await runCli(['conversation-browser', 'list'], {
                ...s.deps,
                journalPath,
                version: 'test',
                bootstrap: async () => ({ cache: cacheOf(1) }),
                run: async () => { throw new Error('boom in the handler'); }
            });

            expect(exit).toBe(EXIT_TOOL_ERROR);
            expect(s.stdout).toEqual([]);
            expect(s.stderr).toEqual(['rsm: boom in the handler\n']);
            const [line] = await journalLines();
            expect(line).toMatchObject({ exit: 1, error: 'boom in the handler', output_bytes: 0 });
            // The phase that failed is timed, not left reading "instant" — a number, in ms.
            expect(line.duration_ms).toEqual(expect.any(Number));
            expect(line.bootstrap_ms).toEqual(expect.any(Number));
        });

        it('the bootstrap throws: exit 1, the handler is never called, the line carries error and bootstrap_ms', async () => {
            const s = sinks();
            const run = vi.fn<NonNullable<RunDependencies['run']>>(async () => toolText('never'));

            const exit = await runCli(['conversation-browser', 'list'], {
                ...s.deps,
                journalPath,
                version: 'test',
                bootstrap: async () => { throw new Error('skeleton index unreadable'); },
                run
            });

            expect(exit).toBe(EXIT_TOOL_ERROR);
            expect(run).not.toHaveBeenCalled();
            expect(s.stderr).toEqual(['rsm: skeleton index unreadable\n']);
            const [line] = await journalLines();
            expect(line).toMatchObject({ exit: 1, error: 'skeleton index unreadable', duration_ms: 0 });
            expect(line.bootstrap_ms).toEqual(expect.any(Number));
        });

        it('the journal cannot be written: exit 3, and stderr says it is NOT journaled', async () => {
            const s = sinks();
            // A directory cannot be appended to.
            const unwritable = join(dir, 'is-a-directory');
            await mkdir(unwritable);

            const exit = await runCli(['conversation-browser', 'list'], {
                ...s.deps,
                journalPath: unwritable,
                version: 'test',
                bootstrap: async () => ({ cache: cacheOf(1) }),
                run: async () => toolText('LIST TEXT')
            });

            expect(exit).toBe(EXIT_JOURNAL);
            expect(s.stdout).toEqual(['LIST TEXT\n']);
            expect(s.stderr).toHaveLength(1);
            expect(s.stderr[0]).toContain('journal not written');
            expect(s.stderr[0]).toContain(unwritable);
            expect(s.stderr[0]).toContain('exit 3');
            expect(s.stderr[0]).toContain('NOT journaled');
        });

        it('a stray error from the journal step stays in the contract: exit 3, said on stderr (review pt 3)', async () => {
            const s = sinks();
            // Anything but a JournalError: runCli used to rethrow it — a rejection
            // instead of an exit code, after the result was already printed.
            vi.mocked(appendJournal).mockRejectedValueOnce(new Error('EIO: i/o error, write'));

            const exit = await runCli(['conversation-browser', 'list'], {
                ...s.deps,
                journalPath,
                version: 'test',
                bootstrap: async () => ({ cache: cacheOf(1) }),
                run: async () => toolText('LIST TEXT')
            });

            expect(exit).toBe(EXIT_JOURNAL);
            expect(s.stdout).toEqual(['LIST TEXT\n']);
            expect(s.stderr).toHaveLength(1);
            expect(s.stderr[0]).toContain('call journal: unexpected error: EIO: i/o error, write');
            expect(s.stderr[0]).toContain('exit 3');
            // A stray error says nothing about whether the line landed.
            expect(s.stderr[0]).toContain('whether the line was written is unknown');
        });

        it('the line was written but its mode could not be asserted: exit 3, and stderr does not claim "not journaled"', async () => {
            const s = sinks();
            vi.mocked(appendJournal).mockRejectedValueOnce(
                new JournalError(`journal written but its mode was not asserted (0600): ${journalPath}: EPERM`, journalPath, {
                    lineWritten: true
                })
            );

            const exit = await runCli(['conversation-browser', 'list'], {
                ...s.deps,
                journalPath,
                version: 'test',
                bootstrap: async () => ({ cache: cacheOf(1) }),
                run: async () => toolText('LIST TEXT')
            });

            expect(exit).toBe(EXIT_JOURNAL);
            expect(s.stdout).toEqual(['LIST TEXT\n']);
            expect(s.stderr).toHaveLength(1);
            expect(s.stderr[0]).toContain('exit 3 — journaled, but its mode was NOT asserted');
            expect(s.stderr[0]).not.toContain('NOT journaled');
        });
    });

    describe('no tool call, no journal', () => {
        it('a usage error: exit 2, usage on stderr, nothing loaded, nothing journaled', async () => {
            const s = sinks();
            const bootstrap = vi.fn(async () => ({ cache: new Map() }));

            const exit = await runCli(['conversation-browser', 'rebuild'], {
                ...s.deps,
                journalPath,
                version: '9.9.9',
                bootstrap
            });

            expect(exit).toBe(EXIT_USAGE);
            expect(s.stdout).toEqual([]);
            expect(bootstrap).not.toHaveBeenCalled();
            expect(s.stderr).toHaveLength(1);
            expect(s.stderr[0].startsWith('rsm: refused: rebuild writes the caches')).toBe(true);
            expect(s.stderr[0]).toContain('rsm 9.9.9');
            await expect(readFile(journalPath)).rejects.toMatchObject({ code: 'ENOENT' });
        });

        // The flag table used to answer for a name inherited from Object.prototype
        // (roo-extensions#5380): --constructor=x threw out of the parser (exit 1
        // and a stack trace), --toString=x was accepted and journaled. Such a name
        // is an unknown flag: the exit and the stderr of an ordinary one.
        it.each(['constructor', 'toString', '__proto__', 'hasOwnProperty'])(
            '--%s=x: exit 2 and the stderr of an ordinary unknown flag, nothing loaded, nothing journaled',
            async (name) => {
                const ordinary = sinks();
                const exitOfOrdinary = await runCli(['conversation-browser', 'list', '--bogus'], {
                    ...ordinary.deps,
                    journalPath,
                    version: '9.9.9'
                });

                const s = sinks();
                const bootstrap = vi.fn(async () => ({ cache: new Map() }));
                const run = vi.fn<NonNullable<RunDependencies['run']>>(async () => toolText('LIST TEXT'));

                const exit = await runCli(['conversation-browser', 'list', `--${name}=x`], {
                    ...s.deps,
                    journalPath,
                    version: '9.9.9',
                    bootstrap,
                    run
                });

                expect(exitOfOrdinary).toBe(EXIT_USAGE);
                expect(exit).toBe(EXIT_USAGE);
                // The same text as for an ordinary unknown flag, the name apart — no stack trace.
                expect(s.stderr).toHaveLength(1);
                expect(s.stderr[0]?.replaceAll(`"--${name}"`, '"--bogus"')).toBe(ordinary.stderr[0]);
                expect(s.stdout).toEqual([]);
                expect(bootstrap).not.toHaveBeenCalled();
                expect(run).not.toHaveBeenCalled();
                await expect(readFile(journalPath)).rejects.toMatchObject({ code: 'ENOENT' });
            }
        );

        const answers: [argv: string[], startsWith: string, contains: string][] = [
            [['--help'], 'rsm 1.0 — read-only CLI pilot', 'Usage:'],
            [['conversation-browser', 'view', '--help'], 'rsm 1.0 — read-only CLI pilot', 'Flags of "conversation-browser view"'],
            [['--version'], '1.0', '1.0']
        ];
        it.each(answers)('%j: exit 0, the answer on stdout', async (argv, startsWith, contains) => {
            const s = sinks();

            const exit = await runCli(argv, { ...s.deps, journalPath, version: '1.0' });

            expect(exit).toBe(EXIT_OK);
            expect(s.stderr).toEqual([]);
            expect(s.stdout).toHaveLength(1);
            expect(s.stdout[0]?.startsWith(startsWith)).toBe(true);
            expect(s.stdout[0]).toContain(contains);
            await expect(readFile(journalPath)).rejects.toMatchObject({ code: 'ENOENT' });
        });
    });

    describe('stdout purity, with the real streams', () => {
        /** Both real streams, captured: what reaches stdout is read, not assumed. */
        function captureStreams() {
            const stdoutChunks: string[] = [];
            const stderrChunks: string[] = [];
            const stdoutWrite = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: unknown) => {
                stdoutChunks.push(String(chunk));
                return true;
            }) as never);
            const stderrWrite = vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: unknown) => {
                stderrChunks.push(String(chunk));
                return true;
            }) as never);
            return {
                stdout: () => stdoutChunks.join(''),
                stderr: () => stderrChunks.join(''),
                installed: process.stdout.write,
                restore: () => {
                    stdoutWrite.mockRestore();
                    stderrWrite.mockRestore();
                }
            };
        }

        it('anything the server modules write to stdout goes to stderr — only the tool text reaches stdout', async () => {
            const streams = captureStreams();

            try {
                const exit = await runCli(['conversation-browser', 'view', '--task-id', 't1'], {
                    journalPath,
                    version: 'test',
                    restoreStdout: true,
                    bootstrap: async () => {
                        console.log('log from a server module');
                        process.stdout.write('direct write during bootstrap\n');
                        return { cache: new Map() };
                    },
                    run: async () => {
                        console.info('info from a server module');
                        process.stdout.write('direct write from the handler\n');
                        return toolText('VIEW TEXT');
                    }
                });
                expect(exit).toBe(EXIT_OK);
            } finally {
                streams.restore();
            }

            expect(streams.stdout()).toBe('VIEW TEXT\n');
            expect(streams.stderr()).toContain('direct write during bootstrap\n');
            expect(streams.stderr()).toContain('direct write from the handler\n');
            expect(streams.stdout()).not.toContain('server module');
            expect(streams.stderr()).not.toContain('VIEW TEXT');
        });

        it('a run that keeps living can take stdout back', async () => {
            const streams = captureStreams();

            try {
                await runCli(['--version'], { version: 'test', restoreStdout: true });
                // The very function the host had installed, not a copy of it.
                expect(process.stdout.write).toBe(streams.installed);
            } finally {
                streams.restore();
            }
        });

        it('by default stdout stays claimed until the process exits — a late log cannot follow the answer', async () => {
            const streams = captureStreams();

            try {
                await runCli(['--version'], { version: 'test' });
                expect(process.stdout.write).not.toBe(streams.installed);
                // A server module logging after the run lands on stderr, not after the answer.
                process.stdout.write('late log\n');
            } finally {
                streams.restore();
            }

            expect(streams.stdout()).toBe('test\n');
            expect(streams.stderr()).toBe('late log\n');
        });
    });
});
