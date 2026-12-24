/**
 * #1957 (GO (a) d'ai-01, 29/11) — couche FORME du masqueur : les deux formes
 * que la couche d'écriture (`cascade-payload.ts`, RSM) refusait déjà sans que le
 * masqueur les masque : `github_pat_…` et `Basic …`.
 *
 * Chaque test est le TÉMOIN d'un motif ou d'une entrée de `FORM_LAYER_MARKER` :
 * retirer le motif (ou l'entrée du pré-filtre) le fait échouer. La moitié « refus »
 * de la parité vit dans `cascade-payload.test.ts` (RSM).
 *
 * Valeurs synthétiques uniquement — construites par répétition d'un alphabet,
 * aucune valeur réelle ne figure dans ce fichier.
 */

import { describe, it, expect } from 'vitest';
import { FORM_LAYER_MARKER, SECRET_PATTERNS, createPublicationMasker, maskSecretTextForPublication, redactSecrets } from '../src/utils/secret-redaction.js';

/** Un corps de `n` caractères pris dans l'alphabet de la famille, par répétition. */
const body = (alphabet: string, n: number): string => alphabet.repeat(Math.ceil(n / alphabet.length)).slice(0, n);

/** `github_pat_` + `n` caractères (40 : longueur réaliste d'un jeton fine-grained). */
const ghPat = (n = 40): string => 'github_pat_' + body('A1_b2C3d4', n);
/** `Basic ` + `n` caractères (32). */
const basic = (n = 32): string => 'Basic ' + body('A1b2C3d4+/=', n);

/** Ce qui précède le préfixe : début de chaîne, séparateur, chiffre, `_`, lettre. */
const CONTEXTS: Array<[string, string]> = [
  ['', 'début'], [' ', 'espace'], ['=', 'égal'], ['9', 'chiffre'], ['_', 'underscore'], ['x', 'lettre'],
];

describe('secret-redaction — couche forme, parité #1957 (deux formes gagnées par le masqueur)', () => {
  it('`github_pat_` est masqué en `<redacted-gh-pat>`, collé à du texte compris', () => {
    for (const [prefix, context] of CONTEXTS) {
      const out = redactSecrets(prefix + ghPat());
      expect(out, `github_pat_ « ${context} »`).toBe(prefix + '<redacted-gh-pat>');
      expect(out, `github_pat_ « ${context} » — corps`).not.toContain(ghPat().slice('github_pat_'.length));
    }
  });

  it('`Basic <valeur>` est masqué en `Basic <redacted>`, collé à du texte compris', () => {
    for (const [prefix, context] of CONTEXTS) {
      const out = redactSecrets(prefix + basic());
      expect(out, `Basic « ${context} »`).toBe(prefix + 'Basic <redacted>');
      expect(out, `Basic « ${context} » — corps`).not.toContain(basic().slice('Basic '.length));
    }
  });

  it('seuils identiques à ceux du refus : 20 et plus sont masqués, 19 et moins ne le sont pas', () => {
    for (let n = 20; n <= 48; n++) {
      expect(redactSecrets(ghPat(n)), `github_pat_ ${n}`).toBe('<redacted-gh-pat>');
      expect(redactSecrets(basic(n)), `Basic ${n}`).toBe('Basic <redacted>');
    }
    for (let n = 1; n <= 19; n++) {
      expect(redactSecrets(ghPat(n)), `github_pat_ ${n}`).toBe(ghPat(n));
      expect(redactSecrets(basic(n)), `Basic ${n}`).toBe(basic(n));
    }
  });

  it('le pré-filtre `FORM_LAYER_MARKER` reconnaît les deux formes — sans lui, la couche forme est sautée', () => {
    // Témoin des entrées `github_pat_` et `Basic` du pré-filtre : aucun autre
    // marqueur ne figure dans ces deux textes.
    expect(FORM_LAYER_MARKER.test(ghPat())).toBe(true);
    expect(FORM_LAYER_MARKER.test(basic())).toBe(true);
    for (const [prefix, context] of CONTEXTS) {
      const viaPublication = maskSecretTextForPublication(prefix + ghPat());
      expect(viaPublication, `github_pat_ « ${context} »`).toBe(prefix + '<redacted-gh-pat>');
      expect(maskSecretTextForPublication(prefix + basic()), `Basic « ${context} »`).toBe(prefix + 'Basic <redacted>');
    }
  });

  it('`basic` minuscule est masqué aussi — le refus d\'écriture ne distingue pas la casse', () => {
    const lower = basic().replace(/^Basic /, 'basic ');
    expect(redactSecrets(lower)).toBe('Basic <redacted>');
  });

  it('ce qui n\'est pas un jeton reste tel quel : prose, préfixe seul, corps sous le seuil', () => {
    for (const text of ['Basic auth', 'Authorization: Basic', ghPat(19), basic(19), 'basic authentication']) {
      expect(redactSecrets(text), text).toBe(text);
      expect(maskSecretTextForPublication(text), text).toBe(text);
    }
  });
});

describe('createPublicationMasker — index construit une fois par passe (#5195)', () => {
  const KNOWN = body('Kv9f3e21', 24);

  it('même sortie que maskSecretTextForPublication, couche forme et couche valeur connue', () => {
    const env = { FIXTURE_API_KEY: KNOWN };
    const mask = createPublicationMasker(env);
    const text = `token ${KNOWN} et ${ghPat()}`;
    expect(mask(text)).toBe('token <redacted:FIXTURE_API_KEY> et <redacted-gh-pat>');
    expect(mask('texte sans secret')).toBe('texte sans secret');
  });

  it("l'index est figé à la construction : une variable ajoutée après n'est pas lue", () => {
    const env: Record<string, string> = {};
    const mask = createPublicationMasker(env);
    env.FIXTURE_API_KEY = KNOWN;
    expect(mask(`token ${KNOWN}`)).toBe(`token ${KNOWN}`);
    expect(createPublicationMasker(env)(`token ${KNOWN}`)).toBe('token <redacted:FIXTURE_API_KEY>');
  });
});

/**
 * #5231 — la branche URI du pré-filtre payait un coût quadratique en longueur de
 * plage continue : sur 64 000 caractères hexadécimaux, chaque position de départ
 * relisait la fin de la plage avant d'échouer (~2 400 ms mesurés, base32 : ~4 800 ms).
 * Un seul départ par plage (son origine : lookbehind) ferme ce coût ; le lookahead
 * `(?=[a-z0-9+.-]*[a-z])` garde la condition « la plage contient une lettre ».
 * Ces tests sont l'oracle de l'égalité de verdict et le garde-fou du coût.
 *
 * Témoin de la première version (revue po-2028, 09/12) : un lookbehind SEUL
 * fermait l'unique départ viable d'une plage à tête non-lettre (`+`, `-`, `.`,
 * chiffre) — la ligne de diff `+https://user:pass@host` n'était plus masquée.
 * Le corpus et le fuzz ci-dessous contiennent cette classe.
 */
describe('FORM_LAYER_MARKER — branche URI : verdict inchangé, coût linéaire (#5231)', () => {
  /** Le motif d'AVANT la borne : référence pour vérifier que le verdict n'a pas bougé. */
  const MARKER_BEFORE_5231 = /sk-|gh[opsur]_|github_pat_|xox|Bearer|Basic|API[_-]?KEY|APIKEY|SECRET|TOKEN|PASSWORD|PASSWD|ACCESS[_-]?KEY|PRIVATE[_-]?KEY|[a-z][a-z0-9+.-]*:\/\/[^\s/@:]*:[^\s/@]+@/i;

  it("reconnaît les URI à credentials, et la couche forme les masque", () => {
    const cases: Array<[string, string]> = [
      ['https://user:pass@host', 'https://<redacted>@host'],
      ['HTTP://u:p@h', 'HTTP://<redacted>@h'],
      ['ftp+ssh-1.2://a:b@h', 'ftp+ssh-1.2://<redacted>@h'],
      ['a://b:c@h', 'a://<redacted>@h'],
      ['a://:b@h', 'a://<redacted>@h'], // user vide, mot de passe présent : credentials quand même
      // Plage à tête non-lettre — la forme d'une ligne de diff (revue po-2028).
      ['+https://user:pass@host', '+https://<redacted>@host'],
      ['+http://u:p@h', '+http://<redacted>@h'],
      ['-ftp://user:s3cret@host', '-ftp://<redacted>@host'],
      ['.https://user:pass@host', '.https://<redacted>@host'],
    ];
    for (const [uri, masked] of cases) {
      expect(FORM_LAYER_MARKER.test(uri), uri).toBe(true);
      expect(maskSecretTextForPublication(uri), uri).toBe(masked);
    }
    // Une URL sans userinfo n'active pas la couche forme.
    for (const plain of ['https://github.com/x', 'a://@h', 'a://b@h']) {
      expect(FORM_LAYER_MARKER.test(plain), plain).toBe(false);
    }
  });

  it('le verdict est identique à celui du motif sans borne, sur un corpus', () => {
    const corpus = [
      '', 'sk-abc', ghPat(), basic(), 'Bearer abc.def', 'API_KEY=abcdefghij', 'SECRET: abcdefgh',
      'https://user:pass@host', 'https://github.com/x', 'HTTP://u:p@h', 'ftp+ssh-1.2://a:b@h',
      'xhttps://u:p@h', 'a.b-c+d://u:p@h', '://u:p@h', 'a://@h', 'a://b@h', 'a://:b@h',
      'a://b:c@', 'a://b:c@h', 'A://B:C@D', '.'.repeat(1000), '-'.repeat(1000), 'a'.repeat(1000),
      'a'.repeat(1000) + '://u:p@h', 'x'.repeat(5000) + '://u:p@h',
      'àé://u:p@h', 'a b://u:p@h', "a'b://u:p@h", 'a_b://u:p@h', 'a/b://u:p@h',
      // Plage à tête non-lettre (chiffre compris) et schéma long.
      '+https://user:pass@host', '+http://u:p@h', '-ftp://user:s3cret@host', '.https://user:pass@host',
      '1http://u:p@h', 'x=1http://u:p@h', 'line\n+ftp://u:p@h', '/** +http:// */',
      '+' + 'a'.repeat(100) + '://u:p@h', 'a' + '0'.repeat(40) + '://u:p@h', 'k=-' + '9'.repeat(60) + '://u:p@h',
    ];
    for (const text of corpus) {
      expect(FORM_LAYER_MARKER.test(text), JSON.stringify(text.slice(0, 40))).toBe(MARKER_BEFORE_5231.test(text));
    }
  });

  /** Générateur déterministe (LCG, graine fixe) : le même tirage à chaque exécution. */
  const lcg = (seed: number): (() => number) => {
    let state = seed >>> 0;
    return () => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0);
  };

  it('le verdict est identique au motif sans borne sur un fuzz À GRAMMAIRE : tête de plage, corps, reste', () => {
    // Un fuzz aléatoire sur un alphabet ne fabrique presque jamais
    // `[+-.][lettre]://u:p@h` : on construit donc la forme — tête avant la plage,
    // plage de `[a-z0-9+.-]` à tête contrôlée, reste après le `://`.
    const next = lcg(20261209);
    const pick = <T>(items: T[]): T => items[next() % items.length];
    const upto = (n: number): number => next() % (n + 1);
    const C = 'abcdefghijklmnopqrstuvwxyz0123456789+-.';
    const NOISE = C + ' :/@_=\n\t"\'()[]*<>|,;!?&#%~^';
    const HEAD_CLASSES = ['', 'abcdefghijklmnopqrstuvwxyz', '0123456789', '+-.'];
    const HEADS = ['', '+', '-', '.', '++', '-+', '=>', 'x', '1', '12', '9a', ' ', '\n', '(', '[', '*', '//',
      '"', "'", '@', ':', 'a.', '1.2', 'key=', 'k=+', 'k=-', 'v.', '/** +', '"/** +', '"+"', ' - ', '\t+', '/+', '>+'];
    const TAILS = ['://u:p@h', '://user:pass@host', '://:p@h', '://u:@h', '://host/path', '://u:p', '://u:p@h/x?y=1',
      '://u:p@', '://u p@h', '://u:p@@h', '://@h', ':///p@h', '://U:P@H', ':/u:p@h', '://u:p@h.', '://u:p@h-'];
    const noise = (n: number): string => {
      let out = '';
      for (let i = 0; i < n; i++) out += NOISE[next() % NOISE.length];
      return out;
    };
    const run = (headClass: string, len: number): string => {
      let out = headClass ? headClass[next() % headClass.length] : '';
      while (out.length < len) {
        const ch = C[next() % C.length];
        out += next() % 3 === 0 ? ch.toUpperCase() : ch;
      }
      return out;
    };
    let compared = 0;
    for (let i = 0; i < 30000; i++) {
      const head = pick(HEAD_CLASSES);
      let text: string;
      switch (i % 5) {
        case 0: text = pick(HEADS) + run(head, 1 + upto(14)) + pick(TAILS); break;
        case 1: text = noise(upto(6)) + run(head, 1 + upto(10)) + pick(TAILS) + noise(upto(6)); break;
        case 2: text = run(head, 1 + upto(90)) + pick(TAILS); break;
        case 3: text = noise(upto(12)) + run(head, 1 + upto(8)) + '://host/x'; break;
        default: text = noise(1 + upto(40));
      }
      compared++;
      expect(FORM_LAYER_MARKER.test(text), JSON.stringify(text)).toBe(MARKER_BEFORE_5231.test(text));
    }
    expect(compared).toBe(30000);
  });

  it('une répétition BORNÉE du schéma ne convient pas : elle perd un verdict', () => {
    // Variante examinée puis écartée : `[a-z][a-z0-9+.-]{0,32}://`. Dès 33
    // caractères de plage sans lettre après la première, elle ne voit plus
    // l'URI — l'ancien motif la voit.
    const BOUNDED = /sk-|gh[opsur]_|github_pat_|xox|Bearer|Basic|API[_-]?KEY|APIKEY|SECRET|TOKEN|PASSWORD|PASSWD|ACCESS[_-]?KEY|PRIVATE[_-]?KEY|[a-z][a-z0-9+.-]{0,32}:\/\/[^\s/@:]*:[^\s/@]+@/i;
    const longScheme = 'a' + '0'.repeat(40) + '://u:p@h';
    expect(MARKER_BEFORE_5231.test(longScheme)).toBe(true);
    expect(BOUNDED.test(longScheme)).toBe(false);
    expect(FORM_LAYER_MARKER.test(longScheme)).toBe(true);
  });

  it('un texte fait de plages continues ne coûte plus le carré de sa longueur', () => {
    const hexRun = body('abcdef0123456789', 64000);
    const base32Run = body('abcdefghijklmnopqrstuvwxyz234567', 64000);
    // Plages sans lettre (le lookahead les parcourt une fois), plages courtes
    // répétées, et jeton nu dans un `key=value` : le cas réel de #5231.
    const texts = [
      hexRun, base32Run, body('0123456789', 64000), '.'.repeat(64000) + '://u:p@h', 'ab.'.repeat(21845), 'k=' + hexRun,
    ];
    for (const text of texts) {
      FORM_LAYER_MARKER.test(text); // préchauffage
      const start = performance.now();
      expect(FORM_LAYER_MARKER.test(text), `${text.length} car.`).toBe(false);
      const elapsedMs = performance.now() - start;
      // Sans le départ unique : ~2 400 ms (hex), ~4 800 ms (base32). Marge large
      // pour un runner chargé ; le défaut mesuré est de l'ordre du millième.
      expect(elapsedMs, `${text.length} car. : ${elapsedMs.toFixed(1)} ms`).toBeLessThan(250);
    }
  });
});

describe('NAME=VALUE — one start per run: same output, linear cost (roo-extensions#5699)', () => {
  // The pattern as it was: the oracle.
  const BEFORE = /((?:[A-Za-z0-9_]*(?:API[_-]?KEY|APIKEY|SECRET|TOKEN|PASSWORD|PASSWD|ACCESS[_-]?KEY|PRIVATE[_-]?KEY|URL|URI|DSN|CONN(?:ECTION)?[_-]?STR(?:ING)?)[A-Za-z0-9_]*)\s*[=:]\s*)['"]?[A-Za-z0-9_\-./+]{8,}['"]?/gi;
  const NOW = SECRET_PATTERNS[SECRET_PATTERNS.length - 1][0];
  const apply = (re: RegExp, text: string) => text.replace(re, '$1<redacted>');

  it('gives the output of the former pattern on generated texts', () => {
    const pieces = [
      'TOKEN', 'my_token', 'API-KEY', 'api_key', 'x', '9', '_', '-', '.', '/', '=', ':', ' ', '"', "'", '\n',
      'value123', 'abcdefgh', 'URL', 'DSN', 'conn-str', 'é', '\\', '}', ',', '+',
    ];
    let seed = 5699;
    const next = (n: number) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
    let redacted = 0;
    for (let i = 0; i < 40000; i++) {
      let text = '';
      for (let k = 2 + next(12); k > 0; k--) text += pieces[next(pieces.length)];
      const expected = apply(BEFORE, text);
      if (expected !== text) redacted++;
      expect(apply(NOW, text), JSON.stringify(text)).toBe(expected);
    }
    // The corpus does exercise the pattern.
    expect(redacted).toBeGreaterThan(1000);
  });

  it('a long run after a marker does not cost the square of its length', () => {
    const text = 'TOKEN ' + 'a'.repeat(40000);
    redactSecrets(text); // warm-up
    const start = performance.now();
    expect(redactSecrets(text)).toBe(text);
    const elapsedMs = performance.now() - start;
    expect(elapsedMs, `${elapsedMs.toFixed(1)} ms`).toBeLessThan(250);
  });
});

describe('JSON quoted secret name — roo-extensions#5700', () => {
  const SECRET = 'abcd1234efgh';

  it('masks a quoted JSON key and its escaped form, keeping the quotes', () => {
    const cases: Array<[string, string]> = [
      ['{"api_key": "abcd1234efgh"}', '{"api_key": "<redacted>"}'],
      ['{"api_key":"abcd1234efgh"}', '{"api_key":"<redacted>"}'],
      ["{'api_key': 'abcd1234efgh'}", "{'api_key': '<redacted>'}"],
      ['"API_KEY": "abcd1234efgh"', '"API_KEY": "<redacted>"'],
      ['{\\"api_key\\": \\"abcd1234efgh\\"}', '{\\"api_key\\": \\"<redacted>\\"}'],
    ];
    for (const [input, expected] of cases) {
      expect(redactSecrets(input), input).toBe(expected);
      expect(maskSecretTextForPublication(input), input).toBe(expected);
    }
  });

  it('a masked JSON.stringify output still parses', () => {
    const payload = JSON.stringify({
      api_key: SECRET,
      nextPageToken: 'abcdefghij',
      nested: { token: 'zzzzzzzzzz' },
      n: 42,
      tokenCount: 12345678,
    });
    const masked = maskSecretTextForPublication(payload);
    const parsed = JSON.parse(masked);
    expect(parsed.api_key).toBe('<redacted>');
    expect(parsed.nextPageToken).toBe('<redacted>');
    expect(parsed.nested.token).toBe('<redacted>');
    expect(parsed.n).toBe(42);
    expect(parsed.tokenCount).toBe(12345678);
    expect(masked).not.toContain(SECRET);
  });

  it('keeps the eight-character threshold and ignores short or unrelated names', () => {
    expect(redactSecrets('{"api_key": "1234567"}')).toBe('{"api_key": "1234567"}');
    expect(redactSecrets('{"api_key": "12345678"}')).toBe('{"api_key": "<redacted>"}');
    expect(redactSecrets('{"api_key": ""}')).toBe('{"api_key": ""}');
    expect(redactSecrets('{"not_a_value_name": "abcd1234efgh"}')).toBe('{"not_a_value_name": "abcd1234efgh"}');
  });

  it('the form-layer prefilter recognises the quoted JSON form', () => {
    expect(FORM_LAYER_MARKER.test('{"api_key": "abcd1234efgh"}')).toBe(true);
    expect(FORM_LAYER_MARKER.test('{\\"api_key\\": \\"abcd1234efgh\\"}')).toBe(true);
  });

  it('stays linear on long JSON-like inputs', () => {
    const texts = [
      '{"api_key": "' + 'a'.repeat(40000) + '"}',
      '{"api_key": "' + 'a'.repeat(40000) + '", "other": "' + 'b'.repeat(40000) + '"}',
      'a'.repeat(40000),
    ];
    for (const text of texts) {
      redactSecrets(text); // warm-up
      const start = performance.now();
      redactSecrets(text);
      const elapsedMs = performance.now() - start;
      expect(elapsedMs, `${text.length} car. : ${elapsedMs.toFixed(1)} ms`).toBeLessThan(250);
    }
  });

  // The rows of the review of ai-01 (23/12) — the value class of `NAME=VALUE`
  // stopped at the first character outside `[A-Za-z0-9_\-./+]`, so the whole
  // value stayed in clear.
  it('masks the whole quoted value, whatever it holds', () => {
    const cases: Array<[string, string]> = [
      ['{"api_key": "QWxhZGRpbjpvcGVuIHNlc2FtZQ=="}', '{"api_key": "<redacted>"}'],
      ['{"token": "123456789:AAFakeFakeFakeFakeFake"}', '{"token": "<redacted>"}'],
      ['{"password": "p@ssw0rd-1234"}', '{"password": "<redacted>"}'],
      ['{"password": "abcd1234!efgh"}', '{"password": "<redacted>"}'],
      [
        '{"private_key": "-----BEGIN RSA PRIVATE KEY-----\\nMIIEowIBAAKCAQEA\\n-----END-----"}',
        '{"private_key": "<redacted>"}',
      ],
    ];
    for (const [input, expected] of cases) {
      expect(redactSecrets(input), input).toBe(expected);
      expect(maskSecretTextForPublication(input), input).toBe(expected);
    }
  });

  it('a URL path is not a secret; a URL that carries a password still is', () => {
    const kept = '{"url": "docs/harness/readme.md", "uri": "docs/harness/readme.md"}';
    expect(redactSecrets(kept)).toBe(kept);
    expect(maskSecretTextForPublication(kept)).toBe(kept);
    expect(redactSecrets('{"url": "https://user:invented-pass@host/db"}')).toBe(
      '{"url": "https://<redacted>@host/db"}',
    );
  });

  it('a value that holds an escaped quote is masked whole at every escaping depth (0 to 3)', () => {
    const serialise = (text: string, depth: number): string => {
      let out = text;
      for (let i = 0; i < depth; i++) out = JSON.stringify(out);
      return out;
    };
    const values = ['p@ss\\"w0rd-1234', 'ab\\"cd-efgh-ijkl', 'one\\\\two\\\\three', 'ends-with-backslash\\\\'];
    for (const value of values) {
      const tail = value.slice(-8);
      for (let depth = 0; depth <= 3; depth++) {
        const text = serialise(`{"password": ${JSON.stringify(value)}}`, depth);
        const masked = maskSecretTextForPublication(text);
        expect(masked, `profondeur ${depth} — ${text}`).toContain('<redacted>');
        expect(masked, `profondeur ${depth} — la queue doit disparaître`).not.toContain(tail);
      }
    }
  });

  it('a long run of backslashes without a closing quote stays linear', () => {
    // The atoms 8, 4 and 2 decompose a run of backslashes in several ways: the
    // atomic loop keeps the failed match from backtracking (measured: 11.4 ms
    // without it on 28 backslashes, exponential beyond).
    const text = '{"api_key": "' + '\\'.repeat(40000);
    redactSecrets(text); // warm-up
    const start = performance.now();
    redactSecrets(text);
    const elapsedMs = performance.now() - start;
    expect(elapsedMs, `${elapsedMs.toFixed(1)} ms`).toBeLessThan(250);
  });
});
