/**
 * #5870 — le défaut « workspace » ne doit jamais être le dossier du serveur.
 *
 * Le serveur est lancé par `mcp-wrapper.cjs`, qui transmet `WORKSPACE_PATH`
 * au process enfant ; quand l'hôte ne pose pas cette variable, le wrapper
 * transmet son propre cwd — le dossier du paquet serveur (`roo-state-manager`).
 * L'écriture sans `workspace` explicite part alors sur la clé
 * `workspace-roo-state-manager`, qui n'est le dashboard d'aucun workspace
 * (mesuré le 27/12 : sept messages écrits là-bas, sans filet).
 *
 * La garde refuse, en nommant la clé attendue :
 * - l'écriture sans `workspace` quand le défaut est le dossier du serveur ;
 * - un `workspace` explicite passe TOUJOURS ;
 * - `WORKSPACE_PATH` désignant un vrai workspace : l'écriture passe.
 *
 * @module tools/roosync/__tests__/dashboard-server-dir-guard
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, mkdir, rm } from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import { fileURLToPath } from 'url';

import { roosyncDashboard } from '../dashboard.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
/** Racine du paquet serveur (celle qui porte `mcp-wrapper.cjs`). */
const SERVER_PACKAGE_DIR = path.resolve(HERE, '../../../..');

const testTmpBase = path.join(os.tmpdir(), 'dashboard-server-dir-guard-');

describe('roosync_dashboard — garde #5870 (le défaut est le dossier du serveur)', () => {
  let tmpDir: string;
  const SAVED: Record<string, string | undefined> = {};

  beforeEach(async () => {
    tmpDir = await mkdtemp(testTmpBase);
    for (const k of [
      'ROOSYNC_SHARED_PATH',
      'ROOSYNC_MACHINE_ID',
      'ROOSYNC_WORKSPACE_ID',
      'ROOSYNC_TRUSTED_CALLER_IDS',
      'WORKSPACE_PATH',
    ]) {
      SAVED[k] = process.env[k];
    }
    process.env.ROOSYNC_SHARED_PATH = tmpDir;
    process.env.ROOSYNC_MACHINE_ID = 'myia-ai-01';
    delete process.env.ROOSYNC_TRUSTED_CALLER_IDS;
    delete process.env.ROOSYNC_WORKSPACE_ID;
  });

  afterEach(async () => {
    for (const [k, v] of Object.entries(SAVED)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await rm(tmpDir, { recursive: true, force: true });
  });

  async function messagesOn(workspace: string, section: 'all' | 'intercom' = 'all') {
    const read = await roosyncDashboard({ action: 'read', type: 'workspace', workspace, section });
    return (read.data?.intercom?.messages ?? []) as Array<{ content: string }>;
  }

  it('refuse l’écriture sans `workspace` quand le défaut est le dossier du serveur', async () => {
    process.env.WORKSPACE_PATH = SERVER_PACKAGE_DIR;

    const res = await roosyncDashboard({
      action: 'append',
      type: 'workspace',
      tags: ['INFO'],
      content: 'message qui ne doit pas atterrir sur la clé du serveur',
    });

    expect(res.success).toBe(false);
    expect(res.key).toBe('workspace-roo-state-manager');
    expect(res.message).toContain('#5870');
    expect(res.message).toContain('workspace-roo-state-manager');
    // rien n'a été écrit, ni du côté du serveur ni ailleurs
    const written = await messagesOn('roo-state-manager');
    expect(written.map(m => m.content)).not.toContain(
      'message qui ne doit pas atterrir sur la clé du serveur',
    );
  });

  it('nomme la clé attendue quand l’appelant déclare son workspace dans `author`', async () => {
    process.env.WORKSPACE_PATH = SERVER_PACKAGE_DIR;

    const res = await roosyncDashboard({
      action: 'append',
      type: 'workspace',
      author: { machineId: 'myia-ai-01', workspace: 'CoursIA' },
      tags: ['INFO'],
      content: 'message refusé, clé attendue nommée',
    });

    expect(res.success).toBe(false);
    expect(res.key).toBe('workspace-CoursIA');
    expect(res.message).toContain('#5870');
    expect(res.message).toContain('workspace-CoursIA');
  });

  it('laisse passer un `workspace` explicite, même avec le défaut sur le dossier du serveur', async () => {
    process.env.WORKSPACE_PATH = SERVER_PACKAGE_DIR;
    const content = 'écriture explicite, elle passe';

    const res = await roosyncDashboard({
      action: 'append',
      type: 'workspace',
      workspace: 'CoursIA',
      tags: ['INFO'],
      content,
    });

    expect(res.success).toBe(true);
    const written = await messagesOn('CoursIA');
    expect(written.map(m => m.content)).toContain(content);
  });

  it('témoin : `WORKSPACE_PATH` sur un vrai workspace ⇒ l’écriture passe', async () => {
    const wsDir = path.join(tmpDir, 'mon-workspace');
    await mkdir(wsDir, { recursive: true });
    process.env.WORKSPACE_PATH = wsDir;
    const content = 'écriture dans un vrai workspace';

    const res = await roosyncDashboard({
      action: 'append',
      type: 'workspace',
      tags: ['INFO'],
      content,
    });

    expect(res.success).toBe(true);
    const written = await messagesOn('mon-workspace');
    expect(written.map(m => m.content)).toContain(content);
  });

  it('laisse passer une identité assertionnée (`ROOSYNC_WORKSPACE_ID`)', async () => {
    process.env.WORKSPACE_PATH = SERVER_PACKAGE_DIR;
    process.env.ROOSYNC_WORKSPACE_ID = 'roo-extensions';
    const content = 'identité assertionnée, elle passe';

    const res = await roosyncDashboard({
      action: 'append',
      type: 'workspace',
      tags: ['INFO'],
      content,
    });

    expect(res.success).toBe(true);
    const written = await messagesOn('roo-extensions');
    expect(written.map(m => m.content)).toContain(content);
  });

  it('ne refuse pas une lecture : le diagnostic de la clé fautive reste possible', async () => {
    process.env.WORKSPACE_PATH = SERVER_PACKAGE_DIR;

    const read = await roosyncDashboard({ action: 'read', type: 'workspace', section: 'all' });
    // la garde porte sur les ÉCRITURES : une lecture reste possible (une clé
    // absente se signale par son absence, pas par le refus #5870).
    expect(read.message ?? '').not.toContain('#5870');
    expect(read.key ?? 'workspace-roo-state-manager').toBe('workspace-roo-state-manager');
  });
});
