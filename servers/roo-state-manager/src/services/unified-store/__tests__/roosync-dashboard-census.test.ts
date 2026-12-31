/**
 * #5002 — le census du journal : les lignes archivées qui portent un tag,
 * de n'importe quel âge.
 *
 * Pourquoi l'action existe : l'organe des escalades est sans état. Il lit
 * l'intercom vivant et les archives de condensation créées dans les 48
 * dernières heures ; un `[DEGRADED]` dont la dernière copie vit dans une
 * archive plus vieille sortait de la lecture — plus compté, plus sonné, sans
 * un mot (roo-extensions #5002). Le journal est l'enregistrement permanent
 * derrière cette fenêtre glissante.
 *
 * Mesuré le 29/11 sur le journal réel : 136 307 lignes (308 Mo), 700 lignes
 * marquées, 193–373 ms pour une requête. Une requête là où la passe
 * d'archives paie ~1 100 lectures pour 48 h.
 *
 * Ce que ces tests verrouillent :
 *   - la porte est la CAPACITÉ (PG_URL) : sans elle, `gap: 'no-url'` et le
 *     reader n'est jamais consulté ;
 *   - les tags sont pliés en minuscules (la déclaration du 25/11 est stockée
 *     `['DEGRADED','WARN']`) ;
 *   - une ligne qui n'a QUE le jeton de tête (`[REPAIRED] …` sans tag) est
 *     rendue aussi : mesuré 29/11, 97 réparations sur 215 lues par l'organe
 *     n'ont pas de tag, et un census par tags seuls sonnait des déclarations
 *     que leur réparation avait fermées. Le motif est ANCRÉ : un jeton cité
 *     en prose ne remonte pas ;
 *   - `since` et `key` deviennent des prédicats simples, pas des
 *     `OR $n IS NULL` qui casseraient le plan ;
 *   - un PG muet ou en erreur rend `gap` et AUCUNE liste : un census n'est
 *     jamais servi partiel (le lecteur qui le reçoit lirait « aucune
 *     déclaration » dans une liste tronquée).
 *   - #5382 : quand PG répond que les deux index de la migration 014 sont
 *     VALIDES, chaque jambe s'écrit sur l'expression de son index (mêmes
 *     lignes, lus sur un vrai PG par le e2e) ; sinon le prédicat d'avant, mot
 *     pour mot — évalué ligne à ligne, le prédicat indexé coûte trois fois
 *     l'ancien. Et jamais un paramètre que la requête ne lit pas : PG ne
 *     saurait pas le typer.
 *   - #5960 : la mémoire de la sonde (un échec n'est pas un NON) et la trace
 *     d'une fenêtre perdue (étape, prédicat) ont leur fichier :
 *     `roosync-dashboard-census-probe.test.ts`.
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

// ─── pg mock (forme des requêtes capturée) ──────────────────────────

const mockQuery = vi.fn().mockResolvedValue({ rows: [] });
const mockConnect = vi.fn().mockResolvedValue({ query: mockQuery, release: vi.fn() });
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
  aggregateCensusRows,
  fetchTaggedDashboardCounts,
  fetchTaggedDashboardMessages,
  resetArchiveReaderForTests,
} from '../roosync-dashboard-store.js';
import {
  LEADING_TOKEN_CAPTURE,
  leadingTokenPattern,
} from '../PgUnifiedStoreReader.js';

/** What the reader's probe (#5382) is answered: migration 014 applied or not. */
type ProbeAnswer = boolean | 'probe-error' | 'probe-empty';

/**
 * The ARE pattern evaluated with JS semantics. The one construct that differs
 * is the bracket `[^]]` (ARE: any char but `]`; JS: any char, then `]`) — at
 * every occurrence: the capture pattern of #5382 carries two.
 */
function asJs(pattern: string): RegExp {
  return new RegExp(pattern.split('[^]]').join('[^\\]]'), 'i');
}

/** The census queries among the mock's calls (never the self-init nor the probe). */
function censusCalls(): unknown[][] {
  return mockQuery.mock.calls.filter(
    c => String(c[0]).includes('FROM roosync_dashboard_messages') && String(c[0]).includes('ORDER BY created_at ASC, id ASC'),
  );
}

/** The first census query among the mock's calls. */
function censusCall(): unknown[] {
  const call = censusCalls()[0];
  expect(call).toBeDefined();
  return call!;
}

function probeCalls(): unknown[][] {
  return mockQuery.mock.calls.filter(c => String(c[0]).includes('to_regclass'));
}

describe('fetchTaggedDashboardMessages (#5002 — census du journal)', () => {
  function withPgUrl(fn: () => void | Promise<void>): () => Promise<void> {
    return async () => {
      process.env.UNIFIED_STORE_PG_URL = 'postgres://t:t@localhost:5432/x';
      try {
        await fn();
      } finally {
        delete process.env.UNIFIED_STORE_PG_URL;
      }
    };
  }

  /**
   * Arme le lecteur d'archive DÉDIÉ (vraie classe, pool `pg` mocké) : le
   * self-init (`SELECT 1`), la réponse de la sonde #5382, puis les réponses
   * du test.
   */
  function primeReader(
    indexed: ProbeAnswer,
    ...responses: Array<{ rows: unknown[] } | 'hang' | Error>
  ): void {
    resetArchiveReaderForTests();
    mockQuery.mockReset();
    // mockConnect closes over mockQuery — re-establish after the resets so the
    // reader's connectivity probe (`pool.connect()`) still resolves a client.
    mockConnect.mockReset().mockResolvedValue({ query: mockQuery, release: vi.fn() });
    mockQuery.mockResolvedValueOnce({ rows: [{ '1': 1 }] });
    if (indexed === 'probe-error') {
      mockQuery.mockRejectedValueOnce(new Error('catalogue illisible'));
    } else {
      mockQuery.mockResolvedValueOnce({ rows: indexed === 'probe-empty' ? [] : [{ indexed }] });
    }
    for (const response of responses) {
      if (response === 'hang') {
        mockQuery.mockImplementationOnce(() => new Promise(() => { /* never resolves */ }));
      } else if (response instanceof Error) {
        mockQuery.mockRejectedValueOnce(response);
      } else {
        mockQuery.mockResolvedValueOnce(response);
      }
    }
  }

  beforeEach(() => {
    mockLoggerWarn.mockClear();
    // vitest.config.ts : mockReset — les implementations de module-scope sont
    // effacees avant chaque test ; le client du pool est retabli ici.
    mockConnect.mockReset().mockResolvedValue({ query: mockQuery, release: vi.fn() });
  });

  afterEach(() => {
    resetArchiveReaderForTests();
    mockQuery.mockReset().mockResolvedValue({ rows: [] });
  });

  test('sans PG_URL → gap `no-url`, reader jamais consulté', async () => {
    delete process.env.UNIFIED_STORE_PG_URL;
    resetArchiveReaderForTests();
    mockQuery.mockClear();
    expect(await fetchTaggedDashboardMessages(['degraded'], null, null))
      .toEqual({ messages: null, gap: 'no-url' });
    expect(mockQuery).not.toHaveBeenCalled();
  });

  test('hit → les lignes marquées, en IntercomMessage, du plus ancien au plus récent', withPgUrl(async () => {
    primeReader(true, { rows: [{
      id: 7,
      dashboard_key: 'machine-myia-ai-01',
      message_id: 'po2027-degraded-organ-ring-20261125T0808Z',
      author_machine: 'myia-po-2027',
      author_workspace: 'roo-extensions',
      content: '[DEGRADED] mcp muet',
      tags: ['DEGRADED', 'WARN'],
      created_at: new Date('2026-11-25T08:08:50.465Z'),
      archived_at: new Date('2026-11-26T01:27:04.226Z'),
    }] });
    const result = await fetchTaggedDashboardMessages(['degraded'], null, null);
    expect(result.gap).toBeNull();
    expect(result.messages).toHaveLength(1);
    expect(result.messages![0]).toMatchObject({
      id: 'po2027-degraded-organ-ring-20261125T0808Z',
      content: '[DEGRADED] mcp muet',
      timestamp: '2026-11-25T08:08:50.465Z',
      tags: ['DEGRADED', 'WARN'],
      author: { machineId: 'myia-po-2027', workspace: 'roo-extensions' },
    });
  }));

  test('les tags sont pliés en minuscules, et le jeton de tête du corps compte aussi', withPgUrl(async () => {
    primeReader(true, { rows: [] });
    await fetchTaggedDashboardMessages(['DEGRADED', 'Repaired'], null, null);
    const call = censusCall();
    const sql = String(call[0]);
    // un OR entre les deux jambes, jamais un ET : la réparation sans tag remonte
    expect(sql).toMatch(/roosync_dashboard_tags_lower\(tags\) && \$1::text\[\]\s+OR lower\(/);
    // le corps est lu replié, insensible à la casse, sur les MÊMES tags demandés
    expect(sql).toMatch(/lower\(\(regexp_match\(content, '[^']+', 'i'\)\)\[3\]\) = ANY\(\$1::text\[\]\)/);
    expect(call[1]).toEqual([['degraded', 'repaired']]);
  }));

  test('le motif de tête : ancré, insensible à la casse, métadonnées tolérées', () => {
    const re = asJs(leadingTokenPattern(['degraded', 'repaired']));
    expect(re.test('[REPAIRED] mcp revenu')).toBe(true);
    expect(re.test('  \n[degraded] mcp muet')).toBe(true);
    expect(re.test('[msg: m-1]\n[tags: done]\n[REPAIRED] revenu')).toBe(true);
    // une mention en prose n'est pas une déclaration
    expect(re.test('la review cite [DEGRADED] en plein texte')).toBe(false);
    // un autre jeton voisin non plus
    expect(re.test('[DEGRADED-FIXED] autre chose')).toBe(false);
    expect(re.test('[DONE] fini')).toBe(false);
  });

  test('un tag libre ne devient jamais un motif ; sans jeton, rien ne correspond', () => {
    const pattern = leadingTokenPattern(['a.b(c)']);
    expect(pattern).toContain('a\\.b\\(c\\)');
    expect(asJs(pattern).test('[a.b(c)] x')).toBe(true);
    expect(asJs(pattern).test('[aXb(c)] x')).toBe(false);
    expect(asJs(leadingTokenPattern([' ', ''])).test('[] vide')).toBe(false);
  });

  test('`since` et `key` deviennent des prédicats, pas des OR $n IS NULL', withPgUrl(async () => {
    primeReader(true, { rows: [] });
    await fetchTaggedDashboardMessages(['degraded'], '2026-11-01T00:00:00.000Z', 'workspace-x');
    const call = censusCall();
    const sql = String(call![0]);
    expect(sql).toContain('created_at >= $2::timestamptz');
    expect(sql).toContain('dashboard_key = $3::text');
    expect(sql).not.toContain('IS NULL OR');
    expect(call![1]).toEqual([['degraded'], '2026-11-01T00:00:00.000Z', 'workspace-x']);
  }));

  test('PG muet → gap `timeout`, jamais une liste partielle', withPgUrl(async () => {
    primeReader(true, 'hang');
    const result = await fetchTaggedDashboardMessages(['degraded'], null, null);
    expect(result.messages).toBeNull();
    expect(result.gap).toBe('timeout');
    // #5960 — l'étape perdue est dite : la sonde a répondu, c'est l'énoncé qui se tait
    expect(result).toMatchObject({ step: 'statement', predicate: 'index' });
  }));

  test('PG en erreur → gap `error`', withPgUrl(async () => {
    primeReader(true, new Error('boom'));
    const result = await fetchTaggedDashboardMessages(['degraded'], null, null);
    expect(result).toEqual({ messages: null, gap: 'error' });
  }));

  test('un journal sans ligne marquée est un census VIDE, pas un census muet', withPgUrl(async () => {
    primeReader(true, { rows: [] });
    const result = await fetchTaggedDashboardMessages(['degraded'], null, null);
    expect(result).toEqual({ messages: [], gap: null });
  }));

  // #5042 — mesuré sur myia-po-2024 le 30/11 : `timeout` au premier census,
  // puis `error` sur les deux suivants. Le pool borne la requête SOUS la
  // course client : c'est PG qui la tue, avec le SQLSTATE 57014.
  test('#5042 — le statement_timeout de PG (57014) est un timeout, pas une erreur', withPgUrl(async () => {
    const pgError = Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });
    primeReader(true, pgError);
    expect(await fetchTaggedDashboardMessages(['degraded'], null, 'global'))
      .toEqual({ messages: null, gap: 'timeout', step: 'statement', predicate: 'index' });
    primeReader(true, Object.assign(new Error('x'), { code: '57014' }));
    expect(await fetchTaggedDashboardCounts(['degraded'], null, 'global'))
      .toEqual({ counts: null, gap: 'timeout', step: 'statement', predicate: 'index' });
  }));
});

describe('census agrégé (#5042 — des comptes, aucun corps)', () => {
  function withPgUrl(fn: () => void | Promise<void>): () => Promise<void> {
    return async () => {
      process.env.UNIFIED_STORE_PG_URL = 'postgres://t:t@localhost:5432/x';
      try {
        await fn();
      } finally {
        delete process.env.UNIFIED_STORE_PG_URL;
      }
    };
  }

  function primeReader(indexed: ProbeAnswer, ...responses: Array<{ rows: unknown[] } | Error>): void {
    resetArchiveReaderForTests();
    mockQuery.mockReset();
    mockConnect.mockReset().mockResolvedValue({ query: mockQuery, release: vi.fn() });
    mockQuery.mockResolvedValueOnce({ rows: [{ '1': 1 }] });
    if (indexed === 'probe-error') {
      mockQuery.mockRejectedValueOnce(new Error('catalogue illisible'));
    } else {
      mockQuery.mockResolvedValueOnce({ rows: indexed === 'probe-empty' ? [] : [{ indexed }] });
    }
    for (const response of responses) {
      if (response instanceof Error) mockQuery.mockRejectedValueOnce(response);
      else mockQuery.mockResolvedValueOnce(response);
    }
  }

  beforeEach(() => {
    mockConnect.mockReset().mockResolvedValue({ query: mockQuery, release: vi.fn() });
  });

  afterEach(() => {
    resetArchiveReaderForTests();
    mockQuery.mockReset().mockResolvedValue({ rows: [] });
  });

  const row = (over: Record<string, unknown>) => ({
    dashboard_key: 'global',
    author_machine: 'myia-ai-01',
    author_workspace: 'roo-extensions',
    tags: [] as string[],
    leading_token: null as string | null,
    created_at: '2026-11-01T10:00:00.000Z',
    ...over,
  });

  test('la requête : mêmes lignes que le census complet, colonnes légères, jeton capturé par PG', withPgUrl(async () => {
    primeReader(true, { rows: [] });
    await fetchTaggedDashboardCounts(['ASK-USER', 'Degraded'], '2026-10-31T00:00:00Z', 'global');
    const call = censusCall();
    const sql = String(call![0]);
    expect(sql).not.toContain('SELECT *');
    // the body is read by PG for the token, never selected: no `content` column travels
    const columns = sql.slice(sql.indexOf('SELECT'), sql.indexOf('FROM'));
    expect(columns.replace('regexp_match(content,', '')).not.toMatch(/\bcontent\b/);
    // the served token is still read from the ASKED-token pattern: a row matched
    // by its tag alone keeps `leading_token: null` (#5382 changes no output)
    expect(sql).toContain("(regexp_match(content, $2::text, 'i'))[3] AS leading_token");
    expect(sql).toMatch(/roosync_dashboard_tags_lower\(tags\) && \$1::text\[\]\s+OR lower\(/);
    expect(sql).toContain('created_at >= $3::timestamptz');
    expect(sql).toContain('dashboard_key = $4::text');
    expect(call![1]).toEqual([
      ['ask-user', 'degraded'],
      leadingTokenPattern(['ask-user', 'degraded']),
      '2026-10-31T00:00:00Z',
      'global',
    ]);
  }));

  test('la capture 3 du motif est le jeton de tête, métadonnées comprises', () => {
    const re = asJs(leadingTokenPattern(['ask', 'ask-user']));
    expect(re.exec('[ASK-USER] q')![3]).toBe('ASK-USER');
    expect(re.exec('[msg: m-1]\n[tags: x]\n[ask] q')![3]).toBe('ask');
    expect(re.exec('cite [ASK] en prose')).toBeNull();
  });

  test('servi → les comptes par tag, jour, auteur ; sans clé, aussi par dashboard', withPgUrl(async () => {
    primeReader(true, { rows: [
      row({ tags: ['ASK-USER'], created_at: new Date('2026-11-01T10:00:00.000Z') }),
      row({ leading_token: 'DEGRADED', dashboard_key: 'workspace-x', author_machine: 'myia-po-2024',
        created_at: new Date('2026-11-02T09:00:00.000Z') }),
    ] });
    const { counts, gap } = await fetchTaggedDashboardCounts(['ask-user', 'degraded'], null, null);
    expect(gap).toBeNull();
    expect(counts).toEqual({
      total: 2,
      firstAt: '2026-11-01T10:00:00.000Z',
      lastAt: '2026-11-02T09:00:00.000Z',
      byTag: { 'ask-user': 1, degraded: 1 },
      byDay: { '2026-11-01': 1, '2026-11-02': 1 },
      byDayTag: { '2026-11-01': { 'ask-user': 1 }, '2026-11-02': { degraded: 1 } },
      byAuthor: { 'myia-ai-01:roo-extensions': 1, 'myia-po-2024:roo-extensions': 1 },
      byDashboard: { global: 1, 'workspace-x': 1 },
    });
  }));

  test('PG muet ou en erreur → aucun compte, jamais un compte partiel', withPgUrl(async () => {
    primeReader(true, new Error('boom'));
    expect(await fetchTaggedDashboardCounts(['degraded'], null, 'global')).toEqual({ counts: null, gap: 'error' });
    delete process.env.UNIFIED_STORE_PG_URL;
    expect(await fetchTaggedDashboardCounts(['degraded'], null, 'global')).toEqual({ counts: null, gap: 'no-url' });
  }));

  test('aggregateCensusRows : une ligne une fois au total, sous chacun de ses tags demandés', () => {
    const counts = aggregateCensusRows([
      // tag ET jeton identiques : compté une seule fois sous ce tag
      row({ tags: ['ASK-USER', 'WARN'], leading_token: 'ask-user' }),
      // deux tags demandés : une ligne, deux tags
      row({ tags: ['DEGRADED'], leading_token: 'ERROR', created_at: '2026-11-01T23:59:59.000Z' }),
      // ASK n'est pas ASK-USER
      row({ leading_token: 'ASK', author_workspace: 'CoursIA', created_at: '2026-11-03T00:00:00.000Z' }),
    ], ['ASK', 'ask-user', 'degraded', 'error'], false);
    expect(counts.total).toBe(3);
    expect(counts.byTag).toEqual({ ask: 1, 'ask-user': 1, degraded: 1, error: 1 });
    expect(counts.byDay).toEqual({ '2026-11-01': 2, '2026-11-03': 1 });
    expect(counts.byDayTag['2026-11-01']).toEqual({ 'ask-user': 1, degraded: 1, error: 1 });
    expect(counts.byAuthor).toEqual({ 'myia-ai-01:CoursIA': 1, 'myia-ai-01:roo-extensions': 2 });
    expect(counts.byDashboard).toBeUndefined();
    expect(Object.keys(counts.byTag)).toEqual(['ask', 'ask-user', 'degraded', 'error']);
  });

  test('aggregateCensusRows : aucun rang → des comptes vides, pas null', () => {
    expect(aggregateCensusRows([], ['degraded'], true)).toEqual({
      total: 0, firstAt: null, lastAt: null, byTag: {}, byDay: {}, byDayTag: {}, byAuthor: {}, byDashboard: {},
    });
  });
});

describe('#5382 — le prédicat du census servi par les index de la migration 014', () => {
  function withPgUrl(fn: () => void | Promise<void>): () => Promise<void> {
    return async () => {
      process.env.UNIFIED_STORE_PG_URL = 'postgres://t:t@localhost:5432/x';
      try {
        await fn();
      } finally {
        delete process.env.UNIFIED_STORE_PG_URL;
      }
    };
  }

  function primeReader(indexed: ProbeAnswer, ...responses: Array<{ rows: unknown[] } | Error>): void {
    resetArchiveReaderForTests();
    mockQuery.mockReset();
    mockConnect.mockReset().mockResolvedValue({ query: mockQuery, release: vi.fn() });
    mockQuery.mockResolvedValueOnce({ rows: [{ '1': 1 }] });
    if (indexed === 'probe-error') {
      mockQuery.mockRejectedValueOnce(new Error('catalogue illisible'));
    } else {
      mockQuery.mockResolvedValueOnce({ rows: indexed === 'probe-empty' ? [] : [{ indexed }] });
    }
    for (const response of responses) {
      if (response instanceof Error) mockQuery.mockRejectedValueOnce(response);
      else mockQuery.mockResolvedValueOnce(response);
    }
  }

  beforeEach(() => {
    mockConnect.mockReset().mockResolvedValue({ query: mockQuery, release: vi.fn() });
  });

  afterEach(() => {
    // restoreMocks (vitest.config.ts) rend déjà chaque espion — le Date.now du
    // délai inclus ; ici : le lecteur et les réponses, pour le fichier entier.
    resetArchiveReaderForTests();
    mockQuery.mockReset().mockResolvedValue({ rows: [] });
  });

  /** The query as the reader emitted it until #5382 (and still does without the indexes). */
  const CENSUS_SQL_BEFORE = `SELECT * FROM roosync_dashboard_messages
       WHERE archived_at IS NOT NULL AND (EXISTS (SELECT 1 FROM jsonb_array_elements_text(tags) AS t(tag)
                WHERE lower(t.tag) = ANY($1::text[]))
        OR content ~* $2::text)
       ORDER BY created_at ASC, id ASC`;

  const GIN_LEG = 'roosync_dashboard_tags_lower(tags) && $1::text[]';
  const CAPTURE_LEG = `lower((regexp_match(content, '${LEADING_TOKEN_CAPTURE}', 'i'))[3]) = ANY($1::text[])`;

  test.each([
    ['PG répond non', false],
    ['la sonde échoue', 'probe-error'],
    ['la sonde ne rend aucun rang', 'probe-empty'],
  ] as Array<[string, ProbeAnswer]>)('%s → la requête d\'avant, mot pour mot', async (_name, answer) => {
    await withPgUrl(async () => {
      primeReader(answer, { rows: [] }, { rows: [] });
      const asked = [['degraded', 'repaired'], leadingTokenPattern(['degraded', 'repaired'])];
      expect(await fetchTaggedDashboardMessages(['DEGRADED', 'Repaired'], null, null))
        .toEqual({ messages: [], gap: null });
      expect(String(censusCalls()[0]![0])).toBe(CENSUS_SQL_BEFORE);
      expect(censusCalls()[0]![1]).toEqual(asked);
      await fetchTaggedDashboardMessages(['DEGRADED', 'Repaired'], null, 'workspace-CoursIA');
      expect(String(censusCalls()[1]![0])).toBe(CENSUS_SQL_BEFORE.replace(
        '\n       ORDER BY',
        ' AND dashboard_key = $3::text\n       ORDER BY',
      ));
      expect(censusCalls()[1]![1]).toEqual([...asked, 'workspace-CoursIA']);
    })();
  });

  test('les deux index VALIDES → chaque jambe sur l\'expression de son index, mêmes lignes', withPgUrl(async () => {
    primeReader(true, { rows: [] }, { rows: [] });
    await fetchTaggedDashboardMessages(['DEGRADED', 'Repaired'], null, 'workspace-CoursIA');
    await fetchTaggedDashboardCounts(['DEGRADED', 'Repaired'], '2026-12-01T00:00:00.000Z', null);
    // the full census reads no pattern any more: the bounds shift up one rank
    expect(censusCalls()[0]!.slice(0, 2)).toEqual([
      `SELECT * FROM roosync_dashboard_messages
       WHERE archived_at IS NOT NULL AND (${GIN_LEG}
        OR ${CAPTURE_LEG}) AND dashboard_key = $2::text
       ORDER BY created_at ASC, id ASC`,
      [['degraded', 'repaired'], 'workspace-CoursIA'],
    ]);
    // the aggregate keeps it: its SELECT list reads the token of every served row
    const light = String(censusCalls()[1]![0]);
    expect(light).toContain(`(regexp_match(content, $2::text, 'i'))[3] AS leading_token`);
    expect(light).toContain(`(${GIN_LEG}
        OR ${CAPTURE_LEG}) AND created_at >= $3::timestamptz`);
    expect(censusCalls()[1]![1]).toEqual([
      ['degraded', 'repaired'],
      leadingTokenPattern(['degraded', 'repaired']),
      '2026-12-01T00:00:00.000Z',
    ]);
  }));

  test('jamais un paramètre que la requête ne lit pas (PG ne saurait pas le typer)', withPgUrl(async () => {
    primeReader(true, ...Array.from({ length: 8 }, () => ({ rows: [] })));
    const shapes: Array<[Parameters<typeof fetchTaggedDashboardMessages>[0], string | null, string | null]> = [
      [['degraded', 'repaired'], null, null],
      [['degraded'], '2026-12-01T00:00:00.000Z', 'global'],
      [['msg:abc'], null, null],
      [['done'], null, 'global'],
    ];
    for (const [tags, since, key] of shapes) {
      await fetchTaggedDashboardMessages(tags, since, key);
      await fetchTaggedDashboardCounts(tags, since, key);
    }
    for (const call of censusCalls()) {
      const sql = String(call[0]);
      const read = new Set([...sql.matchAll(/\$(\d+)/g)].map(m => Number(m[1])));
      expect([...read].sort(), sql).toEqual(Array.from({ length: call[1]!.length }, (_, i) => i + 1));
    }
    expect(censusCalls()).toHaveLength(shapes.length * 2);
  }));

  test('la sonde : les deux index, VALIDES, une seule fois par lecteur', withPgUrl(async () => {
    primeReader(true, { rows: [] }, { rows: [] });
    await fetchTaggedDashboardMessages(['degraded'], null, 'global');
    await fetchTaggedDashboardCounts(['repaired'], null, null);
    expect(censusCalls()).toHaveLength(2);
    expect(probeCalls()).toHaveLength(1);
    const probe = String(probeCalls()[0]![0]);
    expect(probe).toContain("to_regclass('idx_roosync_dash_msgs_tags_lower')");
    expect(probe).toContain("to_regclass('idx_roosync_dash_msgs_leading_token')");
    expect(probe).toContain('indisvalid');
  }));

  test('une réponse négative est redemandée une fois le délai passé', withPgUrl(async () => {
    const t0 = Date.UTC(2026, 11, 14, 12, 0, 0);
    const now = vi.spyOn(Date, 'now').mockReturnValue(t0);
    try {
      primeReader(false, { rows: [] }, { rows: [] }, { rows: [] });
      await fetchTaggedDashboardMessages(['degraded'], null, null);
      now.mockReturnValue(t0 + 60_000);
      await fetchTaggedDashboardMessages(['degraded'], null, null);
      expect(probeCalls()).toHaveLength(1);
      now.mockReturnValue(t0 + 10 * 60 * 1000 + 1);
      await fetchTaggedDashboardMessages(['degraded'], null, null);
      expect(probeCalls()).toHaveLength(2);
      expect(censusCalls().map(c => String(c[0])))
        .toEqual([CENSUS_SQL_BEFORE, CENSUS_SQL_BEFORE, CENSUS_SQL_BEFORE]);
    } finally {
      now.mockRestore();
    }
  }));

  test.each([
    ['un crochet dans le jeton', ['a]b']],
    ['une tête de ligne meta', ['msg:abc']],
    ['une tête de ligne meta, pliée', ['REPLY-TO:r']],
    ['un jeton blanc', [' ']],
    ['un jeton bordé à gauche', [' degraded']],
    ['un jeton bordé à droite, parmi d\'autres', ['done', 'repaired ']],
    ['aucun jeton', []],
  ] as Array<[string, string[]]>)('%s → la jambe regex reste, verbatim ; la jambe tags passe par le GIN', async (_name, tags) => {
    await withPgUrl(async () => {
      primeReader(true, { rows: [] });
      await fetchTaggedDashboardMessages(tags, null, null);
      const call = censusCall();
      const sql = String(call[0]);
      expect(sql).toContain(`(${GIN_LEG}
        OR content ~* $2::text)`);
      expect(sql).not.toContain("regexp_match(content, '");
      const lowered = tags.map(t => t.toLowerCase());
      expect(call[1]).toEqual([lowered, leadingTokenPattern(lowered)]);
    })();
  });

  test('pourquoi une tête de ligne meta n\'est pas servie par la capture', () => {
    const content = '[msg:abc] [DONE] x';
    // the asked pattern reads `[msg:abc]` as the token, and matches
    expect(asJs(leadingTokenPattern(['msg:abc'])).test(content)).toBe(true);
    // the capture reads it as a meta line, and hands back the token after it
    expect(asJs(LEADING_TOKEN_CAPTURE).exec(content)![3]).toBe('DONE');
  });

  test('pourquoi un jeton bordé d\'espaces n\'est pas servi par la capture', () => {
    // the asked pattern folds the token (`trim`), and matches
    expect(asJs(leadingTokenPattern([' degraded'])).test('[DEGRADED] x')).toBe(true);
    // `$1` keeps the tag as written, and the capture hands back the folded token
    const token = asJs(LEADING_TOKEN_CAPTURE).exec('[DEGRADED] x')![3].toLowerCase();
    expect([' degraded'].includes(token)).toBe(false);
  });

  test('sur le papier : la capture dit oui exactement où le motif demandé en dit oui', () => {
    const contents = [
      '[REPAIRED] mcp revenu',
      '  \n[degraded] mcp muet',
      '[msg: m-1]\n[tags: done]\n[REPAIRED] revenu',
      '[MSG:m][REPLY-TO:r][ACK:a] [Degraded] x',
      'la review cite [DEGRADED] en plein texte',
      '[DEGRADED-FIXED] autre chose',
      '[DONE] fini',
      '[REPAIRED]#12',
      '[ ÉCOLE ] accent',
      '[ÉCOLE] accent',
      '[école-x]',
      '[] vide',
      '[DEGRADED',
      '[msg:ouvert [REPAIRED] x',
      '[tags:a]b] [REPAIRED] x',
      '[tags:done] x',
      '[tags:done] [DONE] x',
      '[a.b(c)] x',
      '[aXb(c)] x',
      '\t[Ask-User]\r\n[ask] q',
    ];
    const capture = asJs(LEADING_TOKEN_CAPTURE);
    for (const set of [['degraded', 'repaired'], ['done'], ['ask', 'ask-user'], ['a.b(c)'], ['école']]) {
      const asked = asJs(leadingTokenPattern(set));
      const lowered = set.map(t => t.toLowerCase());
      for (const content of contents) {
        const token = capture.exec(content)?.[3];
        const byCapture = token !== undefined && lowered.includes(token.toLowerCase());
        expect(byCapture, `${JSON.stringify(content)} / ${set.join(',')}`).toBe(asked.test(content));
      }
    }
  });

  test('la capture est le motif du lecteur, jetons remplacés ; la migration 014 porte le même littéral', () => {
    // `[^]]` and `[^\]]` are the same class in an ARE; the capture spells it the second way
    expect(LEADING_TOKEN_CAPTURE).toBe(leadingTokenPattern(['x']).replace('(x)', '([^\\]]+)'));
    expect(LEADING_TOKEN_CAPTURE)
      .toBe(leadingTokenPattern(['ask-user', 'done']).replace('(ask-user|done)', '([^\\]]+)'));
    const migration = readFileSync(
      resolve(__dirname, '../../../../migrations/014_roosync_dashboard_census_indexes.sql'),
      'utf8',
    );
    expect(migration).toContain(`'${LEADING_TOKEN_CAPTURE}'`);
    expect(migration).toContain('USING gin (roosync_dashboard_tags_lower(tags))');
    expect(migration).toContain('CREATE INDEX IF NOT EXISTS idx_roosync_dash_msgs_tags_lower');
    expect(migration).toContain('CREATE INDEX IF NOT EXISTS idx_roosync_dash_msgs_leading_token');
  });
});
