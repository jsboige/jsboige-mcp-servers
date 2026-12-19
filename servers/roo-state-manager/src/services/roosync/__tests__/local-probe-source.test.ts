/**
 * Lecteurs locaux des sondes de mort (#5509 volet 2) — la source que le RSM
 * branche en production : `file` (existence sous racine déclarée) et `entry`
 * (journal du `global`). Les deux lectures sont bornées, mémoïsées, et tout
 * silence rend `undefined` (INDÉTERMINÉE) — jamais VIVANTE.
 */

import { describe, test, expect, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve as resolvePath } from 'node:path';
import * as fsSync from 'node:fs';
import {
  createLocalProbeSource,
  parseFileRoots,
  FILE_ROOTS_ENV_VAR,
  ENTRY_JOURNAL_KEY,
} from '../local-probe-source.js';
import {
  evaluateDeathProbe,
  parseDeathProbe,
  type ProbeSource,
} from '../user-question-death-probe.js';
import type { DashboardEntryRead } from '../../unified-store/types.js';

async function verdict(text: string, source?: ProbeSource) {
  return evaluateDeathProbe(parseDeathProbe(text), source);
}

const tmpRoots: string[] = [];
afterAll(() => {
  for (const dir of tmpRoots) {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* nettoyage au mieux */ }
  }
});

function tmpRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'probe-roots-'));
  tmpRoots.push(dir);
  return dir;
}

function envWithRoots(repo: string, root: string): NodeJS.ProcessEnv {
  return { [FILE_ROOTS_ENV_VAR]: `${repo}=${root}` };
}

function notFound(): NodeJS.ErrnoException {
  const error = new Error('n\'existe pas') as NodeJS.ErrnoException;
  error.code = 'ENOENT';
  return error;
}

describe('parseFileRoots — les racines déclarées', () => {
  test('une entrée bien formée, séparateurs ; et retours à la ligne', () => {
    // une racine est ABSOLUE SUR LE SIÈGE qui la lit : elle s'écrit dans la forme de l'hôte
    const dev = resolvePath('/Dev/roo-extensions');
    const servers = resolvePath('/Dev/roo-extensions/mcps/internal');
    const roots = parseFileRoots(
      `jsboige/roo-extensions=${dev}\njsboige/jsboige-mcp-servers=${servers} ; ;`,
    );
    expect(roots.get('jsboige/roo-extensions')).toBe(dev);
    expect(roots.get('jsboige/jsboige-mcp-servers')).toBe(servers);
    expect(roots.size).toBe(2);
  });

  test('une racine Windows écrite avec des `/` se lit sur Windows, et nulle part ailleurs', () => {
    const roots = parseFileRoots('jsboige/roo-extensions=D:/Dev/roo-extensions');
    if (process.platform === 'win32') {
      expect(roots.get('jsboige/roo-extensions')).toBe('D:/Dev/roo-extensions');   // telle que déclarée
    } else {
      expect(roots.size).toBe(0);   // pas absolue sur un hôte POSIX : pas une racine
    }
  });

  test('une entrée mal formée est ignorée, pas une racine', () => {
    const ok = resolvePath('/ok');
    const roots = parseFileRoots(
      `repo-relatif=chemin/relatif;pas-un-dépôt=D:/x;=D:/y;jsboige/roo-extensions=${ok}`,
    );
    expect(roots.size).toBe(1);
    expect(roots.get('jsboige/roo-extensions')).toBe(ok);
  });

  test('absente ou vide : aucune racine', () => {
    expect(parseFileRoots(undefined).size).toBe(0);
    expect(parseFileRoots('').size).toBe(0);
  });
});

describe('lecteur file — existence seule, sous la racine', () => {
  test('un dépôt sans racine déclarée : source muette (undefined), pas une erreur', async () => {
    const source = createLocalProbeSource({ env: {} });
    expect(await source.file?.('jsboige/roo-extensions', 'docs/a.md')).toBeUndefined();
  });

  test('un chemin qui existe : {exists:true} ; un chemin absent : {exists:false}', async () => {
    const root = tmpRoot();
    writeFileSync(join(root, 'present.md'), 'x');
    const source = createLocalProbeSource({ env: envWithRoots('jsboige/roo-extensions', root) });
    expect(await source.file?.('jsboige/roo-extensions', 'present.md')).toEqual({ exists: true });
    expect(await source.file?.('jsboige/roo-extensions', 'absent.md')).toEqual({ exists: false });
    // un sous-dossier compte aussi : existence, pas contenu
    mkdirSync(join(root, 'sous'));
    expect(await source.file?.('jsboige/roo-extensions', 'sous')).toEqual({ exists: true });
    expect(await source.file?.('jsboige/roo-extensions', 'sous/')).toEqual({ exists: true });
  });

  test('une racine qui n\'est pas un répertoire (un fichier) rend le même silence', async () => {
    const dir = tmpRoot();
    const fichier = join(dir, 'pas-un-dossier.md');
    writeFileSync(fichier, 'x');
    const source = createLocalProbeSource({ env: envWithRoots('jsboige/roo-extensions', fichier) });
    expect(await source.file?.('jsboige/roo-extensions', 'ailleurs.md')).toBeUndefined();
  });

  test('la racine se vérifie une fois tant qu\'elle tient — et se revérifie avant tout « n\'existe pas »', async () => {
    const root = resolvePath('/racine');
    let rootThere = true;
    const rootReads: string[] = [];
    const source = createLocalProbeSource({
      env: envWithRoots('jsboige/roo-extensions', root),
      stat: async (candidate) => {
        if (candidate === root) {
          rootReads.push(candidate);
          if (!rootThere) throw notFound();
          return { isDirectory: () => true } as unknown as fsSync.Stats;
        }
        if (candidate.endsWith('present.md')) return { isDirectory: () => false } as unknown as fsSync.Stats;
        throw notFound();
      },
    });
    expect(await source.file?.('jsboige/roo-extensions', 'present.md')).toEqual({ exists: true });
    expect(await source.file?.('jsboige/roo-extensions', 'present.md')).toEqual({ exists: true });
    expect(rootReads).toHaveLength(1);          // mémorisée : deux lectures, une vérification
    expect(await source.file?.('jsboige/roo-extensions', 'absent.md')).toEqual({ exists: false });
    expect(rootReads).toHaveLength(2);          // un « n'existe pas » revérifie la racine
    // la racine disparaît entre deux sondes : le même chemin ne répond plus
    rootThere = false;
    expect(await source.file?.('jsboige/roo-extensions', 'absent.md')).toBeUndefined();
    expect(rootReads).toHaveLength(3);
  });

  test('une sonde écrite avec des `\\` se lit comme avec des `/`', async () => {
    const root = tmpRoot();
    mkdirSync(join(root, 'sous'));
    writeFileSync(join(root, 'sous', 'preuve.md'), 'x');
    const source = createLocalProbeSource({ env: envWithRoots('jsboige/roo-extensions', root) });
    expect(await source.file?.('jsboige/roo-extensions', 'sous\\preuve.md')).toEqual({ exists: true });
    expect(await source.file?.('jsboige/roo-extensions', 'sous/preuve.md')).toEqual({ exists: true });
    expect(await source.file?.('jsboige/roo-extensions', 'sous\\ailleurs.md')).toEqual({ exists: false });
  });

  test('un chemin hors cadre n\'est PAS lu, sur toute plateforme : absolu, remontée, NUL, vide', async () => {
    const root = tmpRoot();
    writeFileSync(join(root, 'cible.md'), 'x');
    const source = createLocalProbeSource({ env: envWithRoots('jsboige/roo-extensions', root) });
    // `\` est un séparateur de sonde sur tout siège : `..\cible.md` est une
    // remontée sur POSIX aussi, où le `path` de l'hôte le lit comme un nom de fichier
    for (const bad of ['D:/ailleurs/x.md', '\\\\partage\\x.md', '/etc/passwd', '\\sortie.md',
                       '..\\cible.md', '../../../../cible.md', 'a/../..\\x', '.', '\0', '  ']) {
      expect(await source.file?.('jsboige/roo-extensions', bad), bad).toBeUndefined();
    }
    // mais un chemin qui NORMALISE sous la racine se lit
    expect(await source.file?.('jsboige/roo-extensions', 'a/../cible.md')).toEqual({ exists: true });
  });

  test('une erreur de stat autre que « n\'existe pas » lève (source-error au verdict)', async () => {
    const source = createLocalProbeSource({
      env: envWithRoots('jsboige/roo-extensions', resolvePath('/racine')),
      stat: async () => {
        const error = new Error('refusé') as NodeJS.ErrnoException;
        error.code = 'EACCES';
        throw error;
      },
    });
    await expect(source.file?.('jsboige/roo-extensions', 'x.md')).rejects.toThrow('refusé');
    const evaluation = await verdict('file:jsboige/roo-extensions:x.md exists', source);
    expect(evaluation).toMatchObject({ state: 'INDÉTERMINÉE', cause: 'source-error' });
  });

  test('un stat qui ne rend pas la main lève à sa borne — l\'appel ne reste pas ouvert', async () => {
    const root = resolvePath('/racine');
    const read: string[] = [];
    const source = createLocalProbeSource({
      env: envWithRoots('jsboige/roo-extensions', root),
      stat: (candidate) => {
        read.push(candidate);
        return new Promise<fsSync.Stats>(() => { /* jamais */ });
      },
    });
    // la racine est lue la première : à sa borne, la cible ne l'est pas
    await expect(source.file?.('jsboige/roo-extensions', 'x.md')).rejects.toThrow('stat dépassé');
    expect(read).toEqual([root]);
  });
});

describe('lecteur entry — le journal du global, mémoïsé', () => {
  function sourceOver(reads: DashboardEntryRead[], calls: string[] = []): ProbeSource {
    return createLocalProbeSource({
      env: {},
      entryRead: async (key, entryId) => {
        calls.push(`${key}:${entryId}`);
        return reads.shift() ?? null;
      },
    });
  }

  test('lit la clé du registre (global), une fois par id — succès comme silence', async () => {
    const calls: string[] = [];
    const source = sourceOver([{ found: true, replied: true }], calls);
    expect(await source.entry?.('mon-id')).toEqual({ replied: true });
    // mémoïsé : le même id ne relit pas
    expect(await source.entry?.('mon-id')).toEqual({ replied: true });
    // le silence aussi est mémoïsé : une panne PG ne paie qu'une course
    expect(await source.entry?.('autre-id')).toBeUndefined();
    expect(await source.entry?.('autre-id')).toBeUndefined();
    expect(calls).toEqual(['global:mon-id', 'global:autre-id']);
  });

  test('entrée introuvable (found:false) ou journal muet (null) : undefined — jamais VIVANTE', async () => {
    expect(await sourceOver([{ found: false }]).entry?.('x')).toBeUndefined();
    expect(await sourceOver([null]).entry?.('x')).toBeUndefined();
  });

  test('replied false se sert tel quel — VIVANTE, pas INDÉTERMINÉE', async () => {
    const source = sourceOver([{ found: true, replied: false }]);
    expect(await source.entry?.('x')).toEqual({ replied: false });
    const evaluation = await verdict('msg:x replied', source);
    expect(evaluation).toMatchObject({ state: 'VIVANTE', cause: 'condition-not-met' });
  });

  test('une lecture qui lève devient source-error au verdict', async () => {
    const source = createLocalProbeSource({
      env: {},
      entryRead: async () => { throw new Error('journal cassé'); },
    });
    const evaluation = await verdict('msg:x replied', source);
    expect(evaluation).toMatchObject({ state: 'INDÉTERMINÉE', cause: 'source-error' });
  });

  test('la clé lue est le global du registre', async () => {
    const keys: string[] = [];
    const source = createLocalProbeSource({
      env: {},
      entryRead: async (key) => { keys.push(key); return { found: false }; },
    });
    await source.entry?.('x');
    expect(keys).toEqual([ENTRY_JOURNAL_KEY]);
  });
});

describe('la source locale ne branche AUCUN lecteur GitHub', () => {
  test('pr:, issue: et label: restent reader-absent', async () => {
    const source = createLocalProbeSource({ env: {} });
    expect('pullRequest' in source).toBe(false);
    expect('issue' in source).toBe(false);
    expect((await verdict('pr:jsboige/roo-extensions#12 merged', source)).cause).toBe('reader-absent');
    expect((await verdict('issue:jsboige/roo-extensions#12 closed', source)).cause).toBe('reader-absent');
    expect((await verdict('label:jsboige/roo-extensions#12 claude-only', source)).cause).toBe('reader-absent');
  });
});

describe('verdicts de bout en bout sur des fichiers réels', () => {
  test('file: exists rend CADUQUE sur un fichier présent, VIVANTE sur un absent', async () => {
    const root = tmpRoot();
    writeFileSync(join(root, 'preuve.md'), 'x');
    const source = createLocalProbeSource({ env: envWithRoots('jsboige/roo-extensions', root) });
    expect(await verdict('file:jsboige/roo-extensions:preuve.md exists', source)).toMatchObject({ state: 'CADUQUE' });
    expect(await verdict('file:jsboige/roo-extensions:ailleurs.md exists', source)).toMatchObject({ state: 'VIVANTE' });
    expect(await verdict('file:jsboige/roo-extensions:preuve.md absent', source)).toMatchObject({ state: 'VIVANTE' });
  });

  test('racine absente + sonde `absent` : la question reste indéterminée — jamais CADUQUE', async () => {
    // faute de frappe, lecteur non monté, checkout déplacé : sous une racine
    // qui n'existe pas, tout chemin « n'existe pas » — le vrai `stat` le dit
    const root = join(tmpRoot(), 'racine-absente');
    const source = createLocalProbeSource({ env: envWithRoots('jsboige/roo-extensions', root) });
    expect(await verdict('file:jsboige/roo-extensions:ailleurs.md absent', source))
      .toMatchObject({ state: 'INDÉTERMINÉE', cause: 'source-unreadable' });
    expect(await verdict('file:jsboige/roo-extensions:ailleurs.md exists', source))
      .toMatchObject({ state: 'INDÉTERMINÉE', cause: 'source-unreadable' });
  });

  test('msg: rend CADUQUE quand l\'entrée a une réponse', async () => {
    const source = createLocalProbeSource({
      env: {},
      entryRead: async () => ({ found: true, replied: true }),
    });
    expect(await verdict('msg:ask-user-po-2024-20261215 replied', source)).toMatchObject({ state: 'CADUQUE' });
  });
});
