/**
 * #5295 (tranche 3) — ASK-USER mandate fields at append time.
 *
 * An ASK-USER declaration that lacks one of the four required fields of the
 * 25/09 format (what happens, what is asked, what happens without an answer,
 * what the lane recommends) is still written; the response names the missing
 * fields. The échéance is facultative. Closures, rings and cross-posts pose no
 * question and get no verdict.
 */

import { describe, test, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  ASK_USER_REQUIRED_FIELDS,
  carriesAskUserTag,
  checkAskUserMandate,
  formatAskUserMandateAdvisory,
  isAskUserDeclaration,
  missingAskUserMandateFields,
} from '../user-question-mandate-fields.js';

const COMPLETE = [
  '[ASK-USER] Q18 — porter le miroir sur le siège voisin',
  '1. Ce qui se passe : le miroir de cette lane ne répond plus depuis 2 h.',
  '2. Ce qui est demandé : oui/non, relancer la synchronisation.',
  '3. Ce qui arrive sans réponse : rien ne change, le miroir reste gelé.',
  '4. Ce que la lane recommande : relancer la synchronisation.',
  '5. Échéance : vendredi.',
].join('\n');

function withoutLine(fragment: string): string {
  return COMPLETE.split('\n').filter((line) => !line.includes(fragment)).join('\n');
}

describe('checkAskUserMandate — the five fields', () => {
  test('a complete entry has no missing field and no advisory', () => {
    const check = checkAskUserMandate(['ASK-USER'], COMPLETE);
    expect(check).toEqual({ missing: [], deadlineAbsent: false, split: false });
    expect(formatAskUserMandateAdvisory(check!)).toBeUndefined();
  });

  test('the échéance is facultative: absent is not missing, only reported', () => {
    const total = missingAskUserMandateFields(withoutLine('Échéance'));
    expect(total).toEqual({ missing: [], deadlineAbsent: true, split: false });
    expect(formatAskUserMandateAdvisory(total)).toBeUndefined();
  });

  test('each required field missing is named, in mandate order', () => {
    const situations: Array<[string, string]> = [
      ['Ce qui se passe', 'contexte'],
      ['Ce qui est demandé', 'demande'],
      ['Ce qui arrive sans réponse', 'sans-reponse'],
      ['Ce que la lane recommande', 'reco'],
    ];
    for (const [fragment, field] of situations) {
      // The remaining lines are the other fields' lines (label + colon),
      // excluded from the title signals — only the removed field is absent.
      const content = withoutLine(fragment);
      const check = checkAskUserMandate(['ASK-USER'], content)!;
      expect(check.missing, fragment).toContain(field);
    }
    // Removing the échéance never adds to `missing`.
    expect(missingAskUserMandateFields(withoutLine('Échéance')).missing).toEqual([]);
  });

  test('missing lists only what is absent — contexte missing on a pointer-only body', () => {
    const pointer = [
      '[ASK-USER] lane test — 2 questions ouvertes au registre local.',
      'Attendu : oui/non. Sans réponse : rien ne bouge. Recommandation : maintenir.',
    ].join('\n');
    const check = checkAskUserMandate(['ASK-USER'], pointer)!;
    expect(check.missing).toEqual(['contexte']);
    const advisory = formatAskUserMandateAdvisory(check)!;
    expect(advisory).toContain('« ce qui se passe »');
    expect(advisory).toContain("l'append est passé, sans blocage");
  });

  test('a prose sentence stating the situation counts as contexte', () => {
    const prose = 'Q19 — po-2025:vllm. Le premier essai SenseNova AWQ a chargé les poids '
      + '(4,48 Gio) puis a échoué à l’initialisation du cache ; FrogNano est revenu, génération vérifiée. '
      + 'Arbitrage : autoriser oui/non un deuxième essai avec brève interruption. '
      + 'Sans réponse, FrogNano reste en service. Recommandation : seconde fenêtre.';
    const check = missingAskUserMandateFields(prose);
    expect(check.missing).toEqual([]);
    expect(check.deadlineAbsent).toBe(true);
  });

  test('« sans réponse depuis N j » is an age, not the field', () => {
    const aged = [
      '[ASK-USER] Q18 — porter le miroir sur le siège voisin',
      'Ce qui se passe : le miroir ne répond plus (sans réponse depuis 3 j).',
      'Demandé : oui/non, relancer la synchronisation.',
      'Recommandation : relancer la synchronisation.',
    ].join('\n');
    const check = checkAskUserMandate(['ASK-USER'], aged)!;
    expect(check.missing).toEqual(['sans-reponse']);
  });

  test('measured vocabulary: Attendu, Choix, oui/non, (a) ou (b), « je recommande »', () => {
    const variants = [
      [
        '[ASK-USER] Q18 — partager un carnet',
        'Il se passe que le carnet partagé ne s’ouvre plus.',
        'Attendu : (a) ou (b), corriger ou retirer.',
        'Sans réponse : le carnet reste indisponible.',
        'Je recommande de corriger.',
      ].join('\n'),
      [
        '[ASK-USER] Q19 — facture cloud',
        'Ce qui se passe : la facture a doublé.',
        'Choix : continuer ou arrêter.',
        'Sans action : la facture continue.',
        'Recommande : arrêter.',
      ].join('\n'),
    ];
    for (const content of variants) {
      expect(missingAskUserMandateFields(content).missing, content.split('\n')[0]).toEqual([]);
    }
  });

  test('prose opening on « Demande de … » is a situation sentence, not a field line', () => {
    const prose = [
      '[ASK-USER] lane test — restitution',
      'Demande de synchronisation restée sans suite depuis deux jours sur le miroir de cette lane.',
      'Attendu : oui/non.',
      'Sans réponse : rien ne change.',
      'Recommandation : relancer.',
    ].join('\n');
    expect(missingAskUserMandateFields(prose).missing).toEqual([]);
    // « attendus » (plural) reads as the demand.
    const plural = [
      '[ASK-USER] lane test — restitution',
      'Ce qui se passe : le miroir ne répond plus.',
      'Deux gestes attendus de toi.',
      'Sans réponse : rien ne change.',
      'Recommandation : relancer.',
    ].join('\n');
    expect(missingAskUserMandateFields(plural).missing).toEqual([]);
  });

  test('uppercase accented labels are read', () => {
    const upper = [
      '[ASK-USER] Q18 — porter le miroir',
      'CE QUI SE PASSE : le miroir ne répond plus.',
      'CE QUI EST DEMANDÉ : OUI/NON.',
      'SANS RÉPONSE : rien ne change.',
      'RECOMMANDATION : relancer.',
      'ÉCHÉANCE : vendredi.',
    ].join('\n');
    expect(missingAskUserMandateFields(upper)).toEqual({ missing: [], deadlineAbsent: false, split: false });
  });

  test('the three writing forms of #5104: numbered fields, title + fields, table', () => {
    const titleFields = [
      '### [ASK-USER] Q18 — porter le miroir sur le siège voisin',
      '**Ce qui se passe** : le miroir ne répond plus.',
      '**Demandé** : oui/non.',
      '**Sans réponse** : rien ne change.',
      '**Recommandation** : relancer.',
    ].join('\n');
    const table = [
      '[ASK-USER] Q18 — porter le miroir sur le siège voisin',
      '| Champ | Valeur |',
      '| --- | --- |',
      '| Ce qui se passe | le miroir ne répond plus |',
      '| Ce qui est demandé | oui/non |',
      '| Ce qui arrive sans réponse | rien ne change |',
      '| Ce que la lane recommande | relancer |',
    ].join('\n');
    for (const content of [titleFields, table]) {
      const check = checkAskUserMandate(['ASK-USER'], content)!;
      expect(check.missing, content.slice(0, 30)).toEqual([]);
    }
  });
});

describe('isAskUserDeclaration — what poses a question', () => {
  const POSES = [
    '[ASK-USER] Q18 — porter le miroir',
    '### [ASK-USER] Q18 — porter le miroir',
    '\\#\\#\\# [ASK-USER] Q18 — porter le miroir',
    '## ASK-USER — porter le miroir',
    '**ASK-USER — porter le miroir**',
    '[ASK-USER][Q18] porter le miroir',
    '[ASK-USER][C-30393] porter le miroir',
    '[ASK-USER][PART 1/2] porter le miroir',
  ];

  test('an ASK-USER head poses a question', () => {
    for (const content of POSES) {
      expect(isAskUserDeclaration(['ASK-USER'], content), content).toBe(true);
    }
  });

  test('a blockquote marker in front of the head is markdown, not part of the token', () => {
    expect(isAskUserDeclaration(['ASK-USER'], '> [ASK-USER] Q18 — porter le miroir')).toBe(true);
    expect(isAskUserDeclaration(['ask-user'], '> [REPLY] vu — texte')).toBe(false);
    expect(isAskUserDeclaration(['ask-user'], '> [DONE] fait — texte')).toBe(false);
  });

  test('the ask-user tag behind a neutral head poses a question', () => {
    expect(isAskUserDeclaration(['ask-user'], 'Question ouverte : faut-il relancer le miroir ?')).toBe(true);
    expect(carriesAskUserTag(['[ASK-USER]'])).toBe(true);
    expect(carriesAskUserTag(['DONE'])).toBe(false);
  });

  test('closures pose nothing: [CLOS] head and prose « plus aucune question ouverte »', () => {
    expect(checkAskUserMandate(['ASK-USER'], '[ASK-USER][CLOS] Q18 — résolu.')).toBeNull();
    expect(checkAskUserMandate(['ASK-USER'], '[ASK-USER][CLOSED] Q18 — résolu.')).toBeNull();
    expect(checkAskUserMandate(['ASK-USER'], '[ASK-USER] lane — plus aucune question ouverte ce cycle.')).toBeNull();
    expect(checkAskUserMandate(['ASK-USER'], '[ASK-USER] lane — aucune question ouverte à ce jour.')).toBeNull();
  });

  test('a count that announces something asked is a declaration, not a closure', () => {
    const gesture = '[ASK-USER] lane — 0 question ouverte, 1 geste attendu de toi : signer la clé.';
    expect(isAskUserDeclaration(['ASK-USER'], gesture)).toBe(true);
    // A negated count announces nothing: still a closure.
    const negated = '[ASK-USER] lane — aucune question ouverte ; leurs cinq questions ne sont plus à lire comme ouvertes.';
    expect(isAskUserDeclaration(['ASK-USER'], negated)).toBe(false);
    // A closed qualifier announces nothing either.
    const closed = '[ASK-USER] lane — 3 questions répondues, aucune question ouverte.';
    expect(isAskUserDeclaration(['ASK-USER'], closed)).toBe(false);
  });

  test('a ring poses nothing — second bracket token, or ring tag on a split part', () => {
    const ring = '[ASK-USER][DEGRADED-ESCALATION] 3 escalades en retard : po-2023, po-2024, po-2025.';
    expect(checkAskUserMandate(['ASK-USER', 'DEGRADED-ESCALATION'], ring)).toBeNull();
    // Part 2 of a ring: the inline PART marker is stripped, nothing is declared.
    const part = '**[PART 2/2]** [DEGRADED-ESCALATION] … la suite de la sonnerie.';
    expect(checkAskUserMandate(['ASK-USER', 'DEGRADED-ESCALATION'], part)).toBeNull();
    expect(checkAskUserMandate(['degraded-escalation'], part)).toBeNull();
  });

  test('cross-posts behind the ask-user tag pose nothing', () => {
    for (const head of ['[REPLY] vu', '[DONE] fait', '[ASK] une question à ai-01', '[INFO] pour mémoire', '[URGENT] alerte']) {
      expect(isAskUserDeclaration(['ASK-USER'], `${head} — texte`), head).toBe(false);
    }
  });

  test('an append that is not ASK-USER at all gets no verdict', () => {
    expect(checkAskUserMandate(['DONE'], '[DONE] cycle clos.')).toBeNull();
    expect(checkAskUserMandate(undefined, 'message libre.')).toBeNull();
    expect(checkAskUserMandate([], '')).toBeNull();
  });
});

describe('split entries', () => {
  test('a PART marker on its own line sets split and the advisory says so', () => {
    const split = '**[PART 1/2]**\n[ASK-USER] lane — 2 questions ouvertes :\n- Q18 : ...';
    const check = checkAskUserMandate(['ASK-USER'], split)!;
    expect(check.split).toBe(true);
    const advisory = formatAskUserMandateAdvisory(check)!;
    expect(advisory).toContain('entrée fractionnée');
  });

  test('an inline marker opening the declaration line sets split too', () => {
    const inline = '**[PART 1/2]** [ASK-USER] lane — 2 questions ouvertes :\n- Q18 : ...';
    const check = checkAskUserMandate(['ASK-USER'], inline)!;
    expect(check.split).toBe(true);
  });

  test('a complete entry split across parts is complete when each field is there', () => {
    const split = '**[PART 1/2]**\n' + COMPLETE + '\n**[PART 2/2]**\n— suite sans effet.';
    const check = checkAskUserMandate(['ASK-USER'], split)!;
    expect(check).toEqual({ missing: [], deadlineAbsent: false, split: true });
    expect(formatAskUserMandateAdvisory(check)).toBeUndefined();
  });
});

describe('source-level guard: explicit character classes only', () => {
  test('the module carries no \\b, \\w or \\d in its code', () => {
    const source = readFileSync(new URL('../user-question-mandate-fields.ts', import.meta.url), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');
    expect(source).not.toMatch(/\\[bwd]/);
  });

  test('required fields are the four of the mandate, échéance excluded', () => {
    expect(ASK_USER_REQUIRED_FIELDS).toEqual(['contexte', 'demande', 'sans-reponse', 'reco']);
  });
});
