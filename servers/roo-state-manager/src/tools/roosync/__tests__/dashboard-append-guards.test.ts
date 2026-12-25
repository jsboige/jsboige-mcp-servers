/**
 * #5515 / #5016 (d) / #5177 — the append write path at the tool layer.
 *
 * - #5515: an append whose first line carries an `HH:MMZ` more than 2 minutes
 *   ahead of the store time SUCCEEDS, is persisted, and the response says it
 *   (`warning` + `message`). A past time says nothing.
 * - #5016 (d): a `[REPAIRED]` append without a readable `scope:` line
 *   SUCCEEDS, is persisted, and the response carries the template. A readable
 *   scope says nothing.
 * - #5177: `author.machineId` is normalized before it is stamped — the
 *   canonical value is what gets persisted; an unknown machine is refused with
 *   a message naming `author.machineId`, and nothing is written.
 * - #5753: a DATED instant of the first line is not a clock face — the post's
 *   own clock in ISO silences the scan, a relayed dated time is never a title.
 *
 * @module tools/roosync/__tests__/dashboard-append-guards
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm } from 'fs/promises';
import * as path from 'path';
import * as os from 'os';

import { roosyncDashboard, normalizeAuthorMachineId } from '../dashboard.js';

const testTmpBase = path.join(os.tmpdir(), 'dashboard-append-guards-');

/** `HH:MMZ` (UTC) of an instant shifted by `minutes` from now. */
function clockLabel(minutes: number): string {
  const d = new Date(Date.now() + minutes * 60 * 1000);
  return `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}Z`;
}

describe('roosync_dashboard append — #5515, #5016 (d), #5177', () => {
  let tmpDir: string;
  const SAVED: Record<string, string | undefined> = {};

  beforeEach(async () => {
    tmpDir = await mkdtemp(testTmpBase);
    for (const k of ['ROOSYNC_SHARED_PATH', 'ROOSYNC_MACHINE_ID', 'ROOSYNC_WORKSPACE_ID', 'ROOSYNC_TRUSTED_CALLER_IDS']) {
      SAVED[k] = process.env[k];
    }
    process.env.ROOSYNC_SHARED_PATH = tmpDir;
    process.env.ROOSYNC_MACHINE_ID = 'myia-ai-01';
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

  async function persisted(content: string) {
    const read = await roosyncDashboard({ action: 'read', type: 'workspace', section: 'all' });
    return (read.data?.intercom?.messages ?? []).find((m) => m.content === content);
  }

  it('#5515 — heure future dans le titre : avertissement ET message écrit', async () => {
    const content = `[DONE] ${clockLabel(10)} — rapport de fin de cycle`;
    const res = await roosyncDashboard({ action: 'append', type: 'workspace', tags: ['DONE'], content });
    expect(res.success).toBe(true);
    expect(res.warning).toContain('#5515');
    expect(res.message).toContain('#5515');
    expect(res.message).toContain('écrit quand même');
    expect(await persisted(content)).toBeDefined();
  });

  it('#5515 — heure passée : rien', async () => {
    const content = `[DONE] ${clockLabel(-10)} — rapport de fin de cycle`;
    const res = await roosyncDashboard({ action: 'append', type: 'workspace', tags: ['DONE'], content });
    expect(res.success).toBe(true);
    expect(res.warning ?? '').not.toContain('#5515');
    expect(res.message ?? '').not.toContain('#5515');
    expect(await persisted(content)).toBeDefined();
  });

  it('#5753 — l’horloge du post en instant daté + une échéance datée : rien, message écrit', async () => {
    // Le cas du 24/12 (po-2027) : l’horloge lue en ISO, l’échéance de connexion
    // citée avec sa date — l’avis #5515 ne doit nommer aucune des deux.
    const iso = new Date(Date.now() - 60_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
    const content = `[DONE] horloge lue ${iso} — relais : [LOGIN-DATE] 2027-01-16 14:41Z (23 j)`;
    const res = await roosyncDashboard({ action: 'append', type: 'workspace', tags: ['DONE'], content });
    expect(res.success).toBe(true);
    expect(res.warning ?? '').not.toContain('#5515');
    expect(res.message ?? '').not.toContain('#5515');
    expect(await persisted(content)).toBeDefined();
  });

  it('#5016 (d) — [REPAIRED] sans portée : avertissement avec gabarit ET message écrit', async () => {
    const content = '[REPAIRED] mcp muet, réparé après redémarrage du serveur';
    const res = await roosyncDashboard({ action: 'append', type: 'workspace', tags: ['REPAIRED'], content });
    expect(res.success).toBe(true);
    expect(res.warning).toContain('#5016');
    expect(res.warning).toContain('scope: <messageId | #NNNN | HH:MMZ>');
    expect(res.message).toContain('#5016');
    expect(await persisted(content)).toBeDefined();
  });

  it('#5016 (d) — [REPAIRED] avec portée lisible : rien', async () => {
    const content = '[REPAIRED] mcp muet, réparé\nscope: #4746';
    const res = await roosyncDashboard({ action: 'append', type: 'workspace', tags: ['REPAIRED'], content });
    expect(res.success).toBe(true);
    expect(res.warning ?? '').not.toContain('#5016');
    expect(res.message ?? '').not.toContain('#5016');
    expect(await persisted(content)).toBeDefined();
  });

  it('#5177 — casse normalisée : MYIA-AI-01 est écrit myia-ai-01', async () => {
    const content = '[INFO] casse de l’auteur';
    const res = await roosyncDashboard({
      action: 'append', type: 'workspace', tags: ['INFO'], content,
      author: { machineId: 'MYIA-AI-01', workspace: 'roo-extensions' },
    });
    expect(res.success).toBe(true);
    expect((await persisted(content))?.author.machineId).toBe('myia-ai-01');
  });

  it('#5177 — préfixe doublé : myia-ai-01:myia-ai-01:roo-extensions est écrit myia-ai-01', async () => {
    const content = '[INFO] préfixe doublé';
    const res = await roosyncDashboard({
      action: 'append', type: 'workspace', tags: ['INFO'], content,
      author: { machineId: 'myia-ai-01:myia-ai-01:roo-extensions', workspace: 'roo-extensions' },
    });
    expect(res.success).toBe(true);
    expect((await persisted(content))?.author.machineId).toBe('myia-ai-01');
  });

  it('#5177 — alias court : ai-01 est écrit myia-ai-01', async () => {
    const content = '[INFO] alias court';
    const res = await roosyncDashboard({
      action: 'append', type: 'workspace', tags: ['INFO'], content,
      author: { machineId: 'ai-01', workspace: 'roo-extensions' },
    });
    expect(res.success).toBe(true);
    expect((await persisted(content))?.author.machineId).toBe('myia-ai-01');
  });

  it('#5177 — machine inconnue : refus qui nomme author.machineId, rien d’écrit', async () => {
    const content = '[INFO] machine inconnue';
    const run = roosyncDashboard({
      action: 'append', type: 'workspace', tags: ['INFO'], content,
      author: { machineId: 'myia-fantome', workspace: 'roo-extensions' },
    });
    await expect(run).rejects.toThrow(/author\.machineId/);
    await expect(run).rejects.toThrow(/myia-fantome/);
    await expect(run).rejects.toThrow(/#4135/);
    expect(await persisted(content)).toBeUndefined();
  });

  it('#5177 — auteur vide : refus qui nomme author.machineId', async () => {
    await expect(roosyncDashboard({
      action: 'append', type: 'workspace', tags: ['INFO'], content: '[INFO] auteur vide',
      author: { machineId: '', workspace: 'roo-extensions' },
    })).rejects.toThrow(/author\.machineId/);
  });

  it('#5177 — normalizeAuthorMachineId : pure, formes mesurées', () => {
    expect(normalizeAuthorMachineId('po-2024:claudish')).toEqual({ ok: true, value: 'myia-po-2024', corrected: true });
    expect(normalizeAuthorMachineId('MYIA-PO-2023')).toEqual({ ok: true, value: 'myia-po-2023', corrected: true });
    expect(normalizeAuthorMachineId('myia-web2')).toEqual({ ok: true, value: 'myia-web2', corrected: false });
    expect(normalizeAuthorMachineId('')).toMatchObject({ ok: false });
    expect(normalizeAuthorMachineId('d:/dev/roo-extensions')).toMatchObject({ ok: false });
    expect(normalizeAuthorMachineId('myia-fantome')).toMatchObject({ ok: false });
  });
});
