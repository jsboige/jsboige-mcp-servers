/**
 * #2427 — Worker A mid-run leadership recovery (dispatch c0355, GO c.5976330123).
 *
 * The defect (measured live, c.5974617239): `startSkeletonRefreshWorker` was
 * started only in the boot-leader branch of `initializeBackgroundServices`, so
 * the per-tick election in `worker-a-lock.ts` — including its stale-lock steal —
 * was dead code on every follower. A machine whose boot leader died stayed
 * leaderless indefinitely: dead-pid lock never stolen, cursor frozen at the
 * last leader tick, ingestion stops (the 03/10 fleet decrochage).
 *
 * These tests drive the REAL `initializeBackgroundServices` with only the heavy
 * dependencies mocked, and pin the three behaviors the GO decision requires:
 *   T1. a stale lock held by a dead pid is taken by a follower's tick, and the
 *       refresh runs afterwards;
 *   T2. a mid-run leader brings up Worker B exactly once (guarded per process);
 *   T3. a follower's boot leaves the cursor file byte-identical (no write at
 *       all), while a leader's boot persists BOTH cursor fields.
 *
 * The Worker A lock algorithm itself is NOT mocked: the real election runs
 * against the mocked fs, so the steal exercised here is the production path.
 *
 * #5324 (second block): the same harness pins who publishes the leader's
 * message-append counters — the leader at each tick, never a follower.
 */
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { spawn } from 'child_process';

// --- fs: path-aware mock. The Worker A lock (roosync-worker-a-leader-*) is
// controlled per test through `workerALockMode` / `workerALockContent`; every
// other write (cursor tmp files, the #2352 indexer lock) succeeds and is
// recorded for the cursor assertions. ---
vi.mock('fs', async () => {
    const actual = await vi.importActual<typeof import('fs')>('fs');
    return {
        ...actual,
        promises: {
            readdir: vi.fn(),
            readFile: vi.fn(),
            writeFile: vi.fn(),
            stat: vi.fn(),
            access: vi.fn(),
            mkdir: vi.fn().mockResolvedValue(undefined),
            unlink: vi.fn().mockResolvedValue(undefined),
            rename: vi.fn().mockResolvedValue(undefined),
        },
    };
});

vi.mock('../task-indexer.js', () => ({
    TaskIndexer: class {
        async indexTask() { return []; }
        async countPointsByHostOs() { return 0; }
    },
    getHostIdentifier: vi.fn().mockReturnValue('test-host'),
}));

vi.mock('../../utils/roo-storage-detector.js', () => ({
    RooStorageDetector: { detectStorageLocations: vi.fn(), analyzeConversation: vi.fn() },
}));

vi.mock('../../utils/claude-storage-detector.js', () => ({
    ClaudeStorageDetector: { detectStorageLocations: vi.fn(), analyzeConversation: vi.fn() },
}));

vi.mock('../task-partition.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../task-partition.js')>()), shouldIndexTask: vi.fn().mockReturnValue(true) }));

vi.mock('../unified-store/dual-write.js', () => ({
    dualWriteConversationToStore: vi.fn().mockResolvedValue({ ok: true }),
}));

// #5324: the tick's status publish reads the leader's counters through this
// function. Mocked so the published payload can be asserted without a PG writer.
vi.mock('../unified-store/writer-factory.js', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../unified-store/writer-factory.js')>()),
    readMessageAppendCounters: vi.fn(),
}));

vi.mock('../skeleton-cache.service.js', () => ({
    SkeletonCacheService: {
        configure: vi.fn(),
        getInstance: vi.fn(() => ({
            warmCache: vi.fn().mockResolvedValue(undefined),
            getCacheTierStats: vi.fn().mockResolvedValue({ tier1_roo: 0, tier2_claude: 0, tier3_archives: 0, total: 0 }),
        })),
    },
}));

import { promises as fs } from 'fs';
import * as path from 'path';
import {
    initializeBackgroundServices,
    SKELETON_REFRESH_INTERVAL_MS,
} from '../background-services.js';
import { RooStorageDetector } from '../../utils/roo-storage-detector.js';
import { ClaudeStorageDetector } from '../../utils/claude-storage-detector.js';
import { readMessageAppendCounters } from '../unified-store/writer-factory.js';
import type { StoredConversation } from '../unified-store/types.js';
import type { ServerState } from '../state-manager.service.js';
const mockFs = fs as unknown as Record<'readdir' | 'readFile' | 'writeFile' | 'stat', ReturnType<typeof vi.fn>>;
const mockRoo = RooStorageDetector as unknown as { detectStorageLocations: ReturnType<typeof vi.fn>; analyzeConversation: ReturnType<typeof vi.fn> };
const mockClaude = ClaudeStorageDetector as unknown as { detectStorageLocations: ReturnType<typeof vi.fn> };

/** > WORKER_A_LOCK_STALE_MS (10 min) — a lock this old is stealable. */
const STALE_MS = 11 * 60 * 1000;

type LockMode = 'acquire' | 'contested';
let workerALockMode: LockMode;
let workerALockContent: { pid: number; timestamp: number };

function wireWorkerALockFs(): void {
    // Only the O_CREAT|O_EXCL create is subject to `contested`; renew and steal
    // are plain writes and must succeed, exactly like the real algorithm.
    mockFs.writeFile.mockImplementation(async (p: any, data: any, opts?: any) => {
        const s = String(p);
        if (s.includes('worker-a-leader')) {
            if (workerALockMode === 'contested' && opts && (opts as any).flag === 'wx') {
                const err: any = new Error('EEXIST simulated');
                err.code = 'EEXIST';
                throw err;
            }
            // #4352 W1: the real filesystem reflects every write into the next
            // read — the steal's read-back must observe our own overwrite (a
            // mock that kept serving the pre-steal holder would demote every
            // legitimate stealer to follower).
            workerALockContent = JSON.parse(String(data));
        }
        return undefined;
    });
    mockFs.readFile.mockImplementation(async (p: any) => {
        if (String(p).includes('worker-a-leader')) {
            return JSON.stringify(workerALockContent);
        }
        return undefined as any; // cursor/blacklist loads → callers' catch → safe defaults
    });
}

function makeState(over?: Partial<ServerState>): ServerState {
    return {
        conversationCache: new Map(),
        qdrantIndexQueue: new Set(),
        qdrantIndexInterval: null,
        skeletonRefreshInterval: null,
        lastSkeletonRefreshAt: 0,
        lastClaudeRefreshAt: 0,
        machineId: 'test-machine-2427',
        fleetRoster: ['test-machine-2427'],
        isQdrantIndexingEnabled: true,
        isWorkerALeader: false,
        isIndexLeader: false,
        // skip the (mocked-TaskIndexer) consistency pass — not what these tests pin
        lastQdrantConsistencyCheck: Date.now(),
        indexingDecisionService: {
            migrateLegacyIndexingState: vi.fn(() => false),
            shouldIndex: vi.fn(() => ({ shouldIndex: false, requiresSave: false })),
        } as any,
        indexingMetrics: { totalTasks: 0, skippedTasks: 0 } as any,
        ...over,
    } as unknown as ServerState;
}

/** A `Dirent`-like entry for readdir({ withFileTypes: true }). */
function dirent(name: string, isDir = true): any {
    return { name, isDirectory: () => isDir };
}

function makeSkeleton(taskId: string): StoredConversation {
    return {
        taskId,
        metadata: {
            title: `Task ${taskId}`,
            lastActivity: '2026-03-01T00:00:00Z',
            createdAt: '2026-03-01T00:00:00Z',
            messageCount: 1,
            actionCount: 0,
            totalSize: 128,
        },
        sequence: [{ role: 'user', content: 'hi' } as any],
    } as StoredConversation;
}

let logs: string[];

// #4352: the foreign holder must be PROVABLY alive — the previously-hardcoded
// 451444/777777 pids are dead on most hosts, and a fresh lock held by a dead
// PID is now stolen immediately, which would turn these "boot as follower"
// scenarios into leader boots at the whim of the host's PID table.
const liveForeign = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)'], { stdio: 'ignore' });
const liveForeignPid = liveForeign.pid!;
afterAll(() => { try { liveForeign.kill(); } catch { /* already gone */ } });

beforeEach(() => {
    vi.useFakeTimers();
    logs = [];
    vi.clearAllMocks();
    vi.spyOn(console, 'log').mockImplementation((...a: any[]) => { logs.push(a.map(String).join(' ')); });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'debug').mockImplementation(() => {});
    // sensible defaults; individual tests override
    mockRoo.detectStorageLocations.mockResolvedValue(['/roo/loc1']);
    mockRoo.analyzeConversation.mockResolvedValue(makeSkeleton('task-X'));
    mockClaude.detectStorageLocations.mockResolvedValue([]);
    mockFs.readdir.mockResolvedValue([] as any);
    mockFs.stat.mockResolvedValue({ mtime: new Date('2026-03-01T00:00:00Z') } as any);
    vi.mocked(readMessageAppendCounters).mockReturnValue(null);
    wireWorkerALockFs();
    workerALockMode = 'contested';
    workerALockContent = { pid: liveForeignPid, timestamp: Date.now() }; // a provably-live foreign pid (a dead pid's fresh lock is stolen since #4352)
    delete process.env.ROO_INDEX_FORCE;
});

afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
    delete process.env.ROO_INDEX_FORCE;
});

/** Worker B bootstrap counter — the init banner `initializeQdrantIndexingService` logs. */
function workerBInitCount(): number {
    return logs.filter((l) => l.includes("Initialisation du service d'indexation")).length;
}

/** Cursor-file writes observed through the mocked fs (tmp write, pre-rename). */
function cursorWrites(): { path: string; data: string }[] {
    return (mockFs.writeFile.mock.calls as any[][])
        .map((c) => ({ path: String(c[0]), data: String(c[1]) }))
        .filter((w) => w.path.includes('indexer-state'));
}

/** Run the real boot and settle its fire-and-forget chains (no timer advance). */
async function boot(state: ServerState): Promise<void> {
    await initializeBackgroundServices(state);
    await vi.advanceTimersByTimeAsync(0);
    for (let i = 0; i < 10; i++) await Promise.resolve();
}

describe('#2427 — Worker A mid-run leadership recovery', () => {
    it('T1: a follower steals a stale (dead-pid) lock on its tick and the refresh runs', async () => {
        // Boot as follower — another pid holds a FRESH lock.
        const state = makeState();
        await boot(state);
        expect(state.isWorkerALeader).toBe(false);

        // RED on current code: the follower branch starts nothing, so there is
        // no interval whose tick could ever steal the lock back.
        expect(state.skeletonRefreshInterval).not.toBeNull();

        // The boot leader dies; its lock goes stale. A task was modified since.
        workerALockContent = { pid: liveForeignPid, timestamp: Date.now() - STALE_MS };
        mockFs.readdir.mockResolvedValue([dirent('task-R1')] as any);

        await vi.advanceTimersByTimeAsync(SKELETON_REFRESH_INTERVAL_MS);

        expect(state.isWorkerALeader).toBe(true);
        expect(mockRoo.analyzeConversation).toHaveBeenCalled();
        expect(state.conversationCache.has('task-R1')).toBe(true);
    });

    it('T2: a mid-run leader brings up Worker B exactly once', async () => {
        // Boot as follower, then the boot leader dies → steal on the next tick.
        const state = makeState();
        await boot(state);
        workerALockContent = { pid: liveForeignPid, timestamp: Date.now() - STALE_MS };
        await vi.advanceTimersByTimeAsync(SKELETON_REFRESH_INTERVAL_MS);
        expect(state.isWorkerALeader).toBe(true);

        // RED on current code: nothing brings up Worker B on a mid-run leader —
        // it would refresh skeletons forever without ever indexing.
        expect(state.qdrantIndexInterval).not.toBeNull();
        expect(workerBInitCount()).toBe(1);

        // Step down (another live pid renewed over us), then become leader again:
        // the once-per-process guard must not re-pay the startup stack.
        workerALockContent = { pid: liveForeignPid, timestamp: Date.now() };
        await vi.advanceTimersByTimeAsync(SKELETON_REFRESH_INTERVAL_MS);
        expect(state.isWorkerALeader).toBe(false);

        workerALockContent = { pid: liveForeignPid, timestamp: Date.now() - STALE_MS };
        await vi.advanceTimersByTimeAsync(SKELETON_REFRESH_INTERVAL_MS);
        expect(state.isWorkerALeader).toBe(true);
        expect(workerBInitCount()).toBe(1); // still exactly once
    });

    it('T2b: a boot leader pays the startup stack once — step-down/re-become does not re-pay it', async () => {
        workerALockMode = 'acquire';
        const state = makeState();
        await boot(state);
        expect(state.isWorkerALeader).toBe(true);
        expect(workerBInitCount()).toBe(1);
        expect(state.qdrantIndexInterval).not.toBeNull();

        workerALockMode = 'contested';
        workerALockContent = { pid: liveForeignPid, timestamp: Date.now() };
        await vi.advanceTimersByTimeAsync(SKELETON_REFRESH_INTERVAL_MS); // renew fails → stepped down
        expect(state.isWorkerALeader).toBe(false);

        workerALockContent = { pid: liveForeignPid, timestamp: Date.now() - STALE_MS };
        await vi.advanceTimersByTimeAsync(SKELETON_REFRESH_INTERVAL_MS); // steal → leader again
        expect(state.isWorkerALeader).toBe(true);
        expect(workerBInitCount()).toBe(1); // guard holds
    });

    it("T3: a follower's boot leaves the cursor file byte-identical — no write at all", async () => {
        const state = makeState();
        await boot(state);
        expect(state.isWorkerALeader).toBe(false);

        // RED on current code: every host (follower included) stamps and
        // persists the cursor at the end of its skeleton load — one-arg, which
        // also erases lastClaudeRefreshAt from the file.
        expect(cursorWrites()).toEqual([]);
    });

    it("T3 companion: a leader's boot persists BOTH cursor fields", async () => {
        workerALockMode = 'acquire';
        const state = makeState();
        await boot(state);
        expect(state.isWorkerALeader).toBe(true);

        const writes = cursorWrites();
        expect(writes.length).toBeGreaterThan(0);
        const payload = JSON.parse(writes[writes.length - 1].data);
        expect(typeof payload.lastSkeletonRefreshAt).toBe('number');
        // RED on current code: the boot persist is one-arg — the Claude cursor
        // field is absent from the payload.
        expect(typeof payload.lastClaudeRefreshAt).toBe('number');
    });
});

/** Status-file writes observed through the mocked fs (tmp write, pre-rename). */
function statusWrites(): { path: string; data: any }[] {
    return (mockFs.writeFile.mock.calls as any[][])
        .map((c) => ({ path: String(c[0]), data: String(c[1]) }))
        .filter((w) => w.path.includes('worker-a-status'))
        .map((w) => ({ path: w.path, data: JSON.parse(w.data) }));
}

describe('#5324 — the leader publishes its message-append counters, a follower never does', () => {
    it("a follower's tick publishes nothing — the leader's file is never overwritten with a follower's counts", async () => {
        const state = makeState();
        await boot(state);
        await vi.advanceTimersByTimeAsync(SKELETON_REFRESH_INTERVAL_MS);

        expect(state.isWorkerALeader).toBe(false);
        expect(statusWrites()).toEqual([]);
    });

    it("the leader's tick publishes its pid and counters next to the lock, once per tick — never at boot", async () => {
        workerALockMode = 'acquire';
        const counters = { anchored: 5, held: 2, ambiguous: 0, preAnchorSkipped: 1, preAnchorAbsent: 1 };
        vi.mocked(readMessageAppendCounters).mockReturnValue(counters);
        const state = makeState();
        await boot(state);
        expect(state.isWorkerALeader).toBe(true);
        expect(statusWrites()).toEqual([]);

        await vi.advanceTimersByTimeAsync(SKELETON_REFRESH_INTERVAL_MS);
        await vi.advanceTimersByTimeAsync(SKELETON_REFRESH_INTERVAL_MS);

        const writes = statusWrites();
        expect(writes).toHaveLength(2);
        expect(writes[0].path).toContain('worker-a-status-test-machine-2427');
        expect(writes[1].data).toMatchObject({ pid: process.pid, counters });
        expect(typeof writes[1].data.since).toBe('string');
        expect(typeof writes[1].data.updatedAt).toBe('number');
        // Same directory as the lock the leader holds.
        const lockWrite = (mockFs.writeFile.mock.calls as any[][]).map((c) => String(c[0])).find((p) => p.includes('worker-a-leader'));
        expect(lockWrite).toBeDefined();
        expect(path.dirname(writes[0].path)).toBe(path.dirname(lockWrite!));
    });

    it('a follower that steals the lock publishes from its first leading tick', async () => {
        const state = makeState();
        await boot(state);
        await vi.advanceTimersByTimeAsync(SKELETON_REFRESH_INTERVAL_MS);
        expect(statusWrites()).toEqual([]);

        workerALockContent = { pid: liveForeignPid, timestamp: Date.now() - STALE_MS };
        await vi.advanceTimersByTimeAsync(SKELETON_REFRESH_INTERVAL_MS);

        expect(state.isWorkerALeader).toBe(true);
        expect(statusWrites()).toHaveLength(1);
        expect(statusWrites()[0].data.pid).toBe(process.pid);
    });

    it('a leader that steps down stops publishing', async () => {
        workerALockMode = 'acquire';
        const state = makeState();
        await boot(state);
        await vi.advanceTimersByTimeAsync(SKELETON_REFRESH_INTERVAL_MS);
        expect(statusWrites()).toHaveLength(1);

        workerALockMode = 'contested';
        workerALockContent = { pid: liveForeignPid, timestamp: Date.now() };
        await vi.advanceTimersByTimeAsync(SKELETON_REFRESH_INTERVAL_MS);

        expect(state.isWorkerALeader).toBe(false);
        expect(statusWrites()).toHaveLength(1);
    });

    it('a tick that throws still publishes — the publish does not ride on the happy path', async () => {
        workerALockMode = 'acquire';
        mockRoo.detectStorageLocations.mockRejectedValue(new Error('EIO'));
        const state = makeState();
        await boot(state);

        await vi.advanceTimersByTimeAsync(SKELETON_REFRESH_INTERVAL_MS);

        expect(mockRoo.detectStorageLocations).toHaveBeenCalled();
        expect(statusWrites()).toHaveLength(1);
        expect(statusWrites()[0].data.pid).toBe(process.pid);
    });
});
