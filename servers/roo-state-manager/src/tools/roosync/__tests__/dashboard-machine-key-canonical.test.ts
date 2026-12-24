/**
 * roo-extensions#5139 — une écriture sous une clé `machine` alias est
 * refusée, la clé canonique nommée dans le message (volet 2 du point 4 du
 * 05/12 17:56Z, commentaire 7442660998).
 *
 * `buildDashboardKey('machine', …)` rend `machine-<id>` tel quel : un alias
 * court (`ai-01`), une graphie de casse (`MYIA-PO-2023`) ou une faute de
 * frappe (`myia-po-204`) créait une clé parasite à côté de la clé canonique
 * — 8 alias relevés le 05/12 dans le store, dont un écrit le 03/12 par un
 * processus qui écrivait encore `machineId: "ai-01"`.
 *
 * Le critère du 05/12, tel quel : « un test écrit sous `machine-ai-01` et
 * reçoit un refus contenant `machine-myia-ai-01` ».
 *
 * Périmètre : `append` / `write` / `update` sur `type: "machine"`, y compris
 * par cible de cross-post. `read` n'est pas concerné (filtre cross-machine
 * légitime) ; `merge` / `scrub` / `delete` restent des gestes opérateur —
 * le volet 1 (inventaire + `merge` des 8 paires) doit rester possible.
 * Admissibilité : flotte + `ROO_FLEET_ROSTER` + machine locale du process +
 * entrées machine-entière de `ROOSYNC_TRUSTED_CALLER_IDS` — l'admissibilité
 * du stamp d'auteur (#5177).
 *
 * @module tools/roosync/__tests__/dashboard-machine-key-canonical
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as path from 'path';
import * as os from 'os';
import { mkdtemp, readdir, rm } from 'fs/promises';

const { listKeysSpy, pgReadSpy, listRetiredSpy } = vi.hoisted(() => ({
  listKeysSpy: vi.fn(),
  pgReadSpy: vi.fn(),
  listRetiredSpy: vi.fn(),
}));

vi.mock('../../../services/unified-store/roosync-dashboard-store.js', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    listRooSyncDashboardKeysFromPg: listKeysSpy,
    readDashboardFromPg: pgReadSpy,
    listRetiredDashboardKeys: listRetiredSpy,
  };
});

import {
  roosyncDashboard,
  machineKeyRefusal,
  machineIdsAdmissibleForKey,
  foldedMachineId,
} from '../dashboard.js';

const testTmpBase = path.join(os.tmpdir(), 'dashboard-machine-key-canonical-');

/** Les 8 alias relevés le 05/12 (commentaire 7442660998), forme → clé canonique. */
const MEASURED_ALIASES: ReadonlyArray<{ written: string; canonical: string }> = [
  { written: 'ai-01', canonical: 'machine-myia-ai-01' },
  { written: 'po-2023', canonical: 'machine-myia-po-2023' },
  { written: 'po-2026', canonical: 'machine-myia-po-2026' },
  { written: 'MYIA-PO-2023', canonical: 'machine-myia-po-2023' },
  { written: 'MYIA-PO-2027', canonical: 'machine-myia-po-2027' },
  { written: 'MYIA-PO-2028', canonical: 'machine-myia-po-2028' },
  // fautes de frappe du même relevé : aucune normalisation de casse ne les répare
  { written: 'myia-po-204', canonical: '' },
  { written: 'myia-po-203', canonical: '' },
];

describe('roosync_dashboard — clé machine alias refusée (#5139)', () => {
  let tmpDir: string;
  const SAVED: Record<string, string | undefined> = {};

  beforeEach(async () => {
    tmpDir = await mkdtemp(testTmpBase);
    for (const k of ['ROOSYNC_SHARED_PATH', 'ROOSYNC_MACHINE_ID', 'ROOSYNC_WORKSPACE_ID', 'ROOSYNC_TRUSTED_CALLER_IDS', 'ROO_FLEET_ROSTER']) {
      SAVED[k] = process.env[k];
    }
    process.env.ROOSYNC_SHARED_PATH = tmpDir;
    process.env.ROOSYNC_MACHINE_ID = 'myia-po-2024';
    process.env.ROOSYNC_WORKSPACE_ID = 'roo-extensions';
    delete process.env.ROOSYNC_TRUSTED_CALLER_IDS;
    delete process.env.ROO_FLEET_ROSTER;
    listKeysSpy.mockReset().mockResolvedValue(null);
    pgReadSpy.mockReset().mockResolvedValue(null);
    listRetiredSpy.mockReset().mockResolvedValue(new Set<string>());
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

  const append = (machineId: string | undefined, extra: Record<string, unknown> = {}) =>
    roosyncDashboard({
      action: 'append',
      type: 'machine',
      ...(machineId === undefined ? {} : { machineId }),
      content: `#5139 — ${machineId ?? 'default'}`,
      ...extra,
    });

  // ─── Le critère du 05/12, tel quel ────────────────────────────────

  it('un test écrit sous machine-ai-01 reçoit un refus contenant machine-myia-ai-01', async () => {
    const res = await append('ai-01');
    expect(res.success).toBe(false);
    expect(res.message).toContain('machine-myia-ai-01');
    expect(res.key).toBe('machine-myia-ai-01');
    expect(await dashboardFiles()).toEqual([]);
  });

  it.each(MEASURED_ALIASES.filter(a => a.canonical))(
    'refuse la forme $written et nomme $canonical',
    async ({ written, canonical }) => {
      const res = await append(written);
      expect(res.success).toBe(false);
      expect(res.message).toContain(canonical);
      expect(res.key).toBe(canonical);
      expect(await dashboardFiles()).toEqual([]);
    }
  );

  it.each(MEASURED_ALIASES.filter(a => !a.canonical))(
    'refuse la faute de frappe $written, sans clé canonique à proposer',
    async ({ written }) => {
      const res = await append(written);
      expect(res.success).toBe(false);
      expect(res.message).toContain('n\'est pas une machine de la flotte');
      expect(res.message).toContain('myia-po-2024');
      expect(res.key).toBe(`machine-${written}`);
      expect(await dashboardFiles()).toEqual([]);
    }
  );

  it('le refus nomme la clé qui aurait été créée ET la clé canonique', async () => {
    const res = await append('ai-01');
    expect(res.message).toContain('machine-ai-01');
    expect(res.message).toContain('machine-myia-ai-01');
  });

  // ─── Formes dérivées, non relevées mais de la même famille ───────

  it.each([
    ['machine-ai-01', 'machine-myia-ai-01'],
    ['Myia-Po-2024', 'machine-myia-po-2024'],
    ['po-2024-win32-x64', 'machine-myia-po-2024'],
    ['AI-01', 'machine-myia-ai-01'],
  ])('refuse %s et nomme %s', async (written, canonical) => {
    const res = await append(written);
    expect(res.success).toBe(false);
    expect(res.message).toContain(canonical);
    expect(await dashboardFiles()).toEqual([]);
  });

  // ─── Les formes canoniques passent ───────────────────────────────

  it('une machine canonique de la flotte écrit son tableau', async () => {
    const res = await append('myia-po-2024');
    expect(res.success).toBe(true);
    expect(res.key).toBe('machine-myia-po-2024');
    expect(await dashboardFiles()).toContain('machine-myia-po-2024.md');
  });

  it('une autre machine de la flotte, postée avec un auteur local, écrit son tableau', async () => {
    const res = await append('myia-po-2027', {
      author: { machineId: 'myia-po-2024', workspace: 'roo-extensions' },
    });
    expect(res.success).toBe(true);
    expect(res.key).toBe('machine-myia-po-2027');
  });

  it('un siège hors roster écrit son propre tableau (identité de l\'hôte)', async () => {
    process.env.ROOSYNC_MACHINE_ID = 'myia-po-2029';
    const res = await append(undefined);
    expect(res.success).toBe(true);
    expect(res.key).toBe('machine-myia-po-2029');
  });

  it('une machine ajoutée au roster n\'est pas refusée, ni par son alias court', async () => {
    process.env.ROO_FLEET_ROSTER = 'myia-po-2029';
    const alias = await append('po-2029');
    expect(alias.success).toBe(false);
    expect(alias.message).toContain('machine-myia-po-2029');
    const canonical = await append('myia-po-2029', {
      author: { machineId: 'myia-po-2024', workspace: 'roo-extensions' },
    });
    expect(canonical.success).toBe(true);
    expect(canonical.key).toBe('machine-myia-po-2029');
  });

  it('l\'identité de l\'hôte aliasée est refusée elle aussi (fail-closed)', async () => {
    process.env.ROOSYNC_MACHINE_ID = 'po-2024';
    const res = await append(undefined);
    expect(res.success).toBe(false);
    expect(res.message).toContain('machine-myia-po-2024');
    expect(await dashboardFiles()).toEqual([]);
  });

  it('une machine Trusted hors flotte (entrée machine-entière) est admissible', async () => {
    process.env.ROOSYNC_TRUSTED_CALLER_IDS = 'myia-po-2029,myia-po-2028:roo-extensions';
    const res = await append('myia-po-2029', {
      author: { machineId: 'myia-po-2024', workspace: 'roo-extensions' },
    });
    expect(res.success).toBe(true);
    expect(res.key).toBe('machine-myia-po-2029');
  });

  it('sans le roster ni une entrée Trusted, une machine hors flotte reste refusée', async () => {
    const res = await append('myia-po-2029', {
      author: { machineId: 'myia-po-2024', workspace: 'roo-extensions' },
    });
    expect(res.success).toBe(false);
    expect(res.message).toContain('n\'est pas une machine de la flotte');
    expect(await dashboardFiles()).toEqual([]);
  });

  // ─── write et update : mêmes formes, même refus ─────────────────

  it('write et update refusent aussi', async () => {
    const viaWrite = await roosyncDashboard({
      action: 'write', type: 'machine', machineId: 'ai-01', content: '#5139 — write',
    });
    expect(viaWrite.success).toBe(false);
    expect(viaWrite.message).toContain('machine-myia-ai-01');

    const viaUpdate = await roosyncDashboard({
      action: 'update', type: 'machine', machineId: 'po-2023', section: 'status', content: '#5139 — update',
    });
    expect(viaUpdate.success).toBe(false);
    expect(viaUpdate.message).toContain('machine-myia-po-2023');

    expect(await dashboardFiles()).toEqual([]);
  });

  // ─── Hors périmètre : nom vide, read, merge, delete ─────────────

  it('un machineId vide reste refusé par la garde de clé vide (#3537), pas par celle-ci', async () => {
    await expect(append('')).rejects.toThrow(/nom vide/u);
    expect(await dashboardFiles()).toEqual([]);
  });

  it('read n\'est pas concerné : la lecture d\'une clé aliasée n\'est pas refusée', async () => {
    const res = await roosyncDashboard({ action: 'read', type: 'machine', machineId: 'ai-01', section: 'all' });
    // la clé est absente du store de test : la réponse dit l'absence, jamais le refus #5139
    expect(res.key).toBe('machine-ai-01');
    expect(JSON.stringify(res)).not.toContain('#5139');
    expect(JSON.stringify(res)).not.toContain('REFUSÉ');
  });

  it('merge n\'est pas concerné : la réparation du volet 1 reste possible', async () => {
    const res = await roosyncDashboard({
      action: 'merge', type: 'machine', machineId: 'ai-01',
      sourceKey: 'machine-ai-01', targetKey: 'machine-myia-ai-01',
      author: { machineId: 'myia-po-2024', workspace: 'roo-extensions' },
    });
    expect(JSON.stringify(res)).not.toContain('#5139');
  });

  it('delete n\'est pas concerné', async () => {
    const res = await roosyncDashboard({ action: 'delete', type: 'machine', machineId: 'ai-01' });
    expect(JSON.stringify(res)).not.toContain('#5139');
  });

  // ─── Cross-post : mêmes règles, par cible ────────────────────────

  it('cross-post : une cible aliasée est refusée, l\'append primaire passe', async () => {
    const res = await append('myia-po-2024', {
      crossPost: [
        { type: 'machine', machineId: 'ai-01' },
        { type: 'machine', machineId: 'myia-po-2027' },
      ],
    });
    expect(res.success).toBe(true);
    expect(res.key).toBe('machine-myia-po-2024');
    const cp = res.crossPost ?? [];
    expect(cp[0]).toMatchObject({ key: 'machine-myia-ai-01', ok: false });
    expect(cp[0].error).toContain('machine-myia-ai-01');
    expect(cp[1]).toMatchObject({ key: 'machine-myia-po-2027', ok: true });
  });
});

describe('#5139 — fonction pure de la garde', () => {
  const ADMISSIBLE = new Set([
    'myia-ai-01', 'myia-po-2023', 'myia-po-2024', 'myia-po-2025',
    'myia-po-2026', 'myia-po-2027', 'myia-po-2028', 'myia-web1', 'myia-web2',
  ]);

  it.each([
    ['myia-po-2024', null],
    ['ai-01', 'alias'],
    ['po-2023', 'alias'],
    ['web2', 'alias'],
    ['po-2028', 'alias'],
    ['machine-ai-01', 'alias'],
    ['MYIA-PO-2023', 'alias'],
    ['Myia-Po-2024', 'alias'],
    ['po-2024-win32-x64', 'alias'],
    ['myia-po-204', 'unknown'],
    ['myia-po-203', 'unknown'],
    ['myia-po-2029', 'unknown'],
    ['nano', 'unknown'],
    // un nom vide n'est pas un alias : la garde de clé vide (#3537) le refuse
    ['', null],
  ])('machineKeyRefusal(%j) = %s', (written, expected) => {
    const refusal = machineKeyRefusal(written, ADMISSIBLE);
    expect(refusal?.form ?? null).toBe(expected);
  });

  it('la forme alias nomme la machine canonique', () => {
    const refusal = machineKeyRefusal('ai-01', ADMISSIBLE)!;
    expect(refusal.form).toBe('alias');
    expect(refusal.form === 'alias' && refusal.canonicalMachineId).toBe('myia-ai-01');
    expect(refusal.refusedKey).toBe('machine-ai-01');
  });

  it('la forme inconnue liste les machines admissibles', () => {
    const refusal = machineKeyRefusal('myia-po-204', ADMISSIBLE)!;
    expect(refusal.form).toBe('unknown');
    expect(refusal.form === 'unknown' && refusal.knownMachineIds).toContain('myia-po-2024');
  });

  it('foldedMachineId retire le préfixe machine- et le suffixe plateforme', () => {
    expect(foldedMachineId('machine-ai-01')).toBe('ai-01');
    expect(foldedMachineId('po-2024-win32-x64')).toBe('po-2024');
    expect(foldedMachineId('myia-po-2024')).toBe('myia-po-2024');
  });

  it('machineIdsAdmissibleForKey contient la machine locale du process', () => {
    process.env.ROOSYNC_MACHINE_ID = 'myia-po-2024';
    expect(machineIdsAdmissibleForKey().has('myia-po-2024')).toBe(true);
    expect(machineIdsAdmissibleForKey().has('myia-po-2027')).toBe(true);
  });
});
