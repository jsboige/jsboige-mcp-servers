/**
 * #5515 / #5016 (d) — non-blocking write-side advisories of `roosync_dashboard append`.
 *
 * - #5515: a first line whose `HH:MMZ` is more than 2 minutes AHEAD of the
 *   store time is said in the tool response; the message is written anyway.
 *   A past time, or a gap of 2 minutes or less, says nothing. Midnight
 *   crossing is measured on the 24 h clock face.
 * - #5016 (d): a `[REPAIRED]` append without a readable `scope:` / `portée:`
 *   line (messageId, `#NNNN` or `HH:MMZ`) is said with the template; the
 *   message is written anyway. A scope the reader understands is never flagged.
 * - #5753: a DATED instant of the first line is not a clock face — the post's
 *   own clock in ISO silences the scan, a relayed dated time is never a title.
 */

import { describe, test, expect } from 'vitest';
import {
  FUTURE_TITLE_THRESHOLD_MS,
  checkFutureTitleTime,
  formatFutureTitleTimeAdvisory,
  isRepairedDeclaration,
  classifyScopeValue,
  checkRepairedScope,
  formatRepairedScopeAdvisory,
} from '../dashboard-append-guards.js';

const at = (hh: number, mm: number, ss = 0) => new Date(Date.UTC(2026, 11, 23, hh, mm, ss));

describe('#5515 — heure HH:MMZ de la première ligne en avance', () => {
  test('plus de 2 min en avance : avis avec l’heure écrite et l’heure du magasin', () => {
    const check = checkFutureTitleTime('[DONE] 10:05Z — rapport', at(10, 0));
    expect(check).toEqual({ written: '10:05Z', store: '10:00Z', aheadSeconds: 300 });
    const advisory = formatFutureTitleTimeAdvisory(check);
    expect(advisory).toContain('#5515');
    expect(advisory).toContain('10:05Z');
    expect(advisory).toContain('10:00Z');
    expect(advisory).toContain('5 min');
    expect(advisory).toContain('écrit quand même');
  });

  test('heure passée : rien', () => {
    expect(checkFutureTitleTime('[DONE] 09:55Z — rapport', at(10, 0))).toBeNull();
    expect(formatFutureTitleTimeAdvisory(null)).toBeUndefined();
  });

  test('2 min pile : rien ; 1 s de plus : avis', () => {
    expect(checkFutureTitleTime('Rapport 10:02Z', at(10, 0, 0))).toBeNull();
    expect(checkFutureTitleTime('Rapport 10:02Z', at(9, 59, 59))).toEqual({
      written: '10:02Z', store: '09:59Z', aheadSeconds: 121,
    });
  });

  test('passage de minuit mesuré sur le cadran 24 h', () => {
    const ahead = checkFutureTitleTime('[DONE] 00:01Z', at(23, 58));
    expect(ahead?.aheadSeconds).toBe(180);
    expect(formatFutureTitleTimeAdvisory(ahead)).toBeDefined();
    // 23:59Z écrit à 00:01Z : en retard de 2 min, pas en avance de 23 h 58.
    expect(checkFutureTitleTime('[DONE] 23:59Z', at(0, 1))).toBeNull();
  });

  test('un horodatage ISO avec secondes n’est pas une heure de titre', () => {
    expect(checkFutureTitleTime('posté 2026-12-23T10:05:00Z', at(10, 0))).toBeNull();
  });

  test('seule la première ligne compte', () => {
    expect(checkFutureTitleTime('titre sans heure\n[DONE] 10:05Z', at(10, 0))).toBeNull();
  });

  test('plusieurs heures : la première en avance est retenue', () => {
    expect(checkFutureTitleTime('[DONE] 09:50Z puis 10:07Z', at(10, 0))?.written).toBe('10:07Z');
  });

  test('seuil exporté = 2 min', () => {
    expect(FUTURE_TITLE_THRESHOLD_MS).toBe(120000);
  });
});

describe('#5753 — un instant DATÉ n’est pas une horloge', () => {
  // Le cas réel du 24/12 (po-2027, post `[DONE] c.61`) : la première ligne
  // portait l’horloge du post en ISO et une échéance datée relayée du pré-vol.
  const c61 = '[DONE] c.61 (horloge lue 2026-12-24T06:30:40Z) — relais : [LOGIN-DATE] 2027-01-16 14:41Z (23 j)';
  const at24 = (hh: number, mm: number, ss = 0) => new Date(Date.UTC(2026, 11, 24, hh, mm, ss));

  test('l’horloge du post en instant daté : rien (le cas réel)', () => {
    expect(checkFutureTitleTime(c61, at24(6, 31, 30))).toBeNull();
  });

  test('une heure citée AVEC sa date n’est pas jugée sur le cadran 24 h', () => {
    // Avant : « 14:41Z » retenu, +29 370 s d’avance (21 jours vus comme 8 h).
    expect(checkFutureTitleTime('[DONE] 2027-01-16 14:41Z — relais login', at24(6, 31, 30))).toBeNull();
  });

  test('le cas d’origine #5515 reste détecté (aucun instant daté)', () => {
    const check = checkFutureTitleTime('[DONE] a 18:33Z — rapport', new Date(Date.UTC(2026, 11, 18, 18, 14, 44)));
    expect(check?.written).toBe('18:33Z');
    expect(check?.aheadSeconds).toBe(1096);
  });

  test('#5179 — heure locale étiquetée Z : toujours détectée', () => {
    const check = checkFutureTitleTime('[DONE] a 16:02Z — rapport', new Date(Date.UTC(2026, 11, 23, 15, 57, 28)));
    expect(check?.written).toBe('16:02Z');
  });

  test('une heure nue à côté d’un instant daté reste jugée', () => {
    expect(checkFutureTitleTime('[DONE] 2027-01-16 14:41Z puis 10:07Z', at24(6, 31, 30))?.written).toBe('10:07Z');
  });

  test('un instant daté plus ancien qu’un jour ne masque pas la garde', () => {
    expect(checkFutureTitleTime('[DONE] dépôt 2026-12-20T09:00:00Z — titre à 18:33Z', at24(18, 0))?.written).toBe('18:33Z');
  });

  test('l’horloge du post en ISO avec secondes et millisecondes : rien', () => {
    expect(checkFutureTitleTime('[DONE] horloge lue 2026-12-24T06:30:40.123Z — rapport', at24(6, 31, 30))).toBeNull();
  });
});

describe('#5016 (d) — [REPAIRED] sans portée lisible', () => {
  test('une déclaration par tag ou par premier token utile', () => {
    expect(isRepairedDeclaration(['REPAIRED'], 'toute prose')).toBe(true);
    expect(isRepairedDeclaration(['repaired'], 'toute prose')).toBe(true);
    expect(isRepairedDeclaration([], '[REPAIRED] mcp muet\nscope: #4746')).toBe(true);
    expect(isRepairedDeclaration(['DONE'], '[DONE] corrigé, un [REPAIRED] avait été posé')).toBe(false);
  });

  test('la sonnerie elle-même n’est jamais une déclaration', () => {
    expect(isRepairedDeclaration(['DEGRADED-ESCALATION', 'REPAIRED'], '[REPAIRED] sonnerie')).toBe(false);
    expect(checkRepairedScope(['DEGRADED-ESCALATION'], '[REPAIRED] sonnerie')).toBeNull();
  });

  test('ligne de métadonnées de tête sautée avant le premier token utile', () => {
    expect(isRepairedDeclaration([], '[tags: REPAIRED]\n[REPAIRED] mcp muet')).toBe(true);
    expect(checkRepairedScope([], '[tags: REPAIRED]\n[REPAIRED] mcp muet')).toEqual({
      scoped: false, readable: false, values: [],
    });
  });

  test('non-déclaration : aucun avis', () => {
    expect(checkRepairedScope(['DONE'], 'rien')).toBeNull();
    expect(formatRepairedScopeAdvisory(null)).toBeUndefined();
  });

  test('sans ligne scope : avis avec le gabarit, sens « ferme toute la lane » conservé', () => {
    const check = checkRepairedScope(['REPAIRED'], '[REPAIRED] mcp muet, réparé');
    expect(check).toEqual({ scoped: false, readable: false, values: [] });
    const advisory = formatRepairedScopeAdvisory(check)!;
    expect(advisory).toContain('#5016');
    expect(advisory).toContain('ferme TOUTES');
    expect(advisory).toContain('scope: <messageId | #NNNN | HH:MMZ>');
  });

  test('portées lisibles : aucun avis', () => {
    const ok = [
      'scope: myia-po-2025:roo-extensions:ic-20261223T101500-abcd',
      'scope: #4746',
      'portée: 12:30Z',
      'Scope: #4746 #4779',
      'scope: `#4746`.',
      'scope: msg-20261223-report',
    ];
    for (const line of ok) {
      const check = checkRepairedScope(['REPAIRED'], `[REPAIRED] fait\n${line}`);
      expect(check, line).toEqual({ scoped: true, readable: true, values: [line.replace(/^[^:]+:\s*/, '')] });
      expect(formatRepairedScopeAdvisory(check), line).toBeUndefined();
    }
  });

  test('portée illisible : avis qui nomme la valeur lue et le gabarit', () => {
    const check = checkRepairedScope(['REPAIRED'], '[REPAIRED] fait\nscope: corrigé sur le dashboard');
    expect(check).toEqual({ scoped: true, readable: false, values: ['corrigé sur le dashboard'] });
    const advisory = formatRepairedScopeAdvisory(check)!;
    expect(advisory).toContain('WARN portee sans cible');
    expect(advisory).toContain('corrigé sur le dashboard');
    expect(advisory).toContain('scope: <messageId | #NNNN | HH:MMZ>');
  });

  test('heure avec secondes (15:24:54Z) : illisible, le lecteur ne la lit pas', () => {
    expect(classifyScopeValue('15:24:54Z')).toBe('none');
    const check = checkRepairedScope(['REPAIRED'], '[REPAIRED] fait\nscope: 15:24:54Z');
    expect(check?.readable).toBe(false);
    expect(formatRepairedScopeAdvisory(check)).toContain('WARN portee sans cible');
  });

  test('un scope: dans un bloc clôturé est un exemple, pas un marqueur', () => {
    const content = '[REPAIRED] fait\n```\nscope: #4746\n```';
    expect(checkRepairedScope(['REPAIRED'], content)).toEqual({ scoped: false, readable: false, values: [] });
  });

  test('le marqueur doit être en début de ligne (≤ 3 espaces)', () => {
    expect(checkRepairedScope(['REPAIRED'], '[REPAIRED] fait\n    scope: #4746')?.scoped).toBe(false);
    expect(checkRepairedScope(['REPAIRED'], '[REPAIRED] fait\n   scope: #4746')?.readable).toBe(true);
  });

  test('#5874 : mêmes portées immédiates que le lecteur', () => {
    const accepted = [
      '[REPAIRED] scope: #32245',
      '[REPAIRED] scope: #32245 (cf. aussi #31574)',
      '[REPAIRED] **portée:** 00:13Z',
      '[REPAIRED] - scope: #32245',
      '[REPAIRED] scope: msg-12345678',
    ];
    const rejected = [
      '[REPAIRED] fixed, scope: #32245',
      '[REPAIRED] scope: invalid',
      '[REPAIRED] scope: 25:42Z',
      '[REPAIRED] scope: 2026-12-28T20:00:00Z',
      '[REPAIRED] scope: the migration2026 is complete',
      '[REPAIRED] scope: migration2026',
      '[REPAIRED] scope: v2.2026abc',
      '[REPAIRED] fixed\n```\n[REPAIRED] scope: #32245\n```',
    ];
    for (const body of accepted) expect(checkRepairedScope(['REPAIRED'], body)?.readable, body).toBe(true);
    for (const body of rejected) expect(checkRepairedScope(['REPAIRED'], body)?.scoped, body).toBe(false);
    expect(checkRepairedScope(['REPAIRED'], '[REPAIRED] scope: #32245\nscope: #31574')?.values).toEqual(['#31574']);
    expect(checkRepairedScope(['REPAIRED'], '[REPAIRED] scope: #32245\nscope: invalid')?.readable).toBe(false);
  });

  test('classifyScopeValue : forme par forme', () => {
    expect(classifyScopeValue('#4746')).toBe('issue');
    expect(classifyScopeValue('12:30Z')).toBe('time');
    expect(classifyScopeValue('ai01-deploy-global-20261223')).toBe('messageId');
    expect(classifyScopeValue('corrigé')).toBe('none');
    expect(classifyScopeValue('#4')).toBe('none');
  });
});
