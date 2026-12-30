/**
 * #5960 — batched dashboard LIST read: one aggregate query per list instead of
 * 2 queries per key.
 *
 * Mesuré po-2026 29/12 (deux appels consécutifs) : 14,6 s puis 13,3 s pour 95
 * dashboards, dont 10,1 à 12,4 s en 190 lectures PG séquentielles
 * (readDashboardFromPg = 2 requêtes/clé, 4-240 ms chacune) ; 97-135 s pendant
 * la dégradation PG du 29/12 14:33-15:12Z (~1,4 s par tableau). Un lot naïf
 * (transporter chaque contenu actif) a mesuré 14,8 s pour 14,5 M caractères,
 * dont 12,6 M sur des clés retirées que le list ne sert jamais → l'agrégat
 * SQL renvoie 114 lignes en ~0,25 s.
 *
 * Ce que ce fichier garde :
 *   - PgUnifiedStoreReader.listRooSyncDashboardFacts : UNE requête, longueurs
 *     en unités UTF-16 de JS (expression SQL = points de code + points de
 *     code supplémentaires — parité vérifiée sur les lignes de production),
 *     bigint strings convertis en nombres, défauts status_json/content ;
 *   - listRooSyncDashboardFactsFromPg : contrat null/[] identique au key-list
 *     (gate off, reader null, échec, timeout 10 s → null = repli par clé) ;
 *   - un timeout de pool froid est repris une fois (withColdPoolResume).
 */
import { describe, test, expect, beforeEach, afterEach, beforeAll, vi } from 'vitest';

let readerIsNull = false;
const mockListFacts = vi.fn().mockResolvedValue([]);

vi.mock('../reader-factory.js', () => ({
  getUnifiedStoreReader: () => ({
    isNull: () => readerIsNull,
    listRooSyncDashboardFacts: mockListFacts,
  }),
  resetReaderInstance: vi.fn(),
}));

vi.mock('../writer-factory.js', () => ({
  getUnifiedStoreWriter: () => ({}),
  resetWriterInstance: vi.fn(),
}));

const mockQuery = vi.fn().mockResolvedValue({ rows: [] });
const mockConnect = vi.fn().mockResolvedValue({ query: mockQuery, release: vi.fn() });
const mockPool = { on: vi.fn(), connect: mockConnect, query: mockQuery, end: vi.fn() };

vi.mock('pg', () => ({ default: { Pool: vi.fn(() => mockPool) } }));

const { mockLoggerWarn } = vi.hoisted(() => ({ mockLoggerWarn: vi.fn() }));

vi.mock('@vibesync/core/utils/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: mockLoggerWarn, error: vi.fn() }),
}));

import { listRooSyncDashboardFactsFromPg } from '../roosync-dashboard-store.js';
import { PgUnifiedStoreReader } from '../PgUnifiedStoreReader.js';

beforeEach(() => {
  vi.clearAllMocks();
  readerIsNull = false;
  mockListFacts.mockReset().mockResolvedValue([]);
  mockQuery.mockReset().mockResolvedValue({ rows: [] });
  mockConnect.mockReset().mockResolvedValue({ query: mockQuery, release: vi.fn() });
  process.env.UNIFIED_STORE_DASHBOARD_READ_PG = '1';
  process.env.UNIFIED_STORE_PG_URL = 'postgres://t:t@localhost:5432/x';
});

afterEach(() => {
  delete process.env.UNIFIED_STORE_DASHBOARD_READ_PG;
  delete process.env.UNIFIED_STORE_PG_URL;
  vi.useRealTimers();
});

// ─── PgUnifiedStoreReader.listRooSyncDashboardFacts ─────────────────────────

describe('PgUnifiedStoreReader.listRooSyncDashboardFacts', () => {
  const reader = new PgUnifiedStoreReader({ connectionString: 'postgres://t:t@localhost:5432/x' });

  // Warm the pool once — init() pings via SELECT 1, which must not consume a
  // test's mockResolvedValueOnce.
  beforeAll(async () => {
    await reader.init();
  });

  test('une seule requête agrégée pour tout le list, longueurs déjà calculées en SQL', async () => {
    // Forme serveur : count(*)/sum() = bigint strings (node-postgres),
    // length(...) = int4 number pour status_chars.
    mockQuery.mockResolvedValueOnce({
      rows: [
        {
          key: 'global',
          type: 'global',
          status_json: {
            lastModified: '2026-12-29T10:00:00.000Z',
            lastModifiedBy: { machineId: 'myia-ai-01', workspace: 'roo-extensions' },
          },
          status_chars: '## Statut 🚀 ok'.length,
          message_count: '2',
          intercom_chars: '9',
        },
        {
          key: 'workspace-empty',
          type: 'workspace',
          status_json: {
            lastModified: '2026-12-28T09:00:00.000Z',
            lastModifiedBy: { machineId: 'myia-po-2026', workspace: 'x' },
          },
          status_chars: 0,
          message_count: '0',
          intercom_chars: '0',
        },
        {
          key: 'machine-nulljson',
          type: 'machine',
          status_json: null,
          status_chars: 3,
          message_count: 1,
          intercom_chars: 0,
        },
      ],
    });

    const facts = await reader.listRooSyncDashboardFacts();

    // UNE requête AU TOTAL, jamais une par clé (le coût mesuré de #5960).
    expect(mockQuery).toHaveBeenCalledTimes(1);
    const sql = String(mockQuery.mock.calls[0][0]);
    expect(sql).toContain('FROM roosync_dashboards d');
    expect(sql).toContain('roosync_dashboard_messages');
    expect(sql).toContain('archived_at IS NULL');
    expect(sql).not.toContain('dashboard_key = $1');
    expect(sql).not.toContain('SELECT key, type, status_json, content');
    // L'expression UTF-16 (points de code + supplémentaires) : sans elle,
    // length() PG renverrait des points de code et l'emoji compterait 1.
    expect(sql).toContain('regexp_replace');
    expect(sql).toContain(
      String.raw`[\U00010000-\U0010FFFF]`
    );
    expect(sql).toContain('COALESCE(d.content, \'\')');

    expect(facts.map(f => f.key)).toEqual(['global', 'workspace-empty', 'machine-nulljson']);
    const g = facts[0];
    expect(g.type).toBe('global');
    expect(g.statusJson.lastModified).toBe('2026-12-29T10:00:00.000Z');
    expect(g.statusChars).toBe('## Statut 🚀 ok'.length); // 18 — déjà en unités UTF-16
    expect(g.messageCount).toBe(2);
    expect(g.intercomChars).toBe(9);

    const e = facts[1];
    expect(e.statusChars).toBe(0);
    expect(e.messageCount).toBe(0);
    expect(e.intercomChars).toBe(0);

    const n = facts[2];
    expect(n.statusJson).toEqual({ lastModified: '', lastModifiedBy: { machineId: '', workspace: '' } });
    expect(n.statusChars).toBe(3); // int4 number côté pg
    expect(n.messageCount).toBe(1); // int8 string converti
    expect(n.intercomChars).toBe(0);
  });

  test('colonnes absentes / NULL : Number() ramène 0, jamais NaN', async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [{ key: 'machine-x', type: 'machine', status_json: null, status_chars: null, message_count: null, intercom_chars: null }],
    });
    const facts = await reader.listRooSyncDashboardFacts();
    expect(facts).toEqual([{
      key: 'machine-x',
      type: 'machine',
      statusJson: { lastModified: '', lastModifiedBy: { machineId: '', workspace: '' } },
      statusChars: 0,
      messageCount: 0,
      intercomChars: 0,
    }]);
  });

  test('store injoignable : la requête rejette (contrat listRooSyncDashboardKeys)', async () => {
    mockQuery.mockRejectedValueOnce(new Error('relation roosync_dashboards does not exist'));
    await expect(reader.listRooSyncDashboardFacts()).rejects.toThrow('roosync_dashboards');
  });
});

// ─── listRooSyncDashboardFactsFromPg — null / list contract ─────────────────

describe('listRooSyncDashboardFactsFromPg', () => {
  const sample = [{
    key: 'global',
    type: 'global' as const,
    statusJson: { lastModified: '2026-12-29T10:00:00.000Z', lastModifiedBy: { machineId: 'm', workspace: 'w' } },
    statusChars: 10,
    messageCount: 1,
    intercomChars: 5,
  }];

  test('gate off → null, reader jamais appelé (le repli par clé reste)', async () => {
    process.env.UNIFIED_STORE_DASHBOARD_READ_PG = '0';
    await expect(listRooSyncDashboardFactsFromPg()).resolves.toBeNull();
    expect(mockListFacts).not.toHaveBeenCalled();
  });

  test('gate unset + pas d\'URL PG → null, reader jamais appelé', async () => {
    delete process.env.UNIFIED_STORE_DASHBOARD_READ_PG;
    delete process.env.UNIFIED_STORE_PG_URL;
    await expect(listRooSyncDashboardFactsFromPg()).resolves.toBeNull();
    expect(mockListFacts).not.toHaveBeenCalled();
  });

  test('reader null → null (fail-open)', async () => {
    readerIsNull = true;
    await expect(listRooSyncDashboardFactsFromPg()).resolves.toBeNull();
    expect(mockListFacts).not.toHaveBeenCalled();
  });

  test('facts servis tels quels', async () => {
    mockListFacts.mockResolvedValue(sample);
    await expect(listRooSyncDashboardFactsFromPg()).resolves.toEqual(sample);
  });

  test('tableau vide = réponse valide (store joignable, aucun dashboard) — pas null', async () => {
    mockListFacts.mockResolvedValue([]);
    await expect(listRooSyncDashboardFactsFromPg()).resolves.toEqual([]);
  });

  test('rejet PG → null + warn (repli par clé)', async () => {
    mockListFacts.mockRejectedValue(new Error('PG down'));
    await expect(listRooSyncDashboardFactsFromPg()).resolves.toBeNull();
    expect(mockLoggerWarn).toHaveBeenCalledWith(
      expect.stringContaining('list facts failed'),
      expect.objectContaining({ error: 'PG down' })
    );
  });

  test('blocage au-delà du budget dédié (10 s) → null borné + warn', async () => {
    vi.useFakeTimers();
    mockListFacts.mockReturnValue(new Promise(() => {}));
    const pending = listRooSyncDashboardFactsFromPg();
    await vi.advanceTimersByTimeAsync(9999);
    // toujours en vol à une ms de l'échéance
    let settled = false;
    pending.then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toBeNull();
    expect(mockLoggerWarn).toHaveBeenCalledWith(
      expect.stringContaining('list facts timed out')
    );
  });

  test('timeout de pool froid : une reprise bornée, puis les facts (#4303)', async () => {
    mockListFacts
      .mockRejectedValueOnce(new Error('Connection terminated due to connection timeout'))
      .mockResolvedValueOnce(sample);
    await expect(listRooSyncDashboardFactsFromPg()).resolves.toEqual(sample);
    expect(mockListFacts).toHaveBeenCalledTimes(2);
  });
});
