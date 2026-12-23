/**
 * #5611 — a client the reader checks out of its pool is observed for its
 * whole loan, so that a connection drop during a read is an event the caller
 * handles instead of an uncaught one that kills the host.
 *
 * pg-pool listens for a client's `error` only while the client is idle. The
 * inbox read (`timedMailboxQuery`, since ms#2219), `init()` and `ping()` take
 * the client out of `pool.query()` — where pg-pool itself protects the query
 * — and hold it across an awaited query. On the first #5611 head the writer's
 * loan was guarded and the reader's was not: during the query
 * `listenerCount('error')` was 0, and an emitted `Connection terminated
 * unexpectedly` ended the process (review of ms#2322).
 *
 * The pool here is the REAL pg-pool as installed, building fake connections
 * through its own `Client` option: the acquire/release order under test is
 * the library's, not a double's. The fake client answers `SELECT 1` and, when
 * a test asks, drops its connection mid-read the way pg's client does on a
 * cut socket: the query rejects first, then the client emits `error`
 * (8.21.0 `_handleErrorEvent`), from the event loop rather than from the
 * awaited call.
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import type pg from 'pg';

const { FakeClient, state } = await vi.hoisted(async () => {
  const { EventEmitter } = await import('node:events');

  const state = {
    /** What the next non-`SELECT 1` query does. */
    behaviour: 'answer' as 'answer' | 'drop',
    /** The client taken for the read, and its `error` listeners as the query starts (the loan). */
    loan: null as null | { client: InstanceType<typeof EventEmitter> & { listenerCount: (e: string) => number }; listeners: unknown[] },
  };

  class FakeClient extends EventEmitter {
    _queryable = false;
    _ending = false;
    _poolUseCount = 0;

    connect(callback: (err?: Error) => void): void {
      process.nextTick(() => {
        this._queryable = true;
        callback();
      });
    }

    query(
      text: string,
      values?: unknown[] | ((err: Error, result: unknown) => void),
      cb?: (err: Error, result: unknown) => void,
    ) {
      const callback = typeof values === 'function' ? values : cb;
      const run = async () => {
        if (/^\s*SELECT 1\s*$/.test(text)) return { rows: [{ '?column?': 1 }], rowCount: 1 };
        state.loan = { client: this, listeners: this.listeners('error') };
        if (state.behaviour === 'drop') {
          // pg's client on a cut socket: the query rejects, then the client
          // emits `error` (from the event loop, as the socket event would).
          this._queryable = false;
          process.nextTick(() => this.emit('error', new Error('Connection terminated unexpectedly')));
          throw new Error('Connection terminated unexpectedly');
        }
        return { rows: [], rowCount: 0 };
      };
      if (callback) {
        run().then((result) => callback(null, result), (err) => callback(err, undefined as never));
        return;
      }
      return run();
    }

    end(callback?: (err?: Error) => void): void {
      this._ending = true;
      this._queryable = false;
      process.nextTick(() => {
        this.emit('end');
        callback?.();
      });
    }
  }

  return { FakeClient, state };
});

vi.mock('pg', async (importOriginal) => {
  const actual: any = await importOriginal();
  const RealPool = actual.default.Pool;
  return {
    default: {
      ...actual.default,
      // The real pg-pool, building the fake connections of this file.
      Pool: class extends RealPool {
        constructor(options?: pg.PoolConfig) {
          super({ ...options, Client: FakeClient });
        }
      },
    },
  };
});

import { PgUnifiedStoreReader } from '../PgUnifiedStoreReader.js';
import { observeClientErrors } from '../pg-loan-error-guard.js';

let reader: PgUnifiedStoreReader | null = null;

async function readyReader(): Promise<PgUnifiedStoreReader> {
  reader = new PgUnifiedStoreReader({ connectionString: 'postgres://t:t@localhost:5432/x' });
  await reader.init();
  return reader;
}

/** Lets the event loop deliver what the fake client queued on nextTick. */
function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

beforeEach(() => {
  state.behaviour = 'answer';
  state.loan = null;
});

afterEach(async () => {
  await reader?.close().catch(() => {});
  reader = null;
});

describe('reader pool — checked-out client errors (#5611)', () => {
  test('a drop during a mailbox read rejects the read, does not raise, and the loan listener is gone after release', async () => {
    const r = await readyReader();
    state.behaviour = 'drop';
    const uncaught: unknown[] = [];
    const record = (err: unknown): void => { uncaught.push(err); };
    process.on('uncaughtException', record);
    try {
      await expect(r.getRooSyncMailbox('myia-ai-01', { bodyChars: 101 })).rejects.toThrow(
        'Connection terminated unexpectedly',
      );
      await settle();
    } finally {
      process.off('uncaughtException', record);
    }

    // The emission was observed, not uncaught.
    expect(uncaught).toEqual([]);
    expect(state.loan).not.toBeNull();
    const { client, listeners } = state.loan!;
    // During the loan: exactly one listener, the guard's (pg-pool's idle
    // listener is removed on acquire; this one replaces it).
    expect(listeners).toHaveLength(1);
    // After release: the guard's listener is gone (the pool restored its idle
    // listener on the way out — exactly one listener again, not two).
    expect(client.listeners('error')).toHaveLength(1);
    expect(client.listeners('error')).not.toEqual(listeners);
  });

  test('a successful mailbox read leaves the pool its idle listener only', async () => {
    const r = await readyReader();

    await expect(r.getRooSyncMailbox('myia-ai-01', { bodyChars: 101 })).resolves.toEqual([]);

    const { client, listeners } = state.loan!;
    expect(listeners).toHaveLength(1);
    expect(client.listeners('error')).toHaveLength(1);
    expect(client.listeners('error')).not.toEqual(listeners);
  });

  test('a pool rebuilt by recyclePool() is guarded the same way', async () => {
    const r = await readyReader();
    const first = state.loan;
    expect(r.recyclePool()).toBe(true);
    state.behaviour = 'drop';
    state.loan = null;

    await expect(r.getRooSyncMailbox('myia-ai-01', { bodyChars: 101 })).rejects.toThrow(
      'Connection terminated unexpectedly',
    );
    await settle();

    expect(state.loan).not.toBeNull();
    expect(state.loan!.listeners).toHaveLength(1);
    expect(state.loan!.client.listenerCount('error')).toBe(1);
    // The guarded client was the recycled pool's, not the first pool's.
    expect(state.loan!.client).not.toBe(first?.client);
  });
});

describe('observeClientErrors — a direct client, never pooled (#5611)', () => {
  test('an emitted error is logged, not uncaught', () => {
    const client = new FakeClient();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const uncaught: unknown[] = [];
    const record = (err: unknown): void => { uncaught.push(err); };
    process.on('uncaughtException', record);
    try {
      observeClientErrors(client as unknown as pg.Client, 'store-meta');
      expect(client.listenerCount('error')).toBe(1);
      client.emit('error', new Error('Connection terminated unexpectedly'));
    } finally {
      process.off('uncaughtException', record);
      warn.mockRestore();
    }
    expect(uncaught).toEqual([]);
  });
});