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
import { FORM_LAYER_MARKER, createPublicationMasker, maskSecretTextForPublication, redactSecrets } from '../src/utils/secret-redaction.js';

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
 * relisait la fin de la plage avant d'échouer (3 164 ms mesurés, base32 : 5 931 ms).
 * Le lookbehind `(?<![a-z0-9+.-])` ne garde que le début d'une plage — même
 * ensemble de matchs, coût linéaire. Ces tests sont l'oracle de cette égalité et
 * le garde-fou du coût.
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
    ];
    for (const text of corpus) {
      expect(FORM_LAYER_MARKER.test(text), JSON.stringify(text.slice(0, 40))).toBe(MARKER_BEFORE_5231.test(text));
    }
  });

  it('un texte fait de plages continues ne coûte plus le carré de sa longueur', () => {
    const hexRun = body('abcdef0123456789', 64000);
    const base32Run = body('abcdefghijklmnopqrstuvwxyz234567', 64000);
    for (const text of [hexRun, base32Run]) {
      FORM_LAYER_MARKER.test(text); // préchauffage
      const start = performance.now();
      expect(FORM_LAYER_MARKER.test(text)).toBe(false);
      const elapsedMs = performance.now() - start;
      // Sans la borne : ~3 200 ms (hex) et ~5 900 ms (base32). Marge large pour un
      // runner chargé ; le défaut mesuré est de l'ordre du millième.
      expect(elapsedMs, `${elapsedMs.toFixed(1)} ms`).toBeLessThan(250);
    }
  });
});
