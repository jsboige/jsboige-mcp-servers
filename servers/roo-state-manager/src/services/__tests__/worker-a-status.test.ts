/**
 * Tests for #5324: the Worker A leader's message-append counters, published to a
 * machine-local file next to the leader lock so that ANY process on the machine
 * can report them. A follower's `health` read `counted` with every counter at 0
 * while the leader appended rows (ai-01, 11/12 22:33Z).
 *
 * Real filesystem, a per-test machineId sandboxed in os.tmpdir() — same shape as
 * indexer-queue-status.test.ts: the tmp+rename write and the never-throws contract
 * of the publisher are only provable on disk.
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
    getWorkerAStatusPath,
    processStartedAtIso,
    readWorkerAStatus,
    resolveWorkerAMachineId,
    writeWorkerAStatus,
} from '../worker-a-status.js';
import { getWorkerALockPath, WORKER_A_LOCK_STALE_MS } from '../worker-a-lock.js';
import { readMessageAppendCounters, readWriteOutcomeCounters } from '../unified-store/writer-factory.js';
import { StateManager } from '../state-manager.service.js';

// The publisher reads the leader's counters through this function. Mocked so the
// published payload is asserted without a PG writer; re-armed before each test
// (`mockReset: true` wipes the implementation after each test).
vi.mock('../unified-store/writer-factory.js', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../unified-store/writer-factory.js')>()),
    readMessageAppendCounters: vi.fn(),
    readWriteOutcomeCounters: vi.fn(),
}));

/** Per-run sandbox id: never collides with the lock or status of any REAL RSM process. */
const BASE_ID = `w5324test-pid${process.pid}`;
const usedMachineIds = new Set<string>([BASE_ID]);

function sandboxId(suffix: string): string {
    const id = `${BASE_ID}-${suffix}`;
    usedMachineIds.add(id);
    return id;
}

const COUNTS = { anchored: 7, held: 3, ambiguous: 1, preAnchorSkipped: 2, preAnchorAbsent: 1 };

async function holdLock(machineId: string, pid: number): Promise<void> {
    await fs.writeFile(await getWorkerALockPath(machineId), JSON.stringify({ pid, timestamp: Date.now() }), 'utf-8');
}

async function writeStatusRaw(machineId: string, payload: unknown): Promise<void> {
    await fs.writeFile(await getWorkerAStatusPath(machineId), JSON.stringify(payload), 'utf-8');
}

const originalEnv = { ...process.env };

// Default: the leader holds no PG writer (counters: null). `mockReset: true`
// wipes the implementation after each test; a bare vi.fn() would return
// undefined, which the publisher would serialize as a missing `counters` key.
beforeEach(() => {
    vi.mocked(readMessageAppendCounters).mockReturnValue(null);
    vi.mocked(readWriteOutcomeCounters).mockReturnValue(null);
});

afterEach(async () => {
    process.env = { ...originalEnv };
    for (const id of usedMachineIds) {
        const statusPath = await getWorkerAStatusPath(id);
        // status file, possible .tmp- leftover, or the directory used by the
        // never-throws test — fs.rm handles all three shapes.
        await fs.rm(statusPath, { recursive: true, force: true }).catch(() => {});
        await fs.rm(`${statusPath}.tmp-${process.pid}`, { force: true }).catch(() => {});
        await fs.rm(await getWorkerALockPath(id), { force: true }).catch(() => {});
    }
});

describe('#5324 — writeWorkerAStatus / readWorkerAStatus', () => {
    it("round-trips the leader's counters next to its lock, and leaves no .tmp- leftover", async () => {
        vi.mocked(readMessageAppendCounters).mockReturnValue(COUNTS);
        await holdLock(BASE_ID, process.pid);

        await writeWorkerAStatus(BASE_ID);
        const read = await readWorkerAStatus(BASE_ID);

        expect(read.lockPid).toBe(process.pid);
        expect(read.thisProcessIsLeader).toBe(true);
        expect(read.published).toMatchObject({
            pid: process.pid,
            counters: COUNTS,
            stale: false,
            staleAfterMs: WORKER_A_LOCK_STALE_MS,
            fromCurrentLeader: true,
        });
        expect(read.published!.ageMs).toBeGreaterThanOrEqual(0);
        expect(read.published!.ageMs).toBeLessThan(10_000);
        expect(Date.parse(read.published!.since)).toBeGreaterThan(0);
        const statusPath = await getWorkerAStatusPath(BASE_ID);
        await expect(fs.access(`${statusPath}.tmp-${process.pid}`)).rejects.toThrow();
    });

    it('#5616: publishes upsertsFailed/lastErrorTs and the sessions refused for good, and reads them back', async () => {
        vi.mocked(readMessageAppendCounters).mockReturnValue(COUNTS);
        vi.mocked(readWriteOutcomeCounters).mockReturnValue({ upsertsFailed: 4, lastErrorTs: '2026-12-22T20:00:00.000Z' });

        await writeWorkerAStatus(BASE_ID, { 'claude-proj--abc': '2026-12-22T20:01:00.000Z' });
        const read = await readWorkerAStatus(BASE_ID);

        expect(read.published!.writeFailures).toEqual({ upsertsFailed: 4, lastErrorTs: '2026-12-22T20:00:00.000Z' });
        expect(read.published!.deterministicRefused).toEqual({ 'claude-proj--abc': '2026-12-22T20:01:00.000Z' });
    });

    it('#5616 review: publishes heldClaudeSessions apart from deterministicRefused, and reads them back', async () => {
        vi.mocked(readMessageAppendCounters).mockReturnValue(COUNTS);
        vi.mocked(readWriteOutcomeCounters).mockReturnValue({ upsertsFailed: 0, lastErrorTs: null });

        await writeWorkerAStatus(
            BASE_ID,
            { 'claude-proj--refused': '2026-12-22T20:01:00.000Z' },
            { 'claude-proj--held': '2026-12-22T20:02:00.000Z' },
        );
        const read = await readWorkerAStatus(BASE_ID);

        expect(read.published!.deterministicRefused).toEqual({ 'claude-proj--refused': '2026-12-22T20:01:00.000Z' });
        expect(read.published!.heldClaudeSessions).toEqual({ 'claude-proj--held': '2026-12-22T20:02:00.000Z' });
    });

    it('#5616: a payload published before #5616 (no writeFailures / deterministicRefused) still reads', async () => {
        const id = sandboxId('pre5616');
        await writeStatusRaw(id, { pid: 424242, since: '2026-12-11T21:43:52.000Z', updatedAt: Date.now(), counters: COUNTS });

        const read = await readWorkerAStatus(id);

        expect(read.published).not.toBeNull();
        expect(read.published!.writeFailures).toBeNull();
        expect(read.published!.deterministicRefused).toEqual({});
        expect(read.published!.heldClaudeSessions).toEqual({});
    });

    it('#5616: a malformed writeFailures or deterministicRefused reads as corrupt, not as published', async () => {
        const id = sandboxId('bad5616');
        const base = { pid: 424242, since: '2026-12-11T21:43:52.000Z', updatedAt: Date.now(), counters: COUNTS };
        await writeStatusRaw(id, { ...base, writeFailures: { upsertsFailed: 'many', lastErrorTs: null } });
        expect((await readWorkerAStatus(id)).published).toBeNull();
        await writeStatusRaw(id, { ...base, deterministicRefused: ['claude-x'] });
        expect((await readWorkerAStatus(id)).published).toBeNull();
        await writeStatusRaw(id, { ...base, deterministicRefused: { 'claude-x': 42 } });
        expect((await readWorkerAStatus(id)).published).toBeNull();
        // #5616 review: heldClaudeSessions obeys the same validator when present
        await writeStatusRaw(id, { ...base, heldClaudeSessions: ['claude-x'] });
        expect((await readWorkerAStatus(id)).published).toBeNull();
        await writeStatusRaw(id, { ...base, heldClaudeSessions: { 'claude-x': 42 } });
        expect((await readWorkerAStatus(id)).published).toBeNull();
    });

    it('publishes counters: null when the leader holds no PG writer — a follower then reads "not counted", not 0', async () => {
        vi.mocked(readMessageAppendCounters).mockReturnValue(null);

        await writeWorkerAStatus(BASE_ID);
        const read = await readWorkerAStatus(BASE_ID);

        expect(read.published).not.toBeNull();
        expect(read.published!.pid).toBe(process.pid);
        expect(read.published!.counters).toBeNull();
    });

    it('roo-extensions#5670: publishes the memory of the leader, in MB', async () => {
        await writeWorkerAStatus(BASE_ID);
        const memory = (await readWorkerAStatus(BASE_ID)).published!.memory!;

        expect(Object.keys(memory).sort()).toEqual(['arrayBuffers', 'external', 'heapTotal', 'heapUsed', 'rss']);
        // MB, not bytes: this process holds more than 10 MB and less than 100 GB.
        expect(memory.rss).toBeGreaterThan(10);
        expect(memory.rss).toBeLessThan(100_000);
        expect(memory.heapUsed).toBeGreaterThan(0);
    });

    it.each([
        ['absent (leader on an older build)', undefined],
        ['incomplete', { rss: 1200 }],
        ['not numbers', { rss: '1', heapTotal: '1', heapUsed: '1', external: '1', arrayBuffers: '1' }],
    ])('roo-extensions#5670: a memory %s reads null, and the counters stay served', async (_label, memory) => {
        const id = sandboxId('no-memory');
        await writeStatusRaw(id, { pid: 4242, since: new Date().toISOString(), updatedAt: Date.now(), counters: COUNTS, memory });

        const { published } = await readWorkerAStatus(id);

        expect(published!.memory).toBeNull();
        expect(published!.counters).toEqual(COUNTS);
    });

    it('publishes the process start as `since`, and the same instant at every tick', async () => {
        await writeWorkerAStatus(BASE_ID);
        const first = (await readWorkerAStatus(BASE_ID)).published!.since;
        await writeWorkerAStatus(BASE_ID);
        const second = (await readWorkerAStatus(BASE_ID)).published!.since;

        expect(second).toBe(first);
        expect(processStartedAtIso()).toBe(processStartedAtIso());
        // Within a few seconds of the start the test itself computes (the two
        // clocks jitter by a few ms).
        const computedHere = Date.now() - process.uptime() * 1000;
        expect(Math.abs(Date.parse(first) - computedHere)).toBeLessThan(5_000);
    });

    it('reads no status as published: null, while still naming the lock holder', async () => {
        const id = sandboxId('never-written');
        await holdLock(id, 424242);

        const read = await readWorkerAStatus(id);

        expect(read.published).toBeNull();
        expect(read.lockPid).toBe(424242);
        expect(read.thisProcessIsLeader).toBe(false);
    });

    it('reads a corrupt (unparseable) status file as published: null', async () => {
        const id = sandboxId('corrupt');
        const statusPath = await getWorkerAStatusPath(id);
        await fs.writeFile(statusPath, '{"pid": 12', 'utf-8'); // truncated JSON

        expect((await readWorkerAStatus(id)).published).toBeNull();
    });

    it('reads a status whose required fields have the wrong type as published: null', async () => {
        const id = sandboxId('badtypes');
        await writeStatusRaw(id, { pid: 'not-a-number', since: '2026-12-11T21:43:52.000Z', updatedAt: Date.now(), counters: COUNTS });
        expect((await readWorkerAStatus(id)).published).toBeNull();

        // a counters object missing a field is not a counted object
        await writeStatusRaw(id, { pid: 1234, since: '2026-12-11T21:43:52.000Z', updatedAt: Date.now(), counters: { anchored: 1 } });
        expect((await readWorkerAStatus(id)).published).toBeNull();

        // a counters field with a non-numeric value
        await writeStatusRaw(id, { pid: 1234, since: '2026-12-11T21:43:52.000Z', updatedAt: Date.now(), counters: { ...COUNTS, held: '3' } });
        expect((await readWorkerAStatus(id)).published).toBeNull();

        // no counters key at all
        await writeStatusRaw(id, { pid: 1234, since: '2026-12-11T21:43:52.000Z', updatedAt: Date.now() });
        expect((await readWorkerAStatus(id)).published).toBeNull();

        // updatedAt not a number
        await writeStatusRaw(id, { pid: 1234, since: '2026-12-11T21:43:52.000Z', updatedAt: 'yesterday', counters: COUNTS });
        expect((await readWorkerAStatus(id)).published).toBeNull();

        // updatedAt not a finite instant. JSON has no NaN, but it parses 1e999 as
        // Infinity — written as raw text, since stringify would turn it into null.
        const statusPath = await getWorkerAStatusPath(id);
        await fs.writeFile(statusPath, '{"pid":1234,"since":"2026-12-11T21:43:52.000Z","updatedAt":1e999,"counters":{"anchored":7,"held":3,"ambiguous":1,"preAnchorSkipped":2,"preAnchorAbsent":1}}', 'utf-8');
        expect((await readWorkerAStatus(id)).published).toBeNull();

        // updatedAt finite but past Date's range: new Date(9e15).toISOString()
        // throws, and the health probe formats publishedAt with it.
        await writeStatusRaw(id, { pid: 1234, since: '2026-12-11T21:43:52.000Z', updatedAt: 9e15, counters: COUNTS });
        expect((await readWorkerAStatus(id)).published).toBeNull();
        await writeStatusRaw(id, { pid: 1234, since: '2026-12-11T21:43:52.000Z', updatedAt: -9e15, counters: COUNTS });
        expect((await readWorkerAStatus(id)).published).toBeNull();
    });

    it('computes stale = ageMs > WORKER_A_LOCK_STALE_MS', async () => {
        const id = sandboxId('stale');

        await writeStatusRaw(id, { pid: 424242, since: '2026-12-11T21:43:52.000Z', updatedAt: Date.now() - WORKER_A_LOCK_STALE_MS - 60_000, counters: COUNTS });
        expect((await readWorkerAStatus(id)).published!.stale).toBe(true);

        await writeStatusRaw(id, { pid: 424242, since: '2026-12-11T21:43:52.000Z', updatedAt: Date.now() - 60_000, counters: COUNTS });
        const read = await readWorkerAStatus(id);
        expect(read.published!.stale).toBe(false);
        expect(read.published!.ageMs).toBeGreaterThanOrEqual(60_000);
        expect(read.published!.ageMs).toBeLessThan(70_000);
    });

    it('fromCurrentLeader is false when the lock names another pid than the publisher', async () => {
        const id = sandboxId('other-lock-holder');
        await writeStatusRaw(id, { pid: 424242, since: '2026-12-11T21:43:52.000Z', updatedAt: Date.now(), counters: COUNTS });
        await holdLock(id, 999_999);

        const read = await readWorkerAStatus(id);

        expect(read.lockPid).toBe(999_999);
        expect(read.thisProcessIsLeader).toBe(false);
        expect(read.published!.pid).toBe(424242);
        expect(read.published!.fromCurrentLeader).toBe(false);
    });

    it('fromCurrentLeader is true when the lock names the publisher', async () => {
        const id = sandboxId('same-lock-holder');
        await writeStatusRaw(id, { pid: process.pid, since: '2026-12-11T21:43:52.000Z', updatedAt: Date.now(), counters: COUNTS });
        await holdLock(id, process.pid);

        const read = await readWorkerAStatus(id);

        expect(read.thisProcessIsLeader).toBe(true);
        expect(read.published!.fromCurrentLeader).toBe(true);
    });

    it('fromCurrentLeader is null, and nobody is leader, when the lock is unreadable', async () => {
        const id = sandboxId('no-lock');
        await writeStatusRaw(id, { pid: process.pid, since: '2026-12-11T21:43:52.000Z', updatedAt: Date.now(), counters: COUNTS });

        const read = await readWorkerAStatus(id);

        expect(read.lockPid).toBeNull();
        expect(read.thisProcessIsLeader).toBe(false);
        expect(read.published!.fromCurrentLeader).toBeNull();
    });

    it('never throws when the target cannot be written (directory in the way)', async () => {
        const id = sandboxId('blocked');
        const statusPath = await getWorkerAStatusPath(id);
        await fs.mkdir(statusPath); // rename onto an existing directory fails

        // The publisher must resolve (warn internally), never reject — an
        // observability publish must not be able to kill the refresh tick.
        await expect(writeWorkerAStatus(id)).resolves.toBeUndefined();
    });

    it('keys the status like the lock: same directory, same sanitized id', async () => {
        const id = sandboxId('My_Machine.01 Upper');
        const statusPath = await getWorkerAStatusPath(id);
        const lockPath = await getWorkerALockPath(id);
        const statusId = path.basename(statusPath).replace('roosync-worker-a-status-', '').replace(/\.json$/, '');
        const lockId = path.basename(lockPath).replace('roosync-worker-a-leader-', '').replace(/\.lock$/, '');

        expect(path.dirname(statusPath)).toBe(path.dirname(lockPath));
        expect(statusId).toBe(lockId);
        expect(lockId).toMatch(/^[a-z0-9-]+$/);
    });
});

describe('#5324 — resolveWorkerAMachineId (the key a stateless reader uses)', () => {
    it('reads ROOSYNC_MACHINE_ID lowercased, and "local" without it', () => {
        expect(resolveWorkerAMachineId({ ROOSYNC_MACHINE_ID: 'MyIA-PO-2023' })).toBe('myia-po-2023');
        expect(resolveWorkerAMachineId({})).toBe('local');
    });
});

// The leader writes under `state.machineId`; a reader that holds no state must
// find the same file. Two derivations of one key drift (#4736) — so the equality
// with the StateManager is asserted, per arm of its 3-way resolution, not assumed.
describe("#5324 — the reader's key is the StateManager's", () => {
    it('config arm: the id the config loader validated', () => {
        process.env.ROOSYNC_SHARED_PATH = os.tmpdir();
        process.env.ROOSYNC_MACHINE_ID = 'MyIA-Test-5324';

        expect(resolveWorkerAMachineId()).toBe('myia-test-5324');
        expect(new StateManager().getState().machineId).toBe(resolveWorkerAMachineId());
    });

    it('fallback arm (no valid config): the env, lowercased', () => {
        delete process.env.ROOSYNC_SHARED_PATH;
        process.env.ROOSYNC_MACHINE_ID = 'MyIA-Test-5324';

        expect(new StateManager().getState().machineId).toBe(resolveWorkerAMachineId());
    });

    it('no id at all: "local" on both sides', () => {
        delete process.env.ROOSYNC_SHARED_PATH;
        delete process.env.ROOSYNC_MACHINE_ID;

        expect(new StateManager().getState().machineId).toBe('local');
        expect(resolveWorkerAMachineId()).toBe('local');
    });
});
