/**
 * #5876 — les DROITS (ACL) d'un fichier Windows, lus et reportés sur un fichier voisin.
 *
 * Sous Windows, le `rename` REMPLACE la DACL de la cible par celle du temporaire :
 * un `.env` porteur de clés, dont la liste de droits a été posée à la main,
 * perd sa restriction au premier `apply` d'une cascade — sans message. Le
 * module POSIX voisin (`cascade-env-file.ts`) ne peut rien voir de cela : son
 * `chmod` ne pose qu'un bit read-only, et les ACL gouvernent réellement.
 *
 * Le mécanisme ici est **NATUREL** : `icacls`, l'outil de Windows qui lit et
 * écrit les listes de droits. Le PowerShell du projet n'a pas été retenu —
 * `Get-Acl`/`Set-Acl` vivent dans le module `Microsoft.PowerShell.Security`,
 * qui ne se charge pas depuis un processus Node sur un poste dont le
 * `PSModulePath` est tronqué (mesuré le 29/12 sur ce siège : le module
 * « n'a pas pu être chargé » sous `powershell.exe` 5.1, alors que la même
 * commande passe depuis un shell interactif).
 *
 * Deux opérations, qui ne se confondent pas :
 *
 * - `preserveFileAcl(cible, temporaire)` — le temporaire est un VOISIN de la
 *   cible (même dossier) : il hérite des mêmes droits hérités, et reçoit les
 *   droits EXPLICITES de la cible. Le résultat est comparé à celui de la cible
 *   avant le `rename` : ce qui n'est pas reproductible est une ÉCHEC, pas un
 *   « ça ira » ;
 * - `applySourceRestriction(source, destination)` — la destination est dans un
 *   AUTRE dossier (une sauvegarde) : elle ne peut pas hériter des mêmes droits,
 *   elle reçoit donc les droits EXPLICITES de la source et perd son
 *   héritage — au moins autant de restriction que la source.
 *
 * Le contrat est le même partout : `preserved` (les droits de la cible ont été
 * reproduits et vérifiés), `inherited` (la cible n'avait que des droits
 * hérités — rien à reporter), `error` (les droits n'ont pas pu être lus,
 * reportés ou vérifiés). `error` ne remplace JAMAIS la cible : l'appelant
 * échoue en laissant le fichier d'origine en place.
 *
 * @module services/file-acl
 * @issue roo-extensions#5876
 */

import { spawnSync } from 'child_process';

/** Le sort des droits du fichier final — la réponse que l'`apply` rend. */
export type FileAclOutcome = 'preserved' | 'inherited' | 'error';

/** Un droit d'accès, tel que `icacls` l'imprime. */
export interface FileAclRule {
    /** Le titulaire : un compte local, un groupe, un SID. */
    principal: string;
    /** Le jeu de droits tel qu'imprimé : `F`, `RX`, `M`, `GR,GW`… */
    rights: string;
    /** `true` pour une entrée de refus (`icacls` l'imprime `(DENY)`). */
    deny: boolean;
    /** `true` pour une entrée héritée du dossier (`icacls` l'imprime `(I)`). */
    inherited: boolean;
}

/** Les droits d'un fichier, lus. */
export interface FileAclRules {
    rules: FileAclRule[];
    /** Au moins un droit EXPLICITE (posé sur le fichier, pas hérité du dossier). */
    hasExplicit: boolean;
}

/**
 * La lecture des droits d'un chemin.
 *
 * `missing` et `denied` sont DISTINCTS, et la distinction porte une décision :
 * un fichier absent n'a AUCUN droit à reporter (l'écriture crée le fichier
 * avec les droits du dossier, comme avant), un fichier dont les droits sont
 * ILLISIBLES doit au contraire faire échouer l'écriture (les droits de la
 * cible seraient perdus sans bruit). La distinction se lit dans le CODE DE
 * SORTIE d'`icacls` — mesuré le 29/12 : `0` succès, `2` fichier introuvable,
 * `5` accès refusé — donc sans dépendre de la langue du poste.
 */
export type FileAclReadResult =
    | { status: 'ok'; rules: FileAclRules }
    | { status: 'missing' }
    | { status: 'denied' }
    | { status: 'error' };

/**
 * Les deux opérations dont l'implémentation a besoin. Injectées pour que les
 * tests puissent produire un échec DÉTERMINISTE (une ACL illisible) sans
 * dépendre de l'état d'un poste.
 */
export interface FileAclIo {
    /**
     * `false` quand la plateforme ne gère pas de DACL (POSIX : les droits
     * sont le MODE, que l'appelant recopie séparément). Un `io` injecté par un
     * test déclare `true` : le test alors s'exerce sur toutes les plateformes.
     */
    supported: boolean;
    /** Les droits de `path`, ou la raison pour laquelle ils ne sont pas lisibles. */
    read(path: string): FileAclReadResult;
    /**
     * Reporte les droits de `source` sur `path` — `false` en cas d'échec.
     *
     * `protect` retire l'héritage de `path` ET applique alors TOUTES les
     * règles de la source, y compris celles que la source héritait du dossier
     * : la destination ne doit plus rien hériter, et doit porter les mêmes
     * droits EFFECTIFS que la source. Sans `protect`, seules les règles
     * EXPLICITES de la source sont posées — le destination reste dans le
     * dossier, dont il garde l'héritage.
     */
    applyExplicit(path: string, source: FileAclRules, protect: boolean): boolean;
}

const ICACLS_TIMEOUT_MS = 10_000;

/** Le code de sortie d'`icacls` quand le chemin n'existe pas (mesuré : 2). */
const ICACLS_EXIT_MISSING = 2;
/** Le code de sortie d'`icacls` quand l'accès est refusé (mesuré : 5). */
const ICACLS_EXIT_DENIED = 5;

/** Exécute `icacls` et rend sa sortie — `null` si l'outil échoue ou est absent. */
function runIcacls(args: string[]): { status: number; stdout: string } | null {
    const result = spawnSync('icacls', args, {
        encoding: 'utf8',
        timeout: ICACLS_TIMEOUT_MS,
        windowsHide: true,
    });
    if (result.error) return null;
    return { status: typeof result.status === 'number' ? result.status : -1, stdout: result.stdout ?? '' };
}

/**
 * Parse la sortie d'`icacls` en règles.
 *
 * La première ligne porte le CHEMIN puis le premier droit ; les suivantes sont
 * alignées et ne portent que le droit. Les noms de titulaire sont ceux
 * qu'`icacls` imprime — donc LOCAUX (`AUTORITE NT\Système`,
 * `MYIA-PO-2024\jsboi`) : ils se repassent tels quels à `icacls`, qui les
 * résout de nouveau. (Un nom anglais passé à la main serait refusé sur un
 * poste français — mesuré le 29/12 : `BUILTIN\Users` → « le mappage entre les
 * noms de compte et les ID de sécurité n'a pas été effectué ».)
 */
export function parseIcaclsOutput(raw: string, filePath: string): FileAclRules {
    const rules: FileAclRule[] = [];
    for (const line of raw.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        // La ligne de résumé d'`icacls` (« 1 fichiers correctement traités… »,
        // « 1 file successfully processed… ») : elle commence par un nombre,
        // quelle que soit la langue du poste.
        if (/^\d+\s+\S/.test(trimmed)) continue;
        // La première ligne commence par le chemin affiché ; on le retire.
        const rest = line.startsWith(filePath) ? line.slice(filePath.length).trim() : trimmed;
        const match = rest.match(/^(.*?):((?:\([A-Z]+\))*)\(([^)]*)\)$/);
        if (!match) continue;
        const flags = match[2] ?? '';
        rules.push({
            principal: (match[1] ?? '').trim(),
            rights: (match[3] ?? '').trim(),
            deny: flags.includes('(DENY)'),
            inherited: flags.includes('(I)'),
        });
    }
    return { rules, hasExplicit: rules.some((r) => !r.inherited) };
}

/** L'implémentation Windows, par `icacls`. */
export const windowsFileAclIo: FileAclIo = {
    supported: process.platform === 'win32',
    read(path: string): FileAclReadResult {
        const result = runIcacls([path]);
        if (result === null) return { status: 'error' };
        if (result.status === ICACLS_EXIT_MISSING) return { status: 'missing' };
        if (result.status === ICACLS_EXIT_DENIED) return { status: 'denied' };
        if (result.status !== 0) return { status: 'error' };
        return { status: 'ok', rules: parseIcaclsOutput(result.stdout, path) };
    },
    applyExplicit(path: string, source: FileAclRules, protect: boolean): boolean {
        try {
            // `protect` : la destination ne doit PLUS rien hériter du dossier —
            // elle reçoit alors TOUTES les règles de la source, y compris celles
            // que la source héritait (sinon la destination n'aurait aucun droit
            // là où la source en avait). C'est le cas d'une sauvegarde, qui vit
            // dans un autre dossier, et d'un temporaire dont la cible est
            // « protégée » (aucun droit hérité).
            const rules = protect ? source.rules : source.rules.filter((r) => !r.inherited);
            if (rules.length === 0) return true;
            if (protect) {
                const inheritance = runIcacls([path, '/inheritance:r']);
                if (inheritance === null || inheritance.status !== 0) return false;
            }
            for (const rule of rules) {
                const arg = `${rule.principal}:(${rule.rights})`;
                const args = rule.deny ? [path, '/deny', arg] : [path, '/grant:r', arg];
                const applied = runIcacls(args);
                if (applied === null || applied.status !== 0) return false;
            }
            return true;
        } catch {
            return false;
        }
    },
};

/** Deux jeux de droits sont-ils les mêmes ? (ordre ignoré, héritage compté) */
export function sameFileAclRules(a: FileAclRules, b: FileAclRules): boolean {
    const key = (r: FileAclRule) =>
        `${r.principal}|${r.rights}|${r.deny ? 'deny' : 'allow'}|${r.inherited ? 'I' : 'E'}`;
    const left = a.rules.map(key).sort();
    const right = b.rules.map(key).sort();
    return left.length === right.length && left.every((value, index) => value === right[index]);
}

/**
 * Les droits EFFECTIFS sont-ils les mêmes ? (l'héritage ignoré)
 *
 * C'est l'invariant qui compte pour la cible finale : ce qui compte est
 * QUI PEUT QUOI, pas la façon dont la règle a été posée (héritée du dossier ou
 * explicite). Une source dont les droits venaient du dossier et une
 * destination qui les porte explicitement ont les mêmes droits effectifs.
 */
export function sameEffectiveFileAclRules(a: FileAclRules, b: FileAclRules): boolean {
    const key = (r: FileAclRule) => `${r.principal}|${r.rights}|${r.deny ? 'deny' : 'allow'}`;
    const left = a.rules.map(key).sort();
    const right = b.rules.map(key).sort();
    return left.length === right.length && left.every((value, index) => value === right[index]);
}

/**
 * Le temporaire est-il aussi RESTREINT que la cible ?
 *
 * Le temporaire est un voisin de la cible : il hérite du même dossier, il
 * reçoit les droits explicites de la cible, et le résultat est COMPARÉ à celui
 * de la cible. Un écart ⇒ `error` : l'appelant n'écrit rien.
 */
export function preserveFileAcl(
    targetPath: string,
    tempPath: string,
    io: FileAclIo = windowsFileAclIo,
): FileAclOutcome {
    if (!io.supported) {
        // POSIX : les droits sont le MODE, que l'appelant recopie séparément.
        return 'inherited';
    }
    const source = io.read(targetPath);
    if (source.status === 'missing') {
        // La cible n'existe pas encore : elle n'a AUCUN droit à reporter. Le
        // temporaire, né dans le dossier, portera les droits du dossier — ce
        // que fait une création de fichier ordinaire.
        return 'inherited';
    }
    if (source.status !== 'ok') return 'error';
    const sourceHasInherited = source.rules.rules.some((r) => r.inherited);
    if (!source.rules.hasExplicit) {
        // La cible n'a que des droits hérités : le temporaire, né dans le même
        // dossier, hérite des mêmes. On le vérifie — l'héritage peut avoir
        // changé entre la lecture et l'écriture (le dossier a été resserré
        // depuis). Auquel cas les droits de la cible sont reproduits
        // EXPLICITEMENT sur le temporaire : ce sont eux qui doivent survivre,
        // pas ceux du dossier du jour.
        const inherited = io.read(tempPath);
        if (inherited.status !== 'ok') return 'error';
        if (sameEffectiveFileAclRules(source.rules, inherited.rules)) return 'inherited';
        if (!io.applyExplicit(tempPath, source.rules, true)) return 'error';
        const reproduced = io.read(tempPath);
        if (reproduced.status !== 'ok') return 'error';
        return sameEffectiveFileAclRules(source.rules, reproduced.rules) ? 'preserved' : 'error';
    }
    // La cible porte des droits EXPLICITES : ils sont reproduits sur le
    // temporaire. Si la cible est « protégée » (aucun droit hérité), le
    // temporaire doit l'être aussi — sinon il hériterait de droits que la
    // cible n'a pas.
    if (!io.applyExplicit(tempPath, source.rules, !sourceHasInherited)) return 'error';
    const applied = io.read(tempPath);
    if (applied.status !== 'ok') return 'error';
    if (sameFileAclRules(source.rules, applied.rules)) return 'preserved';
    // Les droits effectifs diffèrent (le dossier a changé depuis la création
    // de la cible) : on les reproduit explicitement, droits hérités compris.
    if (!io.applyExplicit(tempPath, source.rules, true)) return 'error';
    const reproduced = io.read(tempPath);
    if (reproduced.status !== 'ok') return 'error';
    return sameEffectiveFileAclRules(source.rules, reproduced.rules) ? 'preserved' : 'error';
}

/**
 * La destination reçoit-elle au moins la RESTRICTION de la source ?
 *
 * La destination vit dans un autre dossier (une sauvegarde) : elle ne peut pas
 * hériter des mêmes droits. Elle reçoit donc les droits EXPLICITES de la
 * source, et perd son héritage — elle est ainsi AU MOINS autant restreinte que
 * la source.
 */
export function applySourceRestriction(
    sourcePath: string,
    destinationPath: string,
    io: FileAclIo = windowsFileAclIo,
): FileAclOutcome {
    if (!io.supported) return 'inherited';
    const source = io.read(sourcePath);
    if (source.status === 'missing') return 'inherited';
    if (source.status !== 'ok') return 'error';
    // La destination est dans un AUTRE dossier : elle perd son héritage, sinon
    // elle hériterait de droits que la source n'a peut-être pas. Elle reçoit
    // donc TOUS les droits de la source, y compris ceux que la source
    // héritait du dossier — une sauvegarde de clés ne doit pas être plus
    // ouverte que la cible qu'elle remplace.
    if (!io.applyExplicit(destinationPath, source.rules, true)) return 'error';
    const applied = io.read(destinationPath);
    if (applied.status !== 'ok') return 'error';
    return sameEffectiveFileAclRules(source.rules, applied.rules) ? 'preserved' : 'error';
}
