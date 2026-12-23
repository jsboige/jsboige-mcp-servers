/**
 * roo-extensions#5140 — refus à l'écriture d'un workspace non canonique, avec
 * la clé attendue dans le message.
 *
 * Décision ai-01 du 23/12 (#5140) : un `append`, `write` ou `update` sur un
 * tableau `workspace` dont le workspace est un chemin, contient `%3A`, vaut
 * `machine:workspace`, vaut `workspace-<x>`, ou ne diffère d'une clé existante
 * que par la casse, est refusé avec la clé attendue dans le message. Une clé
 * réellement neuve reste permise. Pas de fusion des anciennes clés.
 *
 * Critère de fermeture : le test de refus existe et passe pour les cinq formes.
 *
 * @module tools/roosync/__tests__/dashboard-workspace-key-canonical
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm, readdir } from 'fs/promises';
import * as path from 'path';
import * as os from 'os';

import { roosyncDashboard } from '../dashboard.js';

const testTmpBase = path.join(os.tmpdir(), 'dashboard-workspace-key-canonical-');

describe('roosync_dashboard — refus des clés de workspace non canoniques (#5140)', () => {
  let tmpDir: string;
  const SAVED: Record<string, string | undefined> = {};

  beforeEach(async () => {
    tmpDir = await mkdtemp(testTmpBase);
    for (const k of ['ROOSYNC_SHARED_PATH', 'ROOSYNC_MACHINE_ID', 'ROOSYNC_WORKSPACE_ID', 'ROOSYNC_TRUSTED_CALLER_IDS']) {
      SAVED[k] = process.env[k];
    }
    process.env.ROOSYNC_SHARED_PATH = tmpDir;
    process.env.ROOSYNC_MACHINE_ID = 'myia-po-2026';
    process.env.ROOSYNC_WORKSPACE_ID = 'roo-extensions';
    delete process.env.ROOSYNC_TRUSTED_CALLER_IDS;
  });

  afterEach(async () => {
    for (const [k, v] of Object.entries(SAVED)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await rm(tmpDir, { recursive: true, force: true });
  });

  async function dashboardFiles(): Promise<string[]> {
    try {
      return (await readdir(path.join(tmpDir, 'dashboards'))).filter(f => f.endsWith('.md'));
    } catch {
      return [];
    }
  }

  // ─── Formes 1 à 4 (détection pure) ───────────────────────────────

  const FORMS_1_4: Array<{ name: string; workspace: string; expectedKey: string; expectedWorkspace: string }> = [
    { name: 'chemin Windows', workspace: 'd:\\CoursIA', expectedKey: 'workspace-CoursIA', expectedWorkspace: 'CoursIA' },
    { name: 'chemin POSIX', workspace: '/home/user/dev/Argumentum', expectedKey: 'workspace-Argumentum', expectedWorkspace: 'Argumentum' },
    { name: '%3A', workspace: 'myia-po-2025%3ACoursIA-2', expectedKey: 'workspace-CoursIA-2', expectedWorkspace: 'CoursIA-2' },
    { name: 'machine:workspace', workspace: 'myia-po-2025:CoursIA-2', expectedKey: 'workspace-CoursIA-2', expectedWorkspace: 'CoursIA-2' },
    { name: 'workspace-<x>', workspace: 'workspace-Argumentum', expectedKey: 'workspace-Argumentum', expectedWorkspace: 'Argumentum' },
  ];

  for (const form of FORMS_1_4) {
    it(`refuse la forme ${form.name} sur write, nomme la clé attendue, n'écrit rien`, async () => {
      const res = await roosyncDashboard({
        action: 'write',
        type: 'workspace',
        workspace: form.workspace,
        content: `#5140 — refus ${form.name}`,
      });

      expect(res.success).toBe(false);
      expect(res.key).toBe(form.expectedKey);
      expect(res.message).toContain(form.expectedKey);
      expect(res.message).toContain(form.expectedWorkspace);
      expect(await dashboardFiles()).not.toContain(`${form.expectedKey}.md`);
    });
  }

  // ─── Forme 5 : jumeau de casse ───────────────────────────────────

  it('refuse le jumeau de casse d\'une clé existante et nomme la clé existante', async () => {
    const seed = await roosyncDashboard({
      action: 'write',
      type: 'workspace',
      workspace: 'Maintenance',
      content: '#5140 — clé existante',
    });
    expect(seed.success).toBe(true);
    expect(seed.key).toBe('workspace-Maintenance');

    const res = await roosyncDashboard({
      action: 'write',
      type: 'workspace',
      workspace: 'maintenance',
      content: '#5140 — jumeau de casse',
    });

    expect(res.success).toBe(false);
    expect(res.key).toBe('workspace-Maintenance');
    expect(res.message).toContain('workspace-Maintenance');
    expect(res.message).toContain('Maintenance');
    expect(await dashboardFiles()).not.toContain('workspace-maintenance.md');
  });

  it('accepte la clé existante à la casse exacte (pas un jumeau)', async () => {
    await roosyncDashboard({
      action: 'write',
      type: 'workspace',
      workspace: 'Maintenance',
      content: '#5140 — première écriture',
    });
    const res = await roosyncDashboard({
      action: 'write',
      type: 'workspace',
      workspace: 'Maintenance',
      content: '#5140 — écriture sur la clé existante',
    });
    expect(res.success).toBe(true);
    expect(res.key).toBe('workspace-Maintenance');
  });

  // ─── Actions couvertes : append et update ────────────────────────

  it('refuse aussi sur append et update (mêmes formes, même clé attendue)', async () => {
    const viaAppend = await roosyncDashboard({
      action: 'append',
      type: 'workspace',
      workspace: 'd:\\CoursIA',
      content: '#5140 — append chemin',
    });
    expect(viaAppend.success).toBe(false);
    expect(viaAppend.key).toBe('workspace-CoursIA');
    expect(viaAppend.message).toContain('workspace-CoursIA');

    const viaUpdate = await roosyncDashboard({
      action: 'update',
      type: 'workspace',
      workspace: 'workspace-Argumentum',
      section: 'status',
      content: '#5140 — update préfixe',
    });
    expect(viaUpdate.success).toBe(false);
    expect(viaUpdate.key).toBe('workspace-Argumentum');
    expect(viaUpdate.message).toContain('workspace-Argumentum');
    expect(await dashboardFiles()).toEqual([]);
  });

  // ─── Une clé réellement neuve reste permise ──────────────────────

  it('accepte une clé workspace réellement neuve', async () => {
    const res = await roosyncDashboard({
      action: 'write',
      type: 'workspace',
      workspace: 'Brand-New-Workspace',
      content: '#5140 — clé neuve',
    });
    expect(res.success).toBe(true);
    expect(res.key).toBe('workspace-Brand-New-Workspace');
    expect(await dashboardFiles()).toContain('workspace-Brand-New-Workspace.md');
  });

  // ─── read n'est pas concerné ─────────────────────────────────────

  it('ne refuse pas la lecture (read) avec une forme non canonique', async () => {
    await roosyncDashboard({
      action: 'write',
      type: 'workspace',
      workspace: 'Maintenance',
      content: '#5140 — lisible',
    });
    const res = await roosyncDashboard({
      action: 'read',
      type: 'workspace',
      workspace: 'workspace-Maintenance',
      section: 'all',
    });
    expect(res.success).toBe(true);
    expect(res.key).toBe('workspace-Maintenance');
  });

  // ─── Cross-post : même refus par cible ───────────────────────────

  it('refuse une cible de cross-post non canonique sans faire échouer l\'append primaire', async () => {
    await roosyncDashboard({
      action: 'write',
      type: 'workspace',
      workspace: 'Maintenance',
      content: '#5140 — clé existante',
    });
    const res = await roosyncDashboard({
      action: 'append',
      type: 'workspace',
      workspace: 'roo-extensions',
      content: '#5140 — append avec cross-post jumeau',
      crossPost: [{ type: 'workspace', machineId: 'myia-po-2026', workspace: 'maintenance' }],
    });
    expect(res.success).toBe(true);
    expect(res.key).toBe('workspace-roo-extensions');
    const cp = res.crossPost ?? [];
    expect(cp).toHaveLength(1);
    expect(cp[0].ok).toBe(false);
    expect(cp[0].key).toBe('workspace-Maintenance');
    expect(cp[0].error).toContain('workspace-Maintenance');
    expect(await dashboardFiles()).not.toContain('workspace-maintenance.md');
  });
});
