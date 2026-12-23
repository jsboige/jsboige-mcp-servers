/**
 * roo-extensions#5236 — sans `author`, une écriture de dashboard est signée
 * par le siège qui PARLE, jamais par le tableau qu'elle vise.
 *
 * Mesuré (ai-01, `workspace-CoursIA-3`, 08/12 16:19Z) : un `append` de la lane
 * `myia-ai-01:CoursIA-2` a atterri sur `workspace-CoursIA-3` signé
 * `myia-ai-01|CoursIA-3` — le workspace du tableau cible ; la lane a dû
 * reposter un jumeau pour corriger sa signature. Cinq sites de dashboard.ts
 * construisaient l'auteur par défaut depuis la CIBLE résolue
 * (`const author: Author = args.author ?? { machineId: resolvedMachineId,
 * workspace: resolvedWorkspace }`) : handleWrite, handleAppend, handleMerge,
 * handleUpdate, handleUpdatePinned.
 *
 * Décision ai-01 du 23/12 (#5236) : à ces cinq endroits, l'auteur par défaut
 * est `{ getLocalMachineId(), getLocalWorkspaceId() }` ; `author` explicite
 * garde la priorité ; pas de refus, pas de nouvelle obligation pour les lanes.
 *
 * Critère de fermeture : un test par type de tableau (workspace, machine) —
 * un `append` sans `author` vers un tableau qui n'est pas celui du siège est
 * enregistré sous l'identité du siège. Remettre l'ancienne ligne
 * (`resolvedMachineId`/`resolvedWorkspace` comme défaut) fait échouer ces
 * tests : l'auteur enregistré redevient celui de la cible.
 *
 * @module tools/roosync/__tests__/dashboard-default-author-seat
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm } from 'fs/promises';
import * as path from 'path';
import * as os from 'os';

import { roosyncDashboard } from '../dashboard.js';

const testTmpBase = path.join(os.tmpdir(), 'dashboard-default-author-seat-');

describe('roosync_dashboard — auteur par défaut = siège appelant (#5236)', () => {
  let tmpDir: string;
  const SAVED: Record<string, string | undefined> = {};
  const SEAT = { machineId: 'myia-po-2026', workspace: 'roo-extensions' };

  beforeEach(async () => {
    tmpDir = await mkdtemp(testTmpBase);
    for (const k of ['ROOSYNC_SHARED_PATH', 'ROOSYNC_MACHINE_ID', 'ROOSYNC_WORKSPACE_ID', 'ROOSYNC_TRUSTED_CALLER_IDS']) {
      SAVED[k] = process.env[k];
    }
    process.env.ROOSYNC_SHARED_PATH = tmpDir;
    process.env.ROOSYNC_MACHINE_ID = SEAT.machineId;
    process.env.ROOSYNC_WORKSPACE_ID = SEAT.workspace;
    delete process.env.ROOSYNC_TRUSTED_CALLER_IDS;
  });

  afterEach(async () => {
    for (const [k, v] of Object.entries(SAVED)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('type workspace — append sans author vers le tableau d\'une autre lane → signé par le siège, pas par la cible', async () => {
    const res = await roosyncDashboard({
      action: 'append',
      type: 'workspace',
      workspace: 'other-lane',
      content: '#5236 — post vers le tableau d\'une autre lane, sans author',
    });
    expect(res.success).toBe(true);
    expect(res.key).toBe('workspace-other-lane');
    expect(res.authorResolution).toBe(`process-default: ${SEAT.machineId}|${SEAT.workspace}`);

    const read = await roosyncDashboard({
      action: 'read',
      type: 'workspace',
      workspace: 'other-lane',
      section: 'all',
    });
    const messages = read.data?.intercom?.messages ?? [];
    expect(messages).toHaveLength(1);
    // L'ancienne ligne donnait { machineId: 'myia-po-2026', workspace: 'other-lane' }.
    expect(messages[0].author).toMatchObject(SEAT);
    expect(messages[0].author.workspace).toBe(SEAT.workspace);
    expect(read.data?.lastModifiedBy).toMatchObject(SEAT);
  });

  it('type machine — append sans author vers le tableau d\'une autre machine → signé par le siège, pas par la machine cible', async () => {
    // Cible d'une autre machine : le gate #4135 exige qu'elle soit dans la
    // liste de confiance (règle préexistante, inchangée par #5236).
    process.env.ROOSYNC_TRUSTED_CALLER_IDS = 'myia-po-2027';
    const res = await roosyncDashboard({
      action: 'append',
      type: 'machine',
      machineId: 'myia-po-2027',
      content: '#5236 — post vers le tableau machine d\'une autre machine, sans author',
    });
    expect(res.success).toBe(true);
    expect(res.key).toBe('machine-myia-po-2027');
    expect(res.authorResolution).toBe(`process-default: ${SEAT.machineId}|${SEAT.workspace}`);

    const read = await roosyncDashboard({
      action: 'read',
      type: 'machine',
      machineId: 'myia-po-2027',
      section: 'all',
    });
    const messages = read.data?.intercom?.messages ?? [];
    expect(messages).toHaveLength(1);
    // L'ancienne ligne donnait { machineId: 'myia-po-2027', workspace: 'roo-extensions' }.
    expect(messages[0].author).toMatchObject(SEAT);
    expect(messages[0].author.machineId).toBe(SEAT.machineId);
    expect(read.data?.lastModifiedBy).toMatchObject(SEAT);
  });

  it('author explicite garde la priorité — même vers un tableau d\'une autre lane', async () => {
    process.env.ROOSYNC_TRUSTED_CALLER_IDS = 'myia-po-2027';
    const res = await roosyncDashboard({
      action: 'append',
      type: 'workspace',
      workspace: 'other-lane',
      content: '#5236 — author explicite',
      author: { machineId: 'myia-po-2027', workspace: 'other-lane' },
    });
    expect(res.success).toBe(true);
    expect(res.authorResolution).toBeUndefined();

    const read = await roosyncDashboard({
      action: 'read',
      type: 'workspace',
      workspace: 'other-lane',
      section: 'all',
    });
    const messages = read.data?.intercom?.messages ?? [];
    expect(messages[0].author).toMatchObject({ machineId: 'myia-po-2027', workspace: 'other-lane' });
  });

  it('write et update de statut sans author sur le tableau d\'une autre lane → lastModifiedBy = le siège', async () => {
    const w = await roosyncDashboard({
      action: 'write',
      type: 'workspace',
      workspace: 'other-lane',
      content: 'statut écrit sur le tableau d\'une autre lane',
    });
    expect(w.success).toBe(true);
    let read = await roosyncDashboard({ action: 'read', type: 'workspace', workspace: 'other-lane', section: 'all' });
    // L'ancienne ligne donnait { machineId: 'myia-po-2026', workspace: 'other-lane' }.
    expect(read.data?.lastModifiedBy?.workspace).toBe(SEAT.workspace);
    expect(read.data?.lastModifiedBy).toMatchObject(SEAT);

    const u = await roosyncDashboard({
      action: 'update',
      type: 'workspace',
      workspace: 'other-lane',
      section: 'status',
      content: 'statut mis à jour sur le tableau d\'une autre lane',
    });
    expect(u.success).toBe(true);
    read = await roosyncDashboard({ action: 'read', type: 'workspace', workspace: 'other-lane', section: 'all' });
    expect(read.data?.lastModifiedBy).toMatchObject(SEAT);
  });

  it('merge sans author d\'un tableau source vers le tableau d\'une autre lane → lastModifiedBy = le siège', async () => {
    // Source : le tableau du siège lui-même (workspace local), un message dedans.
    await roosyncDashboard({
      action: 'append',
      type: 'workspace',
      content: '#5236 — message du tableau source',
    });
    const srcKey = 'workspace-roo-extensions';
    const merged = await roosyncDashboard({
      action: 'merge',
      type: 'workspace',
      workspace: 'merge-target-lane',
      sourceKey: srcKey,
    });
    expect(merged.success).toBe(true);

    const read = await roosyncDashboard({
      action: 'read',
      type: 'workspace',
      workspace: 'merge-target-lane',
      section: 'all',
    });
    // L'ancienne ligne donnait { machineId: 'myia-po-2026', workspace: 'merge-target-lane' }.
    expect(read.data?.lastModifiedBy).toMatchObject(SEAT);
  });
});
