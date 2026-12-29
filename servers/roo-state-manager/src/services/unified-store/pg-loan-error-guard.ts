/**
 * #5611 — observe a pg client's `error` event, so that a connection drop is
 * an event the caller handles instead of an uncaught one that kills the
 * process.
 *
 * pg's client reports a connection error by rejecting the queries in flight
 * AND emitting `error` (8.21.0 `_handleErrorEvent`: `_errorAllQueries`, then
 * `emit('error')`). With no listener on the client, Node treats that
 * emission as uncaught: the process dies before any caller can handle the
 * rejection it was waiting for.
 *
 * Two observers, for the two ways this server holds a client:
 *
 * - `guardCheckedOutClients` — a POOLED client, observed for exactly the
 *   time it is checked out. pg-pool listens only while the client is idle: it
 *   removes that listener on acquire and restores it on release. A loan that
 *   leaves the protected `pool.query()` path (a `pool.connect()` held across
 *   an awaited query) had no observer before #5611 — the reader's inbox read
 *   (`timedMailboxQuery`, since ms#2219), its `init()` and `ping()`, and the
 *   writer's loans alike.
 *
 * - `observeClientErrors` — a client that is never pooled (`new pg.Client()`
 *   in store-meta), observed for its whole life: it has no idle listener
 *   either.
 *
 * The observers do not change the rejection: they only take the emission out
 * of the uncaught path and log it.
 *
 * Order is taken from pg-pool itself (3.14.0 `_acquireClient` / `_release`):
 * `acquire` fires BEFORE the idle listener is removed, `release` fires AFTER
 * it is restored — so an idle client keeps exactly one listener (the pool's)
 * and a loan has exactly one observer (this guard's). A loan that ends in an
 * error still emits `release` (the pool then drops the client), so the
 * observer never outlives the loan. The WeakMap keys keep no closed client
 * alive.
 *
 * The writer's beacon pool must NOT use the loan guard: `armBeacon` already
 * holds its own session-lost listener for the whole of its long-lived,
 * checked-out session (#5359).
 *
 * @module services/unified-store/pg-loan-error-guard
 */

import type pg from 'pg';

/** Registers the acquire/release observers on `pool`. Call once per pool. */
export function guardCheckedOutClients(pool: pg.Pool, label: string): void {
  const observers = new WeakMap<pg.PoolClient, (err: Error) => void>();
  pool.on('acquire', (client: pg.PoolClient) => {
    if (observers.has(client)) return;
    const onError = (err: Error): void => {
      console.warn(`[${label}] Checked-out client error — query rejects and the caller handles it`, err?.message ?? err);
    };
    observers.set(client, onError);
    client.on('error', onError);
  });
  pool.on('release', (_err: Error | undefined, client: pg.PoolClient) => {
    const onError = observers.get(client);
    if (!onError) return;
    client.off('error', onError);
    observers.delete(client);
  });
}

/** Registers one lifetime `error` observer on a client that is never pooled. */
export function observeClientErrors(client: pg.Client, label: string): void {
  client.on('error', err => {
    console.warn(`[${label}] Client error — query rejects and the caller handles it`, err?.message ?? err);
  });
}
