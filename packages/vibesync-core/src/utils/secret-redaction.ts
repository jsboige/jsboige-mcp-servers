/**
 * Masquage des secrets au passage d'une frontière de PUBLICATION (#3584).
 *
 * Compose les deux couches :
 * - FORME (`redactSecrets`, ci-dessous) : motifs auto-descriptifs — préfixes
 *   `sk-`/`ghp_`, `NAME=VALUE`, `Bearer …`, et depuis #3584 §5.1 les URI à
 *   credentials (`scheme://user:pass@host`), que la classe de valeur du motif
 * - VALEUR CONNUE (`known-value-masker.ts`, extrait de ce fichier pour permettre à
 *   `sanitizePayload` de le consommer sans cycle d'import) : la fuite fondatrice
 *   #3584 était une clé d'API NUE, 64 caractères hexadécimaux, publiée sans nom de
 *   variable. Aucun motif de forme ne peut la distinguer d'un SHA git de 40 caractères
 *   ou d'un hash quelconque : un masquage par entropie casserait la citation des SHA,
 *   qui est le vocabulaire courant du canal de coordination. D'où la comparaison
 *   littérale aux valeurs détenues par `process.env`.
 *
 * Définition UNIQUE de la composition des deux couches — dashboard ET messages
 * RooSync publient vers le même genre de store partagé. Toute frontière de
 * publication (writeDashboardFile, MessageManager.sendMessage, amendMessage)
 * appelle `maskSecretTextForPublication`, jamais sa propre copie.
 */

import { createKnownValueMasker, redactKnownSecretValues } from './known-value-masker.js';

// Ré-export : les appelants historiques importaient ces deux fonctions depuis ici.
export { createKnownValueMasker, redactKnownSecretValues };

/**
 * #5700 — the QUOTED JSON form (`"api_key": "…"`), and its escaped forms.
 *
 * The value is everything up to the SAME closing quote, escaped characters
 * included, so the mask stops exactly at the end of the value and a masked
 * `JSON.stringify` output still parses. `\\*` accepts any depth of escaping.
 *
 * The atoms of the value are ordered by the depth at which they close: a run
 * of 8 backslashes, then 7 backslashes + a quote, then 4, then 3 backslashes
 * + a quote, then 2 backslashes, then an escape (backslash + any character),
 * then any character that is not a backslash. A quote that ESCAPES inside the
 * value belongs to the value (depth 1: `\\\"`), the quote that CLOSES it stops
 * the loop — that is the difference between the two.
 *
 * Measured (invented values, depths 0 to 5): with a single `\\.` atom — the
 * pattern proposed in the review of ai-01 on 23/12 — a value that holds an
 * escaped quote was left in clear at depth 1 and masked only up to the escaped
 * quote at depths 2 to 5 (`{"password":"p@ss\"w0rd-1234"}`: `UNMASKED` at
 * depth 1, `PARTIAL` at depths 2 to 5). With the ordered atoms the whole
 * value is masked at depths 0 to 3; at depths 4 and 5 the tail can stay in
 * clear — at those depths the same run of backslashes is both an escaped
 * quote and a closing delimiter, which no local pattern can tell apart.
 *
 * The loop is ATOMIC (a lookahead plus a backreference): the atoms 8, 4 and 2
 * decompose a run of backslashes in several ways, and the backtracking of the
 * failed match grows exponentially — measured, a value of 28 backslashes with
 * no closing quote costs 11.4 ms without the atomic loop and 0.09 ms with it.
 * Cost on a 400 000 character value: 12 ms here, 4.3 ms for the pattern of
 * the review (the value is scanned twice by the atomic loop).
 */
const backslashSource = (count: number): string => '\\\\'.repeat(count);

const JSON_QUOTED_SECRET_NAME =
    '(?:[A-Za-z0-9_]*(?:API[_-]?KEY|APIKEY|SECRET|TOKEN|PASSWORD|PASSWD|ACCESS[_-]?KEY|PRIVATE[_-]?KEY|DSN|CONN(?:ECTION)?[_-]?STR(?:ING)?)[A-Za-z0-9_]*)';

/** The atoms of a quoted value — see the note above. */
const JSON_QUOTED_SECRET_VALUE = [
    backslashSource(8),
    `${backslashSource(7)}["']`,
    backslashSource(4),
    `${backslashSource(3)}["']`,
    backslashSource(2),
    '\\\\.',
    '[^\\\\\r\n]',
].join('|');

/** The value loop — `\\2` is the opening quote, so the closing one stops it. */
const JSON_QUOTED_SECRET_VALUE_LOOP = `(?:(?!\\2)(?:${JSON_QUOTED_SECRET_VALUE})){8,}`;

export const JSON_QUOTED_SECRET_PATTERN = new RegExp(
    String.raw`(?<![A-Za-z0-9_])(${JSON_QUOTED_SECRET_NAME}\\*["']\s*[=:]\s*)(\\*["'])(?=(${JSON_QUOTED_SECRET_VALUE_LOOP}))\3\2`,
    'gi',
);

/**
 * Form-based secret redaction, shared by publication and embedding (#2783).
 * Patterns preserve the key name and replace its value; URI credentials run
 * before NAME=VALUE so that the scheme is not mistaken for a key.
 *
 * #1957 (GO (a) d'ai-01, 29/11) — cette liste est la MOITIÉ « masquage » de la
 * parité avec la couche d'écriture (`SECRET_PATTERNS` de `cascade-payload.ts`) :
 * `github_pat_` et `Basic` y figuraient côté refus mais pas côté masquage. Les
 * deux formes sont donc ajoutées ICI (et dans `FORM_LAYER_MARKER`, sans quoi le
 * pré-filtre court-circuiterait la couche forme). Bornes, classes et seuils
 * sont désormais identiques dans les deux couches.
 */
export const SECRET_PATTERNS: Array<[RegExp, string]> = [
    [/(?<![A-Za-z])sk-[A-Za-z0-9_-]{20,}/g, '<redacted-sk>'],
    [/gh[opsur]_[A-Za-z0-9]{36,}/g, '<redacted-gh>'],
    [/github_pat_[A-Za-z0-9_]{20,}/g, '<redacted-gh-pat>'],
    [/xox[baprs]-[A-Za-z0-9-]{10,}/g, '<redacted-slack>'],
    [/Bearer\s+[A-Za-z0-9_\-.=]+/gi, 'Bearer <redacted>'],
    [/Basic\s+[A-Za-z0-9+/=]{20,}/gi, 'Basic <redacted>'],
    [
        /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]*:[^\s/@]+@/gi,
        '$1<redacted>@',
    ],
    // #5700 — a quoted JSON key (`"api_key": "..."`) and its escaped forms.
    // The quote between name and colon escaped the NAME=VALUE pattern below.
    // Only the quoted value is matched, and the matching quote pair is kept
    // (`<redacted>` replaces the value alone), so a masked JSON.stringify output
    // still parses. Unquoted JSON numbers/booleans are left untouched for the
    // same reason. `URL`/`URI` leave this pattern: a URL that carries a
    // password is already masked by the `scheme://user:password@` rule, and a
    // URL path is not a secret.
    [JSON_QUOTED_SECRET_PATTERN, '$1$2<redacted>$2'],
    // One start per run of name characters (roo-extensions#5699, same remedy as
    // #5231 below): a match that starts inside a run also starts at its origin,
    // so the lookbehind changes no verdict. Without it a 40 000 character run
    // after a marker cost 3 s.
    [
        /(?<![A-Za-z0-9_])((?:[A-Za-z0-9_]*(?:API[_-]?KEY|APIKEY|SECRET|TOKEN|PASSWORD|PASSWD|ACCESS[_-]?KEY|PRIVATE[_-]?KEY|URL|URI|DSN|CONN(?:ECTION)?[_-]?STR(?:ING)?)[A-Za-z0-9_]*)\s*[=:]\s*)['"]?[A-Za-z0-9_\-./+]{8,}['"]?/gi,
        '$1<redacted>',
    ],
];

export function redactSecrets(value: string): string {
    let out = value;
    for (const [pattern, replacement] of SECRET_PATTERNS) {
        out = out.replace(pattern, replacement);
    }
    return out;
}

/**
 * Pré-filtre de la couche forme : des regexes sur un texte entier par passe de
 * publication pesaient assez pour faire basculer des tests au chrono serré
 * (#2463, #2719). Un texte sans marqueur n'a rien à y gagner — sauf la couche
 * valeur connue, qui court TOUJOURS : une valeur nue n'a par définition aucun
 * marqueur, c'est le cas fondateur #3584. L'alternative URI-credentials active
 * la couche forme pour `scheme://user:pass@host` (mais pas pour une URL banale,
 * sans userinfo — zéro surcoût pour `https://github.com/…`).
 *
 * #5231 — la branche URI ne garde qu'UN départ par plage continue de
 * `[a-z0-9+.-]` (son origine : lookbehind), ce qui ferme un coût QUADRATIQUE
 * en longueur de plage (#5195, mesuré) : sans lui, sur 64 000 caractères
 * hexadécimaux d'un seul tenant, chaque position de départ relisait la fin de
 * la plage avant d'échouer — ~2 400 ms par appel, contre ~1,2 ms ici (base32 :
 * ~4 800 ms → ~1,4 ms). Le verdict est EXACTEMENT celui d'avant :
 * (1) un départ au milieu d'une plage mène au même reste de motif que le
 * départ à l'origine de cette plage, donc un seul départ suffit ;
 * (2) le lookahead `(?=[a-z0-9+.-]*[a-z])` reporte la condition d'origine
 * « la plage contient une lettre ». Sans lui, un lookbehind seul fermait
 * l'unique départ viable d'une plage dont la tête est `+`, `-`, `.` ou un
 * chiffre — la ligne de diff `+https://user:pass@host` cessait de matcher et
 * le mot de passe sortait en clair (mesuré par la revue de po-2028).
 * Mesuré : 400 000 chaînes à grammaire + corpus ciblé, 0 divergence ;
 * l'ancien motif est l'oracle des tests.
 */
export const FORM_LAYER_MARKER = /sk-|gh[opsur]_|github_pat_|xox|Bearer|Basic|API[_-]?KEY|APIKEY|SECRET|TOKEN|PASSWORD|PASSWD|ACCESS[_-]?KEY|PRIVATE[_-]?KEY|(?<![a-z0-9+.-])(?=[a-z0-9+.-]*[a-z])[a-z0-9+.-]*:\/\/[^\s/@:]*:[^\s/@]+@/i;

/**
 * Masque un texte au franchissement d'une frontière de PUBLICATION (#3584).
 *
 * @param text Texte destiné publication (message intercom, status de dashboard,
 *             corps/sujet de DM).
 */
export function maskSecretTextForPublication(text: string): string {
    return text ? createPublicationMasker()(text) : text;
}

/**
 * Même composition que `maskSecretTextForPublication`, index des valeurs connues
 * construit UNE fois (#5195) : une passe qui masque des milliers de feuilles
 * (écriture d'une conversation au store) payait ~0,5 ms de reconstruction
 * d'index par feuille. Appeler une fois par passe, réutiliser.
 */
export function createPublicationMasker(
    env: NodeJS.ProcessEnv = process.env
): (text: string) => string {
    const knownValues = createKnownValueMasker(env);
    return (text: string): string =>
        knownValues(FORM_LAYER_MARKER.test(text) ? redactSecrets(text) : text);
}
