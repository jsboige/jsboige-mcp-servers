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
