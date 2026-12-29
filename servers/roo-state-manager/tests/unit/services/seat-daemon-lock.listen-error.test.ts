/**
 * roo-extensions#5327 — the two listen outcomes the kernel cannot be made to produce on
 * demand: an error other than "already in use", and the loss of a lock already held.
 */
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { startSeatDaemon } from '../../../src/services/seat-daemon-lock.js';

const fake = vi.hoisted(() => ({ servers: [] as any[], listenError: null as string | null }));

vi.mock('node:net', async () => {
    const { EventEmitter } = await import('node:events');
    return {
        createServer: () => {
            const server: any = Object.assign(new EventEmitter(), {
                close: vi.fn(),
                unref: vi.fn(),
                listen: (_endpoint: string, listening: () => void) => queueMicrotask(() => {
                    const code = fake.listenError;
                    if (code) server.emit('error', Object.assign(new Error(code), { code }));
                    else listening();
                }),
            });
            fake.servers.push(server);
            return server;
        },
    };
});

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'rsm-5327-listen-'));
afterAll(() => fs.rmSync(base, { recursive: true, force: true }));
beforeEach(() => {
    fake.servers.length = 0;
    fake.listenError = null;
});

function start() {
    const calls = { start: 0, stop: 0 };
    const handle = startSeatDaemon(
        'auto-archive', { directory: base },
        { start: () => { calls.start++; }, stop: () => { calls.stop++; } },
        { recordDir: path.join(base, 'records'), retryMs: 60_000, endpoint: 'fake-endpoint' }
    );
    return { handle, calls };
}

describe('seat daemon lock, listen errors', () => {
    it('reads an error other than "already in use" as lock-unavailable, not as another holder', async () => {
        fake.listenError = 'EACCES';
        const run = start();
        await vi.waitFor(() => expect(run.handle.state()).toBe('lock-unavailable'));
        expect(run.calls.start).toBe(0);
        await run.handle.release();
    });

    it('stops the daemon when the held lock errors', async () => {
        const run = start();
        await vi.waitFor(() => expect(run.handle.state()).toBe('owner'));

        fake.servers[0].emit('error', new Error('pipe gone'));

        expect(run.calls.stop).toBe(1);
        expect(run.handle.state()).toBe('lock-unavailable');
        expect(fake.servers[0].close).toHaveBeenCalled();
        await run.handle.release();
    });
});
