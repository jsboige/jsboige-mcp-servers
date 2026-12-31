/**
 * #6040 — la FORME d'une pièce de clé, et ce qu'elle implique.
 *
 * Une clé d'accès se livre d'un siège à l'autre par une pièce jointe RooSync.
 * Le constat mesuré le 31/12 (#6040) : la pièce reste dans le store après sa
 * réception, et chaque siège qui a accès au store peut la relire — `attachments_get`
 * rendait la valeur en base64 dans le contexte de l'appelant.
 *
 * Le NOM de la pièce est le seul critère retenu (#6040 : « le nom du fichier est
 * mon seul critère : une clé dans une pièce au nom neutre n'est pas comptée »).
 * Une pièce au nom neutre reste donc ce qu'elle est — la forme ne se devine pas,
 * elle ne s'invente pas.
 *
 * Deux conséquences, distinctes et cumulables :
 *   - B : la livraison d'une pièce de clé porte une DURÉE DE VIE (7 jours par
 *     défaut) — et jamais une destruction à la lecture (le message est marqué lu
 *     AVANT que la pièce soit récupérée : une destruction à la lecture perdrait
 *     la clé) ;
 *   - C : `attachments_get` n'affiche plus la valeur d'une pièce de clé — il
 *     l'écrit dans le chemin demandé et rend sa taille et son empreinte
 *     tronquée (le mode inline lui est refusé).
 */

import { createHash } from 'crypto';

/**
 * Durée de vie par défaut d'une livraison de pièce de clé (#6040 B).
 * L'expéditeur peut en demander une autre — celle-ci s'applique quand il n'en
 * demande pas.
 */
export const SECRET_ATTACHMENT_DEFAULT_TTL = '7d';

/** Longueur de l'empreinte tronquée rendue par `attachments_get` (#6040 C). */
const TRUNCATED_DIGEST_LENGTH = 12;

/**
 * Extensions qui annoncent un conteneur de secret — le contenu EST la clé.
 * Volontairement étroit : `.key` est une extension de clé, `.keys` et `.envrc`
 * ne le sont pas (le dernier est un script).
 */
const SECRET_EXTENSIONS = new RegExp(
    '\\.(pem|key|pfx|p12|jks|kdbx|netrc|asc|gpg|ppk|env)$',
    'i'
);

/**
 * Noms de fichiers entiers qui annoncent une clé — les clés SSH, dont le nom
 * ne contient aucun mot du vocabulaire (`.env` est couvert par l'extension).
 */
const SECRET_EXACT_NAMES = /^(id_rsa|id_dsa|id_ecdsa|id_ed25519)$/i;

/**
 * Mots qui annoncent une clé ou un jeton, une fois le nom découpé sur ses
 * séparateurs (`.`, `_`, `-`, l'espace). Le découpage évite les faux positifs
 * d'une recherche par sous-chaîne : `keyboard.js`, `monkey.txt` et
 * `tokenizer.json` ne contiennent aucun de ces mots.
 */
const SECRET_NAME_TOKENS = new Set([
    'key',
    'keys',
    'apikey',
    'token',
    'tokens',
    'secret',
    'secrets',
    'credential',
    'credentials',
    'password',
    'passwords',
    'passwd',
    'pwd',
    'auth',
    'oauth',
    'bearer',
    'jwt',
    'netrc',
    // `env` couvre `env.production` et compagnie (`.env` est couvert par
    // l'extension) — `envoy.conf` ne matche pas : le mot entier est exigé.
    'env',
]);

/**
 * Le nom de la pièce annonce-t-il une clé ou un jeton ?
 *
 * Le chemin est réduit à son dernier segment (le NOM porte le signal, pas le
 * dossier : `/tmp/notes/key.txt` est une pièce de clé, `/tmp/key.txt/notes` ne
 * l'est pas).
 *
 * @param name Nom de la pièce jointe (chemin accepté — seul le dernier
 *   segment est lu). Absent ou vide = aucune forme.
 */
export function isSecretShapedFilename(name: string | undefined | null): boolean {
    if (!name) return false;
    const base = name.replace(/\\/g, '/').split('/').pop() ?? '';
    if (!base) return false;
    if (SECRET_EXTENSIONS.test(base)) return true;
    if (SECRET_EXACT_NAMES.test(base)) return true;
    const tokens = base.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
    return tokens.some((token) => SECRET_NAME_TOKENS.has(token));
}

/**
 * Empreinte tronquée d'un contenu (#6040 C) — le digest rend la pièce
 * vérifiable par son destinataire (comparaison avec sa copie locale) SANS
 * rendre la valeur : 48 bits de SHA-256, pas le contenu.
 *
 * @param content Contenu de la pièce.
 */
export function truncatedDigest(content: Buffer): string {
  return createHash('sha256')
    .update(content)
    .digest('hex')
    .slice(0, TRUNCATED_DIGEST_LENGTH);
}
