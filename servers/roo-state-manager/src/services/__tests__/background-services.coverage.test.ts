/**
 * #833 Sprint C3 — add-only branch/line coverage complement for background-services.ts
 *
 * Targets the two largest EXPORTED-but-untested functions the happy-path suites
 * (src/services/__tests__/background-services.test.ts + tests/unit/services/...)
 * never exercise:
 *
 *   - loadClaudeCodeSessions()      L344-398  — whole body untested
 *   - startSkeletonRefreshWorker()  L442-624  — the ~170-stmt setInterval body,
 *                                                driven once via fake timers
 *
 * Add-only: no source change, no change to the existing suites. Mocks target the
 * SAME module specifiers the SUT resolves (../../utils/... and ../... from __tests__/,
 * matching the verified depth of the existing suite — see
 * [[lesson-vi-mock-path-depth-silent-noop]]).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// --- fs: control readdir/stat, let writes resolve harmlessly (saveSkeletonIndex) ---
vi.mock('fs', async () => {
    const actual = await vi.importActual<typeof import('fs')>('fs');
    return {
        ...actual,
        promises: {
            readdir: vi.fn(),
            readFile: vi.fn(),
            writeFile: vi.fn().mockResolvedValue(undefined),
            stat: vi.fn(),
            access: vi.fn(),
            mkdir: vi.fn().mockResolvedValue(undefined),
            unlink: vi.fn().mockResolvedValue(undefined),
            rename: vi.fn().mockResolvedValue(undefined),
        },
    };
});

// --- heavy transitive import: mock like the existing suite (never invoked here) ---
vi.mock('../task-indexer.js', () => ({
    TaskIndexer: class {
        async indexTask() { return []; }
        async countPointsByHostOs() { return 0; }
    },
    getHostIdentifier: vi.fn().mockReturnValue('test-host'),
}));

vi.mock('../../utils/roo-storage-detector.js', () => ({
    RooStorageDetector: {
        detectStorageLocations: vi.fn(),
        analyzeConversation: vi.fn(),
    },
}));

// dynamic import target inside both functions
vi.mock('../../utils/claude-storage-detector.js', () => ({
    ClaudeStorageDetector: {
        detectStorageLocations: vi.fn(),
        analyzeConversation: vi.fn(),
    },
}));

// #4352: keep the real module (isLocallyIndexable) and spy on the retired fleet gate,
// so a test can prove the local-scan paths no longer consult it.
vi.mock('../task-partition.js', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../task-partition.js')>()),
    shouldIndexTask: vi.fn().mockReturnValue(true),
}));

vi.mock('../unified-store/dual-write.js', () => ({
    dualWriteConversationToStore: vi.fn().mockResolvedValue({ ok: true }),
}));

import { promises as fs } from 'fs';
import {
    loadClaudeCodeSessions,
    startSkeletonRefreshWorker,
    SKELETON_REFRESH_INTERVAL_MS,
} from '../background-services.js';
import { RooStorageDetector } from '../../utils/roo-storage-detector.js';
import { ClaudeStorageDetector } from '../../utils/claude-storage-detector.js';
import { shouldIndexTask } from '../task-partition.js';
import { dualWriteConversationToStore } from '../unified-store/dual-write.js';
import type { ServerState } from '../state-manager.service.js';
import type { StoredConversation } from '../unified-store/types.js';
import type { SkeletonHeader } from '../../types/conversation.js';
const mockFs = fs as unknown as Record<'readdir' | 'readFile' | 'writeFile' | 'stat' | 'access' | 'mkdir' | 'unlink', ReturnType<typeof vi.fn>>;
const mockRoo = RooStorageDetector as unknown as { detectStorageLocations: ReturnType<typeof vi.fn>; analyzeConversation: ReturnType<typeof vi.fn> };
const mockClaude = ClaudeStorageDetector as unknown as { detectStorageLocations: ReturnType<typeof vi.fn>; analyzeConversation: ReturnType<typeof vi.fn> };
const mockShouldIndex = shouldIndexTask as unknown as ReturnType<typeof vi.fn>;
const mockDualWrite = dualWriteConversationToStore as unknown as ReturnType<typeof vi.fn>;

function makeSkeleton(taskId: string, over?: Partial<StoredConversation>): StoredConversation {
    return {
        taskId,
        metadata: {
            title: `Task ${taskId}`,
            lastActivity: '2026-02-10T10:00:00Z',
            createdAt: '2026-02-10T09:00:00Z',
            messageCount: 3,
            actionCount: 1,
            totalSize: 512,
        },
        sequence: [{ role: 'user', content: 'hi' } as any],
        ...over,
    } as StoredConversation;
}

function makeState(over?: Partial<ServerState>): ServerState {
    return {
        conversationCache: new Map<string, SkeletonHeader>(),
        qdrantIndexQueue: new Set<string>(),
        qdrantIndexInterval: null,
        skeletonRefreshInterval: null,
        lastSkeletonRefreshAt: 0,
        machineId: 'test-machine',
        fleetRoster: ['test-machine'],
        ...over,
    } as unknown as ServerState;
}

/** A `Dirent`-like entry for readdir({ withFileTypes: true }). */
function dirent(name: string, isDir = true): any {
    return { name, isDirectory: () => isDir };
}

beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    // sensible defaults; individual tests override
    mockShouldIndex.mockReturnValue(true);
    mockDualWrite.mockResolvedValue({ ok: true });
    delete process.env.ROO_INDEX_FORCE;
});

afterEach(() => {
    vi.restoreAllMocks();
    delete process.env.ROO_INDEX_FORCE;
});

// =========================================================================
// loadClaudeCodeSessions (L344-398)
// =========================================================================
describe('loadClaudeCodeSessions', () => {
    it('returns early when no Claude project directories are found (L349-351)', async () => {
        mockClaude.detectStorageLocations.mockResolvedValue([]);
        const cache = new Map<string, SkeletonHeader>();

        await loadClaudeCodeSessions(cache);

        expect(cache.size).toBe(0);
        expect(mockFs.readdir).not.toHaveBeenCalled();
        expect(mockClaude.analyzeConversation).not.toHaveBeenCalled();
    });

    it('loads sessions, stamps source/dataSource, dual-writes the full skeleton (L360-395)', async () => {
        mockClaude.detectStorageLocations.mockResolvedValue([{ projectPath: '/proj/alpha' }]);
        mockFs.readdir.mockResolvedValue(['s1.jsonl', 's2.jsonl', 'notes.txt']);
        mockClaude.analyzeConversation.mockImplementation(async (taskId: string) => makeSkeleton(taskId));
        const cache = new Map<string, SkeletonHeader>();

        await loadClaudeCodeSessions(cache);

        // only the two .jsonl files → per-session taskIds `claude-{basename}--{uuid}`
        expect(cache.size).toBe(2);
        const h = cache.get('claude-alpha--s1');
        expect(h).toBeDefined();
        expect((h!.metadata as any).source).toBe('claude-code');
        expect((h!.metadata as any).dataSource).toBe('claude');
        expect(mockDualWrite).toHaveBeenCalledTimes(2);
        // dual-write receives the FULL skeleton (has sequence), not the header
        expect((mockDualWrite.mock.calls[0][1] as any).sequence).toBeDefined();
    });

    it('skips a project dir with no .jsonl files (files.length === 0, L364)', async () => {
        mockClaude.detectStorageLocations.mockResolvedValue([{ projectPath: '/proj/empty' }]);
        mockFs.readdir.mockResolvedValue(['README.md', 'data.bin']);
        const cache = new Map<string, SkeletonHeader>();

        await loadClaudeCodeSessions(cache);

        expect(cache.size).toBe(0);
        expect(mockClaude.analyzeConversation).not.toHaveBeenCalled();
    });

    it('skips a taskId already present in the cache (L371)', async () => {
        mockClaude.detectStorageLocations.mockResolvedValue([{ projectPath: '/proj/alpha' }]);
        mockFs.readdir.mockResolvedValue(['s1.jsonl']);
        const cache = new Map<string, SkeletonHeader>([['claude-alpha--s1', { taskId: 'claude-alpha--s1' } as SkeletonHeader]]);

        await loadClaudeCodeSessions(cache);

        expect(mockClaude.analyzeConversation).not.toHaveBeenCalled();
        expect(cache.size).toBe(1);
    });

    it('does not cache a null skeleton or one with an empty sequence (L377)', async () => {
        mockClaude.detectStorageLocations.mockResolvedValue([{ projectPath: '/proj/alpha' }]);
        mockFs.readdir.mockResolvedValue(['null.jsonl', 'empty.jsonl']);
        mockClaude.analyzeConversation.mockImplementation(async (taskId: string) => {
            if (taskId.endsWith('null')) return null;
            return makeSkeleton(taskId, { sequence: [] });
        });
        const cache = new Map<string, SkeletonHeader>();

        await loadClaudeCodeSessions(cache);

        expect(cache.size).toBe(0);
        expect(mockDualWrite).not.toHaveBeenCalled();
    });

    it('initialises metadata when the skeleton has none (!skeleton.metadata, L378)', async () => {
        mockClaude.detectStorageLocations.mockResolvedValue([{ projectPath: '/proj/beta' }]);
        mockFs.readdir.mockResolvedValue(['x.jsonl']);
        mockClaude.analyzeConversation.mockResolvedValue({
            taskId: 'claude-beta--x',
            sequence: [{ role: 'user', content: 'hi' }],
            // no metadata field at all
        } as any);
        const cache = new Map<string, SkeletonHeader>();

        await loadClaudeCodeSessions(cache);

        const h = cache.get('claude-beta--x');
        expect(h).toBeDefined();
        expect((h!.metadata as any).source).toBe('claude-code');
        expect((h!.metadata as any).dataSource).toBe('claude');
    });

    it('catches a per-session analyze error and continues (L386-388)', async () => {
        mockClaude.detectStorageLocations.mockResolvedValue([{ projectPath: '/proj/alpha' }]);
        mockFs.readdir.mockResolvedValue(['bad.jsonl', 'good.jsonl']);
        mockClaude.analyzeConversation.mockImplementation(async (taskId: string) => {
            if (taskId.endsWith('bad')) throw new Error('parse boom');
            return makeSkeleton(taskId);
        });
        const cache = new Map<string, SkeletonHeader>();

        await loadClaudeCodeSessions(cache);

        // the good one still loads despite the bad one throwing
        expect(cache.has('claude-alpha--good')).toBe(true);
        expect(cache.size).toBe(1);
    });

    it('catches a project-dir readdir error and continues (L390-392)', async () => {
        mockClaude.detectStorageLocations.mockResolvedValue([{ projectPath: '/proj/broken' }, { projectPath: '/proj/alpha' }]);
        mockFs.readdir.mockImplementation(async (p: string) => {
            if (p.includes('broken')) throw new Error('EACCES');
            return ['s1.jsonl'];
        });
        mockClaude.analyzeConversation.mockImplementation(async (taskId: string) => makeSkeleton(taskId));
        const cache = new Map<string, SkeletonHeader>();

        await loadClaudeCodeSessions(cache);

        // broken dir skipped, alpha loaded
        expect(cache.has('claude-alpha--s1')).toBe(true);
        expect(cache.size).toBe(1);
    });

    it('swallows a top-level discovery failure (non-blocking, L396-398)', async () => {
        mockClaude.detectStorageLocations.mockRejectedValue(new Error('detector down'));
        const cache = new Map<string, SkeletonHeader>();

        await expect(loadClaudeCodeSessions(cache)).resolves.toBeUndefined();
        expect(cache.size).toBe(0);
    });
});

// =========================================================================
// startSkeletonRefreshWorker (L442-624) — interval body via fake timers
// =========================================================================
describe('startSkeletonRefreshWorker', () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });
    afterEach(() => {
        vi.clearAllTimers();
        vi.useRealTimers();
    });

    /** Register the worker then fire the interval callback exactly once. */
    async function fireOnce(state: ServerState): Promise<void> {
        startSkeletonRefreshWorker(state);
        await vi.advanceTimersByTimeAsync(SKELETON_REFRESH_INTERVAL_MS);
    }

    it('clears a pre-existing interval before re-arming (L443-444)', async () => {
        const clearSpy = vi.spyOn(global, 'clearInterval');
        mockRoo.detectStorageLocations.mockResolvedValue([]);
        mockClaude.detectStorageLocations.mockResolvedValue([]);
        const state = makeState({ skeletonRefreshInterval: setInterval(() => {}, 1_000_000) as any });

        await fireOnce(state);

        expect(clearSpy).toHaveBeenCalled();
    });

    it('scans a modified Roo task: rebuilds skeleton, dual-writes, queues for Qdrant, counts new (L458-515)', async () => {
        mockRoo.detectStorageLocations.mockResolvedValue(['/roo/loc1']);
        mockFs.readdir.mockResolvedValue([dirent('task-A'), dirent('.skeletons'), dirent('afile', false)]);
        mockFs.stat.mockResolvedValue({ mtime: new Date('2026-03-01T00:00:00Z') } as any);
        mockRoo.analyzeConversation.mockResolvedValue(makeSkeleton('task-A'));
        mockClaude.detectStorageLocations.mockResolvedValue([]);
        const state = makeState();

        await fireOnce(state);

        expect(mockRoo.analyzeConversation).toHaveBeenCalledWith('task-A', expect.stringContaining('task-A'));
        expect(state.conversationCache.has('task-A')).toBe(true);
        expect(state.qdrantIndexQueue.has('task-A')).toBe(true);
        expect(mockDualWrite).toHaveBeenCalledWith('task-A', expect.objectContaining({ taskId: 'task-A' }));
    });

    it('skips a Roo task not modified since last check (mtimeMs <= lastCheck, L473)', async () => {
        mockRoo.detectStorageLocations.mockResolvedValue(['/roo/loc1']);
        mockFs.readdir.mockResolvedValue([dirent('old-task')]);
        mockFs.stat.mockResolvedValue({ mtime: new Date('2020-01-01T00:00:00Z') } as any);
        mockClaude.detectStorageLocations.mockResolvedValue([]);
        const state = makeState({ lastSkeletonRefreshAt: new Date('2026-01-01T00:00:00Z').getTime() });

        await fireOnce(state);

        expect(mockRoo.analyzeConversation).not.toHaveBeenCalled();
        expect(state.qdrantIndexQueue.size).toBe(0);
    });

    it('preserves existing indexingState and counts an updated task (L481-515)', async () => {
        mockRoo.detectStorageLocations.mockResolvedValue(['/roo/loc1']);
        mockFs.readdir.mockResolvedValue([dirent('task-U')]);
        mockFs.stat.mockResolvedValue({ mtime: new Date('2026-03-01T00:00:00Z') } as any);
        // skeleton from analyze carries NO indexingState → must inherit from cache
        mockRoo.analyzeConversation.mockResolvedValue(makeSkeleton('task-U'));
        const existing: SkeletonHeader = {
            taskId: 'task-U',
            metadata: {
                lastActivity: '2020-01-01T00:00:00Z',
                indexingState: { indexStatus: 'success', lastIndexedAt: '2020-01-01T00:00:00Z' },
            } as any,
        } as SkeletonHeader;
        const state = makeState({ conversationCache: new Map([['task-U', existing]]) });

        await fireOnce(state);

        const updated = state.conversationCache.get('task-U');
        expect((updated!.metadata as any).indexingState).toEqual({ indexStatus: 'success', lastIndexedAt: '2020-01-01T00:00:00Z' });
        // lastActivity (2026) > lastIndexedAt (2020) → re-queued
        expect(state.qdrantIndexQueue.has('task-U')).toBe(true);
    });

    it('in FORCE mode, does not re-queue an already-indexed unchanged task (alreadyIndexedInForceMode, L506-513)', async () => {
        process.env.ROO_INDEX_FORCE = '1';
        mockRoo.detectStorageLocations.mockResolvedValue(['/roo/loc1']);
        mockFs.readdir.mockResolvedValue([dirent('task-F')]);
        mockFs.stat.mockResolvedValue({ mtime: new Date('2026-03-01T00:00:00Z') } as any);
        // analyze returns a skeleton whose header already has success + a NEWER lastIndexedAt
        const skel = makeSkeleton('task-F');
        (skel.metadata as any).indexingState = { indexStatus: 'success', lastIndexedAt: '2026-06-01T00:00:00Z' };
        mockRoo.analyzeConversation.mockResolvedValue(skel);
        mockClaude.detectStorageLocations.mockResolvedValue([]);
        const state = makeState();

        await fireOnce(state);

        // file mtime (2026-03) <= lastIndexedAt (2026-06) in FORCE mode → skip queue
        expect(state.qdrantIndexQueue.has('task-F')).toBe(false);
    });

    it('#4352: queues a locally scanned Roo task even when the fleet hash names another machine', async () => {
        mockShouldIndex.mockReturnValue(false);
        mockRoo.detectStorageLocations.mockResolvedValue(['/roo/loc1']);
        mockFs.readdir.mockResolvedValue([dirent('task-N')]);
        mockFs.stat.mockResolvedValue({ mtime: new Date('2026-03-01T00:00:00Z') } as any);
        mockRoo.analyzeConversation.mockResolvedValue(makeSkeleton('task-N'));
        mockClaude.detectStorageLocations.mockResolvedValue([]);
        const state = makeState();

        await fireOnce(state);

        // Only this machine can read task-N: gating it on the hash left it to nobody.
        expect(state.conversationCache.has('task-N')).toBe(true);
        expect(state.qdrantIndexQueue.has('task-N')).toBe(true);
        expect(mockShouldIndex).not.toHaveBeenCalled();
    });

    it('#4352: queues a locally scanned Claude session even when the fleet hash names another machine', async () => {
        mockShouldIndex.mockReturnValue(false);
        mockRoo.detectStorageLocations.mockResolvedValue([]);
        mockClaude.detectStorageLocations.mockResolvedValue([{ projectPath: '/cproj/h' }]);
        mockFs.readdir.mockResolvedValue(['sess.jsonl']);
        mockFs.stat.mockResolvedValue({ mtime: new Date('2026-03-01T00:00:00Z') } as any);
        mockClaude.analyzeConversation.mockImplementation(async (taskId: string) => makeSkeleton(taskId));
        const state = makeState();

        await fireOnce(state);

        expect(state.qdrantIndexQueue.has('claude-h--sess')).toBe(true);
        expect(mockShouldIndex).not.toHaveBeenCalled();
    });

    it('swallows per-task and per-location errors (L518, L522)', async () => {
        mockRoo.detectStorageLocations.mockResolvedValue(['/roo/bad-stat', '/roo/bad-readdir']);
        mockFs.readdir.mockImplementation(async (p: string) => {
            if (String(p).includes('bad-readdir')) throw new Error('readdir EACCES');
            return [dirent('t1')];
        });
        mockFs.stat.mockRejectedValue(new Error('stat ENOENT')); // per-task catch
        mockClaude.detectStorageLocations.mockResolvedValue([]);
        const state = makeState();

        // must not throw despite both error paths
        await expect(fireOnce(state)).resolves.toBeUndefined();
        expect(state.conversationCache.size).toBe(0);
    });

    it('scans a modified Claude session and dedups repeated project paths (L528-582)', async () => {
        mockRoo.detectStorageLocations.mockResolvedValue([]);
        // same projectPath twice → second must be skipped by seenProjects (L534)
        mockClaude.detectStorageLocations.mockResolvedValue([{ projectPath: '/cproj/x' }, { projectPath: '/cproj/x' }]);
        mockFs.readdir.mockResolvedValue(['sess.jsonl', 'ignore.txt']);
        mockFs.stat.mockResolvedValue({ mtime: new Date('2026-03-01T00:00:00Z') } as any);
        mockClaude.analyzeConversation.mockImplementation(async (taskId: string) => makeSkeleton(taskId));
        const state = makeState();

        await fireOnce(state);

        expect(state.conversationCache.has('claude-x--sess')).toBe(true);
        expect(state.qdrantIndexQueue.has('claude-x--sess')).toBe(true);
        // readdir called once for the project (dedup prevented a 2nd scan)
        expect(mockFs.readdir).toHaveBeenCalledTimes(1);
    });

    it('swallows Claude per-file, per-project and detector errors (L585, L589, L593)', async () => {
        mockRoo.detectStorageLocations.mockResolvedValue([]);
        mockClaude.detectStorageLocations.mockResolvedValue([{ projectPath: '/cproj/y' }]);
        mockFs.readdir.mockResolvedValue(['f.jsonl']);
        mockFs.stat.mockRejectedValue(new Error('stat boom')); // per-file catch (L585)
        const state = makeState();

        await expect(fireOnce(state)).resolves.toBeUndefined();
        expect(state.conversationCache.size).toBe(0);
    });

    it('regenerates the index after updates (L600-604) and fires the 30s initial-index save on a non-empty cache (L615-621)', async () => {
        mockRoo.detectStorageLocations.mockResolvedValue(['/roo/loc1']);
        mockFs.readdir.mockResolvedValue([dirent('task-Z')]);
        mockFs.stat.mockResolvedValue({ mtime: new Date('2026-03-01T00:00:00Z') } as any);
        mockRoo.analyzeConversation.mockResolvedValue(makeSkeleton('task-Z'));
        mockClaude.detectStorageLocations.mockResolvedValue([]);
        // Pre-seed so the 30s initial-index setTimeout (which fires BEFORE the 120s interval
        // populates the cache) sees a non-empty cache → the L616 `size > 0` branch is taken.
        const state = makeState({
            conversationCache: new Map([['seed-1', { taskId: 'seed-1', metadata: { lastActivity: '2026-02-01T00:00:00Z' } } as any]]),
        });

        startSkeletonRefreshWorker(state);
        // one advance fires both the 30s initial-index setTimeout AND the 120s interval body
        await vi.advanceTimersByTimeAsync(SKELETON_REFRESH_INTERVAL_MS);

        // interval scan added task-Z (newCount > 0 → L600-604 saveSkeletonIndex call executed);
        // asserting the observable branch outcome, not saveSkeletonIndex's inner fs write, which
        // routes through proper-lockfile's retry timers (not driven under fake timers).
        expect(state.conversationCache.has('task-Z')).toBe(true);
        expect(state.conversationCache.size).toBeGreaterThanOrEqual(2);
    });

    it('skips a Claude session not modified since last check (stat.mtime <= Claude cursor, #2427)', async () => {
        mockRoo.detectStorageLocations.mockResolvedValue([]);
        mockClaude.detectStorageLocations.mockResolvedValue([{ projectPath: '/cproj/z' }]);
        mockFs.readdir.mockResolvedValue(['old.jsonl']);
        mockFs.stat.mockResolvedValue({ mtime: new Date('2020-01-01T00:00:00Z') } as any);
        // #2427 defect B: the Claude scan is gated on lastClaudeRefreshAt (not the shared
        // cursor). A session older than the CLAUDE cursor is skipped.
        const state = makeState({ lastClaudeRefreshAt: new Date('2026-01-01T00:00:00Z').getTime() });

        await fireOnce(state);

        expect(mockClaude.analyzeConversation).not.toHaveBeenCalled();
        expect(state.conversationCache.size).toBe(0);
    });

    it('preserves indexingState and counts an updated Claude session (L554-582, existing arm)', async () => {
        mockRoo.detectStorageLocations.mockResolvedValue([]);
        mockClaude.detectStorageLocations.mockResolvedValue([{ projectPath: '/cproj/z' }]);
        mockFs.readdir.mockResolvedValue(['sess.jsonl']);
        mockFs.stat.mockResolvedValue({ mtime: new Date('2026-03-01T00:00:00Z') } as any);
        mockClaude.analyzeConversation.mockResolvedValue(makeSkeleton('claude-z--sess'));
        const existing: SkeletonHeader = {
            taskId: 'claude-z--sess',
            metadata: {
                lastActivity: '2020-01-01T00:00:00Z',
                indexingState: { indexStatus: 'success', lastIndexedAt: '2020-01-01T00:00:00Z' },
            } as any,
        } as SkeletonHeader;
        const state = makeState({ conversationCache: new Map([['claude-z--sess', existing]]) });

        await fireOnce(state);

        const updated = state.conversationCache.get('claude-z--sess');
        expect((updated!.metadata as any).indexingState).toEqual({ indexStatus: 'success', lastIndexedAt: '2020-01-01T00:00:00Z' });
        expect(state.qdrantIndexQueue.has('claude-z--sess')).toBe(true); // lastActivity 2026 > lastIndexed 2020
    });

    it('in FORCE mode, does not re-queue an already-indexed unchanged Claude session (L573-577)', async () => {
        process.env.ROO_INDEX_FORCE = 'true';
        mockRoo.detectStorageLocations.mockResolvedValue([]);
        mockClaude.detectStorageLocations.mockResolvedValue([{ projectPath: '/cproj/z' }]);
        mockFs.readdir.mockResolvedValue(['sess.jsonl']);
        mockFs.stat.mockResolvedValue({ mtime: new Date('2026-03-01T00:00:00Z') } as any);
        const skel = makeSkeleton('claude-z--sess');
        (skel.metadata as any).indexingState = { indexStatus: 'success', lastIndexedAt: '2026-06-01T00:00:00Z' };
        mockClaude.analyzeConversation.mockResolvedValue(skel);
        const state = makeState();

        await fireOnce(state);

        expect(state.conversationCache.has('claude-z--sess')).toBe(true);
        expect(state.qdrantIndexQueue.has('claude-z--sess')).toBe(false);
    });

    it('does not cache a Claude skeleton with an empty sequence (L556 false arm)', async () => {
        mockRoo.detectStorageLocations.mockResolvedValue([]);
        mockClaude.detectStorageLocations.mockResolvedValue([{ projectPath: '/cproj/z' }]);
        mockFs.readdir.mockResolvedValue(['empty.jsonl']);
        mockFs.stat.mockResolvedValue({ mtime: new Date('2026-03-01T00:00:00Z') } as any);
        mockClaude.analyzeConversation.mockResolvedValue(makeSkeleton('claude-z--empty', { sequence: [] }));
        const state = makeState();

        await fireOnce(state);

        expect(state.conversationCache.size).toBe(0);
        expect(mockDualWrite).not.toHaveBeenCalled();
    });

    it('routes an error thrown during the scan into the outer catch (L608-609)', async () => {
        mockRoo.detectStorageLocations.mockRejectedValue(new Error('detect boom'));
        mockClaude.detectStorageLocations.mockResolvedValue([]);
        const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
        const state = makeState();

        await expect(fireOnce(state)).resolves.toBeUndefined();
        expect(errSpy).toHaveBeenCalled();
    });

    // =========================================================================
    // #2427 defect B — Claude cursor is conditioned on dual-write success
    // =========================================================================
    describe('#2427 defect B: Claude cursor gating', () => {
        it('advances the Claude cursor when all Claude dual-writes succeed', async () => {
            mockRoo.detectStorageLocations.mockResolvedValue([]);
            mockClaude.detectStorageLocations.mockResolvedValue([{ projectPath: '/cproj/ok' }]);
            mockFs.readdir.mockResolvedValue(['a.jsonl']);
            mockFs.stat.mockResolvedValue({ mtime: new Date('2026-03-01T00:00:00Z') } as any);
            mockClaude.analyzeConversation.mockResolvedValue(makeSkeleton('claude-ok--a'));
            mockDualWrite.mockResolvedValue({ ok: true });
            const state = makeState();

            await fireOnce(state);

            expect(state.lastClaudeRefreshAt).toBeGreaterThan(0);
            expect(state.lastClaudeRefreshAt).toBe(state.lastSkeletonRefreshAt);
        });

        it('freezes the Claude cursor when a Claude dual-write fails (ok:false)', async () => {
            mockRoo.detectStorageLocations.mockResolvedValue([]);
            mockClaude.detectStorageLocations.mockResolvedValue([{ projectPath: '/cproj/ko' }]);
            mockFs.readdir.mockResolvedValue(['a.jsonl', 'b.jsonl']);
            mockFs.stat.mockResolvedValue({ mtime: new Date('2026-03-01T00:00:00Z') } as any);
            mockClaude.analyzeConversation.mockImplementation(async (id: string) => makeSkeleton(id));
            // one succeeds, one reports a swallowed DB failure
            mockDualWrite
                .mockResolvedValueOnce({ ok: true })
                .mockResolvedValueOnce({ ok: false, error: 'pg down' });
            // Claude cursor already at a frozen point — must NOT advance on failure.
            const state = makeState({ lastClaudeRefreshAt: 111 });

            await fireOnce(state);

            expect(state.lastClaudeRefreshAt).toBe(111);
            // the SHARED (Roo) cursor still advances even though Claude's is frozen.
            expect(state.lastSkeletonRefreshAt).toBeGreaterThan(0);
        });

        function warnText(): string {
            return (console.warn as unknown as ReturnType<typeof vi.fn>).mock.calls
                .map((c: unknown[]) => String(c[0]))
                .join('\n');
        }

        it('#5616 a: `exhausted` (store away) freezes the cursor and names the session and reason', async () => {
            mockRoo.detectStorageLocations.mockResolvedValue([]);
            mockClaude.detectStorageLocations.mockResolvedValue([{ projectPath: '/cproj/kox' }]);
            mockFs.readdir.mockResolvedValue(['a.jsonl']);
            mockFs.stat.mockResolvedValue({ mtime: new Date('2026-03-01T00:00:00Z') } as any);
            mockClaude.analyzeConversation.mockResolvedValue(makeSkeleton('claude-kox--a'));
            mockDualWrite.mockResolvedValue({ ok: false, reason: 'exhausted', error: 'connection reset by peer' });
            const state = makeState({ lastClaudeRefreshAt: 111 });

            await fireOnce(state);

            expect(state.lastClaudeRefreshAt).toBe(111);
            expect(warnText()).toContain('claude-kox--a (exhausted)');
            expect(state.deterministicRefusedClaudeSessions).toEqual({});
        });

        it('#5616 b: `breaker-skip` freezes the cursor too (nothing reached the store)', async () => {
            mockRoo.detectStorageLocations.mockResolvedValue([]);
            mockClaude.detectStorageLocations.mockResolvedValue([{ projectPath: '/cproj/brk' }]);
            mockFs.readdir.mockResolvedValue(['a.jsonl']);
            mockFs.stat.mockResolvedValue({ mtime: new Date('2026-03-01T00:00:00Z') } as any);
            mockClaude.analyzeConversation.mockResolvedValue(makeSkeleton('claude-brk--a'));
            mockDualWrite.mockResolvedValue({ ok: false, reason: 'breaker-skip', error: 'circuit breaker OPEN' });
            const state = makeState({ lastClaudeRefreshAt: 111 });

            await fireOnce(state);

            expect(state.lastClaudeRefreshAt).toBe(111);
            expect(warnText()).toContain('claude-brk--a (breaker-skip)');
        });

        it('#5616 c: success advances the cursor and clears any prior deterministic refusal', async () => {
            mockRoo.detectStorageLocations.mockResolvedValue([]);
            mockClaude.detectStorageLocations.mockResolvedValue([{ projectPath: '/cproj/ok2' }]);
            mockFs.readdir.mockResolvedValue(['a.jsonl']);
            mockFs.stat.mockResolvedValue({ mtime: new Date('2026-03-01T00:00:00Z') } as any);
            mockClaude.analyzeConversation.mockResolvedValue(makeSkeleton('claude-ok2--a'));
            mockDualWrite.mockResolvedValue({ ok: true });
            const state = makeState({
                lastClaudeRefreshAt: 111,
                deterministicRefusedClaudeSessions: { 'claude-ok2--a': '2026-12-22T00:00:00.000Z' },
            });

            await fireOnce(state);

            expect(state.lastClaudeRefreshAt).toBeGreaterThan(111);
            expect(state.lastClaudeRefreshAt).toBe(state.lastSkeletonRefreshAt);
            expect(state.deterministicRefusedClaudeSessions).toEqual({});
        });

        it('#5616 deterministic refusal while everything else succeeds: cursor advances, session named in log and status', async () => {
            mockRoo.detectStorageLocations.mockResolvedValue([]);
            mockClaude.detectStorageLocations.mockResolvedValue([{ projectPath: '/cproj/mix' }]);
            mockFs.readdir.mockResolvedValue(['ok.jsonl', 'bad.jsonl']);
            mockFs.stat.mockResolvedValue({ mtime: new Date('2026-03-01T00:00:00Z') } as any);
            mockClaude.analyzeConversation.mockImplementation(async (id: string) => makeSkeleton(id));
            mockDualWrite.mockImplementation(async (taskId: string) =>
                taskId.endsWith('--bad')
                    ? { ok: false, reason: 'deterministic', error: 'invalid byte sequence for encoding "UTF8": 0x00' }
                    : { ok: true }
            );
            mockFs.writeFile.mockClear();
            const state = makeState({ lastClaudeRefreshAt: 111 });

            await fireOnce(state);

            // the good session's write is NOT held back by the one PostgreSQL refuses for good
            expect(state.lastClaudeRefreshAt).toBeGreaterThan(111);
            expect(state.lastSkeletonRefreshAt).toBe(state.lastClaudeRefreshAt);
            // the refused session is named in the state and in the log
            expect(state.deterministicRefusedClaudeSessions).toEqual({ 'claude-mix--bad': expect.any(String) });
            expect(warnText()).toContain('refused for good (deterministic)');
            expect(warnText()).toContain('claude-mix--bad');
            // ... and in the Worker A status the finally publishes
            const statusWrite = mockFs.writeFile.mock.calls.find(
                (c: unknown[]) => typeof c[0] === 'string' && (c[0] as string).includes('roosync-worker-a-status-test-machine.json.tmp-')
            );
            expect(statusWrite, 'the Worker A status was published').toBeDefined();
            expect(JSON.parse(String(statusWrite![1])).deterministicRefused).toEqual({ 'claude-mix--bad': expect.any(String) });
        });

        it('#5616 review: held rows (ok:true, held>0) advance the cursor, are named apart from a refusal, and reach the status', async () => {
            mockRoo.detectStorageLocations.mockResolvedValue([]);
            mockClaude.detectStorageLocations.mockResolvedValue([{ projectPath: '/cproj/hld' }]);
            mockFs.readdir.mockResolvedValue(['ok.jsonl', 'held.jsonl']);
            mockFs.stat.mockResolvedValue({ mtime: new Date('2026-03-01T00:00:00Z') } as any);
            mockClaude.analyzeConversation.mockImplementation(async (id: string) => makeSkeleton(id));
            mockDualWrite.mockImplementation(async (taskId: string) =>
                taskId.endsWith('--held')
                    ? { ok: true, held: 3 }
                    : { ok: true }
            );
            mockFs.writeFile.mockClear();
            const state = makeState({ lastClaudeRefreshAt: 111 });

            await fireOnce(state);

            // held is a success: the cursor advances (never frozen on held)
            expect(state.lastClaudeRefreshAt).toBeGreaterThan(111);
            expect(state.lastSkeletonRefreshAt).toBe(state.lastClaudeRefreshAt);
            // named on its own line, in its own state record, NOT as a refusal
            expect(state.heldClaudeSessions).toEqual({ 'claude-hld--held': expect.any(String) });
            expect(state.deterministicRefusedClaudeSessions).toEqual({});
            expect(warnText()).toContain('left message rows held');
            expect(warnText()).toContain('claude-hld--held');
            expect(warnText()).not.toContain('refused for good');
            const statusWrite = mockFs.writeFile.mock.calls.find(
                (c: unknown[]) => typeof c[0] === 'string' && (c[0] as string).includes('roosync-worker-a-status-test-machine.json.tmp-')
            );
            expect(statusWrite, 'the Worker A status was published').toBeDefined();
            const published = JSON.parse(String(statusWrite![1]));
            expect(published.heldClaudeSessions).toEqual({ 'claude-hld--held': expect.any(String) });
            expect(published.deterministicRefused).toEqual({});
        });

        it('#5616 review: a later write that holds nothing clears the session from heldClaudeSessions', async () => {
            mockRoo.detectStorageLocations.mockResolvedValue([]);
            mockClaude.detectStorageLocations.mockResolvedValue([{ projectPath: '/cproj/ok2' }]);
            mockFs.readdir.mockResolvedValue(['a.jsonl']);
            mockFs.stat.mockResolvedValue({ mtime: new Date('2026-03-01T00:00:00Z') } as any);
            mockClaude.analyzeConversation.mockResolvedValue(makeSkeleton('claude-ok2--a'));
            mockDualWrite.mockResolvedValue({ ok: true });
            const state = makeState({
                lastClaudeRefreshAt: 111,
                heldClaudeSessions: { 'claude-ok2--a': '2026-12-22T00:00:00.000Z' },
            });

            await fireOnce(state);

            expect(state.lastClaudeRefreshAt).toBeGreaterThan(111);
            expect(state.heldClaudeSessions).toEqual({});
        });

        it('treats a legacy resolved undefined (older writers) as success (no false freeze)', async () => {
            mockRoo.detectStorageLocations.mockResolvedValue([]);
            mockClaude.detectStorageLocations.mockResolvedValue([{ projectPath: '/cproj/legacy' }]);
            mockFs.readdir.mockResolvedValue(['a.jsonl']);
            mockFs.stat.mockResolvedValue({ mtime: new Date('2026-03-01T00:00:00Z') } as any);
            mockClaude.analyzeConversation.mockResolvedValue(makeSkeleton('claude-legacy--a'));
            mockDualWrite.mockResolvedValue(undefined); // legacy contract — no result object
            const state = makeState();

            await fireOnce(state);

            expect(state.lastClaudeRefreshAt).toBeGreaterThan(0);
        });

        it('gates the Claude scan on lastClaudeRefreshAt (skips older sessions), independent of the shared cursor', async () => {
            mockRoo.detectStorageLocations.mockResolvedValue([]);
            mockClaude.detectStorageLocations.mockResolvedValue([{ projectPath: '/cproj/gate' }]);
            mockFs.readdir.mockResolvedValue(['old.jsonl']);
            mockFs.stat.mockResolvedValue({ mtime: new Date('2020-01-01T00:00:00Z') } as any);
            // shared cursor says "everything is old" but the CLAUDE cursor is what gates.
            const state = makeState({ lastClaudeRefreshAt: new Date('2026-01-01T00:00:00Z').getTime() });

            await fireOnce(state);

            expect(mockClaude.analyzeConversation).not.toHaveBeenCalled();
        });

        it('does a full Claude catch-up scan when lastClaudeRefreshAt is 0 (pre-#2427 state)', async () => {
            mockRoo.detectStorageLocations.mockResolvedValue([]);
            mockClaude.detectStorageLocations.mockResolvedValue([{ projectPath: '/cproj/cold' }]);
            mockFs.readdir.mockResolvedValue(['x.jsonl']);
            mockFs.stat.mockResolvedValue({ mtime: new Date('2020-01-01T00:00:00Z') } as any);
            mockClaude.analyzeConversation.mockResolvedValue(makeSkeleton('claude-cold--x'));
            // shared cursor is recent (so the Roo branch would skip), but Claude cursor is 0.
            const state = makeState({ lastSkeletonRefreshAt: new Date('2026-01-01T00:00:00Z').getTime(), lastClaudeRefreshAt: 0 });

            await fireOnce(state);

            expect(mockClaude.analyzeConversation).toHaveBeenCalled();
            expect(state.conversationCache.has('claude-cold--x')).toBe(true);
        });
    });
});
