/**
 * roo-extensions#5327 — the daemon lock, on the real kernel primitive of the platform.
 * Nothing here is mocked: a second holder is refused by the OS itself.
 */
import { describe, it, expect, afterEach, beforeAll, afterAll } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { startSeatDaemon, type SeatDaemonHandle, type SeatDaemonStore } from '../../../src/services/seat-daemon-lock.js';

const supported = process.platform === 'win32' || process.platform === 'linux';

let base: string;
const handles: SeatDaemonHandle[] = [];

beforeAll(() => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'rsm-5327-'));
});
afterEach(async () => {
    await Promise.all(handles.splice(0).map(handle => handle.release()));
});
afterAll(() => {
    fs.rmSync(base, { recursive: true, force: true });
});

function store(name: string): SeatDaemonStore {
    const directory = path.join(base, name);
    fs.mkdirSync(directory, { recursive: true });
    return { directory };
}

function work() {
    const calls = { start: 0, stop: 0 };
    return { calls, start: () => { calls.start++; }, stop: () => { calls.stop++; } };
}

function start(daemon: string, where: SeatDaemonStore, job = work(), options: Parameters<typeof startSeatDaemon>[3] = {}) {
    const handle = startSeatDaemon(daemon, where, job, { recordDir: path.join(base, 'records'), retryMs: 25, ...options });
    handles.push(handle);
    return { handle, job };
}

async function until(condition: () => boolean, timeoutMs = 5000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!condition()) {
        if (Date.now() > deadline) throw new Error('condition not reached');
        await new Promise(resolve => setTimeout(resolve, 10));
    }
}

describe.runIf(supported)('seat daemon lock', () => {
    it('gives one owner per store and hands over when the owner releases', async () => {
        const where = store('one');
        const first = start('auto-archive', where);
        await until(() => first.handle.state() === 'owner');
        const second = start('auto-archive', where);
        await until(() => second.handle.state() === 'collision');
        expect(second.job.calls.start).toBe(0);

        await first.handle.release();
        await until(() => second.handle.state() === 'owner');
        expect(first.job.calls.stop).toBe(1);
        expect(second.job.calls.start).toBe(1);
    });

    it('gives independent owners to distinct stores, daemon types and databases', async () => {
        const runs = [
            start('auto-archive', store('a')),
            start('auto-archive', store('b')),
            start('channel-reconcile', store('a')),
            start('channel-reconcile', { ...store('a'), pgUrl: 'postgresql://u:p@db-one:5432/x' }),
            start('channel-reconcile', { ...store('a'), pgUrl: 'postgresql://u:p@db-two:5432/x' }),
            // Same host: the database name and the port each make another store.
            start('channel-reconcile', { ...store('a'), pgUrl: 'postgresql://u:p@db-one:5432/y' }),
            start('channel-reconcile', { ...store('a'), pgUrl: 'postgresql://u:p@db-one:5433/x' }),
        ];
        await until(() => runs.every(run => run.handle.state() === 'owner'));
    });

    it('never starts the daemon when released before the lock is taken', async () => {
        const where = store('early-release');
        const early = start('auto-archive', where);
        await early.handle.release();
        await new Promise(resolve => setTimeout(resolve, 100));
        expect(early.job.calls.start).toBe(0);

        const next = start('auto-archive', where);
        await until(() => next.handle.state() === 'owner');
    });

    it('shares the lock between aliases of one store and between credentials of one database', async () => {
        const real = store('aliased');
        const link = path.join(base, 'alias-link');
        fs.symlinkSync(real.directory, link, process.platform === 'win32' ? 'junction' : 'dir');
        const first = start('dashboard-reconcile', { ...real, pgUrl: 'postgresql://alice:one@db:5432/x' });
        await until(() => first.handle.state() === 'owner');

        const second = start('dashboard-reconcile', { directory: link, pgUrl: 'postgresql://bob:two@DB/x' });
        await until(() => second.handle.state() === 'collision');
    });

    it('names an owner from another contract and never takes over from it', async () => {
        const where = store('versions');
        const older = start('auto-archive', where, work(), { contract: 1 });
        await until(() => older.handle.state() === 'owner');
        const newer = start('auto-archive', where, work(), { contract: 2 });

        await until(() => newer.handle.state() === 'incompatible-version');
        await new Promise(resolve => setTimeout(resolve, 100));
        expect(newer.job.calls.start).toBe(0);
    });

    it('releases the lock when the daemon fails to start', async () => {
        const where = store('failing');
        const calls = { stop: 0 };
        const failing = startSeatDaemon(
            'auto-archive', where,
            { start: () => { throw new Error('boom'); }, stop: () => { calls.stop++; } },
            { recordDir: path.join(base, 'records'), retryMs: 60_000 }
        );
        handles.push(failing);
        await until(() => failing.state() === 'start-failed');
        expect(calls.stop).toBe(1);

        const healthy = start('auto-archive', where);
        await until(() => healthy.handle.state() === 'owner');
    });
});

describe('seat daemon lock without a kernel primitive', () => {
    it('reports lock-unavailable and starts nothing', () => {
        const run = start('auto-archive', store('unsupported'), work(), { endpoint: null });
        expect(run.handle.state()).toBe('lock-unavailable');
        expect(run.job.calls.start).toBe(0);
    });
});
