/**
 * #5960 — handleList, branche PG : la liste lit les facts en LOT (2 requêtes
 * pour 95 dashboards) au lieu d'un readDashboardFromPg par clé (190 aller-
 * retours séquentiels mesurés à 10-12 s sur po-2026 le 29/12, 97-135 s pendant
 * la dégradation PG).
 *
 * Contrats gardés :
 *   - facts présents → les résumés PG viennent des facts, readDashboardFromPg
 *     n'est JAMAIS appelé, et les tailles (statusLength/intercomLength/
 *     totalLength/utilizationPct) suivent la formule buildSizes
 *     (intercomChars + 110 par message actif) ;
 *   - l'enrichissement par clé survit (miroir #4187, mtime par fs.stat) ;
 *   - facts null (gate off / échec / timeout) → la boucle par clé historique,
 *     inchangée ;
 *   - facts incomplets → vue PG incomplète → repli GDrive déclaré, jamais un
 *     under-show silencieux (#1432 review) ;
 *   - clé retirée → absente des deux chemins.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as path from 'path';
import * as os from 'os';
import { mkdirSync, rmSync, writeFileSync } from 'fs';

const { listKeysSpy, pgReadSpy, listRetiredSpy, getRetirementSpy, factsSpy } = vi.hoisted(() => ({
  listKeysSpy: vi.fn(),
  pgReadSpy: vi.fn(),
  listRetiredSpy: vi.fn(),
  getRetirementSpy: vi.fn(),
  factsSpy: vi.fn(),
}));

vi.mock('../../../services/unified-store/roosync-dashboard-store.js', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    listRooSyncDashboardKeysFromPg: listKeysSpy,
    readDashboardFromPg: pgReadSpy,
    listRetiredDashboardKeys: listRetiredSpy,
    getDashboardRetirement: getRetirementSpy,
    listRooSyncDashboardFactsFromPg: factsSpy,
  };
});

import { roosyncDashboard } from '../dashboard.js';

let testDir: string;
let dashboardsDir: string;

const MAX_BYTES = 50 * 1024;
const util = (total: number) => Math.round((total / MAX_BYTES) * 1000) / 10;

/** Fixture : un dashboard PG complet pour une clé (shape mapRowsToDashboard). */
function pgDashboard(key: string, lastModified: string) {
  return {
    type: key.startsWith('machine-') ? 'machine' : 'workspace',
    key,
    lastModified,
    lastModifiedBy: { machineId: 'seeder', workspace: 'pg' },
    status: { markdown: `## Status ${key}` },
    intercom: {
      messages: [
        {
          id: 'm1',
          timestamp: lastModified,
          author: { machineId: 'seeder', workspace: 'pg' },
          content: `contenu ${key}`,
        },
      ],
      totalMessages: 1,
    },
  };
}

/** Fixture : un fait de list (ce que le lecteur batché rend par clé). */
function fact(
  key: string,
  opts: { lastModified: string; statusChars?: number; messageCount?: number; intercomChars?: number; type?: 'global' | 'machine' | 'workspace' }
) {
  return {
    key,
    type: opts.type ?? (key.startsWith('machine-') ? 'machine' : 'workspace'),
    statusJson: {
      lastModified: opts.lastModified,
      lastModifiedBy: { machineId: 'seeder', workspace: 'pg' },
    },
    statusChars: opts.statusChars ?? 20,
    messageCount: opts.messageCount ?? 1,
    intercomChars: opts.intercomChars ?? 10,
  };
}

/** Fixture : écrire un dashboard .md sur disque (format store, côté GDrive). */
function seedGdriveFile(filename: string, type: 'machine' | 'workspace', lastModified: string): void {
  mkdirSync(dashboardsDir, { recursive: true });
  const fm = [
    '---',
    `type: ${type}`,
    `lastModified: ${lastModified}`,
    'lastModifiedBy:',
    '  machineId: seeder',
    '  workspace: file',
    '---',
    '',
    '## Status',
    '',
    `*Statut de ${filename}.*`,
    '',
    '## Intercom (1 messages)',
    '',
    `### [${lastModified}] seeder|file`,
    '[msg: m1]',
    '',
    `contenu ${filename}`,
    '',
  ].join('\n');
  writeFileSync(path.join(dashboardsDir, filename), fm, 'utf8');
}

beforeEach(() => {
  testDir = path.join(os.tmpdir(), `roosync-list-facts-${Date.now()}-${process.pid}-${Math.random().toString(36).slice(2)}`);
  dashboardsDir = path.join(testDir, 'dashboards');
  mkdirSync(dashboardsDir, { recursive: true });
  process.env.ROOSYNC_SHARED_PATH = testDir;
  process.env.ROOSYNC_MACHINE_ID = 'myia-po-2026';
  process.env.ROOSYNC_WORKSPACE_ID = 'roo-extensions';
  listKeysSpy.mockReset().mockResolvedValue(null);
  pgReadSpy.mockReset().mockResolvedValue(null);
  listRetiredSpy.mockReset().mockResolvedValue(new Set<string>());
  getRetirementSpy.mockReset().mockResolvedValue(null);
  factsSpy.mockReset().mockResolvedValue(null);
});

afterEach(() => {
  rmSync(testDir, { recursive: true, force: true });
  delete process.env.ROOSYNC_SHARED_PATH;
  delete process.env.ROOSYNC_MACHINE_ID;
  delete process.env.ROOSYNC_WORKSPACE_ID;
  delete process.env.UNIFIED_STORE_DASHBOARD_APPEND_MIRROR;
});

describe('roosync_dashboard list — facts batchés (#5960)', () => {
  it('facts présents : résumés servis sans aucun readDashboardFromPg, tailles = formule buildSizes', async () => {
    listKeysSpy.mockResolvedValue(['workspace-alpha', 'machine-beta']);
    factsSpy.mockResolvedValue([
      fact('workspace-alpha', { lastModified: '2026-10-15T01:00:00.000Z', statusChars: 20, messageCount: 2, intercomChars: 30 }),
      fact('machine-beta', { lastModified: '2026-10-14T23:00:00.000Z', statusChars: 0, messageCount: 1, intercomChars: 10 }),
    ]);

    const r = (await roosyncDashboard({ action: 'list' })) as any;
    expect(r.success).toBe(true);
    expect(r.message).toContain('[source: PG]');
    expect(r.message).not.toContain('repli GDrive');
    expect(r.dashboards).toHaveLength(2);
    // Le lot remplace les lectures par clé : aucune ne doit être tentée.
    expect(pgReadSpy).not.toHaveBeenCalled();

    const alpha = r.dashboards.find((d: any) => d.key === 'workspace-alpha');
    expect(alpha).toMatchObject({
      key: 'workspace-alpha',
      type: 'workspace',
      lastModified: '2026-10-15T01:00:00.000Z',
      lastModifiedBy: { machineId: 'seeder', workspace: 'pg' },
      messageCount: 2,
      statusLength: 20,
      intercomLength: 30 + 2 * 110,
      totalLength: 20 + (30 + 2 * 110) + 200,
    });
    expect(alpha.utilizationPct).toBe(util(20 + (30 + 2 * 110) + 200));

    const beta = r.dashboards.find((d: any) => d.key === 'machine-beta');
    expect(beta).toMatchObject({
      type: 'machine',
      messageCount: 1,
      statusLength: 0,
      intercomLength: 10 + 110,
      totalLength: 0 + (10 + 110) + 200,
    });
    expect(beta.utilizationPct).toBe(util(0 + (10 + 110) + 200));

    // Tri par fraîcheur décroissante, comme le chemin par clé.
    expect(r.dashboards[0].key).toBe('workspace-alpha');
  });

  it('facts présents + miroir ON : la divergence #4187 est toujours évaluée par clé (fs.stat)', async () => {
    process.env.UNIFIED_STORE_DASHBOARD_APPEND_MIRROR = '1';
    listKeysSpy.mockResolvedValue(['workspace-claudish']);
    const old = new Date(Date.now() - 30 * 60 * 1000).toISOString();
    factsSpy.mockResolvedValue([fact('workspace-claudish', { lastModified: old })]);
    seedGdriveFile('workspace-claudish.md', 'workspace', new Date().toISOString());

    const r = (await roosyncDashboard({ action: 'list' })) as any;
    expect(r.success).toBe(true);
    expect(r.message).toContain('[source: PG]');
    const entry = r.dashboards.find((d: any) => d.key === 'workspace-claudish');
    expect(entry.mirrorDiverged).toBe(true);
    expect(entry.mirrorDivergedDetail).toContain('fichier GDrive plus frais');
    expect(pgReadSpy).not.toHaveBeenCalled();
  });

  it('facts null → la boucle par clé historique reprend (aucune régression de repli)', async () => {
    listKeysSpy.mockResolvedValue(['workspace-alpha']);
    factsSpy.mockResolvedValue(null);
    pgReadSpy.mockResolvedValue(pgDashboard('workspace-alpha', '2026-10-15T01:00:00.000Z'));

    const r = (await roosyncDashboard({ action: 'list' })) as any;
    expect(r.success).toBe(true);
    expect(r.message).toContain('[source: PG]');
    expect(pgReadSpy).toHaveBeenCalledTimes(1);
    expect(pgReadSpy).toHaveBeenCalledWith('workspace-alpha');
    // Mêmes tailles que le chemin facts pour le même contenu de fixture.
    const entry = r.dashboards[0];
    const statusLen = '## Status workspace-alpha'.length;
    const intercomLen = `contenu workspace-alpha`.length + 110;
    expect(entry).toMatchObject({
      statusLength: statusLen,
      intercomLength: intercomLen,
      totalLength: statusLen + intercomLen + 200,
    });
  });

  it('facts incomplets (1 clé vivante absente du lot) : vue PG incomplète → repli GDrive déclaré', async () => {
    listKeysSpy.mockResolvedValue(['workspace-alpha', 'machine-beta']);
    factsSpy.mockResolvedValue([fact('workspace-alpha', { lastModified: '2026-10-15T01:00:00.000Z' })]);
    seedGdriveFile('workspace-alpha.md', 'workspace', '2026-10-15T01:00:00.000Z');
    seedGdriveFile('machine-beta.md', 'machine', '2026-10-14T23:00:00.000Z');

    const r = (await roosyncDashboard({ action: 'list' })) as any;
    expect(r.success).toBe(true);
    expect(r.message).not.toContain('[source: PG]');
    expect(r.message).toContain('1/2');
    expect(r.message).toContain('repli GDrive');
    expect(r.dashboards).toHaveLength(2);
  });

  it('clé retirée : absente du lot servi ET de la boucle par clé', async () => {
    listKeysSpy.mockResolvedValue(['workspace-old']);
    listRetiredSpy.mockResolvedValue(new Set(['workspace-old']));
    factsSpy.mockResolvedValue([fact('workspace-old', { lastModified: '2026-10-15T01:00:00.000Z' })]);

    const r = (await roosyncDashboard({ action: 'list' })) as any;
    expect(r.success).toBe(true);
    expect(r.message).toContain('0 dashboard(s) trouvé(s) [source: PG]');
    expect(r.dashboards).toHaveLength(0);
    expect(pgReadSpy).not.toHaveBeenCalled();
  });
});
