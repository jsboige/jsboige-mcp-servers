/**
 * #4427 suivi (ms#1591) — écriture ATOMIQUE du `.env` d'un siège.
 *
 * Un `writeFileSync` direct peut être interrompu : le `.env` resterait TRONQUÉ,
 * et c'est le fichier que le conteneur relit au prochain recreate — la perte
 * serait totale et silencieuse. On écrit donc un fichier temporaire VOISIN
 * (même volume : le `rename` par-dessus la cible y est atomique), puis on
 * RELIT et on COMPARE : `applied: true` n'est rendu qu'après que le disque a
 * rendu le texte attendu, octet pour octet.
 *
 * Ce module ne décide RIEN : il écrit, renomme, relit. La décision
 * (`applied` → oui ou non) appartient à l'appelant, sur le texte rendu.
 *
 * @module services/cascade-env-file
 */

import { chmodSync, closeSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { randomBytes } from 'crypto';
import { preserveFileAcl, type FileAclIo, type FileAclOutcome } from './file-acl.js';

export interface CascadeEnvFileWrite {
    /** `true` UNIQUEMENT si la relecture a rendu exactement le texte écrit. */
    applied: boolean;
    /**
     * `true` dès que le `rename` a réussi — la cible a été REMPLACÉE.
     * #4427 (review ai-01, ms#1602) : avec la relecture dans le filet, un
     * `error !== null` ne dit plus si l'original est intact (échec amont) ou si
     * le nouveau texte est déjà sur disque (relecture seule en échec). C'est ce
     * discriminant que l'appelant mappe sur la consigne de déploiement.
     */
    replaced: boolean;
    /** Ce que le disque a rendu après le rename (indéterminé si erreur amont). */
    reread: string | null;
    /** Erreur d'écriture/renommage/relecture. L'original n'est garanti intact que si `replaced` est `false`. */
    error: string | null;
    /**
     * #5876 — le sort des DROITS (ACL) du fichier final : `preserved` (ceux de
     * la cible ont été reproduits et vérifiés), `inherited` (la cible n'avait
     * que des droits hérités — rien à reporter), `error` (les droits n'ont pas
     * pu être lus ou reproduits — la cible n'a alors PAS été remplacée).
     */
    acl: FileAclOutcome;
}

let tempCounter = 0;

/**
 * Écrit `text` dans `envPath` via temp-voisin + rename, puis relit pour
 * vérifier. En cas d'échec avant le rename, la cible n'est PAS touchée et le
 * temporaire est retiré.
 */
export function writeSeatEnvAtomically(
    envPath: string,
    text: string,
    aclIo?: FileAclIo,
): CascadeEnvFileWrite {
    const dir = dirname(envPath);
    tempCounter += 1;
    const tmp = join(dir, `.claude-cascade-apply-${process.pid}-${tempCounter}-${randomBytes(4).toString('hex')}.tmp`);
    // #4427 (review ai-01, item 2b): le rename REMPLACE le mode de la cible par
    // celui du temporaire (créé `0o666 & ~umask`). Sur un siège Linux un `.env`
    // en `0600` redeviendrait lisible par le groupe au premier apply ; on
    // recopie donc le mode d'origine. Sous Windows, le mode n'est qu'un bit
    // read-only — les ACL gouvernent réellement — et l'appel y est sans effet.
    let originalMode: number | null = null;
    try {
        originalMode = statSync(envPath).mode & 0o777;
    } catch {
        /* pas de cible (première écriture du siège) : rien à préserver */
    }
    let acl: FileAclOutcome = 'inherited';
    try {
        // #5876 : le temporaire est créé VIDE (`open` exclusif — une création,
        // pas une écriture), les DROITS de la cible y sont reproduits et
        // VÉRIFIÉS, et le texte n'y est écrit qu'APRÈS — le contenu ne passe
        // jamais par un fichier aux droits du dossier. Si les droits ne
        // peuvent pas être reposés, l'échec est rendu ICI : la cible n'est pas
        // remplacée.
        const tmpFd = openSync(tmp, 'wx');
        try {
            closeSync(tmpFd);
        } catch {
            /* le descripteur se fermera à la sortie du processus */
        }
        if (originalMode !== null) {
            try {
                // chmod n'est PAS masqué par l'umask, contrairement au mode
                // passé à create — c'est le seul moyen fiable de recopier.
                chmodSync(tmp, originalMode);
            } catch {
                /* préserver le mode est un mieux, pas le contrat : le contenu primera */
            }
        }
        acl = preserveFileAcl(envPath, tmp, aclIo);
        if (acl === 'error') {
            throw new Error(
                `ACL de la cible non reposée sur le temporaire — la cible n'est PAS remplacée (${envPath})`,
            );
        }
        writeFileSync(tmp, text, 'utf8');
        renameSync(tmp, envPath);
    } catch (err) {
        // Le temporaire ne doit jamais survivre à un échec — un voisin qui
        // traîne dans le répertoire du siège serait lu comme un geste réussi.
        try {
            unlinkSync(tmp);
        } catch {
            /* déjà parti : le rename a peut-être réussi puis échoué après */
        }
        let reread: string | null = null;
        try {
            reread = readFileSync(envPath, 'utf8');
        } catch {
            /* la cible peut ne pas exister — on ne masque pas l'erreur amont */
        }
        return { applied: false, replaced: false, reread, error: err instanceof Error ? err.message : String(err), acl };
    }
    // #4427 (review ai-01, item 2a): la relecture est DANS le filet — une
    // relecture qui échoue (antivirus qui verrouille, fichier retiré entre le
    // rename et le read) doit rendre `applied:false`, jamais propager une
    // exception hors du module. Le contrat d'en-tête l'exige : `applied` n'est
    // vrai QUE si le disque a rendu le texte — un échec de relecture ne prouve
    // rien et ne peut donc pas valoir succès.
    let reread: string | null = null;
    try {
        reread = readFileSync(envPath, 'utf8');
    } catch (err) {
        // Le remplacement A EU LIEU : le nouveau texte est probablement sur
        // disque, c'est la RELECTURE seule qui échoue — d'où `replaced:true`,
        // pour que l'appelant ne dise jamais « l'original est intact » ici.
        return { applied: false, replaced: true, reread, error: err instanceof Error ? err.message : String(err), acl };
    }
    return { applied: reread === text, replaced: true, reread, error: null, acl };
}
