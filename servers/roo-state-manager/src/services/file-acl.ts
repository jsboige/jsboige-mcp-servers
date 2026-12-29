/**
 * #5876 — les DROITS (ACL) d'un fichier Windows, lus et reportés sur un fichier voisin.
 *
 * Sous Windows, le `rename` REMPLACE la DACL de la cible par celle du temporaire :
 * un `.env` porteur de clés, dont la liste de droits a été posée à la main,
 * perd sa restriction au premier `apply` d'une cascade — sans message. Le
 * module POSIX voisin (`cascade-env-file.ts`) ne peut rien voir de cela : son
 * `chmod` ne pose qu'un bit read-only, et les ACL gouvernent réellement.
 *
 * L'instrument est l'API .NET de Windows, appelée par `powershell.exe` :
 * `[IO.File]::GetAccessControl(path,'Access')` rend le DESCripteur de sécurité
 * au format **SDDL**, et `[IO.File]::SetAccessControl` en pose un. Le SDDL
 * est une chaîne de SID et de drapeaux — ASCII, jamais un nom de compte :
 *
 * - `icacls` avait été retenu d'abord, mais sa SORTIE est du TEXTE LOCALISÉ
 *   (mesuré le 29/12 sur ce siège : « le mappage entre les noms de compte et
 *   les ID de sécurité n'a pas été effectué » pour un nom anglais, et un refus
 *   `1332` à la repose). Le refus `DENY` complet y est imprimé `(N)` — sans
 *   `(DENY)` — donc rejoué en `(N)` il SUPPRIME au lieu de refuser ;
 * - un nom de compte se repose par NOM, donc dans la page de code du poste :
 *   un nom accentué passe mal sur un poste `850` ;
 * - le SDDL porte des SID : la langue du poste n'intervient plus, et un refus
 *   `DENY` y est explicite (`(D;;FA;;;BG)`).
 *
 * Mesuré le 29/12 sur ce siège (probe `.tmp/exec-20261229-0611Z/acl-probe*.ps1`) :
 *
 * - un fichier QUI HÉRITE plus un `F` EXPLICITE pour l'utilisateur se copie
 *   sur un voisin, SDDL pour SDDL (`D:AI(A;;FA;;;S-1-5-21-…-1001)(A;ID;FA;;;SY)…`) ;
 * - la copie `protect` porte les droits EFFECTIFS de la source et n'hérite plus
 *   de rien (`D:PAI(A;;FA;;;SY)(A;;FA;;;BA)(A;;FA;;;S-1-5-21-…-1001)`) ;
 * - un refus complet pour un groupe (`(D;;FA;;;BG)`) survit à la copie ;
 * - un chemin absent rend le code de sortie `2`, un accès refusé `5` ;
 * - l'API .NET ne dépend d'aucun module PowerShell : la lecture passe avec un
 *   `PSModulePath` VIDE (mesuré) — `Get-Acl`/`Set-Acl`, eux, en dépendent.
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
 *   elle reçoit donc les droits EFFECTIFS de la source et perd son
 *   héritage — au moins autant de restriction que la source. Les sauvegardes
 *   de cascade vivent sur le partage RooSync, un Google Drive que Windows voit
 *   en FAT32 : ce volume REFUSE toute liste de droits (mesuré le 29/12 sur
 *   ai-01). La destination n'y est acceptée que si les droits que le volume lui
 *   donne n'ouvrent le fichier à personne de plus que la source.
 *
 * Le contrat est le même partout : `preserved` (les droits de la cible ont été
 * reproduits et vérifiés), `inherited` (la cible n'avait que des droits
 * hérités — rien à reporter ; ou le volume de la destination refuse les listes
 * de droits, et les siens n'ouvrent à personne de plus), `error` (les droits n'ont pas pu être lus,
 * reportés ou vérifiés). `error` ne remplace JAMAIS la cible : l'appelant
 * échoue en laissant le fichier d'origine en place.
 *
 * @module services/file-acl
 * @issue roo-extensions#5876
 */

import { spawnSync } from 'child_process';

/** Le sort des droits du fichier final — la réponse que l'`apply` rend. */
export type FileAclOutcome = 'preserved' | 'inherited' | 'error';

/** Une entrée de la DACL : l'autorisation, son refus, ou sa restriction. */
export type FileAclAceType = 'allow' | 'deny';

/**
 * Une ACE du SDDL, lue.
 *
 * Un ACE : `(type;drapeaux;droits;typeObjet;typeObjetHérité;sid)` —
 * `(A;ID;FA;;;S-1-5-21-…-1001)` : une AUTORISATION, drapeaux `ID`
 * (héritée du dossier), droits `FA` (tout), pour le SID donné.
 */
export interface FileAclAce {
    /** `allow` ou `deny` — le refus est une ACE comme une autre. */
    type: FileAclAceType;
    /** Les droits, en hexadécimal (`FA` = tout, `WD` = écrire). */
    rights: string;
    /** Le titulaire, en SID (jamais un nom de compte : le SDDL n'en porte pas). */
    sid: string;
    /** `true` quand l'ACE est HÉRITÉE du dossier (drapeau `ID`). */
    inherited: boolean;
}

/** Les droits d'un fichier, lus. */
export interface FileAclDescriptor {
    /** Le SDDL tel que Windows l'a rendu — la source de la comparaison. */
    sddl: string;
    /** `true` quand la DACL est PROTÉGÉE (le drapeau `P`) : elle n'hérite plus. */
    protected: boolean;
    /** Les ACE, dans l'ordre du SDDL. */
    aces: FileAclAce[];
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
 * SORTIE du script — mesuré le 29/12 : `0` succès, `2` fichier introuvable,
 * `5` accès refusé — donc sans dépendre de la langue du poste.
 */
export type FileAclReadResult =
    | { status: 'ok'; sddl: string }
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
     * Reporte les droits de `sourceSddl` sur `path` — `false` en cas d'échec.
     *
     * `protect` retire l'héritage de `path` ET pose alors TOUS les droits
     * EFFECTIFS de la source, y compris ceux que la source héritait du
     * dossier : la destination ne doit plus rien hériter, et doit porter les
     * mêmes droits EFFECTIFS que la source. Sans `protect`, la DACL de la
     * source est posée telle quelle — le destination reste dans le dossier,
     * dont il garde l'héritage.
     */
    apply(path: string, sourceSddl: string, protect: boolean): boolean;
    /**
     * Le compte du processus, écrit comme le SDDL l'écrit (un SID, ou son
     * abréviation) — `null` ou absent quand il est inconnu.
     */
    self?(): string | null;
}

const POWERSHELL_TIMEOUT_MS = 15_000;

/** Le code de sortie du script quand le chemin n'existe pas (mesuré : 2). */
const PS_EXIT_MISSING = 2;
/** Le code de sortie du script quand l'accès est refusé (mesuré : 5). */
const PS_EXIT_DENIED = 5;

/**
 * Le script de LECTURE.
 *
 * Les chemins passent par l'ENVIRONNEMENT : jamais par la ligne de commande,
 * donc jamais par une page de code. Le SDDL rendu est ASCII (SID, drapeaux,
 * droits hexadécimaux) : sa lecture ne dépend pas de la locale du poste.
 *
 * L'exception utile est emboîtée (`MethodInvocationException` →
 * `FileNotFoundException`) : on descend jusqu'à l'exception .NET réelle.
 */
const READ_SDDL_SCRIPT = [
    "$ErrorActionPreference = 'Stop'",
    'try {',
    "  $s = [IO.File]::GetAccessControl($env:ACL_SRC, 'Access')",
    "  [Console]::Out.Write($s.GetSecurityDescriptorSddlForm('Access'))",
    '  exit 0',
    '} catch {',
    '  $ex = $_.Exception',
    '  while ($ex.InnerException) { $ex = $ex.InnerException }',
    '  if ($ex -is [System.UnauthorizedAccessException]) { exit 5 }',
    '  if ($ex -is [System.IO.FileNotFoundException]) { exit 2 }',
    '  if ($ex -is [System.IO.DirectoryNotFoundException]) { exit 2 }',
    '  exit 1',
    '}',
].join('\n');

/**
 * Le script d'ÉCRITURE.
 *
 * `ACL_SDDL` est le descripteur SOURCE, tel que lu : les droits posés sont
 * exactement ceux qui ont été lus et qui seront comparés — pas une relecture
 * de la source, qui pourrait avoir changé entre les deux.
 */
const APPLY_SDDL_SCRIPT = [
    "$ErrorActionPreference = 'Stop'",
    'try {',
    '  $d = New-Object Security.AccessControl.FileSecurity',
    "  $d.SetSecurityDescriptorSddlForm($env:ACL_SDDL, 'Access')",
    "  if ($env:ACL_PROTECT -eq '1') { $d.SetAccessRuleProtection($true, $true) }",
    '  [IO.File]::SetAccessControl($env:ACL_DST, $d)',
    '  exit 0',
    '} catch {',
    '  $ex = $_.Exception',
    '  while ($ex.InnerException) { $ex = $ex.InnerException }',
    '  if ($ex -is [System.UnauthorizedAccessException]) { exit 5 }',
    '  if ($ex -is [System.IO.FileNotFoundException]) { exit 2 }',
    '  if ($ex -is [System.IO.DirectoryNotFoundException]) { exit 2 }',
    '  exit 1',
    '}',
].join('\n');

/**
 * Le script du COMPTE COURANT : un descripteur à une seule entrée, pour lire le
 * compte sous la forme même qu'il a dans un SDDL (`LA` pour l'administrateur
 * intégré, le SID complet sinon).
 */
const SELF_SDDL_SCRIPT = [
    "$ErrorActionPreference = 'Stop'",
    '$u = [Security.Principal.WindowsIdentity]::GetCurrent().User',
    '$d = New-Object Security.AccessControl.FileSecurity',
    "$d.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule($u, 'FullControl', 'Allow')))",
    "[Console]::Out.Write($d.GetSecurityDescriptorSddlForm('Access'))",
].join('\n');

/** Exécute un script PowerShell et rend sa sortie — `null` si l'appel échoue. */
function runPowerShell(
    script: string,
    env: Record<string, string>,
): { status: number; stdout: string } | null {
    const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
        encoding: 'utf8',
        timeout: POWERSHELL_TIMEOUT_MS,
        windowsHide: true,
        env: { ...process.env, ...env },
    });
    if (result.error) return null;
    return { status: typeof result.status === 'number' ? result.status : -1, stdout: result.stdout ?? '' };
}

/** La section `D:` du SDDL — la DACL, sans le propriétaire ni le groupe. */
function extractDaclSection(sddl: string): string {
    const start = sddl.indexOf('D:');
    if (start === -1) return '';
    let depth = 0;
    for (let i = start + 2; i < sddl.length; i += 1) {
        const ch = sddl[i];
        if (ch === '(') depth += 1;
        else if (ch === ')') depth -= 1;
        // Un `;` hors parenthèses ouvre la section suivante (`O:`, `G:`, `S:`).
        else if (ch === ';' && depth === 0) return sddl.slice(start + 2, i);
    }
    return sddl.slice(start + 2);
}

/**
 * Lit un SDDL.
 *
 * Le SDDL est une section `D:` : des drapeaux (`P` protégée, `AI`
 * auto-héritée) puis des ACE `(type;drapeaux;droits;typeObjet;typeObjetHérité;sid)`.
 * Les SID sont des ABRÉVIATIONS connues (`SY` = Local System, `BA` =
 * Administrateurs, `BG` = Invités, `WD` = Tout le monde) : elles sont
 * rendues telles quelles, et la comparaison se fait sur la chaîne.
 */
export function parseAccessSddl(sddl: string): FileAclDescriptor {
    const dacl = extractDaclSection(sddl);
    const firstAce = dacl.indexOf('(');
    const flags = firstAce === -1 ? dacl : dacl.slice(0, firstAce);
    const aces: FileAclAce[] = [];
    if (firstAce !== -1) {
        for (const match of dacl.matchAll(/\(([^()]*)\)/g)) {
            const parts = (match[1] ?? '').split(';');
            const type: FileAclAceType = parts[0] === 'D' ? 'deny' : 'allow';
            const aceFlags = parts[1] ?? '';
            const rights = (parts[2] ?? '').toUpperCase();
            const sid = (parts[5] ?? '').toUpperCase();
            aces.push({ type, rights, sid, inherited: aceFlags.includes('ID') });
        }
    }
    return {
        sddl,
        protected: flags.includes('P'),
        aces,
        hasExplicit: aces.some((ace) => !ace.inherited),
    };
}

/** L'implémentation Windows, par l'API .NET (SDDL). */
export const windowsFileAclIo: FileAclIo = {
    supported: process.platform === 'win32',
    read(path: string): FileAclReadResult {
        const result = runPowerShell(READ_SDDL_SCRIPT, { ACL_SRC: path });
        if (result === null) return { status: 'error' };
        if (result.status === PS_EXIT_MISSING) return { status: 'missing' };
        if (result.status === PS_EXIT_DENIED) return { status: 'denied' };
        if (result.status !== 0) return { status: 'error' };
        const sddl = result.stdout.trim();
        if (!sddl) return { status: 'error' };
        return { status: 'ok', sddl };
    },
    apply(path: string, sourceSddl: string, protect: boolean): boolean {
        const result = runPowerShell(APPLY_SDDL_SCRIPT, {
            ACL_SDDL: sourceSddl,
            ACL_DST: path,
            ACL_PROTECT: protect ? '1' : '0',
        });
        return result !== null && result.status === 0;
    },
    self(): string | null {
        const result = runPowerShell(SELF_SDDL_SCRIPT, {});
        if (result === null || result.status !== 0) return null;
        return parseAccessSddl(result.stdout.trim()).aces[0]?.sid ?? null;
    },
};

/** Deux jeux de droits sont-ils les mêmes ? (ordre ignoré, héritage compté) */
export function sameFileAcl(a: FileAclDescriptor, b: FileAclDescriptor): boolean {
    const key = (ace: FileAclAce) =>
        `${ace.type}|${ace.rights}|${ace.sid}|${ace.inherited ? 'I' : 'E'}`;
    const left = a.aces.map(key).sort();
    const right = b.aces.map(key).sort();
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
export function sameEffectiveFileAcl(a: FileAclDescriptor, b: FileAclDescriptor): boolean {
    const key = (ace: FileAclAce) => `${ace.type}|${ace.rights}|${ace.sid}`;
    const left = [...new Set(a.aces.map(key))].sort();
    const right = [...new Set(b.aces.map(key))].sort();
    return left.length === right.length && left.every((value, index) => value === right[index]);
}

/**
 * Le temporaire est-il aussi RESTREINT que la cible ?
 *
 * Le temporaire est un voisin de la cible : il hérite du même dossier, il
 * reçoit les droits de la cible, et le résultat est COMPARÉ à celui de la
 * cible. Un écart ⇒ `error` : l'appelant n'écrit rien.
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
    const sourceAcl = parseAccessSddl(source.sddl);
    if (!sourceAcl.hasExplicit) {
        // La cible n'a que des droits hérités : le temporaire, né dans le même
        // dossier, hérite des mêmes. On le vérifie — l'héritage peut avoir
        // changé entre la lecture et l'écriture (le dossier a été resserré
        // depuis). Auquel cas les droits de la cible sont reproduits
        // EXPLICITEMENT sur le temporaire : ce sont eux qui doivent survivre,
        // pas ceux du dossier du jour.
        const inherited = io.read(tempPath);
        if (inherited.status !== 'ok') return 'error';
        if (sameEffectiveFileAcl(sourceAcl, parseAccessSddl(inherited.sddl))) return 'inherited';
        if (!io.apply(tempPath, source.sddl, true)) return 'error';
        const reproduced = io.read(tempPath);
        if (reproduced.status !== 'ok') return 'error';
        return sameEffectiveFileAcl(sourceAcl, parseAccessSddl(reproduced.sddl)) ? 'preserved' : 'error';
    }
    // La cible porte des droits EXPLICITES : ils sont reproduits sur le
    // temporaire. Si la cible n'héritait de rien, le temporaire doit
    // n'hériter de rien non plus — sinon il hériterait de droits que la
    // cible n'a pas.
    const sourceHasInherited = sourceAcl.aces.some((ace) => ace.inherited);
    if (!io.apply(tempPath, source.sddl, !sourceHasInherited)) return 'error';
    const applied = io.read(tempPath);
    if (applied.status !== 'ok') return 'error';
    if (sameFileAcl(sourceAcl, parseAccessSddl(applied.sddl))) return 'preserved';
    // Les droits diffèrent (le dossier a changé depuis la création de la
    // cible) : on les reproduit explicitement, droits hérités compris.
    if (!io.apply(tempPath, source.sddl, true)) return 'error';
    const reproduced = io.read(tempPath);
    if (reproduced.status !== 'ok') return 'error';
    return sameEffectiveFileAcl(sourceAcl, parseAccessSddl(reproduced.sddl)) ? 'preserved' : 'error';
}

/**
 * Les droits de `destination` n'ouvrent-ils le fichier à PERSONNE de plus que ceux de `source` ?
 *
 * Le compte du processus (`self`) n'est jamais « quelqu'un de plus » : il vient
 * de lire la source, et un volume sans liste de droits lui annonce toujours un
 * accès complet. Il faut le connaître, parce qu'une source peut lui donner
 * accès par un GROUPE sans jamais le nommer — c'est le cas d'un `.env` posé sur
 * un disque de données.
 *
 * Trois refus : une destination SANS entrée (une DACL nulle ouvre à tous) ; un
 * autre compte que la source n'autorise pas avec les MÊMES droits ; un autre compte quand la source
 * porte un REFUS (rien ne dit que le compte refusé n'en est pas membre).
 */
function opensToNobodyNew(
    source: FileAclDescriptor,
    destination: FileAclDescriptor,
    self: string | null,
): boolean {
    if (destination.aces.length === 0) return false;
    const others = destination.aces.filter((ace) => ace.type === 'allow' && ace.sid !== self);
    if (others.length === 0) return true;
    if (source.aces.some((ace) => ace.type === 'deny')) return false;
    const allowed = new Set(source.aces.map((ace) => `${ace.rights}|${ace.sid}`));
    return others.every((ace) => allowed.has(`${ace.rights}|${ace.sid}`));
}

/**
 * La destination reçoit-elle au moins la RESTRICTION de la source ?
 *
 * La destination vit dans un autre dossier (une sauvegarde) : elle ne peut pas
 * hériter des mêmes droits. Elle reçoit donc TOUS les droits EFFECTIFS de la
 * source, et perd son héritage — elle est ainsi AU MOINS autant restreinte que
 * la source.
 *
 * Si la pose échoue, la destination est relue telle quelle : sur un volume sans
 * liste de droits (Google Drive), elle est acceptée quand elle n'ouvre le
 * fichier à personne de plus (`opensToNobodyNew`), refusée sinon.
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
    const sourceAcl = parseAccessSddl(source.sddl);
    const posed = io.apply(destinationPath, source.sddl, true);
    const applied = io.read(destinationPath);
    if (applied.status !== 'ok') return 'error';
    const destinationAcl = parseAccessSddl(applied.sddl);
    if (!posed) {
        return opensToNobodyNew(sourceAcl, destinationAcl, io.self?.() ?? null) ? 'inherited' : 'error';
    }
    return sameEffectiveFileAcl(sourceAcl, destinationAcl)
        ? 'preserved'
        : 'error';
}
