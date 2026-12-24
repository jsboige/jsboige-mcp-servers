/**
 * #1240 follow-up — OPT-IN e2e: the PG consultative lock row exercised on the
 * REAL store with TWO real connections.
 *
 * Why opt-in: it needs migration 009 (`roosync_dashboard_locks`) applied and a
 * reachable store — neither is true in CI. Enable with:
 *
 *   ROOSYNC_E2E_PG=1 ROOSYNC_E2E_PG_URL=postgres://… npx vitest run \
 *     src/services/unified-store/__tests__/dashboard-lock-store.e2e.test.ts
 *
 * Why a dedicated URL variable (#5168): UNIFIED_STORE_PG_URL is pinned to ''
 * for every test (#4131 default-deny — vitest.config.ts `env` AND
 * tests/setup/jest.setup.js), so the gate this file used to read could never
 * open under the shipped configs: it answered "3 skipped", exit 0.
 * ROOSYNC_E2E_PG_URL is never in a seat `.env`: only an explicit operator
 * export reaches this file. Same gate as roosync-dashboard-pinned.e2e.test.ts.
 *
 * The unit-level contract (wrapper fail-open, 'held'/'unavailable' semantics)
 * lives in dashboard-lock-store.test.ts. What ONLY a real two-connection run
 * can prove — and what the CoursIA 26/09 incident made load-bearing:
 *
 *   1. INSERT concurrent — two separate pools race the ON CONFLICT DO NOTHING
 *      insert; exactly one wins, the loser reads 'held', the row keeps the
 *      winner's holder.
 *   2. Vol par TTL — the steal UPDATE compares acquired_at against the single
 *      PG clock; a backdated row is stealable, a fresh one is not.
 *   3. Release ownership — DELETE matches the exact jsonb holder; a foreign
 *      release is a no-op.
 *
 * Rows are namespaced `e2e-lock-…` and deleted in afterAll — the locks table
 * is designed for this churn (TTL-steal semantics on transient rows).
 */

import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import { Client } from 'pg';
import { PgUnifiedStoreWriter, ROOSYNC_LOCK_BEACON_CLASSID } from '../PgUnifiedStoreWriter.js';
import {
  acquireDashboardSharedLock,
  readDashboardSharedLock,
  releaseDashboardSharedLock,
  type RooSyncLockBeaconOptions,
} from '../roosync-dashboard-store.js';
import { getUnifiedStoreWriter, resetWriterInstance } from '../writer-factory.js';

const E2E_URL = process.env.ROOSYNC_E2E_PG_URL ?? '';
const E2E_ENABLED = process.env.ROOSYNC_E2E_PG === '1' && E2E_URL !== '';

describe.skipIf(!E2E_ENABLED)('roosync_dashboard_locks e2e (#1240) — deux connexions PG réelles', () => {
  const url = E2E_URL;
  // Deux writers = deux pools = deux connexions réellement distinctes.
  const writerA = new PgUnifiedStoreWriter({ connectionString: url });
  const writerB = new PgUnifiedStoreWriter({ connectionString: url });
  // Connexion admin : backdate TTL + cleanup (jamais via les writers, qui ne
  // savent qu'acquérir/stealer/relâcher).
  const raw = new Client({ connectionString: url });

  const KEY = `e2e-lock-${process.pid}-${Date.now()}`;
  const TTL_MS = 30_000;
  const holderA = JSON.stringify({ machineId: 'e2e-a', workspace: 'e2e', pid: 111, acquiredAt: new Date().toISOString() });
  const holderB = JSON.stringify({ machineId: 'e2e-b', workspace: 'e2e', pid: 222, acquiredAt: new Date().toISOString() });

  beforeAll(async () => {
    await raw.connect();
    const probe = await raw
      .query('SELECT 1 FROM roosync_dashboard_locks LIMIT 1')
      .catch(() => null);
    if (probe === null) {
      throw new Error(
        '[e2e] la table roosync_dashboard_locks est absente — appliquer la migration 009 avant ce test'
      );
    }
  });

  afterAll(async () => {
    await raw.query('DELETE FROM roosync_dashboard_locks WHERE lock_key = $1', [KEY]).catch(() => {});
    await raw.end();
    await writerA.close().catch(() => {});
    await writerB.close().catch(() => {});
  });

  async function currentHolder(): Promise<unknown> {
    const res = await raw.query('SELECT holder FROM roosync_dashboard_locks WHERE lock_key = $1', [KEY]);
    return res.rows[0]?.holder ?? null;
  }

  test('1. INSERT concurrent — A gagne, B lit held, le row garde le holder de A', async () => {
    const a = await writerA.tryAcquireRooSyncDashboardLock(KEY, holderA, TTL_MS);
    expect(a).toBe('acquired');

    const b = await writerB.tryAcquireRooSyncDashboardLock(KEY, holderB, TTL_MS);
    expect(b).toBe('held');

    const holder = await currentHolder();
    expect((holder as { machineId?: string })?.machineId).toBe('e2e-a');
  });

  test('2. vol par TTL — row backdaté volable, row frais non volable (horloge PG unique)', async () => {
    // A détient un lock FRAIS : B ne peut pas le voler malgré son TTL.
    const freshSteal = await writerB.tryAcquireRooSyncDashboardLock(KEY, holderB, TTL_MS);
    expect(freshSteal).toBe('held');

    // On backdate acquired_at au-delà du TTL (le détenteur "a crashé").
    await raw.query(
      `UPDATE roosync_dashboard_locks
       SET acquired_at = NOW() - interval '70 seconds'
       WHERE lock_key = $1`,
      [KEY]
    );
    const stolen = await writerB.tryAcquireRooSyncDashboardLock(KEY, holderB, TTL_MS);
    expect(stolen).toBe('acquired');

    const holder = await currentHolder();
    expect((holder as { machineId?: string })?.machineId).toBe('e2e-b');
  });

  test('3. release ownership — le release d\'un tiers est un no-op, le propriétaire efface le row', async () => {
    // A (tiers désormais — B a volé) tente de relâcher : row intact.
    await writerA.releaseRooSyncDashboardLock(KEY, holderA);
    expect(await currentHolder()).not.toBeNull();

    // B relâche SON lock : row parti.
    await writerB.releaseRooSyncDashboardLock(KEY, holderB);
    expect(await currentHolder()).toBeNull();
  });
});

/**
 * #5359 — OPT-IN, même porte que ci-dessus : la balise de vie sur le VRAI
 * store, avec un PORTEUR MORT SIMULÉ.
 *
 * La suite unitaire masque la session PG, donc seul ce passage prouve la
 * propriété sur laquelle repose la balise : un verrou advisory de SESSION meurt
 * avec sa session. Le porteur mort est simulé comme PG le voit mourir — le
 * backend qui porte la session balise du détenteur est terminé
 * (`pg_terminate_backend`), visé par le verrou advisory qu'il tient, jamais par
 * `application_name` : un store partagé porte les balises d'autres sièges.
 */
describe.skipIf(!E2E_ENABLED)('roosync_dashboard_locks e2e (#5359) — balise de vie, porteur mort simulé', () => {
  const url = E2E_URL;
  const KEY = `e2e-lock-beacon-${process.pid}-${Date.now()}`;
  const TTL_MS = 60_000;
  const holderA = JSON.stringify({ machineId: 'e2e-a', workspace: 'e2e', pid: 111, acquiredAt: '2026-12-12T19:07:30.000Z' });
  const holderB = JSON.stringify({ machineId: 'e2e-b', workspace: 'e2e', pid: 222, acquiredAt: new Date().toISOString() });
  const writerA = new PgUnifiedStoreWriter({ connectionString: url });
  const writerB = new PgUnifiedStoreWriter({ connectionString: url });
  const raw = new Client({ connectionString: url });

  beforeAll(async () => {
    await raw.connect();
  });

  afterAll(async () => {
    await raw.query('DELETE FROM roosync_dashboard_locks WHERE lock_key = $1', [KEY]).catch(() => {});
    await raw.end();
    await writerA.close().catch(() => {});
    await writerB.close().catch(() => {});
  });

  /**
   * Le backend qui tient la balise de CETTE acquisition (clé advisory unique à ce test).
   * `objsubid = 2` est la forme à DEUX clés int4 de pg_locks (mesuré sur PG 16 :
   * la forme bigint vaut 1) — jamais `= 1`, qui ne voit aucune balise.
   */
  async function beaconBackendPid(holderJson: string): Promise<number | null> {
    const res = await raw.query(
      `SELECT l.pid FROM pg_locks l
        WHERE l.locktype = 'advisory' AND l.objsubid = 2
          AND l.classid = $1 AND l.objid = hashtext($2 || '|' || $3)::int
          AND l.granted AND l.pid <> pg_backend_pid()`,
      [ROOSYNC_LOCK_BEACON_CLASSID, KEY, (JSON.parse(holderJson) as { acquiredAt: string }).acquiredAt]
    );
    return (res.rows[0]?.pid as number | undefined) ?? null;
  }

  /** Attend que le backend tué ait effectivement lâché son verrou (borné). */
  async function waitBeaconReleased(holderJson: string): Promise<void> {
    for (let i = 0; i < 50; i++) {
      if ((await beaconBackendPid(holderJson)) === null) return;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error('[e2e] la balise du porteur tué est toujours tenue après 5 s');
  }

  test('1. détenteur VIVANT : une session PG tient sa balise, la sonde le dit, sa row est respectée', async () => {
    expect(await writerA.tryAcquireRooSyncDashboardLock(KEY, holderA, TTL_MS)).toBe('acquired');
    expect(await writerA.armRooSyncDashboardLockBeacon(KEY, holderA)).toBe(true);
    expect(await writerA.declareRooSyncDashboardLockBeacon(KEY, holderA)).toBe(true);

    expect(await beaconBackendPid(holderA)).not.toBeNull();
    expect(await writerB.probeRooSyncDashboardLockHolder(KEY, holderA)).toBe('alive');
    expect(await writerB.tryAcquireRooSyncDashboardLock(KEY, holderB, TTL_MS)).toBe('held');
  });

  test('2. porteur MORT simulé : le backend de la balise est tué → la balise meurt avec lui → la row est reprise', async () => {
    const pid = await beaconBackendPid(holderA);
    expect(pid).not.toBeNull();
    await raw.query('SELECT pg_terminate_backend($1)', [pid]);
    await waitBeaconReleased(holderA);

    // Personne ne tient plus la balise : le détenteur est mort.
    expect(await writerB.probeRooSyncDashboardLockHolder(KEY, holderA)).toBe('gone');

    // Sa row est toujours là et dit toujours `beacon` : le TTL ne l'a pas
    // reprise, c'est le compare-and-set sur la row sondée qui le fait.
    const row = await writerB.readRooSyncDashboardLock(KEY);
    expect((row?.holder as { beacon?: true }).beacon).toBe(true);
    expect(await writerB.tryAcquireRooSyncDashboardLock(KEY, holderB, TTL_MS)).toBe('held');
    expect(await writerB.reclaimRooSyncDashboardLock(KEY, holderB, JSON.stringify(row?.holder))).toBe(true);

    const after = await writerB.readRooSyncDashboardLock(KEY);
    expect((after?.holder as { machineId?: string }).machineId).toBe('e2e-b');
  });

  test("3. le repreneur tient sa propre balise ; l'ancien détenteur relâche sans toucher à la row reprise", async () => {
    expect(await writerB.armRooSyncDashboardLockBeacon(KEY, holderB)).toBe(true);
    expect(await writerB.declareRooSyncDashboardLockBeacon(KEY, holderB)).toBe(true);
    expect(await writerA.probeRooSyncDashboardLockHolder(KEY, holderB)).toBe('alive');

    // L'ancien détenteur « revient » et relâche : la row n'est plus la sienne.
    await writerA.releaseRooSyncDashboardLockBeacon(KEY, holderA);
    await writerA.releaseRooSyncDashboardLock(KEY, holderA, { beaconTwin: true });
    expect(await writerB.readRooSyncDashboardLock(KEY)).not.toBeNull();

    // Le repreneur relâche dans les deux formes du holder : la row part.
    await writerB.releaseRooSyncDashboardLockBeacon(KEY, holderB);
    await writerB.releaseRooSyncDashboardLock(KEY, holderB, { beaconTwin: true });
    expect(await writerB.readRooSyncDashboardLock(KEY)).toBeNull();
  });
});

/**
 * #5403 — OPT-IN, même porte que ci-dessus : le chemin RÉEL du wrapper
 * (`acquireDashboardSharedLock` / `releaseDashboardSharedLock`) sur le VRAI
 * store, plus l'assertion `count(*)` dans `pg_locks` après un verdict `gone`.
 *
 * Le test #5359 composait read/probe/reclaim à la main : il ne prouvait pas que
 * l'assemblage du wrapper arme, reprend et relâche correctement, ni que le
 * verrou advisory de l'ancien porteur a bien disparu de `pg_locks`.
 */
describe.skipIf(!E2E_ENABLED)('roosync_dashboard_locks e2e (#5403) — chemin réel du wrapper de verrou partagé', () => {
  const url = E2E_URL;
  const KEY = `e2e-lock-wrapper-${process.pid}-${Date.now()}`;
  const TTL_MS = 60_000;
  // Beacon identity includes acquiredAt: two holders must not share a timestamp.
  const holderC = JSON.stringify({ machineId: 'e2e-c', workspace: 'e2e', pid: 333, acquiredAt: '2026-12-12T19:07:30.000Z' });
  const holderD = JSON.stringify({ machineId: 'e2e-d', workspace: 'e2e', pid: 444, acquiredAt: '2026-12-12T19:07:31.000Z' });
  const raw = new Client({ connectionString: url });
  const savedEnv = {
    url: process.env.UNIFIED_STORE_PG_URL,
    dual: process.env.UNIFIED_STORE_DUAL_WRITE,
  };

  beforeAll(async () => {
    await raw.connect();
    process.env.UNIFIED_STORE_PG_URL = url;
    process.env.UNIFIED_STORE_DUAL_WRITE = '1';
    resetWriterInstance();
  });

  afterAll(async () => {
    await raw.query('DELETE FROM roosync_dashboard_locks WHERE lock_key = $1', [KEY]).catch(() => {});
    await raw.end();
    const writer = getUnifiedStoreWriter();
    if (writer instanceof PgUnifiedStoreWriter) await writer.close().catch(() => {});
    resetWriterInstance();
    if (savedEnv.url === undefined) delete process.env.UNIFIED_STORE_PG_URL;
    else process.env.UNIFIED_STORE_PG_URL = savedEnv.url;
    if (savedEnv.dual === undefined) delete process.env.UNIFIED_STORE_DUAL_WRITE;
    else process.env.UNIFIED_STORE_DUAL_WRITE = savedEnv.dual;
  });

  /** Combien de sessions PG tiennent encore la balise advisory de CE holder. */
  async function beaconLockCount(holderJson: string): Promise<number> {
    const res = await raw.query(
      `SELECT count(*)::int AS n FROM pg_locks l
        WHERE l.locktype = 'advisory' AND l.objsubid = 2
          AND l.classid = $1 AND l.objid = hashtext($2 || '|' || $3)::int
          AND l.granted AND l.pid <> pg_backend_pid()`,
      [ROOSYNC_LOCK_BEACON_CLASSID, KEY, (JSON.parse(holderJson) as { acquiredAt: string }).acquiredAt]
    );
    return Number(res.rows[0]?.n ?? 0);
  }

  async function waitForBeaconLockCount(holderJson: string, expected: number): Promise<number> {
    for (let i = 0; i < 50; i++) {
      const n = await beaconLockCount(holderJson);
      if (n === expected) return n;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return beaconLockCount(holderJson);
  }

  test('#5403 wrappers réels : balise armée, porteur tué → gone via pg_locks=0, reprise par B, release complet', async () => {
    // A — acquisition réelle par le wrapper (row + balise + déclaration beacon).
    const optsC: RooSyncLockBeaconOptions = { beacon: true };
    expect(await acquireDashboardSharedLock(KEY, holderC, TTL_MS, optsC)).toBe('acquired');
    const rowC = await readDashboardSharedLock(KEY);
    expect((rowC?.holder as { beacon?: true } | undefined)?.beacon).toBe(true);
    expect(await beaconLockCount(holderC)).toBe(1);

    // Porteur mort simulé : le backend qui tient la balise est tué.
    const pidRes = await raw.query(
      `SELECT l.pid FROM pg_locks l
        WHERE l.locktype = 'advisory' AND l.objsubid = 2
          AND l.classid = $1 AND l.objid = hashtext($2 || '|' || $3)::int
          AND l.granted AND l.pid <> pg_backend_pid()`,
      [ROOSYNC_LOCK_BEACON_CLASSID, KEY, (JSON.parse(holderC) as { acquiredAt: string }).acquiredAt]
    );
    const pid = pidRes.rows[0]?.pid as number | undefined;
    expect(pid).toBeDefined();
    await raw.query('SELECT pg_terminate_backend($1)', [pid]);
    // L'ancien verrou advisory a disparu de pg_locks (verdict 'gone').
    expect(await waitForBeaconLockCount(holderC, 0)).toBe(0);

    // B — le wrapper sonde, reprend la row et arme sa propre balise.
    const optsD: RooSyncLockBeaconOptions = { beacon: true };
    expect(await acquireDashboardSharedLock(KEY, holderD, TTL_MS, optsD)).toBe('acquired');
    expect(optsD.holderLiveness).toBe('gone');
    expect(await beaconLockCount(holderC)).toBe(0);
    expect(await waitForBeaconLockCount(holderD, 1)).toBe(1);
    const rowD = await readDashboardSharedLock(KEY);
    expect((rowD?.holder as { machineId?: string } | undefined)?.machineId).toBe('e2e-d');

    // Release par le wrapper : la row et le verrou advisory du repreneur partent.
    await releaseDashboardSharedLock(KEY, holderD, { beacon: true });
    expect(await readDashboardSharedLock(KEY)).toBeNull();
    expect(await waitForBeaconLockCount(holderD, 0)).toBe(0);
  });
});
