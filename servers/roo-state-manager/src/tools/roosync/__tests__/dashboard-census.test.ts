/**
 * #5002 — l'action `census` : les lignes archivées qui portent un tag, de
 * n'importe quel âge.
 *
 * L'organe des escalades (roo-extensions #5002) est sans état : il lit
 * l'intercom vivant et les archives de condensation des 48 dernières heures.
 * Une déclaration `[DEGRADED]` dont la dernière copie vit dans une archive
 * plus vieille sortait de la lecture — plus comptée, plus sonnée, sans un
 * mot. Le journal PG est l'enregistrement permanent derrière cette fenêtre
 * glissante : le census en rend les lignes marquées, en une requête.
 *
 * Le store NE DECIDE DE RIEN : il rend des lignes, le lecteur en tire les
 * déclarations et résout les fermetures. Ici on vérifie le contrat de la
 * surface : ce qui est servi, ce qui ne l'est pas, et ce qui n'est JAMAIS
 * servi — une liste partielle se lirait « aucune autre déclaration ».
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('../heartbeat-activity.js', () => ({
  recordRooSyncActivityAsync: vi.fn(),
  recordSchedulerRunAsync: vi.fn(),
}));

const { mockFetchCensus, mockFetchCounts } = vi.hoisted(() => ({
  mockFetchCensus: vi.fn().mockResolvedValue({ messages: [], gap: null }),
  mockFetchCounts: vi.fn().mockResolvedValue({ counts: null, gap: 'error' }),
}));
vi.mock('../../../services/unified-store/roosync-dashboard-store.js', async (importOriginal) => {
  const actual = await importOriginal<
    typeof import('../../../services/unified-store/roosync-dashboard-store.js')
  >();
  return {
    ...actual,
    fetchTaggedDashboardMessages: mockFetchCensus,
    fetchTaggedDashboardCounts: mockFetchCounts,
  };
});

import { roosyncDashboard } from '../dashboard.js';
import type { IntercomMessage } from '../dashboard-schemas.js';

const message: IntercomMessage = {
  id: 'po2027-degraded-organ-ring-20261125T0808Z',
  timestamp: '2026-11-25T08:08:50.465Z',
  author: { machineId: 'myia-po-2027', workspace: 'roo-extensions' },
  content: '[DEGRADED] mcp muet',
  tags: ['DEGRADED', 'WARN'],
};

describe('roosync_dashboard(action="census") (#5002)', () => {
  beforeEach(() => {
    mockFetchCensus.mockReset().mockResolvedValue({ messages: [], gap: null });
  });

  it('census servi → les lignes, la fenêtre complète, un compte', async () => {
    mockFetchCensus.mockResolvedValue({ messages: [message], gap: null });
    const res = await roosyncDashboard({ action: 'census', tags: ['degraded'] });
    expect(res.success).toBe(true);
    expect(res.pgCensusWindow).toBe('complete');
    // l'organe ne compte le census que sur cette annonce (#5002)
    expect(res.leadingTokens).toBe(true);
    expect(res.messages).toHaveLength(1);
    expect(res.messages![0].id).toBe(message.id);
    expect(res.messageCount).toBe(1);
    // #5960 — servi : aucune étape perdue à dire
    expect(res).not.toHaveProperty('pgCensusStep');
    // sans `type`, le census couvre TOUS les dashboards (pas de clé)
    expect(mockFetchCensus).toHaveBeenCalledWith(['degraded'], null, null);
  });

  it('`type` restreint le census à cette clé', async () => {
    await roosyncDashboard({ action: 'census', tags: ['degraded'], type: 'workspace', workspace: 'demo' });
    expect(mockFetchCensus).toHaveBeenCalledWith(['degraded'], null, 'workspace-demo');
  });

  it('les tags sont transmis tels quels (le store les plie en minuscules)', async () => {
    await roosyncDashboard({ action: 'census', tags: ['DEGRADED', 'Repaired'] });
    expect(mockFetchCensus).toHaveBeenCalledWith(['DEGRADED', 'Repaired'], null, null);
  });

  it('`since` est transmis au store', async () => {
    await roosyncDashboard({ action: 'census', tags: ['degraded'], since: '2026-11-01T00:00:00.000Z' });
    expect(mockFetchCensus).toHaveBeenCalledWith(['degraded'], '2026-11-01T00:00:00.000Z', null);
  });

  it('un `since` illisible est refusé SANS interroger le store', async () => {
    const res = await roosyncDashboard({ action: 'census', tags: ['degraded'], since: 'hier' });
    expect(res.success).toBe(false);
    expect(res.message).toContain('ISO-8601');
    expect(mockFetchCensus).not.toHaveBeenCalled();
  });

  it('PG muet → success:false ET la raison, jamais une liste partielle', async () => {
    mockFetchCensus.mockResolvedValue({ messages: null, gap: 'timeout' });
    const res = await roosyncDashboard({ action: 'census', tags: ['degraded'] });
    expect(res.success).toBe(false);
    expect(res.pgCensusWindow).toBe('timeout');
    expect(res.messages).toBeUndefined();
    expect(res.message).toContain('timeout');
  });

  it('sans capacité PG (no-url) → success:false, la raison nommée', async () => {
    mockFetchCensus.mockResolvedValue({ messages: null, gap: 'no-url' });
    const res = await roosyncDashboard({ action: 'census', tags: ['degraded'] });
    expect(res.success).toBe(false);
    expect(res.pgCensusWindow).toBe('no-url');
  });

  it('sans tags, l\'action est refusée par le schéma', async () => {
    await expect(roosyncDashboard({ action: 'census' } as any)).rejects.toThrow(/Invalid arguments/);
    expect(mockFetchCensus).not.toHaveBeenCalled();
  });

  // ─── #5960 — une fenêtre perdue dit l'étape et le prédicat ─────────

  it.each([
    ['la connexion', { step: 'connection', predicate: null }, 'Étape perdue : la connexion.'],
    ['la sonde', { step: 'probe', predicate: null },
      "Étape perdue : la sonde des index — l'énoncé n'a pas été envoyé."],
    ['l’énoncé, sur l’index', { step: 'statement', predicate: 'index' },
      "Étape perdue : l'énoncé du census, sur les index de la migration 014."],
    ['l’énoncé, sur le prédicat d’avant', { step: 'statement', predicate: 'before' },
      "Étape perdue : l'énoncé du census, sur le prédicat d'avant la migration."],
    ['la connexion, sous l’énoncé', { step: 'connection', predicate: 'index' },
      "Étape perdue : la connexion, pendant l'énoncé du census, sur les index de la migration 014."],
  ] as const)('fenêtre perdue — %s → `pgCensusStep`, `pgCensusPredicate`, et la même chose en prose',
    async (_step, trace, note) => {
      mockFetchCensus.mockResolvedValue({ messages: null, gap: 'timeout', ...trace });
      const res = await roosyncDashboard({ action: 'census', tags: ['degraded'] });
      expect(res.success).toBe(false);
      expect(res.pgCensusWindow).toBe('timeout');
      expect(res.pgCensusStep).toBe(trace.step);
      expect(res.pgCensusPredicate).toBe(trace.predicate);
      expect(res.message).toContain(note);
      expect(res.messages).toBeUndefined();
      // les deux champs suivent la fenêtre, avant tout corps
      const keys = Object.keys(res);
      expect(keys.indexOf('pgCensusWindow')).toBeLessThan(keys.indexOf('pgCensusStep'));
      expect(keys.indexOf('pgCensusStep')).toBeLessThan(keys.indexOf('pgCensusPredicate'));
    });

  it.each(['error', 'no-url'] as const)('fenêtre `%s` → ni étape ni prédicat, le message d’avant', async (gap) => {
    mockFetchCensus.mockResolvedValue({ messages: null, gap });
    const res = await roosyncDashboard({ action: 'census', tags: ['degraded'] });
    expect(res.pgCensusWindow).toBe(gap);
    expect(res).not.toHaveProperty('pgCensusStep');
    expect(res).not.toHaveProperty('pgCensusPredicate');
    expect(res.message).not.toContain('Étape perdue');
  });

  it('un `timeout` dont le store ne dit pas l’étape → le message d’avant, mot pour mot', async () => {
    mockFetchCensus.mockResolvedValue({ messages: null, gap: 'timeout' });
    const res = await roosyncDashboard({ action: 'census', tags: ['degraded'] });
    expect(res.pgCensusWindow).toBe('timeout');
    expect(res).not.toHaveProperty('pgCensusStep');
    expect(res.message).not.toContain('Étape perdue');
  });

  it('sans `type`, l\'action est acceptée (le journal entier)', async () => {
    const res = await roosyncDashboard({ action: 'census', tags: ['degraded'] });
    expect(res.success).toBe(true);
  });

  it('#5042 — le compte et la fenêtre précèdent les lignes (une sortie coupée les garde)', async () => {
    mockFetchCensus.mockResolvedValue({ messages: [message], gap: null });
    const res = await roosyncDashboard({ action: 'census', tags: ['degraded'] });
    const keys = Object.keys(res);
    expect(keys.indexOf('messageCount')).toBeLessThan(keys.indexOf('messages'));
    expect(keys.indexOf('pgCensusWindow')).toBeLessThan(keys.indexOf('messages'));
  });
});

describe('roosync_dashboard(action="census", aggregate:true) (#5042)', () => {
  const counts = {
    total: 3,
    firstAt: '2026-11-01T10:00:00.000Z',
    lastAt: '2026-11-02T09:00:00.000Z',
    byTag: { 'ask-user': 2, degraded: 1 },
    byDay: { '2026-11-01': 2, '2026-11-02': 1 },
    byDayTag: { '2026-11-01': { 'ask-user': 1, degraded: 1 }, '2026-11-02': { 'ask-user': 1 } },
    byAuthor: { 'myia-ai-01:roo-extensions': 3 },
  };

  beforeEach(() => {
    mockFetchCensus.mockReset().mockResolvedValue({ messages: [], gap: null });
    mockFetchCounts.mockReset().mockResolvedValue({ counts, gap: null });
  });

  it('comptes seuls : censusCounts et messageCount, AUCUN corps, le census complet jamais appelé', async () => {
    const res = await roosyncDashboard({
      action: 'census', tags: ['ASK-USER', 'degraded'], type: 'global', aggregate: true,
      since: '2026-10-31T00:00:00Z',
    });
    expect(res.success).toBe(true);
    expect(res.censusCounts).toEqual(counts);
    expect(res.messageCount).toBe(3);
    expect(res.messages).toBeUndefined();
    expect(res.pgCensusWindow).toBe('complete');
    expect(res.leadingTokens).toBe(true);
    expect(res.message).toContain('aggregate');
    expect(mockFetchCounts).toHaveBeenCalledWith(['ASK-USER', 'degraded'], '2026-10-31T00:00:00Z', 'global');
    expect(mockFetchCensus).not.toHaveBeenCalled();
  });

  it('PG muet → success:false et la raison, aucun compte partiel', async () => {
    mockFetchCounts.mockResolvedValue({ counts: null, gap: 'timeout' });
    const res = await roosyncDashboard({ action: 'census', tags: ['degraded'], aggregate: true });
    expect(res.success).toBe(false);
    expect(res.pgCensusWindow).toBe('timeout');
    expect(res.censusCounts).toBeUndefined();
  });

  it('#5960 — la fenêtre perdue dit l’étape et le prédicat, comme le census complet', async () => {
    mockFetchCounts.mockResolvedValue({ counts: null, gap: 'timeout', step: 'statement', predicate: 'before' });
    const res = await roosyncDashboard({ action: 'census', tags: ['degraded'], aggregate: true });
    expect(res.success).toBe(false);
    expect(res.pgCensusWindow).toBe('timeout');
    expect(res.pgCensusStep).toBe('statement');
    expect(res.pgCensusPredicate).toBe('before');
    expect(res.message).toContain("Étape perdue : l'énoncé du census, sur le prédicat d'avant la migration.");
  });

  it('aggregate:false garde le census complet', async () => {
    await roosyncDashboard({ action: 'census', tags: ['degraded'], aggregate: false });
    expect(mockFetchCensus).toHaveBeenCalledTimes(1);
    expect(mockFetchCounts).not.toHaveBeenCalled();
  });
});
