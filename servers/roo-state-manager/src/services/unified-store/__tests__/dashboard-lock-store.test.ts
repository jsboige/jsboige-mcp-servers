/**
 * #3782 locks-off-Drive — consultative lock: store wrapper + concrete SQL shapes.
 *
 * The lock row lives in `roosync_dashboard_locks` (migrations/009):
 *   - `acquireDashboardSharedLock` forwards to the writer through the factory,
 *     races a 3s timeout and degrades EVERY failure mode (Null writer, error,
 *     hang) to 'unavailable' so the caller falls back to its machine-local lock;
 *   - `releaseDashboardSharedLock` is best-effort (TTL steal recovers);
 *   - the concrete writer: atomic INSERT wins, conflict + age >= TTL steals on
 *     the single PG clock, fresh conflict = 'held'; release is
 *     ownership-checked (holder equality) — never DELETE WHERE lock_key only.
 */
import { describe, test, expect, beforeAll, beforeEach, vi } from 'vitest';
import { EventEmitter } from 'node:events';

const mockTryAcquire = vi.fn().mockResolvedValue('unavailable');
const mockRelease = vi.fn().mockResolvedValue(undefined);
// #5359 — la moitié « balise de vie » du writer.
const mockReadLock = vi.fn().mockResolvedValue(null);
const mockProbe = vi.fn().mockResolvedValue('unknown');
const mockReclaim = vi.fn().mockResolvedValue(false);
const mockArm = vi.fn().mockResolvedValue(false);
const mockDeclare = vi.fn().mockResolvedValue(false);
const mockReleaseBeacon = vi.fn().mockResolvedValue(undefined);

vi.mock('../writer-factory.js', () => ({
  getUnifiedStoreWriter: () => ({
    tryAcquireRooSyncDashboardLock: mockTryAcquire,
    releaseRooSyncDashboardLock: mockRelease,
    readRooSyncDashboardLock: mockReadLock,
    probeRooSyncDashboardLockHolder: mockProbe,
    reclaimRooSyncDashboardLock: mockReclaim,
    armRooSyncDashboardLockBeacon: mockArm,
    declareRooSyncDashboardLockBeacon: mockDeclare,
    releaseRooSyncDashboardLockBeacon: mockReleaseBeacon,
  }),
  resetWriterInstance: vi.fn(),
}));

// #5359 — le constructeur est nommé pour lire les options de CHAQUE pool ouvert.
// Tout est créé dans `vi.hoisted` AVEC son implémentation : la config remet les
// mocks à zéro avant chaque test, et une implémentation posée dans le corps du
// module (`.mockImplementation(...)` hors hoisted) ne survit pas à ce reset.
const { mockQuery, mockConnect, mockPool, mockPoolCtor } = vi.hoisted(() => {
  const mockQuery = vi.fn();
  const mockConnect = vi.fn();
  const mockPool = { on: vi.fn(), connect: mockConnect, query: mockQuery, end: vi.fn() };
  return { mockQuery, mockConnect, mockPool, mockPoolCtor: vi.fn(() => mockPool) };
});

vi.mock('pg', () => ({ default: { Pool: mockPoolCtor } }));

const { mockLoggerWarn } = vi.hoisted(() => ({ mockLoggerWarn: vi.fn() }));

vi.mock('@vibesync/core/utils/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: mockLoggerWarn, error: vi.fn() }),
}));

import {
  acquireDashboardSharedLock,
  releaseDashboardSharedLock,
} from '../roosync-dashboard-store.js';
import { PgUnifiedStoreWriter } from '../PgUnifiedStoreWriter.js';
import { NullUnifiedStoreWriter } from '../UnifiedStoreWriter.js';

beforeEach(() => {
  vi.clearAllMocks();
  mockTryAcquire.mockReset().mockResolvedValue('unavailable');
  mockRelease.mockReset().mockResolvedValue(undefined);
  mockReadLock.mockReset().mockResolvedValue(null);
  mockProbe.mockReset().mockResolvedValue('unknown');
  mockReclaim.mockReset().mockResolvedValue(false);
  mockArm.mockReset().mockResolvedValue(false);
  mockDeclare.mockReset().mockResolvedValue(false);
  mockReleaseBeacon.mockReset().mockResolvedValue(undefined);
  mockQuery.mockReset().mockResolvedValue({ rows: [] });
  mockConnect.mockReset().mockResolvedValue({ query: mockQuery, release: vi.fn() });
});

// ─── Store wrapper — degradation contract ──────────────────────────────────

describe('acquireDashboardSharedLock (wrapper, fail-open to machine-local layer)', () => {
  const HOLDER = JSON.stringify({ machineId: 'm', pid: 1, acquiredAt: '2026-09-26T09:00:00.000Z' });

  test('forwards lockKey, holderJson and ttl verbatim; passes the status through', async () => {
    mockTryAcquire.mockResolvedValueOnce('acquired');
    await expect(acquireDashboardSharedLock('condense:k', HOLDER, 900000)).resolves.toBe('acquired');
    expect(mockTryAcquire).toHaveBeenCalledWith('condense:k', HOLDER, 900000);

    mockTryAcquire.mockResolvedValueOnce('held');
    await expect(acquireDashboardSharedLock('append:k', HOLDER, 30000)).resolves.toBe('held');
    expect(mockTryAcquire).toHaveBeenLastCalledWith('append:k', HOLDER, 30000);
  });

  test('writer throws → unavailable + warn (TypeError on a lock-less writer mock heals the same way)', async () => {
    mockTryAcquire.mockRejectedValueOnce(new Error('pool hung'));
    await expect(acquireDashboardSharedLock('condense:k', HOLDER, 1000)).resolves.toBe('unavailable');
    expect(mockLoggerWarn).toHaveBeenCalledWith(
      expect.stringContaining('machine-local layer takes over'),
      expect.objectContaining({ lockKey: 'condense:k' })
    );
  });

  test('writer hang → unavailable after the 3s op timeout (the race, not just rejections)', async () => {
    vi.useFakeTimers();
    try {
      mockTryAcquire.mockImplementation(() => new Promise(() => {}));
      const pending = acquireDashboardSharedLock('condense:k', HOLDER, 1000);
      await vi.advanceTimersByTimeAsync(3100);
      await expect(pending).resolves.toBe('unavailable');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('releaseDashboardSharedLock (best-effort)', () => {
  test('forwards lockKey and holderJson; a rejection is swallowed', async () => {
    const HOLDER = JSON.stringify({ machineId: 'm', pid: 1, acquiredAt: 't' });
    await releaseDashboardSharedLock('condense:k', HOLDER);
    expect(mockRelease).toHaveBeenCalledWith('condense:k', HOLDER);

    mockRelease.mockRejectedValueOnce(new Error('PG down'));
    await expect(releaseDashboardSharedLock('condense:k', HOLDER)).resolves.toBeUndefined();
  });

  test('writer hang → resolves after the 3s op timeout', async () => {
    vi.useFakeTimers();
    try {
      mockRelease.mockImplementation(() => new Promise(() => {}));
      const pending = releaseDashboardSharedLock('append:k', '{}');
      await vi.advanceTimersByTimeAsync(3100);
      await expect(pending).resolves.toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });
});

// ─── #5359 — liveness beacon: what the wrapper does with `beacon: true` ──────
//
// The 12/12 incident (roo-extensions#5359): a condense lock row whose holder
// was gone kept every writer out until the TTL steal. The row now carries a
// liveness beacon — a PG session-level advisory lock that dies with its
// session — and the wrapper (1) arms it for a row it takes, (2) says so in the
// row, (3) takes back a row whose beacon-holder is gone.

describe('#5359 acquireDashboardSharedLock — balise de vie (wrapper)', () => {
  const TTL = 1_140_000;
  const MINE = JSON.stringify({ machineId: 'myia-web2', workspace: 'roo-extensions', pid: 15972, acquiredAt: '2026-12-12T20:53:00.000Z' });
  const DEAD_ROW = {
    holder: { machineId: 'myia-po-2028', workspace: 'Maintenance', pid: 64588, acquiredAt: '2026-12-12T19:07:30.000Z', beacon: true },
    acquiredAt: '2026-12-12T19:07:30.000Z',
    ageMs: 728_424,
  };
  const deadRowJson = JSON.stringify(DEAD_ROW.holder);

  test('row libre → acquired ; la balise est armée PUIS déclarée (jamais l\'inverse)', async () => {
    mockTryAcquire.mockResolvedValue('acquired');
    mockArm.mockResolvedValue(true);
    mockDeclare.mockResolvedValue(true);
    const opts = { beacon: true as const };

    await expect(acquireDashboardSharedLock('condense:k', MINE, TTL, opts)).resolves.toBe('acquired');
    expect(mockReadLock).not.toHaveBeenCalled();
    expect(mockProbe).not.toHaveBeenCalled();
    // La row ne dit `beacon` qu'UNE FOIS la balise tenue : une row qui
    // l'annoncerait d'abord serait volée sous son détenteur si l'arm échouait.
    expect(mockArm.mock.invocationCallOrder[0]).toBeLessThan(mockDeclare.mock.invocationCallOrder[0]);
    expect(mockArm).toHaveBeenCalledWith('condense:k', MINE);
    expect(mockDeclare).toHaveBeenCalledWith('condense:k', MINE);
    expect(opts.holderLiveness).toBeUndefined();
  });

  test('balise impossible à armer → row acquise quand même, et elle ne dit JAMAIS `beacon` (le TTL reste son seul vol)', async () => {
    mockTryAcquire.mockResolvedValue('acquired');
    mockArm.mockResolvedValue(false);

    await expect(acquireDashboardSharedLock('condense:k', MINE, TTL, { beacon: true })).resolves.toBe('acquired');
    expect(mockDeclare).not.toHaveBeenCalled();
  });

  test("l'arm lève (writer sans la méthode) → acquis quand même, sans balise ni exception", async () => {
    mockTryAcquire.mockResolvedValue('acquired');
    mockArm.mockImplementation(() => { throw new TypeError('armRooSyncDashboardLockBeacon is not a function'); });

    await expect(acquireDashboardSharedLock('condense:k', MINE, TTL, { beacon: true })).resolves.toBe('acquired');
    expect(mockDeclare).not.toHaveBeenCalled();
  });

  test('row tenue par un détenteur SANS balise (siège ancien) → held, aucune sonde, aucun vol', async () => {
    mockTryAcquire.mockResolvedValue('held');
    mockReadLock.mockResolvedValue({ holder: { machineId: 'old-seat', pid: 1, acquiredAt: 'x' }, acquiredAt: 'x', ageMs: 900_000 });
    const opts = { beacon: true as const };

    await expect(acquireDashboardSharedLock('condense:k', MINE, TTL, opts)).resolves.toBe('held');
    expect(mockProbe).not.toHaveBeenCalled();
    expect(mockReclaim).not.toHaveBeenCalled();
    expect(opts.holderLiveness).toBeUndefined();
  });

  test('row tenue par un détenteur à balise VIVANTE → held, verdict alive, aucun vol', async () => {
    mockTryAcquire.mockResolvedValue('held');
    mockReadLock.mockResolvedValue(DEAD_ROW);
    mockProbe.mockResolvedValue('alive');
    const opts = { beacon: true as const };

    await expect(acquireDashboardSharedLock('condense:k', MINE, TTL, opts)).resolves.toBe('held');
    expect(mockProbe).toHaveBeenCalledWith('condense:k', deadRowJson);
    expect(mockReclaim).not.toHaveBeenCalled();
    expect(opts.holderLiveness).toBe('alive');
  });

  test('row tenue par un détenteur à balise MORTE (le cas du 12/12) → reprise : acquired, verdict gone, balise armée', async () => {
    mockTryAcquire.mockResolvedValue('held');
    mockReadLock.mockResolvedValue(DEAD_ROW);
    mockProbe.mockResolvedValue('gone');
    mockReclaim.mockResolvedValue(true);
    mockArm.mockResolvedValue(true);
    mockDeclare.mockResolvedValue(true);
    const opts = { beacon: true as const };

    await expect(acquireDashboardSharedLock('condense:k', MINE, TTL, opts)).resolves.toBe('acquired');
    // Le vol porte sur la TRÈS row qui a été sondée (compare-and-set).
    expect(mockReclaim).toHaveBeenCalledWith('condense:k', MINE, deadRowJson);
    expect(mockArm).toHaveBeenCalledWith('condense:k', MINE);
    expect(mockDeclare).toHaveBeenCalledWith('condense:k', MINE);
    expect(opts.holderLiveness).toBe('gone');
  });

  test('balise libre mais la row a changé sous le vol (compare-and-set perd) → held, sans verdict', async () => {
    mockTryAcquire.mockResolvedValue('held');
    mockReadLock.mockResolvedValue(DEAD_ROW);
    mockProbe.mockResolvedValue('gone');
    mockReclaim.mockResolvedValue(false);
    const opts = { beacon: true as const };

    await expect(acquireDashboardSharedLock('condense:k', MINE, TTL, opts)).resolves.toBe('held');
    expect(mockArm).not.toHaveBeenCalled();
    expect(opts.holderLiveness).toBeUndefined();
  });

  test('la row disparaît entre le held et la relecture → held, sans verdict, sans exception', async () => {
    mockTryAcquire.mockResolvedValue('held');
    mockReadLock.mockResolvedValue(null);
    const opts = { beacon: true as const };

    await expect(acquireDashboardSharedLock('condense:k', MINE, TTL, opts)).resolves.toBe('held');
    expect(mockProbe).not.toHaveBeenCalled();
    expect(opts.holderLiveness).toBeUndefined();
  });

  test('PG ne répond pas à la sonde → verdict unknown, la row reste tenue (le TTL est le seul vol)', async () => {
    vi.useFakeTimers();
    try {
      mockTryAcquire.mockResolvedValue('held');
      mockReadLock.mockResolvedValue(DEAD_ROW);
      mockProbe.mockImplementation(() => new Promise(() => {}));
      const opts = { beacon: true as const };
      const pending = acquireDashboardSharedLock('condense:k', MINE, TTL, opts);
      await vi.advanceTimersByTimeAsync(3100);
      await expect(pending).resolves.toBe('held');
      expect(mockReclaim).not.toHaveBeenCalled();
      expect(opts.holderLiveness).toBe('unknown');
    } finally {
      vi.useRealTimers();
    }
  });

  test('la relecture lève (writer sans la méthode) → held, sans verdict, sans exception', async () => {
    mockTryAcquire.mockResolvedValue('held');
    mockReadLock.mockImplementation(() => { throw new TypeError('readRooSyncDashboardLock is not a function'); });
    const opts = { beacon: true as const };

    await expect(acquireDashboardSharedLock('condense:k', MINE, TTL, opts)).resolves.toBe('held');
    expect(opts.holderLiveness).toBeUndefined();
  });

  test('sans `beacon` (append lock, reconcile) → aucun appel de balise, le contrat #3782 est intact', async () => {
    mockTryAcquire.mockResolvedValue('held');

    await expect(acquireDashboardSharedLock('append:k', MINE, TTL)).resolves.toBe('held');
    expect(mockReadLock).not.toHaveBeenCalled();
    expect(mockProbe).not.toHaveBeenCalled();
    expect(mockArm).not.toHaveBeenCalled();
  });
});

describe('#5359 releaseDashboardSharedLock — balise (wrapper)', () => {
  const HOLDER = JSON.stringify({ machineId: 'm', workspace: 'w', pid: 7, acquiredAt: 't' });

  test('beacon: true → la row est relâchée D\'ABORD, puis la balise', async () => {
    await releaseDashboardSharedLock('condense:k', HOLDER, { beacon: true });
    expect(mockReleaseBeacon).toHaveBeenCalledWith('condense:k', HOLDER);
    expect(mockRelease).toHaveBeenCalledWith('condense:k', HOLDER, { beaconTwin: true });
    // L'ordre inverse laisserait la row dire `beacon: true` sans balise
    // derrière : un écrivain pourrait reprendre une passe qui vient de finir.
    expect(mockRelease.mock.invocationCallOrder[0]).toBeLessThan(mockReleaseBeacon.mock.invocationCallOrder[0]);
  });

  test('une balise qui ne se relâche pas (rejet, attente) n\'empêche jamais la row de partir', async () => {
    vi.useFakeTimers();
    try {
      mockReleaseBeacon.mockImplementation(() => new Promise(() => {}));
      const pending = releaseDashboardSharedLock('condense:k', HOLDER, { beacon: true });
      await vi.advanceTimersByTimeAsync(3100);
      await expect(pending).resolves.toBeUndefined();
      expect(mockRelease).toHaveBeenCalledWith('condense:k', HOLDER, { beaconTwin: true });
    } finally {
      vi.useRealTimers();
    }
  });
});

// ─── Concrete writer — SQL shapes (atomic INSERT, TTL steal, ownership release)

describe('PgUnifiedStoreWriter lock SQL shape', () => {
  const writer = new PgUnifiedStoreWriter({ connectionString: 'postgres://t:t@localhost:5432/x' });
  const HOLDER = JSON.stringify({ machineId: 'myia-web1', pid: 42, acquiredAt: '2026-09-26T09:00:00.000Z' });

  // Warm the pool once — init() pings via client.query('SELECT 1'), which must
  // not consume a test's mockResolvedValueOnce (same pattern as the retirement
  // suite).
  beforeAll(async () => {
    await writer.init();
  });

  test('free row → INSERT ON CONFLICT DO NOTHING wins → acquired', async () => {
    mockQuery.mockResolvedValueOnce({ rowCount: 1 });
    await expect(writer.tryAcquireRooSyncDashboardLock('condense:k', HOLDER, 900000)).resolves.toBe('acquired');
    expect(mockQuery).toHaveBeenCalledTimes(1); // le steal ne court JAMAIS quand l'INSERT gagne
    const [sql, params] = mockQuery.mock.calls[0];
    expect(String(sql)).toContain('INSERT INTO roosync_dashboard_locks');
    expect(String(sql)).toContain('ON CONFLICT (lock_key) DO NOTHING');
    expect(params).toEqual(['condense:k', HOLDER]);
  });

  test('conflict + row older than TTL → the UPDATE steal wins → acquired (single PG clock)', async () => {
    mockQuery.mockResolvedValueOnce({ rowCount: 0 });  // INSERT conflict
    mockQuery.mockResolvedValueOnce({ rowCount: 1 });  // steal UPDATE matched
    await expect(writer.tryAcquireRooSyncDashboardLock('append:k', HOLDER, 30000)).resolves.toBe('acquired');
    expect(mockQuery).toHaveBeenCalledTimes(2);
    const [sql, params] = mockQuery.mock.calls[1];
    expect(String(sql)).toContain('UPDATE roosync_dashboard_locks');
    expect(String(sql)).toContain('acquired_at < NOW() - ($3::double precision * interval \'1 millisecond\')');
    expect(params).toEqual(['append:k', HOLDER, 30000]);
  });

  test('conflict + FRESH holder (steal matches nothing) → held', async () => {
    mockQuery.mockResolvedValueOnce({ rowCount: 0 });
    mockQuery.mockResolvedValueOnce({ rowCount: 0 });
    await expect(writer.tryAcquireRooSyncDashboardLock('condense:k', HOLDER, 900000)).resolves.toBe('held');
  });

  test('PG error PROPAGATES — the wrapper owns the degradation, not the writer', async () => {
    mockQuery.mockRejectedValueOnce(new Error('connection refused'));
    await expect(writer.tryAcquireRooSyncDashboardLock('condense:k', HOLDER, 1000)).rejects.toThrow('connection refused');
  });

  test('release: ownership-checked DELETE (holder equality, jamais key seule)', async () => {
    mockQuery.mockResolvedValueOnce({ rowCount: 1 });
    await writer.releaseRooSyncDashboardLock('condense:k', HOLDER);
    const [sql, params] = mockQuery.mock.calls[0];
    expect(String(sql)).toContain('DELETE FROM roosync_dashboard_locks');
    expect(String(sql)).toContain('WHERE lock_key = $1 AND holder = $2::jsonb');
    expect(params).toEqual(['condense:k', HOLDER]);
  });
});

// ─── #5359 — PgUnifiedStoreWriter beacon: dedicated sessions, SQL, release discipline
//
// A beacon is a SESSION-level advisory lock: it exists exactly as long as one
// checked-out session. These tests pin the three things that make it a
// trustworthy liveness signal — the session is dedicated (never the writer
// pool's), it is kept for the whole hold, and it is destroyed, never pooled,
// once it must stop carrying the lock.

describe('#5359 PgUnifiedStoreWriter — balise de vie (verrou advisory de session)', () => {
  const writer = new PgUnifiedStoreWriter({ connectionString: 'postgres://t:t@localhost:5432/x' });
  const CLASSID = 0x52534c42; // 'RSLB'
  const ACQUIRED_AT = '2026-12-12T20:53:00.000Z';
  const HOLDER = JSON.stringify({ machineId: 'myia-web2', pid: 15972, acquiredAt: ACQUIRED_AT });

  beforeAll(async () => {
    await writer.init();
  });

  afterAll(async () => {
    await writer.close().catch(() => {});
  });

  /** Une session PG simulée : un EventEmitter (elle doit écouter `error`), sa requête est le mock partagé, son `release` est espionné. */
  function session() {
    const release = vi.fn();
    const client = Object.assign(new EventEmitter(), { query: mockQuery, release });
    return { client, release };
  }

  test("arm : un pool DÉDIÉ, pg_try_advisory_lock sur la classe 'RSLB', session gardée", async () => {
    const s = session();
    mockConnect.mockResolvedValue(s.client);
    mockQuery.mockResolvedValueOnce({ rows: [{ ok: true }] });
    mockQuery.mockResolvedValueOnce({ rows: [] });

    await expect(writer.armRooSyncDashboardLockBeacon('condense:k', HOLDER)).resolves.toBe(true);

    const [sql, params] = mockQuery.mock.calls[0] as [string, unknown[]];
    expect(String(sql)).toBe(`SELECT pg_try_advisory_lock($1::int, hashtext($2 || '|' || $3)::int) AS ok`);
    expect(params).toEqual([CLASSID, 'condense:k', ACQUIRED_AT]);
    // Keepalives TCP courts : un hôte qui disparaît libère sa balise en ~30 s.
    expect(String(mockQuery.mock.calls[1][0])).toContain('tcp_keepalives_idle = 15');
    // La session reste checkée-out pour toute la durée du verrou.
    expect(s.release).not.toHaveBeenCalled();
    const poolOptions = mockPoolCtor.mock.calls.at(-1)?.[0] as { application_name?: string; max?: number };
    expect(poolOptions.application_name).toContain('roo-state-manager:lock-beacon:');
    expect(poolOptions.max).toBe(3);
  });

  // Après le test du pool dédié : le premier `arm` du describe construit le
  // pool balise, et ce test-là relit les options passées au constructeur.
  test("arm : la session écoute 'error' — un backend qui meurt ne doit pas abattre le process", async () => {
    const s = session();
    mockConnect.mockResolvedValue(s.client);
    mockQuery.mockResolvedValueOnce({ rows: [{ ok: true }] });
    mockQuery.mockResolvedValueOnce({ rows: [] });
    expect(await writer.armRooSyncDashboardLockBeacon('condense:dying', HOLDER)).toBe(true);

    // Mesuré sur un vrai store : le backend terminé remonte en 'error' sur le
    // client idle ; sans auditeur c'est une exception non interceptée.
    expect(() => s.client.emit('error', new Error('terminating connection due to administrator command'))).not.toThrow();
  });

  test("arm : un backend tué pendant la requête TRY est DÉJÀ écouté, et la perte de balise est un WARN", async () => {
    const s = session();
    mockConnect.mockResolvedValue(s.client);
    // Un backend tué dans la fenêtre entre `pool.connect()` et l'attachement
    // d'avant #5359 émet 'error' sans auditeur : EventEmitter jette, la balise
    // est abandonnée (sur un vrai store, l'exception non interceptée que la PR
    // corrige).
    mockQuery.mockImplementationOnce(async () => {
      s.client.emit('error', new Error('terminating connection due to administrator command'));
      return { rows: [{ ok: true }] };
    });
    mockQuery.mockResolvedValueOnce({ rows: [] }); // keepalives

    await expect(writer.armRooSyncDashboardLockBeacon('condense:early', HOLDER)).resolves.toBe(true);

    // Le détenteur est prévenu au niveau WARN : sa balise est morte, les
    // autres écrivains vont le lire « gone » alors qu'il vit peut-être encore.
    expect(mockLoggerWarn).toHaveBeenCalledWith(
      expect.stringContaining('reads as gone'),
      expect.objectContaining({ lockKey: 'condense:early' })
    );
  });

  test("arm : le verrou advisory est à un autre → false, et la session est DÉTRUITE (jamais rendue au pool)", async () => {
    const s = session();
    mockConnect.mockResolvedValue(s.client);
    mockQuery.mockResolvedValueOnce({ rows: [{ ok: false }] });

    await expect(writer.armRooSyncDashboardLockBeacon('condense:other', HOLDER)).resolves.toBe(false);
    expect(mockQuery).toHaveBeenCalledTimes(1);
    expect(s.release).toHaveBeenCalledWith(true);
  });

  test('arm : PG ne répond pas → false, session détruite, aucune exception', async () => {
    const s = session();
    mockConnect.mockResolvedValue(s.client);
    mockQuery.mockRejectedValueOnce(new Error('connection refused'));

    await expect(writer.armRooSyncDashboardLockBeacon('condense:down', HOLDER)).resolves.toBe(false);
    expect(s.release).toHaveBeenCalledWith(true);
  });

  test('arm : deux appels pour la même acquisition = UNE seule session', async () => {
    const s = session();
    mockConnect.mockResolvedValue(s.client);
    mockQuery.mockResolvedValueOnce({ rows: [{ ok: true }] });
    mockQuery.mockResolvedValueOnce({ rows: [] });

    expect(await writer.armRooSyncDashboardLockBeacon('condense:twice', HOLDER)).toBe(true);
    expect(await writer.armRooSyncDashboardLockBeacon('condense:twice', HOLDER)).toBe(true);
    expect(mockConnect).toHaveBeenCalledTimes(1);
  });

  test('release : pg_advisory_unlock puis session détruite ; sans balise → aucun appel PG', async () => {
    await writer.releaseRooSyncDashboardLockBeacon('condense:never-armed', HOLDER);
    expect(mockConnect).not.toHaveBeenCalled();

    const s = session();
    mockConnect.mockResolvedValue(s.client);
    mockQuery.mockResolvedValueOnce({ rows: [{ ok: true }] });
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await writer.armRooSyncDashboardLockBeacon('condense:rel', HOLDER);
    mockQuery.mockResolvedValueOnce({ rows: [{ unlocked: true }] });

    await writer.releaseRooSyncDashboardLockBeacon('condense:rel', HOLDER);
    const [sql] = mockQuery.mock.calls.at(-1) as [string];
    expect(String(sql)).toContain('pg_advisory_unlock($1::int');
    expect(s.release).toHaveBeenCalledWith(true);
  });

  test("probe : balise LIBRE (détenteur mort) → 'gone' ; le verrou est rendu AVANT de rendre la session au pool", async () => {
    const s = session();
    mockConnect.mockResolvedValue(s.client);
    mockQuery.mockResolvedValueOnce({ rows: [{ ok: true }] });
    mockQuery.mockResolvedValueOnce({ rows: [{ unlocked: true }] });

    await expect(writer.probeRooSyncDashboardLockHolder('condense:k', HOLDER)).resolves.toBe('gone');
    expect(String(mockQuery.mock.calls[0][0])).toContain('pg_try_advisory_lock');
    expect(String(mockQuery.mock.calls[1][0])).toContain('pg_advisory_unlock');
    // Rendue SAINTE au pool (ni `true` ni une erreur), et seulement après l'unlock.
    expect(s.release).toHaveBeenCalledWith(undefined);
    expect(s.release.mock.invocationCallOrder[0]).toBeGreaterThan(mockQuery.mock.invocationCallOrder[1]);
  });

  test("probe : balise TENUE (détenteur vivant) → 'alive', aucun unlock, session rendue au pool", async () => {
    const s = session();
    mockConnect.mockResolvedValue(s.client);
    mockQuery.mockResolvedValueOnce({ rows: [{ ok: false }] });

    await expect(writer.probeRooSyncDashboardLockHolder('condense:k', HOLDER)).resolves.toBe('alive');
    expect(mockQuery).toHaveBeenCalledTimes(1);
    expect(s.release).toHaveBeenCalledWith();
  });

  test("probe : l'unlock échoue → 'gone' quand même, mais la session est DÉTRUITE", async () => {
    const s = session();
    mockConnect.mockResolvedValue(s.client);
    mockQuery.mockResolvedValueOnce({ rows: [{ ok: true }] });
    mockQuery.mockRejectedValueOnce(new Error('socket closed'));

    await expect(writer.probeRooSyncDashboardLockHolder('condense:k', HOLDER)).resolves.toBe('gone');
    expect(s.release).toHaveBeenCalledWith(true);
  });

  test("probe : PG ne répond pas → 'unknown', session détruite", async () => {
    const s = session();
    mockConnect.mockResolvedValue(s.client);
    mockQuery.mockRejectedValueOnce(new Error('connection refused'));

    await expect(writer.probeRooSyncDashboardLockHolder('condense:k', HOLDER)).resolves.toBe('unknown');
    expect(s.release).toHaveBeenCalledWith(true);
  });

  test('declare : `beacon` posé sur la row TOUJOURS détenue (compare-and-set sur le holder)', async () => {
    mockQuery.mockResolvedValueOnce({ rowCount: 1 });
    await expect(writer.declareRooSyncDashboardLockBeacon('condense:k', HOLDER)).resolves.toBe(true);
    const [sql, params] = mockQuery.mock.calls[0] as [string, unknown[]];
    expect(String(sql)).toContain(`SET holder = holder || '{"beacon":true}'::jsonb`);
    expect(String(sql)).toContain('WHERE lock_key = $1 AND holder = $2::jsonb');
    expect(params).toEqual(['condense:k', HOLDER]);

    mockQuery.mockResolvedValueOnce({ rowCount: 0 });
    await expect(writer.declareRooSyncDashboardLockBeacon('condense:k', HOLDER)).resolves.toBe(false);
  });

  test('reclaim : la row reprise est EXACTEMENT celle qui a été sondée', async () => {
    const dead = JSON.stringify({ machineId: 'po-2028', pid: 64588, acquiredAt: 'a', beacon: true });
    mockQuery.mockResolvedValueOnce({ rowCount: 1 });
    await expect(writer.reclaimRooSyncDashboardLock('condense:k', HOLDER, dead)).resolves.toBe(true);
    const [sql, params] = mockQuery.mock.calls[0] as [string, unknown[]];
    expect(String(sql)).toContain('SET holder = $2::jsonb, acquired_at = NOW()');
    expect(String(sql)).toContain('WHERE lock_key = $1');
    expect(String(sql)).toContain('AND holder = $3::jsonb');
    expect(params).toEqual(['condense:k', HOLDER, dead]);

    mockQuery.mockResolvedValueOnce({ rowCount: 0 });
    await expect(writer.reclaimRooSyncDashboardLock('condense:k', HOLDER, dead)).resolves.toBe(false);
  });

  test("release avec beaconTwin : la row part dans l'une ou l'autre forme du holder", async () => {
    mockQuery.mockResolvedValueOnce({ rowCount: 1 });
    await writer.releaseRooSyncDashboardLock('condense:k', HOLDER, { beaconTwin: true });
    const [sql, params] = mockQuery.mock.calls[0] as [string, unknown[]];
    expect(String(sql)).toContain('(holder = $2::jsonb OR holder = ($2::jsonb || \'{"beacon":true}\'::jsonb))');
    expect(params).toEqual(['condense:k', HOLDER]);
  });

  test("readRooSyncDashboardLock : l'âge vient de l'horloge PG (age_ms), pas de celle du lecteur", async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [{ holder: { pid: 1 }, acquired_at: new Date('2026-12-12T19:07:30.000Z'), age_ms: '728424.5' }],
    });
    await expect(writer.readRooSyncDashboardLock('condense:k')).resolves.toEqual({
      holder: { pid: 1 },
      acquiredAt: '2026-12-12T19:07:30.000Z',
      ageMs: 728424.5,
    });
    expect(String(mockQuery.mock.calls[0][0])).toContain('(NOW() - acquired_at)');
  });
});

// ─── Null writer — no PG half configured ────────────────────────────────────

describe('NullUnifiedStoreWriter — hôte sans PG', () => {
  const nullWriter = new NullUnifiedStoreWriter();

  test('acquire → unavailable (machine-local layer takes over)', async () => {
    await expect(nullWriter.tryAcquireRooSyncDashboardLock('condense:k', '{}', 1000)).resolves.toBe('unavailable');
  });

  test('release → no-op, ne jette jamais', async () => {
    await expect(nullWriter.releaseRooSyncDashboardLock('condense:k', '{}')).resolves.toBeUndefined();
  });

  test('#5359 balise → rien à armer, rien à déclarer, aucun verdict, rien à reprendre, et ne jette jamais', async () => {
    await expect(nullWriter.armRooSyncDashboardLockBeacon('condense:k', '{}')).resolves.toBe(false);
    await expect(nullWriter.declareRooSyncDashboardLockBeacon('condense:k', '{}')).resolves.toBe(false);
    await expect(nullWriter.releaseRooSyncDashboardLockBeacon('condense:k', '{}')).resolves.toBeUndefined();
    await expect(nullWriter.probeRooSyncDashboardLockHolder('condense:k', '{}')).resolves.toBe('unknown');
    await expect(nullWriter.reclaimRooSyncDashboardLock('condense:k', '{}', '{}')).resolves.toBe(false);
  });
});
