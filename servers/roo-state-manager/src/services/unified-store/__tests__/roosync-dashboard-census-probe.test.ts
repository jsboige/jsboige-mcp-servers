/**
 * #5960 (roo-extensions) — la mémoire de la sonde d'index, et la trace d'un
 * census qui perd sa fenêtre.
 *
 * Pourquoi : la fenêtre d'un census est de 3,0 s, pour trois étapes à la suite
 * sur un pool d'UNE connexion — la connexion, la sonde « les deux index de la
 * migration 014 sont-ils VALIDES ? », puis l'énoncé. Jusqu'au 31/12 une sonde
 * qui échouait (connexion morte, délai dépassé) comptait pour un NON pendant
 * dix minutes : l'hôte lisait tous les corps de la clé sur le prédicat d'avant,
 * appel après appel. Et les trois étapes écrivaient le même `timeout` : les
 * trois fenêtres perdues du 29/12 (14:33Z, 14:34Z, 15:17Z) ne peuvent pas être
 * attribuées à une étape.
 *
 * Ce que ces tests verrouillent (décision d'ai-01 du 31/12, option (b)) :
 *   - un échec de la sonde n'est pas un NON : redemandé à l'appel suivant après
 *     30 s ; le deuxième appel prend l'index quand la sonde répond OUI ;
 *   - un NON réellement lu garde ses dix minutes ; un OUI vaut pour la vie du
 *     lecteur ;
 *   - un census qui dépasse son délai dit quelle étape a expiré (connexion,
 *     sonde, énoncé) et quel prédicat a servi — dans la réponse et au journal ;
 *   - toute autre issue garde exactement la forme qu'elle avait.
 *
 * L'horloge est fausse : les délais (30 s, 10 min, la fenêtre de 3 s) sont
 * avancés, jamais attendus.
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import pg from 'pg';
import type { ArchivePgGap } from '../types.js';

// ─── pg mock ──────────────────────────────────────────────────────────

const mockQuery = vi.fn();
const mockConnect = vi.fn();
const mockPool = { on: vi.fn(), connect: mockConnect, query: mockQuery, end: vi.fn() };

vi.mock('pg', () => ({
  default: {
    Pool: vi.fn(() => mockPool),
  },
}));

const { mockLoggerWarn } = vi.hoisted(() => ({
  mockLoggerWarn: vi.fn(),
}));

vi.mock('@vibesync/core/utils/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: mockLoggerWarn, error: vi.fn() }),
}));

import {
  fetchTaggedDashboardCounts,
  fetchTaggedDashboardMessages,
  resetArchiveReaderForTests,
} from '../roosync-dashboard-store.js';

type Reply = { rows: unknown[] } | Error | 'hang';

/** A promise is a question the test settles itself, when it wants to. */
type ProbeReply = 'yes' | 'no' | Reply | Promise<{ rows: unknown[] }>;

/**
 * Le store tel que le lecteur le rencontre, étape par étape. Les réponses se
 * distribuent sur le TEXTE de la question, jamais sur un rang : que la sonde
 * soit posée ou non fait partie de ce qui est sous test.
 */
const store = {
  /** La première connexion d'un lecteur (`pool.connect()` de `init()`). */
  connect: 'ok' as 'ok' | Reply,
  /** La question d'auto-init (`SELECT 1`). */
  selfInit: 'ok' as 'ok' | Reply,
  /** Une entrée par question de sonde, dans l'ordre ; la dernière répond à toutes les suivantes. */
  probes: ['yes'] as ProbeReply[],
  /** Chaque énoncé de census. */
  statement: { rows: [] } as Reply,
};

function reply(answer: 'ok' | Reply | Promise<{ rows: unknown[] }>): Promise<{ rows: unknown[] }> {
  if (answer === 'ok' || answer === 'hang') {
    return answer === 'hang' ? new Promise(() => { /* never resolves */ }) : Promise.resolve({ rows: [] });
  }
  return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
}

/** Arms a fresh dedicated archive reader on the fake store (mockReset empties the mocks before each test). */
function install(): void {
  resetArchiveReaderForTests();
  (pg.Pool as unknown as ReturnType<typeof vi.fn>).mockImplementation(() => mockPool);
  mockConnect.mockImplementation(() => reply(store.connect).then(() => ({ query: mockQuery, release: vi.fn() })));
  mockQuery.mockImplementation((text: unknown) => {
    const sql = String(text);
    if (sql.includes('to_regclass')) {
      const next = store.probes.length > 1 ? store.probes.shift()! : store.probes[0] ?? 'yes';
      return reply(next === 'yes' ? { rows: [{ indexed: true }] } : next === 'no' ? { rows: [{ indexed: false }] } : next);
    }
    if (sql === 'SELECT 1') return reply(store.selfInit);
    if (sql.includes('FROM roosync_dashboard_messages')) return reply(store.statement);
    throw new Error(`question inattendue : ${sql.slice(0, 80)}`);
  });
}

const probeCalls = (): unknown[][] => mockQuery.mock.calls.filter(c => String(c[0]).includes('to_regclass'));
const censusCalls = (): unknown[][] => mockQuery.mock.calls.filter(c => String(c[0]).includes('FROM roosync_dashboard_messages'));
/** Per census statement sent: was it written on the indexes of migration 014 (the GIN leg)? */
const onIndex = (): boolean[] => censusCalls().map(c => String(c[0]).includes('roosync_dashboard_tags_lower(tags) && $1::text[]'));

/** What a census says of its window, and — when it lost it — of where its read stopped. */
type Trace = {
  gap: ArchivePgGap | null;
  step?: 'connection' | 'probe' | 'statement';
  predicate?: 'index' | 'before' | null;
};

const CENSUS = [
  ['le census complet', (): Promise<Trace> => fetchTaggedDashboardMessages(['degraded'], null, 'global')],
  ['le census agrégé', (): Promise<Trace> => fetchTaggedDashboardCounts(['degraded'], null, 'global')],
] as Array<[string, () => Promise<Trace>]>;

const T0 = Date.UTC(2026, 11, 31, 3, 0, 0);
/** The short delay of a failed probe (#5960). */
const SHORT = 30_000;
/** The delay of a negative answer, unchanged. */
const LONG = 10 * 60 * 1000;
/** The census window. */
const WINDOW = 3000;

/** Puts the fake clock at `ms` after T0. */
const at = (ms: number): number => vi.setSystemTime(T0 + ms);

const CONNECTION_TIMEOUT = 'Connection terminated due to connection timeout';
const DEAD_CONNECTION = new Error('Connection terminated unexpectedly');
const statementTimeout = (): Error =>
  Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });

/**
 * Runs one census. A read that hangs is abandoned by its caller when the
 * window closes: the test says so (`hangs`), and only then is the clock
 * advanced — by the window, never more. The time a test talks about is the
 * time it set.
 */
async function run(census: () => Promise<Trace>, hangs = false): Promise<Trace> {
  const pending = census();
  if (hangs) await vi.advanceTimersByTimeAsync(WINDOW);
  return pending;
}

beforeEach(() => {
  vi.useFakeTimers();
  at(0);
  process.env.UNIFIED_STORE_PG_URL = 'postgres://t:t@localhost:5432/x';
  store.connect = 'ok';
  store.selfInit = 'ok';
  store.probes = ['yes'];
  store.statement = { rows: [] };
  install();
});

afterEach(() => {
  delete process.env.UNIFIED_STORE_PG_URL;
  resetArchiveReaderForTests();
  vi.useRealTimers();
});

describe('#5960 — un échec de la sonde n’est pas un NON', () => {
  describe.each(CENSUS)('%s', (_name, census) => {
    test.each([
      ['la sonde jette une erreur', DEAD_CONNECTION],
      ['la sonde dépasse son délai (57014)', statementTimeout()],
      ['la sonde ne répond pas — la fenêtre du census se ferme', 'hang'],
    ] as Array<[string, ProbeReply]>)(
      '%s → redemandée après le délai court ; le deuxième appel prend l’index',
      async (_failure, failed) => {
        store.probes = [failed, 'yes'];

        // the call that met the failure: served on the predicate of before, or
        // not served at all when the question never came back
        const first = await run(census, failed === 'hang');
        if (failed === 'hang') {
          expect(first).toMatchObject({ gap: 'timeout', step: 'probe', predicate: null } satisfies Trace);
          expect(censusCalls()).toHaveLength(0);
        } else {
          expect(first).toMatchObject({ gap: null });
          expect(first).not.toHaveProperty('step');
          expect(onIndex()).toEqual([false]);
        }
        expect(probeCalls()).toHaveLength(1);

        // before the short delay: not asked again, the predicate of before
        at(SHORT - 1);
        expect(await run(census)).toMatchObject({ gap: null });
        expect(probeCalls()).toHaveLength(1);
        expect(onIndex()).toEqual(failed === 'hang' ? [false] : [false, false]);

        // at the short delay: asked again, and the positive answer takes the index
        at(SHORT);
        expect(await run(census)).toMatchObject({ gap: null });
        expect(probeCalls()).toHaveLength(2);
        expect(onIndex()).toEqual(failed === 'hang' ? [false, true] : [false, false, true]);
      },
    );

    test('un NON réellement lu garde ses dix minutes — pas de nouvelle question avant', async () => {
      store.probes = ['no'];
      for (const ms of [0, SHORT, 5 * 60 * 1000, LONG - 1]) {
        at(ms);
        expect(await run(census)).toMatchObject({ gap: null });
      }
      expect(probeCalls()).toHaveLength(1);
      expect(onIndex()).toEqual([false, false, false, false]);

      // past the ten minutes the question is asked again
      store.probes = ['yes'];
      at(LONG);
      await run(census);
      expect(probeCalls()).toHaveLength(2);
      expect(onIndex()).toEqual([false, false, false, false, true]);
    });

    test('un OUI vaut pour la vie du lecteur — plus jamais demandé', async () => {
      store.probes = ['yes', 'no'];
      for (const ms of [0, SHORT, LONG, 6 * 60 * 60 * 1000]) {
        at(ms);
        expect(await run(census)).toMatchObject({ gap: null });
      }
      expect(probeCalls()).toHaveLength(1);
      expect(onIndex()).toEqual([true, true, true, true]);
    });

    test('la sonde en échec, puis muette : la seconde question est elle aussi abandonnée, la troisième passe', async () => {
      // what the morning of the 29/12 is SUSPECTED of: the first question meets
      // a dead connection, the second a store still cold
      store.probes = [DEAD_CONNECTION, 'hang', 'yes'];
      expect(await run(census)).toMatchObject({ gap: null });
      at(SHORT);
      expect(await run(census, true)).toMatchObject({ gap: 'timeout', step: 'probe', predicate: null } satisfies Trace);
      expect(probeCalls()).toHaveLength(2);
      at(2 * SHORT);
      expect(await run(census)).toMatchObject({ gap: null });
      expect(probeCalls()).toHaveLength(3);
      // call 2 sent no statement: its question never came back
      expect(onIndex()).toEqual([false, true]);
    });

    test.each([
      ['échoue', DEAD_CONNECTION],
      ['répond NON', { rows: [{ indexed: false }] }],
    ] as Array<[string, Error | { rows: unknown[] }]>)(
      'une sonde abandonnée qui %s après le OUI de la suivante ne l’efface pas',
      async (_how, last) => {
        let settle!: () => void;
        const abandoned = new Promise<{ rows: unknown[] }>((resolve, reject) => {
          settle = () => (last instanceof Error ? reject(last) : resolve(last));
        });
        store.probes = [abandoned, 'yes'];
        expect(await run(census, true)).toMatchObject({ gap: 'timeout', step: 'probe', predicate: null } satisfies Trace);
        at(SHORT);
        expect(await run(census)).toMatchObject({ gap: null });
        expect(onIndex()).toEqual([true]);

        settle();
        await vi.advanceTimersByTimeAsync(0);

        at(SHORT + 1);
        expect(await run(census)).toMatchObject({ gap: null });
        expect(probeCalls()).toHaveLength(2);
        expect(onIndex().slice(-1)).toEqual([true]);
      },
    );
  });

  test('deux lectures qui arrivent pendant une même sonde ne la posent qu’une fois', async () => {
    const [full, counts] = await Promise.all([
      fetchTaggedDashboardMessages(['degraded'], null, 'global'),
      fetchTaggedDashboardCounts(['degraded'], null, 'global'),
    ]);
    expect(full.gap).toBeNull();
    expect(counts.gap).toBeNull();
    expect(probeCalls()).toHaveLength(1);
    expect(onIndex()).toEqual([true, true]);
  });
});

describe('#5960 — un census qui perd sa fenêtre dit l’étape et le prédicat', () => {
  describe.each(CENSUS)('%s', (_name, census) => {
    test.each([
      ['le pool ne rend jamais de connexion', () => { store.connect = 'hang'; }],
      ['le `SELECT 1` de l’auto-init ne répond pas', () => { store.selfInit = 'hang'; }],
      ['la connexion dépasse son délai', () => { store.connect = new Error(CONNECTION_TIMEOUT); }],
      ['l’auto-init voit mourir la connexion', () => { store.selfInit = new Error(CONNECTION_TIMEOUT); }],
    ] as Array<[string, () => void]>)(
      'connexion — %s → l’étape `connection`, aucun prédicat',
      async (_case, arm) => {
        arm();
        const hangs = store.connect === 'hang' || store.selfInit === 'hang';
        expect(await run(census, hangs)).toMatchObject({ gap: 'timeout', step: 'connection', predicate: null } satisfies Trace);
        expect(probeCalls()).toHaveLength(0);
        expect(censusCalls()).toHaveLength(0);
      },
    );

    test('sonde — la question ne revient pas avant la fin de la fenêtre → l’étape `probe`, l’énoncé n’est pas envoyé', async () => {
      store.probes = ['hang'];
      expect(await run(census, true)).toMatchObject({ gap: 'timeout', step: 'probe', predicate: null } satisfies Trace);
      expect(probeCalls()).toHaveLength(1);
      expect(censusCalls()).toHaveLength(0);
      expect(mockLoggerWarn).toHaveBeenCalledWith(
        '[archive-pg] tagged census timed out — not served',
        { key: 'global', tags: ['degraded'], step: 'probe', predicate: null },
      );
    });

    test.each([
      ['OUI', 'index'],
      ['NON', 'before'],
    ] as const)('énoncé muet, sonde %s → l’étape `statement`, le prédicat `%s`', async (answer, predicate) => {
      store.probes = [answer === 'OUI' ? 'yes' : 'no'];
      store.statement = 'hang';
      expect(await run(census, true)).toMatchObject({ gap: 'timeout', step: 'statement', predicate } satisfies Trace);
      expect(onIndex()).toEqual([answer === 'OUI']);
      expect(mockLoggerWarn).toHaveBeenCalledWith(
        '[archive-pg] tagged census timed out — not served',
        { key: 'global', tags: ['degraded'], step: 'statement', predicate },
      );
    });

    test.each([
      ['OUI', 'index'],
      ['NON', 'before'],
    ] as const)('énoncé tué par PG (57014), sonde %s → l’étape `statement`, le prédicat `%s`', async (answer, predicate) => {
      store.probes = [answer === 'OUI' ? 'yes' : 'no'];
      store.statement = statementTimeout();
      expect(await run(census)).toMatchObject({ gap: 'timeout', step: 'statement', predicate } satisfies Trace);
      expect(mockLoggerWarn).toHaveBeenCalledWith(
        '[archive-pg] tagged census timed out (connection or statement) — not served',
        expect.objectContaining({ key: 'global', tags: ['degraded'], step: 'statement', predicate }),
      );
    });

    test.each([
      ['OUI', 'index'],
      ['NON', 'before'],
    ] as const)('la connexion meurt sous l’énoncé, sonde %s → l’étape `connection`, le prédicat `%s` connu', async (answer, predicate) => {
      store.probes = [answer === 'OUI' ? 'yes' : 'no'];
      store.statement = new Error(CONNECTION_TIMEOUT);
      expect(await run(census)).toMatchObject({ gap: 'timeout', step: 'connection', predicate } satisfies Trace);
    });

    test('une sonde en échec, puis un énoncé muet → l’étape `statement` sur le prédicat d’avant', async () => {
      store.probes = [DEAD_CONNECTION];
      store.statement = 'hang';
      expect(await run(census, true)).toMatchObject({ gap: 'timeout', step: 'statement', predicate: 'before' } satisfies Trace);
    });

    test('une autre erreur garde la forme qu’elle avait — `error`, sans étape ni prédicat', async () => {
      store.statement = new Error('boom');
      const result = await run(census);
      expect(result.gap).toBe('error');
      expect(result).not.toHaveProperty('step');
      expect(result).not.toHaveProperty('predicate');
      expect(mockLoggerWarn).toHaveBeenCalledTimes(1);
    });

    test('servi → ni étape ni prédicat dans la réponse, rien au journal', async () => {
      const result = await run(census);
      expect(result.gap).toBeNull();
      expect(result).not.toHaveProperty('step');
      expect(result).not.toHaveProperty('predicate');
      expect(mockLoggerWarn).not.toHaveBeenCalled();
    });
  });
});
