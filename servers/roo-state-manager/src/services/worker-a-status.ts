/**
 * #5324 — the Worker A LEADER's message-append counters, published where any
 * process on the machine can read them.
 *
 * The counters live in the per-process writer singleton, and the appends they
 * count are carried by the skeleton refresh, which runs on the machine's Worker A
 * leader alone (worker-a-lock.ts). A `health` probe answered by any other process
 * therefore read `counted` with every counter at 0 while the leader was appending
 * rows (ai-01, 11/12 22:33Z: leader PID 137160, a follower at 0 since 21:43:52Z).
 *
 * Same keying and same reasons as the Worker A lock: os.tmpdir() is machine-local
 * and never GDrive-synced. tmp+rename, so a concurrent reader never sees a
 * truncated JSON. Neither side throws: the publish must not be able to kill the
 * refresh tick, nor the read the health probe.
 *
 * Not a satellite of the N-process harness (worker-a-contender.mjs):
 * worker-a-lock.ts does not import this module, which pulls the writer factory.
 */
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { getWorkerALockPath, WORKER_A_LOCK_STALE_MS } from './worker-a-lock.js';
import { readLockForAtomicity } from './lock-atomicity.js';
import { readMessageAppendCounters, readWriteOutcomeCounters, type MessageAppendCounters, type WriteOutcomeCounters } from './unified-store/writer-factory.js';

/**
 * The machineId the Worker A lock and status are keyed by, for a reader that
 * holds no server state (roosync_diagnose health). It is the StateManager's own
 * value: its config arm is ROOSYNC_MACHINE_ID lowercased by the config loader,
 * its fallback the expression below — equality pinned by worker-a-status.test.ts
 * (#4736: two derivations of one key drift).
 */
export function resolveWorkerAMachineId(env: NodeJS.ProcessEnv = process.env): string {
    return (env.ROOSYNC_MACHINE_ID || 'local').toLowerCase();
}

let processStartedAt: string | null = null;

/** When this process started (ISO) — the window its writer's counters cover. Computed once: the clocks jitter by a few ms between calls. */
export function processStartedAtIso(): string {
    processStartedAt ??= new Date(Date.now() - process.uptime() * 1000).toISOString();
    return processStartedAt;
}

export async function getWorkerAStatusPath(machineId: string): Promise<string> {
    const safeId = (machineId || 'local').replace(/[^a-z0-9-]/gi, '-').toLowerCase();
    return path.join(os.tmpdir(), `roosync-worker-a-status-${safeId}.json`);
}

/** What the leader writes at the end of each of its ticks. */
export interface WorkerAStatusPayload {
    pid: number;
    /** ISO — when the publishing leader's process started; its counts cover since then. */
    since: string;
    /** Epoch ms — end of the tick that wrote this. */
    updatedAt: number;
    /** null: the leader holds no PG writer (none created yet, or dual-write disabled). */
    counters: MessageAppendCounters | null;
    /**
     * #5616: the writer's durable write failures (`upsertsFailed`,
     * `lastErrorTs`). null: the leader holds no PG writer.
     */
    writeFailures: WriteOutcomeCounters | null;
    /**
     * #5616: Claude sessions the writer refused for good (`deterministic`) and
     * that therefore did NOT freeze the Claude cursor — taskId -> ISO instant
     * of the last refusal, so the session is named somewhere the machine can
     * read. Empty when none. A session leaves the map when a later write of
     * it succeeds.
     */
    deterministicRefused: Record<string, string>;
    /**
     * #5616 review: Claude sessions whose dual-write left message rows held by
     * the #5312 split (statement budget spent, nothing refused) — ok:true with
     * a `held` count, cursor NOT frozen. taskId -> ISO instant of the last held
     * write. Empty when none; a session leaves the map on a write that holds nothing.
     */
    heldClaudeSessions: Record<string, string>;
}

/**
 * Best-effort publication by the leader. Never throws (observability must not kill the tick).
 * #5616: `deterministicRefused` is the tick's record of sessions refused for good —
 * carried here because they do not freeze the cursor and so leave no other trace.
 * #5616 review: `heldClaudeSessions` is the same for sessions with held rows.
 */
export async function writeWorkerAStatus(
    machineId: string,
    deterministicRefused: Record<string, string> = {},
    heldClaudeSessions: Record<string, string> = {},
): Promise<void> {
    try {
        const statusPath = await getWorkerAStatusPath(machineId);
        const payload: WorkerAStatusPayload = {
            pid: process.pid,
            since: processStartedAtIso(),
            updatedAt: Date.now(),
            counters: readMessageAppendCounters(),
            writeFailures: readWriteOutcomeCounters(),
            deterministicRefused: { ...deterministicRefused },
            heldClaudeSessions: { ...heldClaudeSessions },
        };
        const tmpPath = `${statusPath}.tmp-${process.pid}`;
        await fs.writeFile(tmpPath, JSON.stringify(payload), 'utf-8');
        await fs.rename(tmpPath, statusPath);
    } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        console.warn(`⚠️ [WorkerA-Status] failed to publish the leader's message-append counters: ${message}`);
    }
}

export interface WorkerALeaderStatus {
    pid: number;
    since: string;
    /** Epoch ms — end of the tick that published it. */
    updatedAt: number;
    ageMs: number;
    /** No leader tick completed within the lock's stale window. */
    stale: boolean;
    staleAfterMs: number;
    /** false: the lock now names another pid — these are the PREVIOUS leader's counts. null: lock unreadable. */
    fromCurrentLeader: boolean | null;
    /** null: the publishing leader holds no PG writer. */
    counters: MessageAppendCounters | null;
    /** #5616: the leader's writer failure counters. null: no PG writer (or a payload published before #5616). */
    writeFailures: WriteOutcomeCounters | null;
    /** #5616: Claude sessions refused for good (`deterministic`), not freezing the cursor — taskId -> ISO. */
    deterministicRefused: Record<string, string>;
    /** #5616 review: Claude sessions with message rows held by the split (`written` + held), not freezing the cursor — taskId -> ISO. */
    heldClaudeSessions: Record<string, string>;
}

export interface WorkerAReading {
    /** pid holding the Worker A lock of this machine; null when absent or unreadable. */
    lockPid: number | null;
    /** Whether the process answering holds that lock — read from the lock, never from wiring. */
    thisProcessIsLeader: boolean;
    published: WorkerALeaderStatus | null;
}

function isWriteFailures(value: unknown): value is WriteOutcomeCounters {
    if (!value || typeof value !== 'object') return false;
    const failures = value as Record<string, unknown>;
    return typeof failures.upsertsFailed === 'number'
        && (failures.lastErrorTs === null || typeof failures.lastErrorTs === 'string');
}

function isDeterministicRefused(value: unknown): value is Record<string, string> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    return Object.values(value as Record<string, unknown>).every((v) => typeof v === 'string');
}

function isCounters(value: unknown): value is MessageAppendCounters {
    if (!value || typeof value !== 'object') return false;
    const counters = value as Record<string, unknown>;
    return typeof counters.anchored === 'number'
        && typeof counters.held === 'number'
        && typeof counters.ambiguous === 'number'
        && typeof counters.preAnchorSkipped === 'number'
        && typeof counters.preAnchorAbsent === 'number';
}

/**
 * Read the lock and the published status. Never throws: an absent, unreadable
 * or corrupt file reads as null, never as a zero.
 */
export async function readWorkerAStatus(machineId: string): Promise<WorkerAReading> {
    const lock = await readLockForAtomicity(await getWorkerALockPath(machineId));
    const lockPid = lock?.pid ?? null;

    let published: WorkerALeaderStatus | null = null;
    try {
        const content = await fs.readFile(await getWorkerAStatusPath(machineId), 'utf-8');
        const data = JSON.parse(content);
        if (
            typeof data.pid === 'number'
            && typeof data.since === 'string'
            && Number.isFinite(data.updatedAt)
            // A finite instant past Date's range (±8.64e15 ms) makes the health
            // probe's toISOString() throw: it reads as corrupt, not as published.
            && Math.abs(data.updatedAt) <= 8.64e15
            && (data.counters === null || isCounters(data.counters))
            // #5616: optional — a payload published by a leader on a build
            // before #5616 carries neither field and is not corrupt.
            && (data.writeFailures === undefined || data.writeFailures === null || isWriteFailures(data.writeFailures))
            && (data.deterministicRefused === undefined || isDeterministicRefused(data.deterministicRefused))
            // #5616 review: optional too — a leader on a build before it carries no heldClaudeSessions.
            && (data.heldClaudeSessions === undefined || isDeterministicRefused(data.heldClaudeSessions))
        ) {
            const ageMs = Date.now() - data.updatedAt;
            published = {
                pid: data.pid,
                since: data.since,
                updatedAt: data.updatedAt,
                ageMs,
                stale: ageMs > WORKER_A_LOCK_STALE_MS,
                staleAfterMs: WORKER_A_LOCK_STALE_MS,
                fromCurrentLeader: lockPid === null ? null : data.pid === lockPid,
                counters: data.counters,
                writeFailures: data.writeFailures ?? null,
                deterministicRefused: data.deterministicRefused ?? {},
                heldClaudeSessions: data.heldClaudeSessions ?? {},
            };
        }
    } catch {
        published = null;
    }

    return { lockPid, thisProcessIsLeader: lockPid === process.pid, published };
}
