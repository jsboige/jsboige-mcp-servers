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
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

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
import { leadingTokenPattern } from '../PgUnifiedStoreReader.js';

/**
 * The ARE pattern evaluated with JS semantics. The one construct that differs
 * is the bracket `[^]]` (ARE: any char but `]`; JS: any char, then `]`).
 */
function asJs(pattern: string): RegExp {
  return new RegExp(pattern.replace('[^]]', '[^\\]]'), 'i');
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
   * self-init (`SELECT 1`) puis les réponses du test.
   */
  function primeReader(...responses: Array<{ rows: unknown[] } | 'hang' | Error>): void {
    resetArchiveReaderForTests();
    mockQuery.mockReset();
    // mockConnect closes over mockQuery — re-establish after the resets so the
    // reader's connectivity probe (`pool.connect()`) still resolves a client.
    mockConnect.mockReset().mockResolvedValue({ query: mockQuery, release: vi.fn() });
    mockQuery.mockResolvedValueOnce({ rows: [{ '1': 1 }] });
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
    primeReader({ rows: [{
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
    primeReader({ rows: [] });
    await fetchTaggedDashboardMessages(['DEGRADED', 'Repaired'], null, null);
    const call = mockQuery.mock.calls.find(c => String(c[0]).includes('jsonb_array_elements_text'));
    expect(call).toBeDefined();
    expect(call![1]![0]).toEqual(['degraded', 'repaired']);
    const sql = String(call![0]);
    // un OR entre les deux jambes, jamais un ET : la réparation sans tag remonte
    expect(sql).toMatch(/OR content ~\* \$2::text/);
    expect(call![1]![1]).toBe(leadingTokenPattern(['degraded', 'repaired']));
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
    primeReader({ rows: [] });
    await fetchTaggedDashboardMessages(['degraded'], '2026-11-01T00:00:00.000Z', 'workspace-x');
    const call = mockQuery.mock.calls.find(c => String(c[0]).includes('jsonb_array_elements_text'));
    const sql = String(call![0]);
    expect(sql).toContain('created_at >= $3::timestamptz');
    expect(sql).toContain('dashboard_key = $4::text');
    expect(sql).not.toContain('IS NULL OR');
    expect(call![1]).toEqual([
      ['degraded'],
      leadingTokenPattern(['degraded']),
      '2026-11-01T00:00:00.000Z',
      'workspace-x',
    ]);
  }));

  test('PG muet → gap `timeout`, jamais une liste partielle', withPgUrl(async () => {
    primeReader('hang');
    const result = await fetchTaggedDashboardMessages(['degraded'], null, null);
    expect(result.messages).toBeNull();
    expect(result.gap).toBe('timeout');
  }));

  test('PG en erreur → gap `error`', withPgUrl(async () => {
    primeReader(new Error('boom'));
    const result = await fetchTaggedDashboardMessages(['degraded'], null, null);
    expect(result).toEqual({ messages: null, gap: 'error' });
  }));

  test('un journal sans ligne marquée est un census VIDE, pas un census muet', withPgUrl(async () => {
    primeReader({ rows: [] });
    const result = await fetchTaggedDashboardMessages(['degraded'], null, null);
    expect(result).toEqual({ messages: [], gap: null });
  }));

  // #5042 — mesuré sur myia-po-2024 le 30/11 : `timeout` au premier census,
  // puis `error` sur les deux suivants. Le pool borne la requête SOUS la
  // course client : c'est PG qui la tue, avec le SQLSTATE 57014.
  test('#5042 — le statement_timeout de PG (57014) est un timeout, pas une erreur', withPgUrl(async () => {
    const pgError = Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });
    primeReader(pgError);
    expect(await fetchTaggedDashboardMessages(['degraded'], null, 'global'))
      .toEqual({ messages: null, gap: 'timeout' });
    primeReader(Object.assign(new Error('x'), { code: '57014' }));
    expect(await fetchTaggedDashboardCounts(['degraded'], null, 'global'))
      .toEqual({ counts: null, gap: 'timeout' });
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

  function primeReader(...responses: Array<{ rows: unknown[] } | Error>): void {
    resetArchiveReaderForTests();
    mockQuery.mockReset();
    mockConnect.mockReset().mockResolvedValue({ query: mockQuery, release: vi.fn() });
    mockQuery.mockResolvedValueOnce({ rows: [{ '1': 1 }] });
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
    primeReader({ rows: [] });
    await fetchTaggedDashboardCounts(['ASK-USER', 'Degraded'], '2026-10-31T00:00:00Z', 'global');
    const call = mockQuery.mock.calls.find(c => String(c[0]).includes('regexp_match'));
    expect(call).toBeDefined();
    const sql = String(call![0]);
    expect(sql).not.toContain('SELECT *');
    // the body is read by PG for the token, never selected: no `content` column travels
    const columns = sql.slice(sql.indexOf('SELECT'), sql.indexOf('FROM'));
    expect(columns.replace('regexp_match(content,', '')).not.toMatch(/\bcontent\b/);
    expect(sql).toContain("(regexp_match(content, $2::text, 'i'))[3] AS leading_token");
    expect(sql).toMatch(/OR content ~\* \$2::text/);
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
    primeReader({ rows: [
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
    primeReader(new Error('boom'));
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
