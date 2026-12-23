/**
 * #4731 lever 4 — PgUnifiedStoreReader.recyclePool().
 *
 * A pool that outlived a PG host restart holds idle clients that are dead
 * until proven otherwise, and pg-pool hands them back out one per read: each
 * dead client costs a failed read, and a failed read costs a breaker trip.
 * The seam replaces the pool in one step and must never leave the reader
 * pool-less: `this.pool` goes straight from the old pool to the new one,
 * reads in flight finish on the connection they hold, the old pool drains
 * behind.
 *
 * The `pg` module is doubled with one pool object per `new pg.Pool()`, so
 * which pool served a read is asserted, not inferred.
 */

import { describe, test, expect, vi, beforeEach } from 'vitest';
import pg from 'pg';
import { PgUnifiedStoreReader } from '../PgUnifiedStoreReader.js';

type PoolDouble = {
  on: ReturnType<typeof vi.fn>;
  connect: ReturnType<typeof vi.fn>;
  query: ReturnType<typeof vi.fn>;
  end: ReturnType<typeof vi.fn>;
};

/** Every pool the reader ever built, in build order. */
const pools: PoolDouble[] = [];

vi.mock('pg', () => ({
  default: {
    Pool: vi.fn((): PoolDouble => {
      const pool: PoolDouble = {
        on: vi.fn(),
        connect: vi.fn().mockResolvedValue({
          query: vi.fn().mockResolvedValue({ rows: [] }),
          release: vi.fn(),
        }),
        query: vi.fn().mockResolvedValue({ rows: [] }),
        end: vi.fn().mockResolvedValue(undefined),
      };
      pools.push(pool);
      return pool;
    }),
  },
}));

function newReader(): PgUnifiedStoreReader {
  return new PgUnifiedStoreReader({ connectionString: 'postgres://t:t@localhost:5432/x' });
}

describe('PgUnifiedStoreReader.recyclePool() (#4731 lever 4)', () => {
  beforeEach(() => {
    pools.length = 0;
    vi.mocked(pg.Pool).mockClear();
  });

  test('swaps in a fresh pool and drains the old one — the next read never touches it', async () => {
    const reader = newReader();
    await reader.getRooSyncMessageById('m1'); // lazy init → pool #1
    expect(pools).toHaveLength(1);

    expect(reader.recyclePool()).toBe(true);

    expect(pools).toHaveLength(2);
    expect(pools[0].end).toHaveBeenCalledTimes(1);
    expect(pools[1].end).not.toHaveBeenCalled();

    await reader.getRooSyncMessageById('m2');
    expect(pools[1].query).toHaveBeenCalledTimes(1);
    expect(pools[0].query).toHaveBeenCalledTimes(1); // only the first read

    await reader.close();
    expect(pools[1].end).toHaveBeenCalledTimes(1); // close drains the CURRENT pool
    expect(pools[0].end).toHaveBeenCalledTimes(1); // the old one, once, by the recycle
  });

  test('the replacement is built exactly like the first pool (same limits and timeouts)', async () => {
    const reader = newReader();
    await reader.getRooSyncMessageById('m1');

    reader.recyclePool();

    const builds = vi.mocked(pg.Pool).mock.calls;
    expect(builds).toHaveLength(2);
    expect(builds[1][0]).toEqual(builds[0][0]);
    // The idle-client error guard travels with it — an unhandled 'error'
    // event on a pool with no awaited query crashes the process (#3292) — the
    // connect marker the mailbox timings read, and the checked-out loan guard
    // (#5611: acquire/release).
    expect(pools[1].on.mock.calls.map((call) => call[0])).toEqual(['error', 'connect', 'acquire', 'release']);
  });

  test('nothing to recycle before the first read → false, no pool created', () => {
    expect(newReader().recyclePool()).toBe(false);
    expect(pools).toHaveLength(0);
  });

  test('a read in flight finishes on the pool it started on', async () => {
    const reader = newReader();
    await reader.getRooSyncMessageById('m1'); // pool #1 is live

    let release!: (value: { rows: unknown[] }) => void;
    pools[0].query.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    const inFlight = reader.getRooSyncMessageById('m2');
    await vi.waitFor(() => expect(pools[0].query).toHaveBeenCalledTimes(2));

    reader.recyclePool();
    release({ rows: [] });

    expect(await inFlight).toBeNull(); // served by the old pool, not failed by the swap
    await reader.getRooSyncMessageById('m3');
    expect(pools[0].query).toHaveBeenCalledTimes(2);
    expect(pools[1].query).toHaveBeenCalledTimes(1);
  });

  test('an old pool that fails to drain does not fail the recycle', async () => {
    const reader = newReader();
    await reader.getRooSyncMessageById('m1');
    pools[0].end.mockRejectedValueOnce(new Error('drain failed'));

    expect(reader.recyclePool()).toBe(true);
    await new Promise((resolve) => setImmediate(resolve)); // let the rejected end() settle

    await reader.getRooSyncMessageById('m2');
    expect(pools[1].query).toHaveBeenCalledTimes(1);
  });
});
