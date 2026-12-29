/**
 * The two halves of a mailbox read are timed apart — getting a connection
 * from the pool, then the query — and the pool state at connect is kept for
 * the call that reads it.
 *
 * The pool double announces its client on the first connect, as pg-pool does
 * through its `connect` event; the reader registers its listener on the pool.
 */

import { describe, test, expect, vi, beforeEach } from 'vitest';

const mockQuery = vi.fn().mockResolvedValue({ rows: [] });
const release = vi.fn();
const clientA = { query: mockQuery, release };
const clientB = { query: mockQuery, release };

type ConnectListener = (client: unknown) => void;
let pool: ReturnType<typeof makePool>;

/** One pool: fresh listeners, one client announced on its first connect. */
function makePool() {
    const listeners = new Map<string, ConnectListener[]>();
    let announced = false;
    return {
        on: vi.fn((event: string, listener: ConnectListener) => {
            listeners.set(event, [...(listeners.get(event) ?? []), listener]);
        }),
        connect: vi.fn(async () => {
            if (!announced) {
                announced = true;
                for (const listener of listeners.get('connect') ?? []) listener(clientA);
            }
            return clientA;
        }),
        query: mockQuery,
        end: vi.fn(),
        totalCount: 5,
        idleCount: 0,
        waitingCount: 2,
    };
}

vi.mock('pg', () => ({ default: { Pool: vi.fn(() => (pool = makePool())) } }));

import { PgUnifiedStoreReader } from '../PgUnifiedStoreReader.js';

/** The pool opens a further connection: its `connect` event, then a read lands on it. */
function poolOpensClientB(): void {
    for (const listener of pool.on.mock.calls.filter((call) => call[0] === 'connect')) {
        listener[1](clientB);
    }
    pool.connect.mockResolvedValue(clientB);
}

async function readyReader(): Promise<PgUnifiedStoreReader> {
    const reader = new PgUnifiedStoreReader({ connectionString: 'postgres://t:t@localhost:5432/x' });
    await reader.init();
    release.mockClear();
    return reader;
}

beforeEach(() => {
    vi.clearAllMocks();
    mockQuery.mockResolvedValue({ rows: [] });
});

describe('takeLastMailboxQueryTiming', () => {
    test('the first read of a connection the pool just opened is new, the next one on it is warm', async () => {
        const reader = await readyReader();

        await reader.getRooSyncMailbox('myia-ai-01', { bodyChars: 101 });
        expect(reader.takeLastMailboxQueryTiming()).toMatchObject({
            reused: false,
            failed: false,
            totalCount: 5,
            idleCount: 0,
            waitingCount: 2,
        });

        await reader.getRooSyncMailbox('myia-ai-01', { bodyChars: 101 });
        expect(reader.takeLastMailboxQueryTiming()).toMatchObject({ reused: true, failed: false });
    });

    test('a connection the pool opens later is new for its first reader only', async () => {
        const reader = await readyReader();
        poolOpensClientB();

        await reader.getRooSyncMailbox('myia-ai-01', { bodyChars: 101 });
        expect(reader.takeLastMailboxQueryTiming()).toMatchObject({ reused: false });

        await reader.getRooSyncMailbox('myia-ai-01', { bodyChars: 101 });
        expect(reader.takeLastMailboxQueryTiming()).toMatchObject({ reused: true });
    });

    test('both halves are measured, in non-negative integer milliseconds', async () => {
        const reader = await readyReader();

        await reader.getRooSyncMailbox('myia-ai-01', { bodyChars: 101 });
        const timing = reader.takeLastMailboxQueryTiming()!;

        expect(Number.isInteger(timing.connectMs) && timing.connectMs >= 0).toBe(true);
        expect(Number.isInteger(timing.queryMs) && timing.queryMs >= 0).toBe(true);
    });

    test('a timing is read once', async () => {
        const reader = await readyReader();

        await reader.getRooSyncMailbox('myia-ai-01', { bodyChars: 101 });

        expect(reader.takeLastMailboxQueryTiming()).not.toBeNull();
        expect(reader.takeLastMailboxQueryTiming()).toBeNull();
    });

    test('a successful query releases the client without an error', async () => {
        const reader = await readyReader();

        await reader.getRooSyncMailbox('myia-ai-01', { bodyChars: 101 });

        expect(release).toHaveBeenCalledTimes(1);
        expect(release).toHaveBeenLastCalledWith();
    });

    test('a failed query keeps its timing and drops the client', async () => {
        const reader = await readyReader();
        mockQuery.mockRejectedValueOnce(new Error('boom'));

        await expect(reader.getRooSyncMailbox('myia-ai-01', { bodyChars: 101 })).rejects.toThrow('boom');

        expect(reader.takeLastMailboxQueryTiming()).toMatchObject({ failed: true });
        expect(release).toHaveBeenCalledWith(expect.objectContaining({ message: 'boom' }));
    });

    test('a failed connect keeps a failed timing and runs no query', async () => {
        const reader = await readyReader();
        pool.connect.mockRejectedValueOnce(new Error('timeout'));
        mockQuery.mockClear();

        await expect(reader.getRooSyncMailbox('myia-ai-01', { bodyChars: 101 })).rejects.toThrow('timeout');

        expect(reader.takeLastMailboxQueryTiming()).toMatchObject({ failed: true, queryMs: 0, reused: false });
        expect(mockQuery).not.toHaveBeenCalled();
    });

    test('the count and the page reads are timed the same way', async () => {
        const reader = await readyReader();

        await reader.countRooSyncMailbox('myia-ai-01', 'roo-extensions');
        expect(reader.takeLastMailboxQueryTiming()).toMatchObject({ failed: false });

        await reader.getRooSyncMailboxPage('myia-ai-01', { status: 'unread', limit: 10, offset: 0 });
        expect(reader.takeLastMailboxQueryTiming()).toMatchObject({ failed: false });
    });
});
