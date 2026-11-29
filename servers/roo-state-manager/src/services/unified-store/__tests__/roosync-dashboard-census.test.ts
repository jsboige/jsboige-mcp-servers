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
});
