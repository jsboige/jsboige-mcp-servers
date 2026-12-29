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
 * Témoin : sur le code d'avant (avant #5876), ce test est ROUGE — les droits
 * de la cible sont remplacés par ceux du dossier.
 *
 * Le fichier est déclaré dans la liste Windows-only
 * (`scripts/windows-only-tests.mjs`) : il lui faut `icacls` et une vraie DACL,
 * ce qu'un job `ubuntu-22.04` ne peut pas produire.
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
import { sameFileAclRules, windowsFileAclIo } from '../file-acl.js';

const icacls = (args: string[]) => spawnSync('icacls', args, { encoding: 'utf8', windowsHide: true });

describe.skipIf(process.platform !== 'win32')('#5876 — l ACL restreinte du .env survit à l écriture', () => {
    test('une ACL restrictive posée à la main est INCHANGÉE après l écriture atomique', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cascade-acl-'));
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
            expect(before.rules.hasExplicit, 'la cible doit porter des droits EXPLICITES').toBe(true);

            const out = writeSeatEnvAtomically(envPath, 'NEW=1\n');

            expect(out.applied).toBe(true);

            // L'INVARIANT d'abord : les droits lus sur le fichier final doivent
            // être ceux de la cible. Sur le code d'avant, cette assertion est
            // celle qui tombe (les droits du dossier remplacent ceux posés).
            const after = windowsFileAclIo.read(envPath);
            expect(after.status, 'les droits du fichier final doivent être lisibles').toBe('ok');
            if (after.status !== 'ok') throw new Error('lecture impossible');
            expect(
                sameFileAclRules(before.rules, after.rules),
                `les droits de la cible ont CHANGÉ\navant : ${JSON.stringify(before.rules)}\naprès : ${JSON.stringify(after.rules)}`,
            ).toBe(true);

            expect(out.acl, 'les droits de la cible ont été reproduits').toBe('preserved');
            expect(fs.readFileSync(envPath, 'utf8')).toBe('NEW=1\n');
        } finally {
            // Le fichier porte une ACL restreinte : on la remet à plat avant le
            // retrait, sinon la suppression échoue (mesuré le 29/12).
            icacls([dir, '/reset', '/T', '/C']);
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});
