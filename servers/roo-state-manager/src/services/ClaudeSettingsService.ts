/**
 * ClaudeSettingsService — lecture/classification/projection/apply de ~/.claude/settings.json
 * Issue #3545 — couverture du picker Claude Code dans collect/publish/apply/compare
 *               + primitive campagne d'harmonisation.
 *
 * Principes de sécurité (non négociables) :
 *  - Un snapshot de comparaison N'EST PAS un payload d'apply. Seul un canon
 *    explicite (clés allow-listées, valeurs validées) peut être appliqué.
 *  - Jamais de credentials publiés : les clés sensibles sont masquées par
 *    digest, les autres clés top-level ne sont publiées que par leur NOM.
 *  - Apply : clés explicitement sélectionnées uniquement, mode ensure-present
 *    par défaut (les choix existants de la machine sont préservés), enforce-value
 *    sur demande explicite. permissions/hooks/apiKeyHelper ne sont jamais touchés.
 *  - Fail closed : fichier illisible/invalide => aucun write. Race d'écriture
 *    détectée => abort. Dry-run => zéro write, zéro backup.
 */

import { promises as fs } from 'fs';
import { existsSync } from 'fs';
import { createHash } from 'crypto';
import { homedir } from 'os';
import { join, dirname } from 'path';
import { readFileWithoutBOM } from '../utils/encoding-helpers.js';
import { preserveFileAcl } from './file-acl.js';
import { createLogger, Logger } from '@vibesync/core/utils/logger';

const logger: Logger = createLogger('ClaudeSettingsService');

// ---------------------------------------------------------------------------
// État d'un fichier settings (discrimination missing / empty / invalid / ok)
// ---------------------------------------------------------------------------

export type ClaudeSettingsFileState = 'ok' | 'missing' | 'empty' | 'invalid';

export interface ClaudeSettingsReadResult {
  state: ClaudeSettingsFileState;
  /** Objet parsé ({} si missing/invalid). Jamais null. */
  settings: Record<string, unknown>;
  /** Message d'erreur quand state === 'invalid'. */
  error?: string;
  /** Contenu brut hashé (détection de concurrent edit). */
  contentHash?: string;
  mtimeMs?: number;
}

// ---------------------------------------------------------------------------
// Allow-list des chemins harmonisables (notation point, triée)
// ---------------------------------------------------------------------------

/**
 * Chemins (notation point) autorisés pour l'harmonisation ET pour le canon.
 * Tout chemin absent de cette liste est hors périmètre : jamais appliqué,
 * jamais compté dans un diff canon, jamais publié en clair.
 *
 * Le picker Claude Code (#3545) : ANTHROPIC_BASE_URL, ANTHROPIC_DEFAULT_*_MODEL
 * (suffixes [1m] inclus dans les valeurs), fenêtre/pourcentage de compaction.
 * `model` est l'ID de modèle top-level du settings.
 *
 * Libellés du sélecteur /model (ASK claudish 22/10 — « libellés faux ») :
 * ANTHROPIC_DEFAULT_{TIER}_MODEL_{NAME,DESCRIPTION} et les paires
 * ANTHROPIC_CUSTOM_MODEL_OPTION_{NAME,DESCRIPTION} pilotent le nom/la
 * description affichés quand le rôle est servi par un modèle non-Anthropic.
 * Un siège qui pose _DESCRIPTION sans _NAME affiche le nom intégré Anthropic.
 *
 * Clés harnais serré #3657 (canon settings #3924) : ENABLE_TOOL_SEARCH,
 * disableBundledSkills/disableClaudeAiConnectors/disableRemoteControl,
 * outputStyle. `permissions.*` reste volontairement hors allow-list : le
 * déploiement des permissions (deny ENSURE-list, mode) est porté par
 * Deploy-GlobalConfig.ps1 (#3924) — le MCP ne touche jamais permissions
 * (séparation des pouvoirs, principe l. « Jamais permissions/hooks »).
 */
export const ALLOWED_KEY_PATHS: readonly string[] = Object.freeze([
  'disableBundledSkills',
  'disableClaudeAiConnectors',
  'disableRemoteControl',
  'env.API_TIMEOUT_MS',
  'env.ANTHROPIC_BASE_URL',
  'env.ANTHROPIC_CUSTOM_MODEL_OPTION',
  'env.ANTHROPIC_CUSTOM_MODEL_OPTION_DESCRIPTION',
  'env.ANTHROPIC_CUSTOM_MODEL_OPTION_NAME',
  'env.ANTHROPIC_DEFAULT_FABLE_MODEL',
  'env.ANTHROPIC_DEFAULT_FABLE_MODEL_DESCRIPTION',
  'env.ANTHROPIC_DEFAULT_FABLE_MODEL_NAME',
  'env.ANTHROPIC_DEFAULT_HAIKU_MODEL',
  'env.ANTHROPIC_DEFAULT_HAIKU_MODEL_DESCRIPTION',
  'env.ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME',
  'env.ANTHROPIC_DEFAULT_OPUS_MODEL',
  'env.ANTHROPIC_DEFAULT_OPUS_MODEL_DESCRIPTION',
  'env.ANTHROPIC_DEFAULT_OPUS_MODEL_NAME',
  'env.ANTHROPIC_DEFAULT_SONNET_MODEL',
  'env.ANTHROPIC_DEFAULT_SONNET_MODEL_DESCRIPTION',
  'env.ANTHROPIC_DEFAULT_SONNET_MODEL_NAME',
  'env.ANTHROPIC_SMALL_FAST_MODEL',
  'env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE',
  'env.CLAUDE_CODE_AUTO_COMPACT_WINDOW',
  'env.CLAUDE_CODE_MAX_CONTEXT_TOKENS',
  'env.CLAUDE_CODE_SUBAGENT_MODEL',
  'env.ENABLE_TOOL_SEARCH',
  'env.MCP_TIMEOUT',
  'env.MCP_TOOL_TIMEOUT',
  'model',
  'outputStyle',
  // #3545 — modelMap (la cartographie tier -> modèle). Forme défensive basée sur
  // le `modelMapping` des templates provider (opus/sonnet/haiku/fable -> string).
  // Chaque tier est un chemin point scalaire (comparable/applicable par tier),
  // jamais un objet opaque — la flotte exprime cette cartographie via les
  // env.ANTHROPIC_DEFAULT_{TIER}_MODEL ci-dessus, mais un settings avec un objet
  // modelMap reste couvert de façon bornée.
  'modelMap.fable',
  'modelMap.haiku',
  'modelMap.opus',
  'modelMap.sonnet',
]);

const ALLOWED_KEY_PATH_SET: Set<string> = new Set(ALLOWED_KEY_PATHS);

export function isAllowedKeyPath(path: string): boolean {
  return ALLOWED_KEY_PATH_SET.has(path);
}

/**
 * Chemins OBSERVÉS mais jamais IMPOSÉS (#4347). `env.ANTHROPIC_BASE_URL` est
 * du routage par machine (sidecar d'un siège, hub LAN) : compare et snapshot
 * le rapportent par siège (CRITICAL en écart), mais aucun canon de campagne
 * ni apply de package partagé ne peut l'écrire — la flotte n'impose jamais
 * une topologie de routage locale. Le chemin reste dans ALLOWED_KEY_PATHS
 * (observation) ; il est refusé dans validateCanon et sauté par
 * applyCanonToFile (défense en profondeur, y compris « file mode »).
 */
export const OBSERVE_ONLY_KEY_PATHS: readonly string[] = Object.freeze([
  'env.ANTHROPIC_BASE_URL',
]);

const OBSERVE_ONLY_KEY_PATH_SET: Set<string> = new Set(OBSERVE_ONLY_KEY_PATHS);

export function isObserveOnlyKeyPath(path: string): boolean {
  return OBSERVE_ONLY_KEY_PATH_SET.has(path);
}

/** Sévérité par défaut d'un écart sur un chemin harmonisable (compare #3545). */
export const KEY_PATH_SEVERITY: Record<string, string> = {
  'env.ANTHROPIC_BASE_URL': 'CRITICAL',
  'env.ANTHROPIC_CUSTOM_MODEL_OPTION': 'CRITICAL',
  'env.ANTHROPIC_CUSTOM_MODEL_OPTION_DESCRIPTION': 'CRITICAL',
  'env.ANTHROPIC_CUSTOM_MODEL_OPTION_NAME': 'CRITICAL',
  'env.ANTHROPIC_DEFAULT_FABLE_MODEL': 'CRITICAL',
  'env.ANTHROPIC_DEFAULT_FABLE_MODEL_DESCRIPTION': 'CRITICAL',
  'env.ANTHROPIC_DEFAULT_FABLE_MODEL_NAME': 'CRITICAL',
  'env.ANTHROPIC_DEFAULT_HAIKU_MODEL': 'CRITICAL',
  'env.ANTHROPIC_DEFAULT_HAIKU_MODEL_DESCRIPTION': 'CRITICAL',
  'env.ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME': 'CRITICAL',
  'env.ANTHROPIC_DEFAULT_OPUS_MODEL': 'CRITICAL',
  'env.ANTHROPIC_DEFAULT_OPUS_MODEL_DESCRIPTION': 'CRITICAL',
  'env.ANTHROPIC_DEFAULT_OPUS_MODEL_NAME': 'CRITICAL',
  'env.ANTHROPIC_DEFAULT_SONNET_MODEL': 'CRITICAL',
  'env.ANTHROPIC_DEFAULT_SONNET_MODEL_DESCRIPTION': 'CRITICAL',
  'env.ANTHROPIC_DEFAULT_SONNET_MODEL_NAME': 'CRITICAL',
  'env.ANTHROPIC_SMALL_FAST_MODEL': 'CRITICAL',
  'env.CLAUDE_CODE_AUTO_COMPACT_WINDOW': 'IMPORTANT',
  'env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE': 'IMPORTANT',
  'env.CLAUDE_CODE_MAX_CONTEXT_TOKENS': 'IMPORTANT',
  'env.CLAUDE_CODE_SUBAGENT_MODEL': 'CRITICAL',
  'env.ENABLE_TOOL_SEARCH': 'IMPORTANT',
  'env.API_TIMEOUT_MS': 'WARNING',
  'env.MCP_TIMEOUT': 'WARNING',
  'env.MCP_TOOL_TIMEOUT': 'WARNING',
  'disableBundledSkills': 'IMPORTANT',
  'disableClaudeAiConnectors': 'IMPORTANT',
  'disableRemoteControl': 'IMPORTANT',
  'outputStyle': 'WARNING',
  'model': 'CRITICAL',
  'modelMap.fable': 'CRITICAL',
  'modelMap.haiku': 'CRITICAL',
  'modelMap.opus': 'CRITICAL',
  'modelMap.sonnet': 'CRITICAL',
};

// ---------------------------------------------------------------------------
// Détection de secrets — patterns clés + patterns valeurs
// ---------------------------------------------------------------------------

const SENSITIVE_KEY_PATTERNS: RegExp[] = [
  /API_KEY/i,
  /SECRET/i,
  /TOKEN/i,
  /PASSWORD/i,
  /PASSPHRASE/i,
  /CREDENTIAL/i,
  /PRIVATE_KEY/i,
  /BEARER/i,
  /AUTH/i,
];

export function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY_PATTERNS.some(p => p.test(key));
}

const SECRET_VALUE_PATTERNS: RegExp[] = [
  /^(sk|rk|ghp|gho|ghu|ghs|github_pat|xox[bposa]|AKIA|AIza|GOCSPX)[-_][A-Za-z0-9._-]+/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /^[a-f0-9]{40,64}$/i,
  /Bearer\s+[A-Za-z0-9._-]+/i,
  /(api[_-]?key|secret|token|password|passwd|credential)\s*[:=]/i,
];

export function looksLikeSecretValue(value: string): boolean {
  return SECRET_VALUE_PATTERNS.some(p => p.test(value));
}

/**
 * Marqueurs de redaction déjà posés — une valeur déjà masquée ne se re-digère
 * pas (sinon `projectSettingsSafe` puis `formatValue` dégraderaient un marqueur
 * en digest, et les passes embarquées se masqueraient l'une l'autre).
 */
export function hasRedactionMarkers(value: string): boolean {
  return (
    value.includes('<credentials@>') || // marqueurs hérités (anciens snapshots)
    value.includes('<redacted>') ||
    value.includes('<credentials:sha256=') || // marqueurs courants (empreinte)
    value.includes('<redacted:sha256=') ||
    /^<set:len=\d+:sha256=[0-9a-f]{8}>$/.test(value)
  );
}

/**
 * Cœur « URL » de `redactValue`, INDÉPENDANT DU CHEMIN (extraction demandée par
 * la review ms#1706) : userinfo → `<credentials:sha256=…>`, valeurs des
 * paramètres de query sensibles → `<redacted:sha256=…>`. Reconstruit À PARTIR
 * de la chaîne d'origine pour préserver le path exact (slash final inclus) —
 * ne normalise pas. `parsed` doit être le résultat de `new URL(value)`.
 */
function redactUrlCore(value: string, parsed: URL): string {
  let out = value;
  if (parsed.username || parsed.password) {
    // Le userinfo s'arrête au DERNIER '@' de l'autorité : un '@' cru dans un
    // mot de passe est toléré par WHATWG (il ne sépare que le dernier) et le
    // prendre comme frontière ne masquait qu'un FRAGMENT du mot de passe —
    // le reste sortait en clair (#5751). L'empreinte (non réversible) du
    // userinfo garde la discrimination : deux credentials différents => deux
    // marqueurs différents, sans jamais exposer le raw.
    const span = userinfoSpan(out);
    // Garde (review ms#2455) : un userinfo que l'analyseur lit mais que la
    // rédaction n'a pas su SITUER dans la chaîne d'origine ne sort jamais tel
    // quel — la valeur entière part en digest, comme une URL non parsable.
    // Si elle laissait `out` inchangé, un réglage saisi avec une forme que
    // `new URL` tolère et `authorityStart` pas publiait son mot de passe.
    if (!span) return maskSecretValue(value);
    const userinfoSecret = out.slice(span.start, span.end);
    out = out.slice(0, span.start) + `<credentials:sha256=${secretDigest(userinfoSecret)}>` + out.slice(span.end);
  }
  // Une valeur vide n'est pas un secret : c'est aussi ce qui reste d'un paramètre
  // déjà masqué (la candidate s'arrête au `<` du marqueur). La digérer posait un
  // second marqueur à chaque passe.
  const sensitiveParams = [...parsed.searchParams.keys()].filter(k =>
    parsed.searchParams.getAll(k).some(v => v !== '' && (isSensitiveQueryParamName(k) || looksLikeSecretValue(v)))
  );
  if (sensitiveParams.length > 0) {
    // Reconstruit la query en préservant l'ordre et les valeurs non sensibles,
    // en remplaçant la VALEUR des paramètres sensibles par un marqueur
    // EMPREINTE (non réversible : deux valeurs différentes => deux marqueurs
    // différents) — pas d'encodage URL qui transformerait le marqueur en
    // '%3C…%3E'.
    const sensitive = new Set(sensitiveParams);
    const parts = parsed.search.slice(1).split('&').map(pair => {
      const eq = pair.indexOf('=');
      const k = eq >= 0 ? pair.slice(0, eq) : pair;
      if (sensitive.has(k) && eq >= 0 && eq < pair.length - 1) {
        const decoded = parsed.searchParams.get(k) || pair.slice(eq + 1);
        return `${k}=<redacted:sha256=${secretDigest(decoded)}>`;
      }
      return pair;
    });
    out = out.replace(/\?[^#]*/, `?${parts.join('&')}`);
  }
  return out;
}

/**
 * Étendue du userinfo dans une URL : du début de l'autorité (`authorityStart`)
 * au DERNIER '@' de l'autorité (avant le premier '/', '?' ou '#'). `null` si
 * l'autorité n'a pas d'userinfo. WHATWG sépare l'userinfo par le dernier
 * '@' : un '@' cru dans un mot de passe ne le coupe pas (#5751). Tolérance
 * propre à la rédaction : un « :// » dans l'autorité ne la clôt pas — un mot
 * de passe peut le contenir, et le réviseur doit masquer plus large que
 * l'analyseur ne lit. Limite, dite : ce saut lit PLUS LARGE que l'analyseur
 * quand l'autorité est déjà close — dans `http://u:p@host://x@y/z` (port vide,
 * « @ » dans le premier segment du chemin) l'analyseur lit l'autorité
 * `u:p@host:` et le chemin `//x@y/z`, la rédaction masque `u:p@host://x`
 * (`http://<…>@y/z`) : sur-masquage du côté sûr, l'hôte part dans le marqueur
 * et l'empreinte n'est plus celle du seul userinfo.
 */
function userinfoSpan(value: string): { start: number; end: number } | null {
  const start = authorityStart(value);
  if (start < 0) return null;
  let at = -1;
  let i = start;
  while (i < value.length) {
    // Un « :// » À L'INTÉRIEUR de l'autorité (mot de passe qui le contient) ne
    // clôt pas l'autorité : le prendre pour un début de chemin laissait le
    // userinfo entier en clair (#5751).
    if (value.startsWith('://', i)) {
      i += 3;
      continue;
    }
    const ch = value[i];
    if (ch === '/' || ch === '?' || ch === '#') break;
    if (ch === '@') at = i;
    i++;
  }
  if (at < start) return null;
  return { start, end: at };
}

/**
 * Début de l'AUTORITÉ d'une URL : après le `scheme://` ANCRÉ EN TÊTE (schéma
 * RFC 3986), ou après le `//` d'une URL relative au schéma. `-1` si la chaîne
 * n'ouvre aucune autorité. L'ancrage compte : `indexOf('://')` trouvait le
 * « :// » d'un mot de passe avant celui du schéma. En tête, les caractères
 * ≤ U+0020 (contrôles C0 et espace) sont sautés, parce que `new URL` les
 * retire avant d'analyser : ancré AVANT eux, le schéma n'était pas trouvé sur
 * ` https://user:pw@host`, et le userinfo sortait en clair (review ms#2455).
 * Le décompte les inclut : l'offset rendu est celui de la chaîne d'origine.
 */
function authorityStart(value: string): number {
  const scheme = /^[\u0000-\u0020]*[a-z][a-z0-9+.-]*:\/\//i.exec(value);
  if (scheme) return scheme[0].length;
  return value.startsWith('//') ? 2 : -1;
}

/**
 * Candidats d'URL d'une chaîne quelconque (#2464). Le motif de #5751 / ms#2455
 * (`(?:[a-z][a-z0-9+.-]*:\/\/|\/\/)[^\s"'`<>]+`) refaisait, à chaque position
 * d'une longue suite de lettres ou de caractères de schéma non suivie de
 * `://`, le balayage gourmand du schéma : coût quadratique, mesuré ici à
 * 116 ms pour 10 000 lettres et 1 774 ms pour 40 000 — un BASE_URL ou un jeton
 * de 40 000 caractères bloque le collecteur.
 *
 * Le verrou de départ `(?<![a-z0-9+.-])` supprime ces reprises : une position
 * précédée d'un caractère de schéma ne peut pas ouvrir un candidat, puisque le
 * candidat a commencé à la PREMIÈRE lettre de la suite. Le groupe `lead`
 * (`[0-9+.-]*`) rend au texte les caractères de schéma qui précèdent cette
 * première lettre : le candidat reste celui du motif d'origine, à l'indice et
 * au texte près (témoin : une sonde différentielle sur 26 formes fixes et
 * 300 000 chaînes à graine, 0 candidat différent ; 40 000 lettres : 0,4 ms).
 * Un simple verrou en tête de l'alternative entière N'EST PAS neutre :
 * `x//user:pw@host/db` n'a alors plus de candidat (le mot de passe sort en
 * clair) ; posé devant la seule alternative de schéma, le candidat glisse
 * sur `//u:p@h` (`5https://u:p@h`), qui prend le repli textuel au lieu du
 * chemin analysé.
 */
export const URL_CANDIDATE_RE =
  /(?<![a-z0-9+.-])([0-9+.-]*)([a-z][a-z0-9+.-]*:\/\/[^\s"'`<>]+)|\/\/[^\s"'`<>]+/gi;

/**
 * Masque les credentials des URLs EMBARQUÉES dans une chaîne quelconque
 * (review ms#1706) — indépendant du chemin : la branche `BASE_URL` de
 * `redactValue` ne couvre que les chemins finissant par BASE_URL, donc un
 * serveur de transport `url` (dont la `command` EST l'URL) ou une URL glissée
 * dans un arg publiait son userinfo brut. Mêmes marqueurs que `redactValue`,
 * même discrimination par empreinte. Idempotent.
 *
 * #5751 : le schéma n'est plus restreint à http(s). Une URL de base de
 * données ou de broker (`postgres://`, `mysql://`, `mongodb+srv://`, `redis://`,
 * `amqp://`) porte son credential dans le userinfo, sous un nom de clé
 * souvent anodin (`DATABASE_URL`) : limitée à http(s), elle sortait en clair
 * dans le paquet collecté. Schéma reconnu : celui de la RFC 3986
 * (`ALPHA *( ALPHA / DIGIT / "+" / "-" / "." )`), et l'URL RELATIVE AU
 * SCHÈME (`//user:pw@host`) quand elle porte un mot de passe.
 *
 * HORS PÉRIMÈTRE, dit : `user:pw@host/db` SANS schéma. WHATWG y lit un
 * schéma (`user:`) et un chemin opaque — pas d'autorité, pas d'userinfo — et
 * la forme est celle d'un spec de version (`npm:pkg@1.2.3`) : la digérer
 * détruirait la lisibilité du paquet publié.
 *
 * HORS PÉRIMÈTRE, dit aussi : dans le REPLI TEXTUEL, un espace, un guillemet
 * ou un `<` CRU dans le mot de passe coupe la candidate — le mot de passe
 * reste alors en clair, comme sur `main`. Sur le chemin PARSÉ, ces formes
 * ne sortent pas non plus : un `/`, `?` ou `#` dans le mot de passe fait
 * échouer `new URL` (port invalide) et la valeur ENTIÈRE part en digest ; un
 * espace ou un guillemet, eux, sont percent-encodés par l'analyseur et la
 * rédaction les masque avec le reste de l'userinfo.
 */
export function redactUrlCredentials(value: string): string {
  // La seconde alternative prend l'URL RELATIVE AU SCHÈME (`//user:pw@host`) :
  // elle porte le même userinfo, et limitée au schéma elle sortait en clair.
  // Dans le motif (cf. URL_CANDIDATE_RE), ses groupes sont ABSENTS : le
  // candidat est alors le texte entier ; sinon c'est le groupe 2, et le groupe
  // 1 (`lead`) est rendu tel quel.
  return value.replace(URL_CANDIDATE_RE, (match: string, lead?: string, candidate?: string) =>
    candidate === undefined ? redactUrlCandidate(match) : (lead ?? '') + redactUrlCandidate(candidate),
  );
}

/** Rédaction d'UN candidat d'URL (chemin parsé ou repli textuel). */
function redactUrlCandidate(candidate: string): string {
  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    // Non parsable en URL complète (port invalide, ponctuation collée, URL
    // relative au schéma…) : repli textuel sur le SEUL userinfo, mesuré par
    // la même frontière que le chemin parsé. L'ancien repli coupait au
    // PREMIER « @ » et publiait le reste du mot de passe (#5751).
    const span = userinfoSpan(candidate);
    if (!span) return candidate;
    const userinfo = candidate.slice(span.start, span.end);
    // Relative au schème et sans mot de passe (`//user@host`) : la forme est
    // celle d'une mention ou d'une référence, pas d'un credential — lue telle
    // quelle. Avec un mot de passe, elle est digérée comme les autres.
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(candidate) && !userinfo.includes(':')) return candidate;
    return candidate.slice(0, span.start) + `<credentials:sha256=${secretDigest(userinfo)}>` + candidate.slice(span.end);
  }
  return redactUrlCore(candidate, url);
}

/**
 * Masque la VALEUR d'une affectation : les segments EN CLAIR sont digérés, les
 * marqueurs de redaction déjà posés sont conservés. Une valeur déjà masquée
 * reste inchangée (idempotence) ; une valeur à moitié masquée perd son secret
 * restant au lieu de rester claire (#5751).
 */
function maskAssignedValue(val: string): string {
  // `Bearer <redacted:…>` : le secret est déjà masqué, le mot du schéma reste.
  if (/^(bearer|basic|token|jwt|negotiate)$/i.test(val.replace(/<[^>]*>/g, '').trim())) return val;
  if (!hasRedactionMarkers(val)) return `<redacted:sha256=${secretDigest(val)}>`;
  return val
    .split(/(<[^>]*>)/)
    .map(part => (part.startsWith('<') || part.trim().length === 0
      ? part
      : `<redacted:sha256=${secretDigest(part)}>`))
    .join('');
}

/**
 * Masque la VALEUR des affectations sensibles EMBARQUÉES dans une chaîne, en
 * conservant le NOM (review ms#1706) : `looksLikeSecretValue` est ancré en tête
 * de chaîne, donc un arg réel `-e API_KEY=sk-…` ou une commande Roo
 * `cmd /c set API_KEY=… && node …` lui échappe. Deux déclencheurs :
 *  - le NOM est sensible, au sens de la QUERY-STRING (`isSensitiveQueryParamName`,
 *    mots entiers — `author=…`, `design=…` restent lisibles, `API_KEY=…`,
 *    `token=…`, `--api-key=…` sont couverts) ;
 *  - ou la VALEUR est secrète par sa forme (`looksLikeSecretValue`).
 * La valeur devient `<redacted:sha256=…>` — empreinte non réversible, comme la
 * query-string de `redactValue` : deux secrets différents restent distinguables.
 */
export function redactAssignedSecrets(value: string): string {
  let out = value;
  // Jeton `Bearer <tok>` au milieu de la chaîne (`-H "Authorization: Bearer …"`).
  out = out.replace(/(Bearer\s+)([A-Za-z0-9._-]{8,})/gi,
    (_m, lead: string, tok: string) => `${lead}<redacted:sha256=${secretDigest(tok)}>`);
  // Forme compacte NOM=VALEUR (args `KEY=sk-…`, `--flag=v`, `set KEY=v`) : la
  // valeur est un token sans espace, borné par les séparateurs de shell.
  out = out.replace(/([A-Za-z_][A-Za-z0-9_.-]{0,63})(=)([^\s"'`;|&]{6,})/g,
    (m, name: string, eq: string, val: string) =>
      (isSensitiveQueryParamName(name) || looksLikeSecretValue(val))
        ? `${name}${eq}${maskAssignedValue(val)}`
        : m
  );
  // Forme en-tête « NOM: valeur » (`Authorization: xyz…`, sans Bearer) : nom
  // sensible au sens query-string, valeur = un token. `Bearer` littéral déjà
  // traité par la passe du dessus (sa valeur est le marqueur, pas un secret).
  out = out.replace(/([A-Za-z_][A-Za-z0-9_.-]{0,63})(:\s+)([^\s"';|&]{6,})/g,
    (m, name: string, sep: string, val: string) =>
      isSensitiveQueryParamName(name)
        ? `${name}${sep}${maskAssignedValue(val)}`
        : m
  );
  return out;
}

/**
 * Noms de paramètres de query sensibles — matching PAR MOT ENTIER (défaut
 * review #3 + réserve passe 3 : fin de la sur-redaction par sous-chaîne).
 * `auth`, `sig`, `api_key`, `x-api-key`, `access_token`, `secretKey`,
 * `myAuthToken`… sont couverts ; `design`, `signal`, `author` (qui ne
 * contiennent `sig`/`auth` que comme sous-chaîne) restent lisibles. Découpage :
 * séparateurs non alphanumériques + frontière camelCase + transitions
 * lettre↔chiffre (`token2`, `key2`, `apikey2`, `sig2`, `auth0` — revue passe
 * 4), mot comparé (en minuscules) à un ensemble fermé. Une valeur courte
 * qu'aucune heuristique de CONTENU ne détecte (ex. `?auth=3f9b2c`) reste
 * couverte par le NOM.
 */
const SENSITIVE_QUERY_WORDS = new Set([
  'key', 'keys', 'token', 'tokens', 'secret', 'secrets', 'signature', 'signatures',
  'password', 'passwd', 'passphrase', 'credential', 'credentials',
  'auth', 'authorization', 'authentication', 'sig',
  'apikey', 'session', 'sessionid', 'nonce', 'bearer',
  'accesskey', 'accesstoken', 'privatekey', 'authkey',
]);

export function isSensitiveQueryParamName(key: string): boolean {
  if (!key) return false;
  // Frontières : camelCase ('secretKey' → 'secret Key'), séparateurs non
  // alphanumériques ('x-api-key' → ['x','api','key']) ET transitions
  // lettre↔chiffre ('token2'/'auth0' → ['token','2']/['auth','0'] — régression
  // revue passe 4 : le suffixe numérique d'un mot sensible reste couvert,
  // sans que 'design2'/'signal1' ne deviennent sensibles pour autant).
  const words = key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([a-zA-Z])([0-9])/g, '$1 $2')
    .replace(/([0-9])([a-zA-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  return words.some(w => SENSITIVE_QUERY_WORDS.has(w));
}

/**
 * Validation d'une valeur de canon. Retourne [] si sûre, sinon la liste des
 * motifs de rejet. Les URLs doivent être http(s), sans credentials inline,
 * sans query portant des paramètres secret-like.
 */
export function validateCanonValue(path: string, value: unknown): string[] {
  const problems: string[] = [];
  // null = marqueur de suppression explicite (ASK claudish 22/10 « sémantique
  // absent ») : `canon.keys[path] = null` ordonne l'ABSENCE de la clé — retirer
  // l'option custom doit supprimer la clé, pas la laisser vide (la chaîne vide
  // reste interdite ci-dessous). undefined reste un canon malformé.
  if (value === null) return problems;
  if (value === undefined) {
    problems.push('valeur undefined interdite dans un canon');
    return problems;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) problems.push('nombre non fini');
    return problems;
  }
  if (typeof value === 'boolean') return problems;
  if (typeof value !== 'string') {
    problems.push('type non supporté (scalaires uniquement : string | number | boolean)');
    return problems;
  }
  if (value.length === 0) {
    problems.push('chaîne vide interdite (présence sans valeur = non applicable)');
    return problems;
  }
  // Les chemins *_BASE_URL sont des URLs : validation dédiée d'abord (elle
  // nomme le paramètre fautif), pattern secret en second rideau — une URL
  // propre ne matche pas, une URL embeddant sk-… reste rejetée.
  if (/BASE_URL$/i.test(path)) {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      problems.push('BASE_URL invalide (non parsable)');
      return problems;
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      problems.push(`protocole non autorisé: ${url.protocol}`);
    }
    if (url.username || url.password) {
      problems.push('credentials inline dans l’URL (user:pass@)');
    }
    for (const [k] of url.searchParams) {
      if (isSensitiveQueryParamName(k)) {
        problems.push(`paramètre de query interdit: ${k}`);
      }
    }
    if (problems.length > 0) return problems;
    if (looksLikeSecretValue(value)) {
      problems.push('valeur au pattern secret (jamais publiée/appliquée)');
    }
    return problems;
  }
  if (looksLikeSecretValue(value)) {
    problems.push('valeur au pattern secret (jamais publiée/appliquée)');
    return problems;
  }
  return problems;
}

// ---------------------------------------------------------------------------
// Projection canonique + hash
// ---------------------------------------------------------------------------

/** Lit une valeur à un chemin point ("env.KEY" | "model"). */
export function getPath(settings: Record<string, unknown>, path: string): unknown {
  const segs = path.split('.');
  let cur: unknown = settings;
  for (const s of segs) {
    if (cur === null || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[s];
  }
  return cur;
}

/** Écrit une valeur à un chemin point (crée les objets intermédiaires). Mutate. */
export function setPath(target: Record<string, unknown>, path: string, value: unknown): void {
  const segs = path.split('.');
  let cur: Record<string, unknown> = target;
  for (let i = 0; i < segs.length - 1; i++) {
    const s = segs[i];
    if (cur[s] === null || typeof cur[s] !== 'object' || Array.isArray(cur[s])) {
      cur[s] = {};
    }
    cur = cur[s] as Record<string, unknown>;
  }
  cur[segs[segs.length - 1]] = value;
}

/**
 * Supprime la clé feuille d'un chemin point (sémantique « absent » — ASK
 * claudish 22/10). Retourne true ssi la clé existait et fut supprimée. Les
 * parents intermédiaires restent intacts : le conteneur `env` porte aussi des
 * clés hors allow-list qu'on ne doit pas détruire ; un parent vidé devient
 * `{}`, inoffensif. Chemin non résoluble => false (déjà absent).
 */
export function deletePath(target: Record<string, unknown>, path: string): boolean {
  const segs = path.split('.');
  let cur: unknown = target;
  for (let i = 0; i < segs.length - 1; i++) {
    if (cur === null || typeof cur !== 'object' || Array.isArray(cur)) return false;
    cur = (cur as Record<string, unknown>)[segs[i]];
  }
  if (cur === null || typeof cur !== 'object' || Array.isArray(cur)) return false;
  const holder = cur as Record<string, unknown>;
  const leaf = segs[segs.length - 1];
  if (!Object.prototype.hasOwnProperty.call(holder, leaf)) return false;
  delete holder[leaf];
  return true;
}

/**
 * Projection harmonisation d'un settings : les chemins allow-listés présents,
 * hors exemptés, ordre de clés déterministe. Base de tout hash canon/observé.
 */
export function projectSettings(
  settings: Record<string, unknown>,
  exemptedPaths: string[] = []
): Record<string, unknown> {
  const exempt = new Set(exemptedPaths);
  const out: Record<string, unknown> = {};
  for (const path of ALLOWED_KEY_PATHS) {
    if (exempt.has(path)) continue;
    const v = getPath(settings, path);
    if (v !== undefined) out[path] = v;
  }
  return out;
}

/**
 * Projection REDACTÉE — pour publication de snapshot et comparaison affichée.
 * Même périmètre que `projectSettings` mais chaque valeur passe par `redactValue` :
 * jamais de credential/URL sensible brut dans un snapshot ou une sortie de compare.
 * À NE PAS utiliser pour l'alignement canon (qui travaille sur mesures réelles).
 */
export function projectSettingsSafe(
  settings: Record<string, unknown>,
  exemptedPaths: string[] = []
): Record<string, unknown> {
  const exempt = new Set(exemptedPaths);
  const out: Record<string, unknown> = {};
  for (const path of ALLOWED_KEY_PATHS) {
    if (exempt.has(path)) continue;
    const v = getPath(settings, path);
    if (v !== undefined) out[path] = redactValue(path, v);
  }
  return out;
}

/** Hash canonique d'une projection (clés triées, JSON stable). */
export function hashProjection(projection: Record<string, unknown>): string {
  const sorted: Record<string, unknown> = {};
  for (const k of Object.keys(projection).sort()) sorted[k] = projection[k];
  return createHash('sha256').update(JSON.stringify(sorted)).digest('hex');
}

/** Hash du contenu brut d'un fichier (détection concurrent edit). */
export function hashContent(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}

/** Digest masqué d'une valeur sensible (modèle #3044). */
export function maskSecretValue(value: unknown): string {
  if (value === null || value === undefined) return '<unset>';
  const str = typeof value === 'string' ? value : JSON.stringify(value);
  if (str === undefined) return '<unset>';
  if (str.length === 0) return '<empty>';
  const hash = createHash('sha256').update(str).digest('hex').substring(0, 8);
  return `<set:len=${str.length}:sha256=${hash}>`;
}

/**
 * Empreinte NON RÉVERSIBLE d'un composant secret (sha256, préfixe 16 hex —
 * défaut review #1) : discrimine deux secrets DISTINCTS dans la représentation
 * de comparaison sans les exposer. Deux userinfo (ou deux valeurs de query
 * sensibles) différents produisent deux marqueurs différents => compare_config
 * voit la divergence (pas de conformité fabriquée) ; le secret lui-même ne
 * quitte jamais la machine (sens unique). Déterministe : le même secret
 * produit toujours la même empreinte, sur les deux côtés d'une comparaison.
 */
function secretDigest(secret: string): string {
  return createHash('sha256').update(secret).digest('hex').substring(0, 16);
}

/**
 * Redaction d'une valeur pour publication/comparaison — jamais de credential raw.
 *
 * #3545 défaut (review) #1 — `projectSettings` recopiait les valeurs allow-listées
 * telles quelles dans le snapshot publié, y compris ANTHROPIC_BASE_URL : des
 * credentials embarqués (userinfo ou query) pouvaient atteindre les snapshots
 * partagés et la sortie de compare. Cette fonction protège TOUS les chemins de
 * publication/affichage, y compris les valeurs malformées/inattendues.
 *
 * IMPORTANT — sémantique d'alignement séparée de la redaction, et DISCRIMINATION
 * non réversible (défaut review #1, passe 2) : un userinfo est remplacé par
 * `<credentials:sha256=…>` et une valeur de query sensible par
 * `<redacted:sha256=…>`, où `…` est l'empreinte sha256 (sens unique) du composant
 * secret. Deux URLs identiques restent identiques ; deux secrets DIFFÉRENTS sur
 * le même host/path produisent deux marqueurs DIFFÉRENTS — compare_config voit
 * la divergence (cohérent avec confirm(), qui travaille sur mesures réelles) et
 * la redaction ne peut fabriquer NI une conformité NI un alignement. Le secret
 * lui-même n'est jamais exposé. Une URL malformée est entièrement masquée
 * (digest) — jamais publiée brute.
 */
export function redactValue(path: string, value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value !== 'string') return value;
  // Idempotence : une valeur déjà redactée doit retourner telle quelle — sinon
  // projectSettingsSafe puis formatValue (même chemin) re-redacteraient et
  // 'https://<credentials:sha256=…>@…' serait dégradé en digest (défaut review #1).
  if (hasRedactionMarkers(value)) return value;
  if (/BASE_URL$/i.test(path)) {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      // URL non parsable : on ne publie jamais le raw — digest seul.
      return maskSecretValue(value);
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      // Protocole non attendu (file:, etc.) — digest, jamais broadcast brut.
      return maskSecretValue(value);
    }
    // Le cœur URL (userinfo + query sensible) vit dans redactUrlCore — extrait
    // ms#1706 pour être réutilisé, indépendant du chemin, par le collecteur
    // MachineConfig (command/url embarqués). Comportement BASE_URL inchangé :
    // c'est le même code, déplacé.
    return redactUrlCore(value, url);
  }
  if (looksLikeSecretValue(value)) return maskSecretValue(value);
  return value;
}

// ---------------------------------------------------------------------------
// Snapshot de comparaison (collect/publish) — secrets masqués, jamais raw
// ---------------------------------------------------------------------------

/**
 * Couverture des hooks (#4243) — de quoi attester À DISTANCE quel garde est
 * câblé, sans jamais publier la ligne de commande.
 *
 * `otherTopLevelKeys` ne rend que le NOM `hooks` : un siège avec un garde et un
 * siège sans garde produisent le même snapshot, donc le déploiement flotte d'un
 * hook n'était pas vérifiable hors de la machine. Ce champ comble ce trou en
 * publiant trois choses non sensibles : l'événement, le matcher, et les
 * BASENAMES des scripts référencés (ex. `guard-bash-composite.js`). Le digest
 * de la commande complète discrimine deux hooks de même basename sans exposer
 * le raw (une commande peut embarquer un token : `node x.js --token=…`).
 */
export interface HookCoverageEntry {
  /** Événement du harnais (`PreToolUse`, `PostToolUse`, …). */
  event: string;
  /** Matcher de l'entrée, ou null quand l'entrée ne filtre pas d'outil. */
  matcher: string | null;
  /** Basenames des scripts référencés par la commande, triés et dédupliqués. */
  scripts: string[];
  /** sha256 tronqué de la ligne de commande — irréversible, discriminant. */
  commandDigest: string;
}

const HOOK_SCRIPT_RE = /^[\w.@-]+\.(?:js|cjs|mjs|ts|py|ps1|sh|cmd|bat|exe)$/i;

/** Basenames de scripts cités dans une commande de hook — jamais le chemin, jamais le raw. */
export function extractHookScriptBasenames(command: string): string[] {
  const found = new Set<string>();
  for (const rawToken of command.split(/[\s"'`;|&()<>=,]+/)) {
    if (!rawToken) continue;
    const base = rawToken.split(/[\\/]/).pop() || '';
    if (HOOK_SCRIPT_RE.test(base)) found.add(base);
  }
  return [...found].sort();
}

export interface ClaudeSettingsSnapshot {
  /** Version du format snapshot. */
  format: 1;
  /** État du fichier au moment de la collecte. */
  state: ClaudeSettingsFileState;
  collectedAt: string;
  machineId: string;
  /** Chemins harmonisables présents (allow-list uniquement, valeurs claires — non sensibles par définition). */
  harmonization: Record<string, unknown>;
  /** Digest de présence des clés env sensibles (jamais la valeur). */
  maskedEnvKeys: Record<string, string>;
  /** NOMS des autres clés top-level (permissions, hooks, etc.) — présence seulement, aucun contenu. */
  otherTopLevelKeys: string[];
  /**
   * Hooks câblés (#4243) — `[]` = aucun hook de commande, champ ABSENT =
   * snapshot produit par un collecteur antérieur (ne dit rien des hooks).
   */
  hookCoverage?: HookCoverageEntry[];
  /** Hash de la projection harmonisation (comparaison rapide sans exposer les valeurs). */
  projectionHash: string;
  error?: string;
}

/**
 * Projection des hooks câblés (#4243) : événement + matcher + basenames + digest.
 * Tolérant par construction — une forme inattendue ne doit jamais faire échouer
 * une collecte ni divulguer la commande brute.
 */
export function buildHookCoverage(settings: Record<string, unknown>): HookCoverageEntry[] {
  const hooks = settings.hooks;
  if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)) return [];
  const out: HookCoverageEntry[] = [];
  for (const event of Object.keys(hooks).sort()) {
    const entries = (hooks as Record<string, unknown>)[event];
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      if (!entry || typeof entry !== 'object') continue;
      const matcher = (entry as Record<string, unknown>).matcher;
      const commands = (entry as Record<string, unknown>).hooks;
      if (!Array.isArray(commands)) continue;
      for (const cmd of commands) {
        if (!cmd || typeof cmd !== 'object') continue;
        const command = (cmd as Record<string, unknown>).command;
        if (typeof command !== 'string' || command.length === 0) continue;
        out.push({
          event,
          matcher: typeof matcher === 'string' ? matcher : null,
          scripts: extractHookScriptBasenames(command),
          commandDigest: secretDigest(command),
        });
      }
    }
  }
  return out;
}

export function buildSnapshot(
  read: ClaudeSettingsReadResult,
  machineId: string,
  nowIso: string
): ClaudeSettingsSnapshot {
  const env = (read.settings.env && typeof read.settings.env === 'object' && !Array.isArray(read.settings.env))
    ? read.settings.env as Record<string, unknown>
    : {};
  const maskedEnvKeys: Record<string, string> = {};
  for (const k of Object.keys(env).sort()) {
    // #4186 — Ne pas masquer une clé explicitement allow-listée (ex.
    // env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, un entier non secret) : sinon la
    // valeur reste inobservable à distance même après correction du validateur.
    // Note : k est le nom nu (sans préfixe 'env.'), d'où le préfixage.
    if (isSensitiveKey(k) && !isAllowedKeyPath(`env.${k}`)) maskedEnvKeys[k] = maskSecretValue(env[k]);
  }
  const covered = new Set(['env', ...ALLOWED_KEY_PATHS.map(p => p.split('.')[0])]);
  const otherTopLevelKeys = Object.keys(read.settings)
    .filter(k => !covered.has(k))
    .sort();

  return {
    format: 1,
    state: read.state,
    collectedAt: nowIso,
    machineId,
    // Redaction #3545 : harmonization = projection REDACTÉE (jamais de valeur
    // sensible/credential brute). Le projectionHash est celui de cette même
    // projection redactée — cohérent avec la comparaison côté compare.
    harmonization: projectSettingsSafe(read.settings),
    maskedEnvKeys,
    otherTopLevelKeys,
    hookCoverage: buildHookCoverage(read.settings),
    projectionHash: hashProjection(projectSettingsSafe(read.settings)),
    error: read.error,
  };
}

// ---------------------------------------------------------------------------
// Canon — payload d'apply explicite, versionné, validé
// ---------------------------------------------------------------------------

export type CanonMode = 'ensure-present' | 'enforce-value';

export interface CanonPayload {
  version: string;
  mode: CanonMode;
  /** Chemins allow-listés explicites => valeurs. Rien d'implicite. */
  keys: Record<string, unknown>;
  description?: string;
}

export interface CanonValidationResult {
  valid: boolean;
  problems: string[];
  canonHash?: string;
}

/**
 * Valide un canon : chemins allow-listés uniquement, valeurs scalaires sûres,
 * version non vide, mode connu. Calcule le hash canon (lié aux confirmations).
 */
export function validateCanon(canon: CanonPayload): CanonValidationResult {
  const problems: string[] = [];
  if (!canon || typeof canon !== 'object') {
    return { valid: false, problems: ['canon absent ou non objet'] };
  }
  if (!canon.version || typeof canon.version !== 'string' || canon.version.trim() === '') {
    problems.push('version requise (canon immuable : bump de version pour changer)');
  }
  if (canon.mode !== 'ensure-present' && canon.mode !== 'enforce-value') {
    problems.push(`mode invalide: ${String(canon.mode)} (ensure-present | enforce-value)`);
  }
  if (!canon.keys || typeof canon.keys !== 'object' || Array.isArray(canon.keys)) {
    problems.push('keys requis (objet chemin => valeur)');
    return { valid: false, problems };
  }
  for (const [path, value] of Object.entries(canon.keys)) {
    if (!isAllowedKeyPath(path)) {
      problems.push(`chemin non allow-listé: ${path}`);
      continue;
    }
    // #4347 — BASE_URL est du routage par machine : observé/rapporté, jamais
    // imposé par un canon (les deux modes — ensure-present autant qu'
    // enforce-value — poseraient une topologie locale flotte-wide). Émis SANS
    // court-circuiter : la validation de valeur court aussi, un canon fautif
    // rapporte ses deux défauts (observe-only + forme).
    if (isObserveOnlyKeyPath(path)) {
      problems.push(`chemin observé seulement (routage machine), interdit dans un canon : ${path}`);
    }
    // #4186 — Precedence explicite : un chemin allow-listé est une décision
    // humaine revue, il est ACQUITTE du test de sensibilité (heuristique).
    // Sans ce garde, `env.CLAUDE_CODE_MAX_CONTEXT_TOKENS` (allow-listé) est
    // rejeté à vie par /TOKEN/i car la sous-chaine `TOKEN` est contenue dans
    // `TOKENS` — le deny-list écrasait l'allow-list du même fichier.
    if (isSensitiveKey(path) && !isAllowedKeyPath(path)) {
      problems.push(`chemin sensible interdit dans un canon: ${path}`);
      continue;
    }
    problems.push(...validateCanonValue(path, value).map(p => `${path}: ${p}`));
  }
  if (problems.length > 0) return { valid: false, problems };
  // Projection pour hash : les marqueurs null (suppression) sont OMIS — la clé
  // visée doit être absente du fichier, et une projection observée ne porte
  // jamais les clés absentes. Inclure `path: null` rendrait le canon
  // mathématiquement inconvergeable (hash jamais égal à l'observé).
  const projection: Record<string, unknown> = {};
  for (const [path, value] of Object.entries(canon.keys)) {
    if (value !== null) projection[path] = value;
  }
  return { valid: true, problems: [], canonHash: hashProjection(projection) };
}

// ---------------------------------------------------------------------------
// Apply
// ---------------------------------------------------------------------------

export interface ApplyCanonChange {
  path: string;
  before?: unknown;
  after: unknown;
  action: 'set' | 'preserved' | 'removed';
}

export interface ApplyCanonResult {
  applied: boolean;
  changes: ApplyCanonChange[];
  skipped: Array<{ path: string; reason: string }>;
  backupPath?: string;
  /** Relecture post-write : projection attendue vs observée. */
  verification?: { performed: boolean; success: boolean; observedHash: string; expectedHash: string };
}

export interface ApplyCanonOptions {
  dryRun?: boolean;
  backup?: boolean;
  /** Chemins exemptés POUR CETTE MACHINE (skip apply + hash). */
  exemptedPaths?: string[];
  /** Horloge injectable (tests). */
  now?: () => string;
}

/**
 * Applique un canon VALIDÉ au fichier settings local.
 *
 * - ensure-present : pose les clés absentes, préserve les existantes (choix machine).
 * - enforce-value   : écrase les clés listées.
 * - `keys[path] = null` : suppression explicite de la clé (sémantique « absent »,
 *   ASK claudish 22/10) — uniforme aux deux modes, car « garantir l'absence »
 *   est le dual de « garantir la présence ».
 * - Jamais de clé hors allow-list ; jamais permissions/hooks/apiKeyHelper touchés
 *   (ils ne sont jamais dans canon.keys, validé en amont).
 * - Concurrent edit : le fichier est relu AVANT le write ; si le hash a changé
 *   depuis la lecture initiale => conflit, abort (fail closed).
 * - Backup puis re-read validation après write (restauration si échec).
 */
export async function applyCanonToFile(
  settingsPath: string,
  canon: CanonPayload,
  options: ApplyCanonOptions = {}
): Promise<ApplyCanonResult> {
  const dryRun = options.dryRun === true;
  const backup = options.backup !== false;
  const exempt = new Set(options.exemptedPaths || []);
  const nowIso = (options.now || (() => new Date().toISOString()))();

  // 1. Lecture + classification — fail closed si invalide
  const read = await readClaudeSettingsFile(settingsPath);
  if (read.state === 'invalid') {
    throw new Error(
      `settings.json illisible/invalide (${settingsPath}) — apply refusé (fail closed): ${read.error}`
    );
  }

  const working: Record<string, unknown> = JSON.parse(JSON.stringify(read.settings));
  const changes: ApplyCanonChange[] = [];
  const skipped: Array<{ path: string; reason: string }> = [];
  let wouldWrite = false;

  for (const [path, value] of Object.entries(canon.keys)) {
    if (exempt.has(path)) {
      skipped.push({ path, reason: 'exempté pour cette machine' });
      continue;
    }
    // #4347 — défense en profondeur : validateCanon refuse déjà ces chemins,
    // mais applyCanonToFile est aussi appelé sur des canons issus d'un
    // package partagé (« file mode » ConfigSharing) sans repasser par la
    // validation — le skip ici garantit qu'aucun chemin d'apply n'écrit un
    // chemin observe-only, quel que soit l'appelant.
    if (isObserveOnlyKeyPath(path)) {
      skipped.push({ path, reason: 'observé seulement (routage machine) — jamais appliqué (#4347)' });
      continue;
    }
    const current = getPath(working, path);
    // null = suppression explicite (sémantique « absent », ASK claudish 22/10),
    // uniforme aux deux modes : c'est le dual de ensure-present (« garantir
    // l'absence »), pas une valeur. Clé déjà absente => rien à faire.
    if (value === null) {
      if (current === undefined) {
        skipped.push({ path, reason: 'déjà absent (null)' });
        continue;
      }
      const removed = deletePath(working, path);
      if (removed) {
        changes.push({ path, before: current, after: null, action: 'removed' });
        wouldWrite = true;
      } else {
        // parent non-objet (ex. valeur scalaire en travers du chemin) : le
        // chemin est inapplicable en suppression, on le rapporte au lieu de
        // muter aveuglément.
        skipped.push({ path, reason: 'chemin non résoluble en suppression (parent non-objet)' });
      }
      continue;
    }
    if (current === undefined) {
      setPath(working, path, value);
      changes.push({ path, after: value, action: 'set' });
      wouldWrite = true;
    } else if (JSON.stringify(current) === JSON.stringify(value)) {
      skipped.push({ path, reason: 'déjà conforme' });
    } else if (canon.mode === 'ensure-present') {
      skipped.push({ path, reason: 'présent localement — préservé (ensure-present)' });
      changes.push({ path, before: current, after: current, action: 'preserved' });
    } else {
      setPath(working, path, value);
      changes.push({ path, before: current, after: value, action: 'set' });
      wouldWrite = true;
    }
  }

  const expectedProjection = projectSettings(working, options.exemptedPaths || []);
  const expectedHash = hashProjection(expectedProjection);

  if (dryRun) {
    return {
      applied: false,
      changes,
      skipped,
      verification: { performed: false, success: true, observedHash: '', expectedHash },
    };
  }

  if (!wouldWrite) {
    // Rien à écrire — idempotent. #4185 défaut 2 : la vérification n'est PAS
    // fabriquée ici (`observedHash` recopié depuis `expectedHash` ne prouve rien) —
    // on RELIT le fichier et on hashe la projection réellement observée, comme sur
    // le chemin d'écriture. Sur un no-op l'observé devrait égaler l'attendu ; un
    // écart signe une falsification on-disk entre lectures (ex. test falsifiable
    // ai-01 : valeur modifiée sur disque puis apply rendait PASS).
    const reread = await readClaudeSettingsFile(settingsPath);
    const noopObservedHash = hashProjection(projectSettings(reread.settings, options.exemptedPaths || []));
    return {
      applied: true,
      changes,
      skipped,
      verification: {
        performed: true,
        success: noopObservedHash === expectedHash,
        observedHash: noopObservedHash,
        expectedHash,
      },
    };
  }

  // 2. Backup (avant tout write)
  let backupPath: string | undefined;
  if (backup && existsSync(settingsPath)) {
    backupPath = `${settingsPath}.backup-${nowIso.replace(/[:.]/g, '-')}`;
    await fs.copyFile(settingsPath, backupPath);
    logger.info(`Backup settings.json: ${backupPath}`);
  }

  // 3. Détection concurrent edit : relecture immédiate pré-write
  const preWrite = await readClaudeSettingsFile(settingsPath);
  if (preWrite.contentHash !== read.contentHash) {
    throw new Error(
      'settings.json a changé pendant la préparation de l’apply (concurrent edit) — abort. Rejouer l’apply.'
    );
  }

  // 4. Write atomique (tmp + rename), UTF-8 sans BOM
  await fs.mkdir(dirname(settingsPath), { recursive: true });
  const content = JSON.stringify(working, null, 2) + '\n';
  const tmpPath = `${settingsPath}.tmp-${process.pid}-${Date.now()}`;
  // #5876 : `settings.json` peut porter des `env.*_KEY` → les DROITS de la
  // cible sont reproduits sur le temporaire AVANT que le contenu n'y entre,
  // et le `rename` ne peut plus les remplacer par ceux du dossier. Si les
  // droits ne peuvent pas être reposés, l'apply échoue sans écrire.
  // Le temporaire est CRÉÉ VIDE (`open` en mode exclusif) et non ÉCRIT : le
  // contenu n'entre dans le fichier qu'une fois ses droits posés.
  const tmpHandle = await fs.open(tmpPath, 'wx');
  await tmpHandle?.close?.();
  const acl = preserveFileAcl(settingsPath, tmpPath);
  if (acl === 'error') {
    await fs.rm(tmpPath, { force: true });
    throw new Error(
      `Droits (ACL) de settings.json non reportés sur le temporaire — le fichier n'est PAS remplacé (${settingsPath})`,
    );
  }
  await fs.writeFile(tmpPath, content, 'utf-8');
  await fs.rename(tmpPath, settingsPath);

  // 5. Re-read validation
  const post = await readClaudeSettingsFile(settingsPath);
  const observedHash = hashProjection(projectSettings(post.settings, options.exemptedPaths || []));
  const verification = {
    performed: true,
    success: observedHash === expectedHash,
    observedHash,
    expectedHash,
  };
  if (!verification.success) {
    // #3998: rollback INCONDITIONNEL — ne laisse jamais un état non vérifié sur
    // disque. Le backup de fichier n'est qu'une des deux voies de restauration :
    // sans backupPath (backup:false, ou fichier absent avant l'apply), l'état
    // pré-write vit en mémoire (`read`), garanti inchangé par la garde
    // concurrent-edit de l'étape 3.
    if (backupPath && existsSync(backupPath)) {
      await fs.copyFile(backupPath, settingsPath);
      logger.warn(`Vérification post-apply échouée — backup restauré: ${backupPath}`);
    } else if (read.state !== 'missing') {
      // Fichier présent et valide avant l'apply (ok/empty) : snapshot mémoire.
      const restore = JSON.stringify(read.settings, null, 2) + '\n';
      const restoreTmp = `${settingsPath}.tmp-rollback-${process.pid}-${Date.now()}`;
      // #5876 : le rollback ne doit pas perdre les droits de la cible qu'il
      // remplace — même chemin que l'écriture principale. Si les droits ne
      // peuvent pas être reportés, la restauration se fait EN PLACE (une
      // écriture dans le fichier existant garde sa DACL) : on préfère une
      // restauration non atomique à un fichier redevenu ouvert à tous.
      const restoreHandle = await fs.open(restoreTmp, 'wx');
      await restoreHandle?.close?.();
      const restoreAcl = preserveFileAcl(settingsPath, restoreTmp);
      if (restoreAcl === 'error') {
        await fs.rm(restoreTmp, { force: true });
        logger.warn(
          `Droits (ACL) non reportés sur le temporaire de rollback — restauration EN PLACE (la DACL du fichier est conservée)`,
        );
        await fs.writeFile(settingsPath, restore, 'utf-8');
      } else {
        await fs.writeFile(restoreTmp, restore, 'utf-8');
        await fs.rename(restoreTmp, settingsPath);
      }
      logger.warn('Vérification post-apply échouée — état pré-write restauré depuis le snapshot mémoire (#3998)');
    } else {
      // Fichier absent avant l'apply (state 'missing') : restaurer l'absence.
      await fs.rm(settingsPath, { force: true });
      logger.warn('Vérification post-apply échouée — fichier créé par l\'apply supprimé (état pré-apply = absent, #3998)');
    }
    throw new Error(
      `Vérification post-apply échouée (attendu ${expectedHash}, observé ${observedHash}) — état pré-apply restauré`
    );
  }

  return { applied: true, changes, skipped, backupPath, verification };
}

// ---------------------------------------------------------------------------
// Service — résolution du chemin + lecture classifiée
// ---------------------------------------------------------------------------

export class ClaudeSettingsService {
  private readonly settingsPath: string;

  constructor(settingsPath?: string) {
    this.settingsPath = settingsPath
      || process.env.CLAUDE_SETTINGS_PATH
      || join(homedir(), '.claude', 'settings.json');
  }

  getPath(): string {
    return this.settingsPath;
  }

  async read(): Promise<ClaudeSettingsReadResult> {
    return readClaudeSettingsFile(this.settingsPath);
  }

  /** Projection + hash live de la machine locale (confirmations, drift). */
  async readProjection(exemptedPaths: string[] = []): Promise<{ projection: Record<string, unknown>; hash: string; state: ClaudeSettingsFileState }> {
    const read = await readClaudeSettingsFile(this.settingsPath);
    const projection = projectSettings(read.settings, exemptedPaths);
    return { projection, hash: hashProjection(projection), state: read.state };
  }
}

// ---------------------------------------------------------------------------
// Localisation du snapshot publié d'une machine (store partagé RooSync)
// ---------------------------------------------------------------------------

export interface PublishedSnapshotLookup {
  found: boolean;
  snapshot?: ClaudeSettingsSnapshot;
  path?: string;
  /** Horodatage de collecte du snapshot trouvé (ISO). */
  collectedAt?: string;
  error?: string;
}

/**
 * Trouve le snapshot claude-settings le plus récent publié par une machine,
 * dans {shared}/configs/{machineId}/ :
 *   1. claude-settings/claude-settings.json (standalone) — CANDIDAT, pas un
 *      raccourci : il perd contre la meilleure publication s'il est plus
 *      ancien (#3544 — un standalone périmé masquait tout publish ultérieur,
 *      et aucun writer de ce fichier n'existe dans la source : la preuve
 *      publiée restait figée sans que rien ne le signale)
 *   2. latest.json → .path (pointeur posé par publishConfig — source de vérité,
 *      prioritaire sur les paquets même s'il pointe un paquet plus ancien)
 *   3. paquets versionnés — max par collectedAt du snapshot (JAMAIS par nom de
 *      dossier : #4010 — un dossier `vv…` ou `v2026.…` gagne lexicalement sur
 *      tous les `v1.1.1-…` publiés après lui, et la garde semver du publish
 *      n'est pas rétroactive sur les dossiers existants)
 *
 * La meilleure publication = pointeur s'il est lisible, sinon paquet le plus
 * récent. Standalone vs publication : le plus récent gagne ; égalité (ou
 * collectedAt illisible des deux côtés) => standalone, ordre historique.
 *
 * Retourne found:false (pas d'exception) si rien — l'appelant décide si
 * « pas de snapshot » = non couvert (compare) ou inconnu (drift distant).
 */
export async function findLatestClaudeSettingsSnapshot(
  sharedStatePath: string,
  machineId: string
): Promise<PublishedSnapshotLookup> {
  const configsDir = join(sharedStatePath, 'configs', machineId);
  if (!existsSync(configsDir)) return { found: false };

  const tryRead = async (p: string): Promise<ClaudeSettingsSnapshot | undefined> => {
    try {
      const raw = await readFileWithoutBOM(p);
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && parsed.format === 1 && 'harmonization' in parsed) {
        return parsed as ClaudeSettingsSnapshot;
      }
      return undefined;
    } catch {
      return undefined;
    }
  };

  // 1. Standalone — candidat (#3544 : rendu seul, il masquait toute publication
  //    plus récente).
  const standalone = join(configsDir, 'claude-settings', 'claude-settings.json');
  let standaloneSnap: ClaudeSettingsSnapshot | undefined;
  if (existsSync(standalone)) standaloneSnap = await tryRead(standalone);

  // 2. latest.json (pointeur explicite posé à chaque publish — prioritaire)
  let published: { snap: ClaudeSettingsSnapshot; path: string } | undefined;
  try {
    const latestPath = join(configsDir, 'latest.json');
    if (existsSync(latestPath)) {
      const latest = JSON.parse(await readFileWithoutBOM(latestPath));
      if (latest && typeof latest.path === 'string' && latest.path) {
        const p = join(latest.path, 'claude-settings', 'claude-settings.json');
        if (existsSync(p)) {
          const snap = await tryRead(p);
          if (snap) published = { snap, path: p };
        }
      }
    }
  } catch { /* latest.json absent/corrompu => fallback ci-dessous */ }

  // 3. Paquets versionnés — max par collectedAt (date de collecte réelle),
  //    tie-break lexical inverse (comportement historique pour les égalités).
  //    Consultés seulement sans pointeur lisible (#4010).
  if (!published) {
    try {
      const entries = await fs.readdir(configsDir, { withFileTypes: true });
      const candidates: Array<{ dir: string; snap: ClaudeSettingsSnapshot }> = [];
      for (const e of entries) {
        if (!e.isDirectory() || !e.name.startsWith('v')) continue;
        const p = join(configsDir, e.name, 'claude-settings', 'claude-settings.json');
        if (!existsSync(p)) continue;
        const snap = await tryRead(p);
        if (snap) candidates.push({ dir: e.name, snap });
      }
      candidates.sort((a, b) => {
        const ta = Date.parse(a.snap.collectedAt);
        const tb = Date.parse(b.snap.collectedAt);
        const na = Number.isNaN(ta) ? -Infinity : ta;
        const nb = Number.isNaN(tb) ? -Infinity : tb;
        if (na !== nb) return nb - na; // plus récent d'abord
        return b.dir.localeCompare(a.dir);
      });
      const winner = candidates[0];
      if (winner) {
        published = { snap: winner.snap, path: join(configsDir, winner.dir, 'claude-settings', 'claude-settings.json') };
      }
    } catch { /* répertoire illisible => pas de snapshot */ }
  }

  // #3544 : standalone vs meilleure publication — la collecte la plus récente
  // gagne ; égalité (collectedAt illisible compris) => standalone.
  if (standaloneSnap) {
    const tStandalone = Date.parse(standaloneSnap.collectedAt);
    const tPublished = published ? Date.parse(published.snap.collectedAt) : NaN;
    const publicationIsNewer = !Number.isNaN(tPublished)
      && (Number.isNaN(tStandalone) || tPublished > tStandalone);
    if (!publicationIsNewer) {
      return { found: true, snapshot: standaloneSnap, path: standalone, collectedAt: standaloneSnap.collectedAt };
    }
  }
  if (published) {
    return { found: true, snapshot: published.snap, path: published.path, collectedAt: published.snap.collectedAt };
  }

  return { found: false };
}

/**
 * Lecture classifiée d'un fichier settings.json.
 * Discrimine missing (ENOENT) / empty (objet JSON à 0 clés) / invalid
 * (illisible ou non-objet JSON) / ok.
 */
export async function readClaudeSettingsFile(settingsPath: string): Promise<ClaudeSettingsReadResult> {
  if (!existsSync(settingsPath)) {
    return { state: 'missing', settings: {} };
  }
  let raw: string;
  try {
    raw = await readFileWithoutBOM(settingsPath);
  } catch (err) {
    return {
      state: 'invalid',
      settings: {},
      error: `illisible: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  const contentHash = hashContent(raw);
  let mtimeMs: number | undefined;
  try {
    mtimeMs = (await fs.stat(settingsPath)).mtimeMs;
  } catch { /* non bloquant */ }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return {
      state: 'invalid',
      settings: {},
      error: `JSON invalide: ${err instanceof Error ? err.message : String(err)}`,
      contentHash,
      mtimeMs,
    };
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      state: 'invalid',
      settings: {},
      error: 'racine non objet (null/array)',
      contentHash,
      mtimeMs,
    };
  }
  const settings = parsed as Record<string, unknown>;
  const state: ClaudeSettingsFileState = Object.keys(settings).length === 0 ? 'empty' : 'ok';
  return { state, settings, contentHash, mtimeMs };
}