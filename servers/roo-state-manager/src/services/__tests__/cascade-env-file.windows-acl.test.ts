/**
 * #5876 — le test WINDOWS : une ACL posée à la main sur le `.env` doit SURVIVRE
 * à l'écriture atomique.
 *
 * Le défaut mesuré : le `rename` REMPLACE la liste de droits de la cible par
 * celle du temporaire — celle du dossier. Un `.env` restreint à la main
 * devenait lisible par les autres comptes du poste, sans message. Ce fichier
 * pose une ACL RESTREINTE, écrit, et relit les droits : ils doivent être
 * inchangés.
 *
 * Les CAS sont ceux de la revue ai-01 du 29/12 (ms#2538), mesurés sur son
 * poste et rejoués ici : une ACL POSÉE À LA MAIN par `icacls` (protégée,
 * héritée, avec un refus) doit survivre à l'écriture ET à la sauvegarde —
 * les deux opérations de `file-acl` (`preserveFileAcl`,
 * `applySourceRestriction`). Le cas « hérite + un droit explicite » et le cas
 * « refus complet » étaient REFUSÉS par l'instrument précédent : c'est ce que
 * ces deux lignes verrouillent.
 *
 * Témoin : sur le code d'avant (avant #5876), ce test est ROUGE — les droits
 * de la cible sont remplacés par ceux du dossier.
 *
 * Le fichier est déclaré dans la liste Windows-only
 * (`scripts/windows-only-tests.mjs`) : il lui faut une vraie DACL, ce qu'un
 * job `ubuntu-22.04` ne peut ni poser ni relire.
 *
 * @module services/__tests__/cascade-env-file.windows-acl
 * @issue roo-extensions#5876
 */

import { describe, test, expect, vi } from 'vitest';

// Le montage global du dépôt MOCKE `fs` et `os` : ce test travaille sur de
// VRAIS fichiers et de VRAIS droits, il les démocke.
vi.unmock('fs');
vi.unmock('os');

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawnSync } from 'child_process';
import { writeSeatEnvAtomically } from '../cascade-env-file.js';
import { applySourceRestriction, parseAccessSddl, sameEffectiveFileAcl, sameFileAcl, windowsFileAclIo } from '../file-acl.js';

const icacls = (args: string[]) => spawnSync('icacls', args, { encoding: 'utf8', windowsHide: true });

/** Le SID du groupe « Invités » (Guests) — un SID ne dépend pas de la langue du poste. */
const GUESTS_SID = '*S-1-5-32-546';

/** Un dossier de travail, et son retrait qui remet les droits à plat. */
function tempDir(prefix: string): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function removeDir(dir: string): void {
    // Le fichier porte une ACL restreinte : on la remet à plat avant le
    // retrait, sinon la suppression échoue (mesuré le 29/12).
    icacls([dir, '/reset', '/T', '/C']);
    fs.rmSync(dir, { recursive: true, force: true });
}

/** Les droits EFFECTIFS de `path`, lus par l'instrument du module. */
function effectiveAcl(path: string) {
    const read = windowsFileAclIo.read(path);
    expect(read.status, `les droits de ${path} doivent être lisibles`).toBe('ok');
    if (read.status !== 'ok') throw new Error('lecture impossible');
    return parseAccessSddl(read.sddl);
}

describe.skipIf(process.platform !== 'win32')('#5876 — l ACL du .env survit à l écriture', () => {
    test('une ACL restrictive posée à la main est INCHANGÉE après l écriture atomique', () => {
        const dir = tempDir('cascade-acl-');
        const envPath = path.join(dir, '.env');
        try {
            fs.writeFileSync(envPath, 'OLD=0\n', 'utf8');

            // ACL RESTREINTE : l'héritage est coupé, et seuls le possesseur du
            // fichier et SYSTEM gardent le contrôle total.
            icacls([envPath, '/inheritance:r']);
            icacls([envPath, '/grant:r', `${process.env.USERNAME ?? ''}:(F)`, 'SYSTEM:(F)']);

            const before = windowsFileAclIo.read(envPath);
            expect(before.status, 'les droits de la cible doivent être lisibles').toBe('ok');
            if (before.status !== 'ok') throw new Error('lecture impossible');
            expect(parseAccessSddl(before.sddl).hasExplicit, 'la cible doit porter des droits EXPLICITES').toBe(true);

            const out = writeSeatEnvAtomically(envPath, 'NEW=1\n');

            expect(out.applied).toBe(true);

            // L'INVARIANT d'abord : les droits lus sur le fichier final doivent
            // être ceux de la cible. Sur le code d'avant, cette assertion est
            // celle qui tombe (les droits du dossier remplacent ceux posés).
            const after = windowsFileAclIo.read(envPath);
            expect(after.status, 'les droits du fichier final doivent être lisibles').toBe('ok');
            if (after.status !== 'ok') throw new Error('lecture impossible');
            expect(
                sameFileAcl(parseAccessSddl(before.sddl), parseAccessSddl(after.sddl)),
                `les droits de la cible ont CHANGÉ\navant : ${before.sddl}\naprès : ${after.sddl}`,
            ).toBe(true);

            expect(out.acl, 'les droits de la cible ont été reproduits').toBe('preserved');
            expect(fs.readFileSync(envPath, 'utf8')).toBe('NEW=1\n');
        } finally {
            removeDir(dir);
        }
    });

    // Revue ai-01 du 29/12, ligne 4 du tableau : un fichier qui HÉRITE, plus
    // UN droit explicite pour l'utilisateur. L'instrument précédent (un
    // `/grant:r` par entrée) laissait une entrée de trop et comparait deux
    // droits contre un : tout `apply` de cascade était refusé sur ce poste.
    test('un fichier qui HÉRITE plus un droit EXPLICITE survit à l écriture ET à la sauvegarde', () => {
        const dir = tempDir('cascade-acl-inherit-');
        const envPath = path.join(dir, '.env');
        try {
            fs.writeFileSync(envPath, 'OLD=0\n', 'utf8');
            // `/grant` (et non `/grant:r`) : le droit explicite s'AJOUTE à
            // l'hérité — c'est bien ce cas-là qui est mesuré.
            icacls([envPath, '/grant', `${process.env.USERNAME ?? ''}:(F)`]);

            const before = effectiveAcl(envPath);
            expect(before.hasExplicit, 'la cible doit porter un droit EXPLICITE').toBe(true);
            expect(before.aces.some((ace) => ace.inherited), 'la cible doit aussi HÉRITER').toBe(true);

            const out = writeSeatEnvAtomically(envPath, 'NEW=1\n');
            expect(out.applied, "l'écriture doit aboutir").toBe(true);
            expect(out.acl, 'les droits de la cible ont été reproduits').toBe('preserved');

            const after = effectiveAcl(envPath);
            expect(
                sameEffectiveFileAcl(before, after),
                `les droits EFFECTIFS ont CHANGÉ\navant : ${before.sddl}\naprès : ${after.sddl}`,
            ).toBe(true);

            // La SAUVEGARDE (l'autre opération) : au moins autant restreinte.
            const backupDir = tempDir('cascade-acl-inherit-backup-');
            const backupPath = path.join(backupDir, 'settings.json.backup');
            try {
                fs.writeFileSync(backupPath, '', 'utf8');
                const outcome = applySourceRestriction(envPath, backupPath);
                expect(outcome, 'la sauvegarde doit porter les droits de la source').toBe('preserved');
                const backup = effectiveAcl(backupPath);
                expect(
                    sameEffectiveFileAcl(before, backup),
                    `la sauvegarde n'a pas les droits de la source\nsource : ${before.sddl}\nsauvegarde : ${backup.sddl}`,
                ).toBe(true);
            } finally {
                removeDir(backupDir);
            }
        } finally {
            removeDir(dir);
        }
    });

    // Revue ai-01 du 29/12, ligne 5 du tableau : un REFUS COMPLET pour un
    // groupe. L'instrument précédent lisait ce refus comme un droit de
    // SUPPRESSION (icacls imprime `(N)`, sans `(DENY)`) : la copie effaçait
    // l'entrée au lieu de la refused, et l'écriture était refusée.
    test('un REFUS complet pour un groupe survit à l écriture ET à la sauvegarde', () => {
        const dir = tempDir('cascade-acl-deny-');
        const envPath = path.join(dir, '.env');
        try {
            fs.writeFileSync(envPath, 'OLD=0\n', 'utf8');
            icacls([envPath, '/deny', `${GUESTS_SID}:(F)`]);

            const before = effectiveAcl(envPath);
            expect(
                before.aces.some((ace) => ace.type === 'deny'),
                `la cible doit porter un REFUS\n${before.sddl}`,
            ).toBe(true);

            const out = writeSeatEnvAtomically(envPath, 'NEW=1\n');
            expect(out.applied, "l'écriture doit aboutir").toBe(true);
            expect(out.acl, 'les droits de la cible ont été reproduits').toBe('preserved');

            const after = effectiveAcl(envPath);
            expect(
                sameEffectiveFileAcl(before, after),
                `les droits EFFECTIFS ont CHANGÉ\navant : ${before.sddl}\naprès : ${after.sddl}`,
            ).toBe(true);
            expect(
                after.aces.some((ace) => ace.type === 'deny'),
                `le REFUS a disparu\n${after.sddl}`,
            ).toBe(true);

            const backupDir = tempDir('cascade-acl-deny-backup-');
            const backupPath = path.join(backupDir, 'settings.json.backup');
            try {
                fs.writeFileSync(backupPath, '', 'utf8');
                const outcome = applySourceRestriction(envPath, backupPath);
                expect(outcome, 'la sauvegarde doit porter les droits de la source').toBe('preserved');
                const backup = effectiveAcl(backupPath);
                expect(
                    sameEffectiveFileAcl(before, backup),
                    `la sauvegarde n'a pas les droits de la source\nsource : ${before.sddl}\nsauvegarde : ${backup.sddl}`,
                ).toBe(true);
                expect(
                    backup.aces.some((ace) => ace.type === 'deny'),
                    `le REFUS a disparu de la sauvegarde\n${backup.sddl}`,
                ).toBe(true);
            } finally {
                removeDir(backupDir);
            }
        } finally {
            removeDir(dir);
        }
    });

    // Le troisième issue : une cible qui n'a QUE des droits hérités n'a rien à
    // reporter — le temporaire, né dans le même dossier, hérite des mêmes.
    test('une cible qui n a que des droits HÉRITés : rien à reporter', () => {
        const dir = tempDir('cascade-acl-inherited-');
        const envPath = path.join(dir, '.env');
        try {
            fs.writeFileSync(envPath, 'OLD=0\n', 'utf8');

            const before = effectiveAcl(envPath);
            expect(before.hasExplicit, 'la cible ne doit porter aucun droit EXPLICITE').toBe(false);

            const out = writeSeatEnvAtomically(envPath, 'NEW=1\n');
            expect(out.applied, "l'écriture doit aboutir").toBe(true);
            expect(out.acl, "rien à reporter : la cible n'avait que des droits hérités").toBe('inherited');
            expect(fs.readFileSync(envPath, 'utf8')).toBe('NEW=1\n');
        } finally {
            removeDir(dir);
        }
    });
});
