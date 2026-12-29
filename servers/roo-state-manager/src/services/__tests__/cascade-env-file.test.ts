/**
 * #4427 suivi (ms#1591) — tests de l'écriture ATOMIQUE du `.env` d'un siège.
 *
 * Ce que ces tests VERROUILLENT : le fichier que le conteneur relit au
 * prochain recreate ne passe JAMAIS par un état tronqué. L'écriture passe par
 * un temporaire voisin + rename (atomique sur le volume), et `applied: true`
 * n'existe qu'après une relecture qui rend le texte attendu octet pour octet.
 * En cas d'échec avant le rename, la cible est intacte et le temporaire ne
 * traîne pas dans le répertoire du siège.
 *
 * Contrôle du `fs` : un namespace ESM ne se spaie pas (`vi.spyOn(fs, …)` jette
 * « module namespace is not configurable ») — même passe-partout que
 * `chat-key-refresh.test.ts` : mock pass-through qui échoue ou détourne À LA
 * DEMANDE, tout le reste voit le vrai `fs`.
 *
 * @module services/__tests__/cascade-env-file
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { writeSeatEnvAtomically } from '../cascade-env-file.js';
import { applySourceRestriction, type FileAclIo } from '../file-acl.js';

const mockFsState = vi.hoisted(() => ({
    failRename: false,
    /** Non-null : la prochaine relecture du `.env` rend CE texte (un tiers a réécrit la cible). */
    rereadOverride: null as string | null,
    /** true : la relecture du `.env` JETTE (verrou antivirus, fichier retiré entre rename et read). */
    failReread: false,
    /** Modes recopiés par chmodSync — l'instrument de l'item 2b (portable, y compris sous Windows). */
    chmodCalls: [] as Array<{ path: string; mode: number }>,
}));

vi.mock('fs', async (importOriginal) => {
    const actual = await importOriginal<typeof import('fs')>();
    return {
        ...actual,
        renameSync: ((...args: unknown[]) => {
            if (mockFsState.failRename) {
                throw new Error('EPERM: rename locked by another process');
            }
            return (actual.renameSync as (...a: unknown[]) => unknown)(...args);
        }) as typeof actual.renameSync,
        readFileSync: ((...args: unknown[]) => {
            if (mockFsState.failReread && String(args[0]).endsWith('.env')) {
                throw new Error('EBUSY: resource busy or locked');
            }
            if (mockFsState.rereadOverride !== null && String(args[0]).endsWith('.env')) {
                return mockFsState.rereadOverride;
            }
            return (actual.readFileSync as (...a: unknown[]) => unknown)(...args);
        }) as typeof actual.readFileSync,
        chmodSync: ((...args: unknown[]) => {
            mockFsState.chmodCalls.push({ path: String(args[0]), mode: Number(args[1]) });
            return (actual.chmodSync as (...a: unknown[]) => unknown)(...args);
        }) as typeof actual.chmodSync,
    };
});

/** #5424 — tous les dossiers que `tempEnvDir()` crée, pour que l'`afterEach` les retire. */
const tempEnvDirs: string[] = [];

function tempEnvDir(): { dir: string; envPath: string } {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cascade-env-file-'));
    tempEnvDirs.push(dir);
    const envPath = path.join(dir, '.env');
    fs.writeFileSync(envPath, 'OLD=0\n', 'utf8');
    return { dir, envPath };
}

function tempResidue(dir: string): string[] {
    return fs.readdirSync(dir).filter((f) => f.endsWith('.tmp'));
}

beforeEach(() => {
    mockFsState.failRename = false;
    mockFsState.rereadOverride = null;
    mockFsState.failReread = false;
    mockFsState.chmodCalls = [];
});

afterEach(() => {
    // #5424 : les dossiers fixtures de chaque test partent avec lui — rien ne s'accumule dans os.tmpdir().
    const dirs = tempEnvDirs.splice(0);
    for (const dir of dirs) {
        fs.rmSync(dir, { recursive: true, force: true });
    }
    // Remove ALL, then assert (review ms#2202): an expect inside the loop
    // stops it at the first failure, leaving the remaining dirs neither
    // removed nor reported.
    expect(dirs.filter((dir) => fs.existsSync(dir))).toEqual([]);
});

describe('writeSeatEnvAtomically — le .env ne passe jamais par un état tronqué', () => {
    test('succès : replace la cible, relit EXACTEMENT le texte, ne laisse aucun temporaire', () => {
        const { dir, envPath } = tempEnvDir();
        const text = 'OLD=1\nNEW=k=v\n';
        const out = writeSeatEnvAtomically(envPath, text);

        expect(out.applied).toBe(true);
        expect(out.replaced).toBe(true);
        expect(out.error).toBeNull();
        expect(out.reread).toBe(text);
        // Le disque porte bien le nouveau texte, et le répertoire du siège
        // n'hérite pas d'un voisin .tmp.
        expect(fs.readFileSync(envPath, 'utf8')).toBe(text);
        expect(tempResidue(dir)).toEqual([]);
    });

    test('échec AVANT le rename : cible INTACTE, aucun temporaire, applied:false + erreur', () => {
        const { dir, envPath } = tempEnvDir();
        const original = fs.readFileSync(envPath, 'utf8');
        // Le rename échoue : handle ouvert / antivirus qui verrouille le
        // remplacement — l'échec arrive APRÈS l'écriture du temporaire.
        mockFsState.failRename = true;

        const out = writeSeatEnvAtomically(envPath, 'TRUNCATED=partial');

        expect(out.applied).toBe(false);
        // Le remplacement n'a PAS eu lieu : c'est le seul cas où « original
        // intact » est une promesse vraie (discriminant #4427 review ms#1602).
        expect(out.replaced).toBe(false);
        expect(out.error).toContain('EPERM');
        // Le .env d'origine n'a pas bougé — c'est la garantie que le conteneur
        // ne relira jamais un fichier à moitié écrit.
        mockFsState.failRename = false;
        expect(fs.readFileSync(envPath, 'utf8')).toBe(original);
        expect(tempResidue(dir)).toEqual([]);
    });

    test('relecture ≠ texte attendu : applied:false, le verdict ne ment pas', () => {
        const { dir, envPath } = tempEnvDir();
        // Un tiers réécrit la cible ENTRE le rename et la relecture : la
        // relecture rend un autre texte, et `applied` doit le DIRE au lieu de
        // rendre un succès de façade.
        mockFsState.rereadOverride = 'OLD=overwritten-by-someone-else\n';

        const out = writeSeatEnvAtomically(envPath, 'NEW=1\n');

        expect(out.applied).toBe(false);
        expect(out.replaced).toBe(true);
        expect(out.error).toBeNull();
        expect(out.reread).toBe('OLD=overwritten-by-someone-else\n');
        mockFsState.rereadOverride = null;
        expect(tempResidue(dir)).toEqual([]);
    });

    test('relecture post-rename en ÉCHEC : applied:false + erreur, l’exception ne sort PAS du module (item 2a)', () => {
        const { dir, envPath } = tempEnvDir();
        // Verrou antivirus / fichier retiré entre le rename et le read : la
        // relecture JETTE. Avant la correction, l'exception sortait du module
        // et l'appelant n'obtenait ni verdict ni erreur — il ne pouvait pas
        // distinguer « écriture non appliquée » d'un crash du pipeline.
        mockFsState.failReread = true;

        const out = writeSeatEnvAtomically(envPath, 'NEW=1\n');

        expect(out.applied).toBe(false);
        expect(out.replaced).toBe(true); // le rename a précédé : « intact » serait un mensonge
        expect(out.reread).toBeNull();
        expect(out.error).toContain('EBUSY');
        // L'écriture a bien ATTERRI (le rename a précédé l'échec de relecture) :
        // le verdict pessimiste ne doit pas être lu comme « rien n'a changé ».
        mockFsState.failReread = false;
        expect(fs.readFileSync(envPath, 'utf8')).toBe('NEW=1\n');
        expect(tempResidue(dir)).toEqual([]);
    });

    test('le MODE de la cible est recopié sur le remplaçant — le rename ne dégrade pas les permissions (item 2b)', () => {
        const { dir, envPath } = tempEnvDir();
        // Un .env de siège est souvent en 0600 (il porte des clés) : le
        // temporaire, lui, naît en 0o666 & ~umask, et le rename REMPLACE le
        // mode de la cible par le sien. Sans recopie, le premier apply
        // élargirait les droits du fichier de secrets.
        fs.chmodSync(envPath, 0o600);
        mockFsState.chmodCalls = [];
        // Sous Windows `chmod` ne pose qu'un bit read-only : le mode RELU rend
        // `0o666`, jamais `0o600`. Ce que ce test verrouille n'est donc pas la
        // constante POSIX mais la CONTRACTUALITÉ de la recopie — l'appel doit
        // porter exactement le mode que la cible rapporte au moment du geste.
        const targetMode = fs.statSync(envPath).mode & 0o777;
        if (process.platform !== 'win32') {
            expect(targetMode).toBe(0o600); // le siège de test a bien des modes
        }

        const out = writeSeatEnvAtomically(envPath, 'SECRET=abc\n');

        expect(out.applied).toBe(true);
        expect(mockFsState.chmodCalls.length).toBeGreaterThanOrEqual(1);
        expect(mockFsState.chmodCalls[0].mode).toBe(targetMode);
        expect(mockFsState.chmodCalls[0].path).toMatch(/\.tmp$/);
        // Contrôle réel du disque, là où les modes existent.
        if (process.platform !== 'win32') {
            expect(fs.statSync(envPath).mode & 0o777).toBe(0o600);
        }
        expect(tempResidue(dir)).toEqual([]);
    });

    // #5876 — l'ACL de la cible est lue AVANT l'écriture et reportée sur le
    // temporaire. Quand elle ne peut pas être lue ou reproduite, l'écriture
    // ÉCHOUE — et la cible n'est PAS remplacée : c'est la seule réponse qui ne
    // perd pas les droits en silence.
    test('#5876 : ACL illisible → la cible n est PAS remplacée, applied:false, acl:error', () => {
        const { dir, envPath } = tempEnvDir();
        const original = fs.readFileSync(envPath, 'utf8');
        const failingAcl: FileAclIo = {
            supported: true,
            read: () => ({ status: 'denied' }), // les droits ne peuvent pas être lus
            apply: () => false,
        };

        const out = writeSeatEnvAtomically(envPath, 'NEW=1\n', failingAcl);

        expect(out.applied).toBe(false);
        expect(out.replaced).toBe(false);
        expect(out.acl).toBe('error');
        expect(out.error).toContain('ACL');
        // Le `.env` d'origine n'a pas bougé — la cible n'est remplacée que
        // quand les droits ont pu être reposés.
        expect(fs.readFileSync(envPath, 'utf8')).toBe(original);
        expect(tempResidue(dir)).toEqual([]);
    });

    test('#5876 : ACL non reproductible → la cible n est PAS remplacée non plus', () => {
        const { dir, envPath } = tempEnvDir();
        const original = fs.readFileSync(envPath, 'utf8');
        // Les droits sont lus, mais la reproduction échoue (un `SetAccessControl`
        // qui ne passe pas, une DACL exotique) : le verdict doit être `error`,
        // et la cible doit rester ce qu'elle était.
        const uncooperativeAcl: FileAclIo = {
            supported: true,
            read: () => ({
                status: 'ok',
                sddl: 'D:(A;;FA;;;S-1-5-21-1-2-3-1001)',
            }),
            apply: () => false,
        };

        const out = writeSeatEnvAtomically(envPath, 'NEW=1\n', uncooperativeAcl);

        expect(out.applied).toBe(false);
        expect(out.replaced).toBe(false);
        expect(out.acl).toBe('error');
        expect(fs.readFileSync(envPath, 'utf8')).toBe(original);
        expect(tempResidue(dir)).toEqual([]);
    });
});

// #5876 — les sauvegardes de cascade vivent sur le partage RooSync : un Google
// Drive, vu par Windows en FAT32, qui REFUSE toute liste de droits (mesuré le
// 29/12 sur ai-01). Refuser la sauvegarde dans tous les cas bloquait chaque
// `apply` ; l'accepter dans tous les cas rouvrirait le fichier de clés.
describe('applySourceRestriction — un volume qui refuse les listes de droits', () => {
    const USER = 'S-1-5-21-1-2-3-1001';
    // Le `.env` d'un disque de données : le compte du siège n'y est pas nommé, il
    // y accède par « Utilisateurs authentifiés » (AU).
    const BY_GROUP = 'D:AI(A;ID;FA;;;BA)(A;ID;FA;;;SY)(A;ID;0x1301bf;;;AU)';
    // Le SDDL que Google Drive rend, relevé sur ai-01 : le compte de la session, seul.
    const DRIVE = `D:(A;;FA;;;${USER})`;
    const volume = (source: string, destination: string, self: string | null = USER): FileAclIo => ({
        supported: true,
        read: (p) => ({ status: 'ok', sddl: p === 'source' ? source : destination }),
        apply: () => false,
        self: () => self,
    });

    test.each([
        ['la source nomme le compte du siège', `D:PAI(A;;FA;;;SY)(A;;0x1301bf;;;${USER})`, DRIVE, USER],
        ['la source ne l autorise que par un groupe', BY_GROUP, DRIVE, USER],
        ['la source porte un refus, mais le volume n ouvre qu au compte du siège', `${BY_GROUP}(D;;FA;;;BG)`, DRIVE, USER],
        ['un autre compte, que la source autorise avec les mêmes droits', BY_GROUP, `${DRIVE}(A;;FA;;;BA)`, USER],
        ['le compte du siège est inconnu, mais la source le nomme', `D:PAI(A;;FA;;;${USER})`, DRIVE, null],
    ])('%s : la sauvegarde est acceptée', (_name, source, destination, self) => {
        expect(applySourceRestriction('source', 'backup', volume(source, destination, self))).toBe('inherited');
    });

    test.each([
        ['un compte que la source n autorise pas', BY_GROUP, `${DRIVE}(A;;FA;;;WD)`, USER],
        ['un autre compte, avec plus de droits que sur la source', BY_GROUP, `${DRIVE}(A;;FA;;;AU)`, USER],
        ['une DACL nulle, donc ouverte à tous', BY_GROUP, 'D:NO_ACCESS_CONTROL', USER],
        ['un autre compte, quand la source porte un refus', `${BY_GROUP}(D;;FA;;;BG)`, `${DRIVE}(A;;FA;;;BA)`, USER],
        ['le compte du siège est inconnu et la source ne le nomme pas', BY_GROUP, DRIVE, null],
    ])('%s : la sauvegarde est refusée', (_name, source, destination, self) => {
        expect(applySourceRestriction('source', 'backup', volume(source, destination, self))).toBe('error');
    });

    test('la pose réussit mais les droits relus diffèrent : toujours refusée', () => {
        const io: FileAclIo = { ...volume(BY_GROUP, DRIVE), apply: () => true };
        expect(applySourceRestriction('source', 'backup', io)).toBe('error');
    });
});
