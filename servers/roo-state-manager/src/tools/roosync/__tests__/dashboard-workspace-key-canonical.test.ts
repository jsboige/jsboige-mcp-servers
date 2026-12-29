/**
 * roo-extensions#5140 — clés de workspace refusées à l'écriture, la clé
 * attendue dans le message (revue ai-01 du 23/12 sur ms#2375).
 *
 * Deux formes sont refusées sur un `append`, `write` ou `update` de tableau
 * `workspace` — et par cible de cross-post :
 *   - un nom de dossier de projet Claude (`<lettre>--…`), avec pour clé
 *     attendue la plus longue clé existante dont le nom termine la valeur
 *     reçue après un `-`, sans la casse ;
 *   - la casse jumelle d'une clé existante : de deux clés qui ne diffèrent
 *     que par la casse, les accents ou un séparateur, la plus récemment
 *     écrite est la bonne.
 * Les autres valeurs (chemin, `%3A`, `machine:workspace`, `workspace-<x>`)
 * restent repliées, sans refus ; la réponse nomme la clé écrite. Une clé
 * réellement neuve reste permise. `read` n'est pas concerné. Garde muette
 * ou en échec = fail-open. Pas de fusion des anciennes clés.
 *
 * La fixture tient le store réel du 23/12 (85 clés `workspace` datées,
 * servies côté PG : deux casse d'une même paire ne cohabitent pas sur NTFS),
 * pour que le compte des refus soit le compte des jumelles.
 *
 * @module tools/roosync/__tests__/dashboard-workspace-key-canonical
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as path from 'path';
import * as os from 'os';
import { fileURLToPath } from 'url';
import { readFileSync } from 'fs';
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
  expectedKeysForProjectFolderName,
  isProjectFolderName,
  orderByLastWrite,
  workspaceIdentity,
} from '../dashboard.js';

/**
 * Store réel du 23/12 : les 85 clés `workspace` de `roosync_dashboard list`
 * (07:40Z), clé → `lastModified`. Les 10 noms de dossier de projet et les 5
 * casse jumelles de la table ci-dessous y sont des clés.
 */
const LIVE_STORE = JSON.parse(
  readFileSync(
    path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'workspace-keys-20261223.json'),
    'utf-8'
  )
) as { keys: Record<string, string> };

type Form = 'project-folder' | 'case-twin';

/** Les 15 noms jumeaux de l'issue, avec la clé attendue. */
const TWINS: ReadonlyArray<{ name: string; form: Form; expected: string }> = [
  { name: 'd--roo-extensions', form: 'project-folder', expected: 'workspace-roo-extensions' },
  { name: 'd--CoursIA', form: 'project-folder', expected: 'workspace-CoursIA' },
  { name: 'd--Dev-Argumentum', form: 'project-folder', expected: 'workspace-Argumentum' },
  { name: 'c--dev-CoursIA', form: 'project-folder', expected: 'workspace-CoursIA' },
  { name: 'c--dev-Argumentum', form: 'project-folder', expected: 'workspace-Argumentum' },
  { name: 'g--Mon-Drive-Maintenance', form: 'project-folder', expected: 'workspace-Maintenance' },
  { name: 'g--Mon-Drive-CoursIA', form: 'project-folder', expected: 'workspace-CoursIA' },
  { name: 'g--Mon-Drive-MyIA-Comptes-Aricie-Safari', form: 'project-folder', expected: 'workspace-Safari' },
  { name: 'd--claudish', form: 'project-folder', expected: 'workspace-claudish' },
  { name: 'd--dev-claudish', form: 'project-folder', expected: 'workspace-claudish' },
  { name: 'maintenance', form: 'case-twin', expected: 'workspace-Maintenance' },
  { name: 'livresagites', form: 'case-twin', expected: 'workspace-LivresAgités' },
  { name: 'NanoClaw', form: 'case-twin', expected: 'workspace-nanoclaw' },
  { name: 'epita', form: 'case-twin', expected: 'workspace-Epita' },
  { name: 'iis-management', form: 'case-twin', expected: 'workspace-IISManagement' },
];

/** Le 16e nom du recensement : un vrai chemin, dont le nom de répertoire est la bonne clé. */
const AGENT_PATH = '/workspace/agent/.claude-fragments/../../agent';

/** Les quatre formes qui restent repliées, telles qu'elles ont été mesurées dans le store. */
const FOLDED: ReadonlyArray<{ name: string; workspace: string; key: string }> = [
  { name: 'chemin Windows', workspace: 'd:\\CoursIA', key: 'workspace-CoursIA' },
  { name: 'chemin POSIX', workspace: AGENT_PATH, key: 'workspace-agent' },
  { name: '%3A', workspace: 'myia-po-2025%3ACoursIA-2', key: 'workspace-CoursIA-2' },
  { name: 'machine:workspace', workspace: 'myia-po-2025:CoursIA-2', key: 'workspace-CoursIA-2' },
  { name: 'workspace-<x>', workspace: 'workspace-Argumentum', key: 'workspace-Argumentum' },
];

const testTmpBase = path.join(os.tmpdir(), 'dashboard-workspace-key-canonical-');

/** Fixture PG : un dashboard complet pour une clé (shape mapRowsToDashboard). */
function pgDashboard(key: string, lastModified: string) {
  return {
    type: 'workspace',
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

describe('roosync_dashboard — clés de workspace non canoniques (#5140)', () => {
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
    // défaut : PG muet, aucune clé retirée — le disque (vide) décide seul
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

  /** Les 85 clés dans PG, aucun fichier sur disque (le miroir fichier est coupé). */
  function useLiveStore(): void {
    listKeysSpy.mockResolvedValue(Object.keys(LIVE_STORE.keys));
    pgReadSpy.mockImplementation(async (key: string) => {
      const lastModified = LIVE_STORE.keys[key];
      return lastModified ? pgDashboard(key, lastModified) : null;
    });
  }

  const append = (workspace: string, extra: Record<string, unknown> = {}) =>
    roosyncDashboard({ action: 'append', type: 'workspace', workspace, content: `#5140 — ${workspace}`, ...extra });

  // ─── La fixture tient les vraies paires ──────────────────────────

  it('la fixture tient les 85 clés du store réel, dont chacune des 15 jumelles', () => {
    expect(Object.keys(LIVE_STORE.keys)).toHaveLength(85);
    for (const twin of TWINS) {
      expect(LIVE_STORE.keys[`workspace-${twin.name}`], twin.name).toBeTruthy();
    }
    expect(LIVE_STORE.keys['workspace-agent']).toBeTruthy();
  });

  it('recensement : rejouer les 16 noms donne 15 refus (un par jumelle) et 1 pli', async () => {
    useLiveStore();
    const refused: string[] = [];
    const folded: string[] = [];
    for (const name of [...TWINS.map(t => t.name), AGENT_PATH]) {
      const res = await append(name);
      if (res.success) folded.push(`${name} → ${res.key}`);
      else refused.push(name);
    }
    expect(refused.sort()).toEqual(TWINS.map(t => t.name).sort());
    expect(folded).toEqual([`${AGENT_PATH} → workspace-agent`]);
    expect(await dashboardFiles()).toEqual(['workspace-agent.md']);
  });

  // ─── Un test par nom : noms de dossier de projet Claude ─────────

  it.each(TWINS.filter(t => t.form === 'project-folder'))(
    'refuse le nom de dossier de projet $name et nomme $expected',
    async ({ name, expected }) => {
      useLiveStore();
      const res = await append(name);
      expect(res.success).toBe(false);
      expect(res.key).toBe(expected);
      expect(res.message).toContain(expected);
      expect(res.message).toContain(`workspace '${expected.slice('workspace-'.length)}'`);
      expect(await dashboardFiles()).not.toContain(`workspace-${name}.md`);
    }
  );

  it('un nom de dossier de projet sans clé qui corresponde est refusé tout autant : le message demande le nom du répertoire', async () => {
    useLiveStore();
    const res = await append('x--nowhere');
    expect(res.success).toBe(false);
    expect(res.key).toBe('workspace-x--nowhere');
    expect(res.message).toContain('nom du répertoire');
    expect(await dashboardFiles()).toEqual([]);
  });

  it('une jumelle n\'est jamais la clé attendue d\'une autre', async () => {
    useLiveStore();
    const res = await append('x--d--dev-claudish');
    expect(res.success).toBe(false);
    expect(res.key).toBe('workspace-claudish');
    expect(res.message).not.toContain('workspace-d--dev-claudish');
  });

  // ─── Un test par nom : casse jumelle d'une clé existante ─────────

  it.each(TWINS.filter(t => t.form === 'case-twin'))(
    'refuse la casse jumelle $name et nomme $expected, la plus récemment écrite',
    async ({ name, expected }) => {
      useLiveStore();
      const res = await append(name);
      expect(res.success).toBe(false);
      expect(res.key).toBe(expected);
      expect(res.message).toContain(expected);
      expect(await dashboardFiles()).not.toContain(`workspace-${name}.md`);
    }
  );

  it.each(['Maintenance', 'nanoclaw', 'Epita', 'IISManagement', 'LivresAgités'])(
    'accepte %s : la plus récemment écrite de deux clés qui ne diffèrent que par la casse',
    async (name) => {
      useLiveStore();
      const res = await append(name);
      expect(res.success).toBe(true);
      expect(res.key).toBe(`workspace-${name}`);
      expect(res.message).not.toContain('REFUSÉ');
    }
  );

  it('une casse qui n\'existe pas, dans un groupe de deux clés, est refusée avec la plus récente en tête', async () => {
    useLiveStore();
    const res = await append('MAINTENANCE');
    expect(res.success).toBe(false);
    expect(res.key).toBe('workspace-Maintenance');
    expect(res.message).toContain('workspace-Maintenance');
    expect(res.message).toContain('workspace-maintenance');
  });

  it('une seule clé existe : toute autre casse est refusée avec cette clé pour attendue', async () => {
    expect((await append('Maintenance')).success).toBe(true);
    const res = await append('maintenance');
    expect(res.success).toBe(false);
    expect(res.key).toBe('workspace-Maintenance');
    expect(res.message).toContain('workspace-Maintenance');
    expect(await dashboardFiles()).toEqual(['workspace-Maintenance.md']);
  });

  // ─── Les quatre formes repliées : pas de refus, la clé écrite est nommée ──

  it.each(FOLDED)(
    'replie la forme $name sur $key sans refus et nomme la clé écrite',
    async ({ workspace, key }) => {
      useLiveStore();
      const res = await append(workspace);
      expect(res.success).toBe(true);
      expect(res.key).toBe(key);
      expect(res.message).toContain(`Clé écrite : '${key}'`);
      expect(await dashboardFiles()).toContain(`${key}.md`);
    }
  );

  it('ne nomme pas la clé quand la valeur reçue est déjà le nom du workspace', async () => {
    useLiveStore();
    const res = await append('CoursIA');
    expect(res.success).toBe(true);
    expect(res.key).toBe('workspace-CoursIA');
    expect(res.message).not.toContain('Clé écrite');
  });

  it('write et update replient de même et nomment la clé écrite', async () => {
    useLiveStore();
    const viaWrite = await roosyncDashboard({
      action: 'write', type: 'workspace', workspace: 'd:\\CoursIA', content: '#5140 — write chemin',
    });
    expect(viaWrite.success).toBe(true);
    expect(viaWrite.key).toBe('workspace-CoursIA');
    expect(viaWrite.message).toContain("Clé écrite : 'workspace-CoursIA'");

    const viaUpdate = await roosyncDashboard({
      action: 'update', type: 'workspace', workspace: 'workspace-Argumentum', section: 'status', content: '#5140 — update préfixe',
    });
    expect(viaUpdate.success).toBe(true);
    expect(viaUpdate.key).toBe('workspace-Argumentum');
    expect(viaUpdate.message).toContain("Clé écrite : 'workspace-Argumentum'");
  });

  it('refuse aussi sur write et update (mêmes formes, même clé attendue)', async () => {
    useLiveStore();
    const viaWrite = await roosyncDashboard({
      action: 'write', type: 'workspace', workspace: 'd--dev-claudish', content: '#5140 — write dossier de projet',
    });
    expect(viaWrite.success).toBe(false);
    expect(viaWrite.key).toBe('workspace-claudish');

    const viaUpdate = await roosyncDashboard({
      action: 'update', type: 'workspace', workspace: 'maintenance', section: 'status', content: '#5140 — update casse jumelle',
    });
    expect(viaUpdate.success).toBe(false);
    expect(viaUpdate.key).toBe('workspace-Maintenance');
    expect(await dashboardFiles()).toEqual([]);
  });

  // ─── Une clé réellement neuve reste permise ──────────────────────

  it('accepte une clé workspace réellement neuve, avec le store réel en face', async () => {
    useLiveStore();
    const res = await append('Brand-New-Workspace');
    expect(res.success).toBe(true);
    expect(res.key).toBe('workspace-Brand-New-Workspace');
    expect(await dashboardFiles()).toContain('workspace-Brand-New-Workspace.md');
  });

  it('un tableau établi sur disque ne questionne pas PG ; une clé absente du disque, si', async () => {
    expect((await append('Maintenance')).success).toBe(true);
    listKeysSpy.mockClear();

    await append('Maintenance');
    expect(listKeysSpy).not.toHaveBeenCalled();

    await append('maintenance');
    expect(listKeysSpy).toHaveBeenCalledTimes(1);
  });

  // ─── read n'est pas concerné ─────────────────────────────────────

  it.each(['maintenance', 'd--dev-claudish', 'workspace-Maintenance'])(
    'ne refuse pas la lecture (read) avec %s',
    async (workspace) => {
      useLiveStore();
      const res = await roosyncDashboard({ action: 'read', type: 'workspace', workspace, section: 'all' });
      expect(res.success).toBe(true);
    }
  );

  // ─── Fail-open ───────────────────────────────────────────────────

  it('PG muet : une jumelle que le disque ne montre pas ne bloque pas l\'écriture', async () => {
    const res = await append('maintenance');
    expect(res.success).toBe(true);
    expect(res.key).toBe('workspace-maintenance');
  });

  it('PG en échec : un nom de dossier de projet reste refusé, le disque seul répond', async () => {
    useLiveStore();
    listKeysSpy.mockRejectedValue(new Error('PG down'));
    const res = await append('d--dev-claudish');
    expect(res.success).toBe(false);
    expect(res.key).toBe('workspace-d--dev-claudish');
    expect(res.message).toContain('nom du répertoire');
  });

  it('garde en échec : l\'écriture passe', async () => {
    useLiveStore();
    listRetiredSpy.mockRejectedValue(new Error('PG down'));
    const res = await append('d--dev-claudish');
    expect(res.success).toBe(true);
    expect(res.key).toBe('workspace-d--dev-claudish');
  });

  it('date de dernière écriture inconnue pour un membre : pas de refus', async () => {
    useLiveStore();
    pgReadSpy.mockImplementation(async (key: string) =>
      key === 'workspace-maintenance' ? null : pgDashboard(key, LIVE_STORE.keys[key]));
    const res = await append('maintenance');
    expect(res.success).toBe(true);
    expect(res.key).toBe('workspace-maintenance');
  });

  it('deux clés écrites à la même date : pas de refus', async () => {
    useLiveStore();
    const read = pgReadSpy.getMockImplementation()!;
    pgReadSpy.mockImplementation(async (key: string) => {
      const dashboard = await read(key);
      return dashboard ? { ...dashboard, lastModified: '2026-12-10T10:00:00.000Z' } : null;
    });
    const res = await append('maintenance');
    expect(res.success).toBe(true);
  });

  it('un groupe de deux clés à date inconnue refuse la casse absente en nommant les deux', async () => {
    useLiveStore();
    pgReadSpy.mockImplementation(async (key: string) =>
      key === 'workspace-maintenance' ? null : pgDashboard(key, LIVE_STORE.keys[key]));
    const res = await append('MAINTENANCE');
    expect(res.success).toBe(false);
    expect(res.message).toContain('workspace-Maintenance');
    expect(res.message).toContain('workspace-maintenance');
  });

  // ─── Clés retirées (#3782) ────────────────────────────────────────

  it('écriture primaire sur une clé retirée : la garde ne refuse pas, la redirection décide', async () => {
    useLiveStore();
    listRetiredSpy.mockResolvedValue(new Set(['workspace-maintenance']));
    const res = await append('maintenance');
    expect(res.success).toBe(true);
    expect(res.key).toBe('workspace-maintenance');
  });

  it('une clé retirée n\'est jamais la clé attendue', async () => {
    useLiveStore();
    listRetiredSpy.mockResolvedValue(new Set(['workspace-maintenance']));
    const res = await append('MAINTENANCE');
    expect(res.success).toBe(false);
    expect(res.message).toContain('workspace-Maintenance');
    expect(res.message).not.toContain('workspace-maintenance');
  });

  it('la casse jumelle d\'une clé retirée n\'a plus de jumelle : elle passe', async () => {
    useLiveStore();
    listRetiredSpy.mockResolvedValue(new Set(['workspace-Maintenance']));
    const res = await append('maintenance');
    expect(res.success).toBe(true);
    expect(res.key).toBe('workspace-maintenance');
  });

  // ─── Cross-post : mêmes règles, par cible ────────────────────────

  it('refuse une cible non canonique sans faire échouer l\'append primaire, nomme la clé écrite d\'une cible repliée', async () => {
    useLiveStore();
    const res = await append('roo-extensions', {
      crossPost: [
        { type: 'workspace', workspace: 'maintenance' },
        { type: 'workspace', workspace: 'd--dev-claudish' },
        { type: 'workspace', workspace: 'd:\\CoursIA' },
        { type: 'workspace', workspace: 'CoursIA' },
      ],
    });
    expect(res.success).toBe(true);
    expect(res.key).toBe('workspace-roo-extensions');
    const cp = res.crossPost ?? [];
    expect(cp.map(r => [r.key, r.ok])).toEqual([
      ['workspace-Maintenance', false],
      ['workspace-claudish', false],
      ['workspace-CoursIA', true],
      ['workspace-CoursIA', true],
    ]);
    expect(cp[0].error).toContain('workspace-Maintenance');
    expect(cp[1].error).toContain('workspace-claudish');
    expect(cp[2].note).toContain("Clé écrite : 'workspace-CoursIA'");
    expect(cp[3].note).toBeUndefined();
    expect(await dashboardFiles()).not.toContain('workspace-maintenance.md');
    expect(await dashboardFiles()).not.toContain('workspace-d--dev-claudish.md');
  });

  it('cross-post sur une clé retirée : refus quand même (un cross-post ne redirige pas)', async () => {
    useLiveStore();
    listRetiredSpy.mockResolvedValue(new Set(['workspace-maintenance']));
    const res = await append('roo-extensions', {
      crossPost: [{ type: 'workspace', workspace: 'maintenance' }],
    });
    expect(res.success).toBe(true);
    expect(res.crossPost?.[0]).toMatchObject({ key: 'workspace-Maintenance', ok: false });
  });
});

describe('#5140 — fonctions pures de la garde', () => {
  it.each([
    ['d--dev-claudish', true],
    ['g--Mon-Drive-CoursIA', true],
    ['z--x', true],
    ['claudish', false],
    ['-d--claudish', false],
    ['d-coursia', false],
    ['', false],
  ])('isProjectFolderName(%j) = %s', (name, expected) => {
    expect(isProjectFolderName(name)).toBe(expected);
  });

  it('workspaceIdentity rassemble les cinq paires jumelles du store réel, et rien d\'autre', () => {
    const groups = new Map<string, string[]>();
    for (const key of Object.keys(LIVE_STORE.keys)) {
      const identity = workspaceIdentity(key.slice('workspace-'.length));
      groups.set(identity, [...(groups.get(identity) ?? []), key]);
    }
    const pairs = [...groups.values()].filter(g => g.length > 1).map(g => g.sort()).sort();
    expect(pairs).toEqual([
      ['workspace-Epita', 'workspace-epita'],
      ['workspace-IISManagement', 'workspace-iis-management'],
      ['workspace-LivresAgités', 'workspace-livresagites'],
      ['workspace-Maintenance', 'workspace-maintenance'],
      ['workspace-NanoClaw', 'workspace-nanoclaw'],
    ]);
  });

  it.each([
    ['d--dev-claudish', ['claudish']],
    ['d--Dev-Argumentum', ['Argumentum']],
    ['c--dev-CoursIA', ['CoursIA']],
    ['g--Mon-Drive-MyIA-Comptes-Aricie-Safari', ['Safari']],
    ['x--iis-management', ['IISManagement']],
    // la plus longue gagne ; la comparaison est sans casse ni accents ; les jumelles sont écartées
    ['c--CoursIA-2', ['CoursIA-2']],
    ['x-a-Foo', ['a-Foo']],
    ['x--d--dev-claudish', ['claudish']],
    ['x--nowhere', []],
    ['', []],
  ])('expectedKeysForProjectFolderName(%j) = %j', (name, expected) => {
    const existing = [
      'claudish', 'Argumentum', 'CoursIA', 'CoursIA-2', 'Safari', 'a-Foo', 'Foo', 'IISManagement',
      'd--dev-claudish', 'd--claudish', 'maintenance', 'Maintenance',
    ];
    expect(expectedKeysForProjectFolderName(name, existing)).toEqual(expected);
  });

  it('rend toutes les casses du suffixe retenu', () => {
    expect(expectedKeysForProjectFolderName('g--Mon-Drive-Maintenance', ['maintenance', 'Maintenance', 'nanoclaw']))
      .toEqual(['maintenance', 'Maintenance']);
  });

  it('orderByLastWrite : la plus récente d\'abord, l\'ex æquo et l\'inconnue sont indéterminées', () => {
    const dates = new Map<string, number | null>([['a', 30], ['b', 20], ['c', 10]]);
    expect(orderByLastWrite(['c', 'a', 'b'], dates)).toEqual({ ordered: ['a', 'b', 'c'], determinate: true });
    expect(orderByLastWrite(['a'], dates)).toEqual({ ordered: ['a'], determinate: true });
    expect(orderByLastWrite(['a', 'a2'], new Map([['a', 30], ['a2', 30]])))
      .toEqual({ ordered: ['a', 'a2'], determinate: false });
    const tie = orderByLastWrite(['a', 'b', 'x'], new Map([['a', 30], ['b', 30], ['x', null]]));
    expect(tie.determinate).toBe(false);
    expect(tie.ordered.slice(0, 2).sort()).toEqual(['a', 'b']);
    const unknown = orderByLastWrite(['x', 'c'], new Map([['c', 10]]));
    expect(unknown).toEqual({ ordered: ['c', 'x'], determinate: false });
    expect(orderByLastWrite([], dates)).toEqual({ ordered: [], determinate: false });
  });
});
