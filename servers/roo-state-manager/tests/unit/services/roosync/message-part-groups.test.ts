/**
 * #5965 — les parts d'un même message voyagent ensemble.
 *
 * Le défaut mesuré : la condensation découpait la liste de messages par
 * position, et la frontière pouvait tomber ENTRE deux parts d'un même message
 * coupé en `[PART n/N]` — la première part partait à l'archive, sa jumelle
 * restait en surface vive, et le lecteur perdait la moitié du message
 * (6 questions sur 9 hors surface vive pendant ~40 h sur
 * `myia-po-2027:Maintenance`, 28/12-29/12).
 *
 * Le module ne décide pas : il donne les DEUX frontières candidates (le groupe
 * entier gardé en surface vive, ou le groupe coupé comme avant) et le groupe
 * que la frontière positionnelle couperait.
 */

import { describe, it, expect } from 'vitest';
import {
  assignPartGroups,
  archiveBoundaryCandidates,
  parsePartMarker,
} from '../../../../src/services/roosync/message-part-groups.js';

const part = (index: number, total: number, body = 'x') =>
  `**[PART ${index}/${total}]**\n\n${body}`;

const msg = (content: string) => ({ id: content.slice(0, 12), content });

/** La mesure du tableau de bord : en-tête de message + contenu. */
const sizeOf = (messages: { content?: string | null }[]) =>
  messages.reduce((sum, m) => sum + 110 + Buffer.byteLength(m.content || '', 'utf8'), 0);

describe('parsePartMarker', () => {
  it('lit le marqueur de part', () => {
    expect(parsePartMarker(part(2, 3))).toEqual({ index: 2, total: 3 });
  });

  it('rend null sans marqueur', () => {
    expect(parsePartMarker('un message ordinaire')).toBeNull();
    expect(parsePartMarker('')).toBeNull();
    expect(parsePartMarker(undefined)).toBeNull();
  });

  it('rend null sur un marqueur incoherent', () => {
    expect(parsePartMarker('**[PART 4/2]**')).toBeNull();
    expect(parsePartMarker('**[PART 0/2]**')).toBeNull();
    expect(parsePartMarker('**[PART x/2]**')).toBeNull();
  });
});

describe('assignPartGroups', () => {
  it('reunit les parts consecutives d un meme message', () => {
    const groups = assignPartGroups([msg(part(1, 3)), msg(part(2, 3)), msg(part(3, 3))]);
    expect(groups[0]).toBe(groups[1]);
    expect(groups[1]).toBe(groups[2]);
    expect(groups[0]).not.toBeNull();
  });

  it('separe deux messages coupes en deux parties consecutifs', () => {
    const groups = assignPartGroups([
      msg(part(1, 2)), msg(part(2, 2)),
      msg(part(1, 2)), msg(part(2, 2)),
    ]);
    expect(groups[0]).toBe(groups[1]);
    expect(groups[2]).toBe(groups[3]);
    expect(groups[0]).not.toBe(groups[2]);
  });

  it('laisse un message ordinaire sans groupe', () => {
    const groups = assignPartGroups([msg('rien de special'), msg(part(1, 2))]);
    expect(groups[0]).toBeNull();
    expect(groups[1]).not.toBeNull();
  });

  it('isole une part orpheline (son i=1 manque)', () => {
    const groups = assignPartGroups([msg(part(2, 2))]);
    expect(groups[0]).not.toBeNull();
  });
});

describe('archiveBoundaryCandidates', () => {
  it('decoupe comme le slice simple quand la frontiere ne coupe rien', () => {
    const messages = [msg('a'), msg('b'), msg('c'), msg('d')];
    const candidates = archiveBoundaryCandidates(messages, 2, sizeOf);
    expect(candidates.cut).toBe(2);
    expect(candidates.whole).toBe(2);
    expect(candidates.straddled).toBeNull();
  });

  it('propose la frontiere reculee quand la frontiere coupe un groupe', () => {
    // 4 messages, keep 3 -> la frontiere positionnelle tomberait entre la part 1
    // et la part 2 du meme message ; la frontiere reculee la precede.
    const messages = [msg(part(1, 2)), msg(part(2, 2)), msg('c'), msg('d')];
    const candidates = archiveBoundaryCandidates(messages, 3, sizeOf);
    expect(candidates.cut).toBe(1);
    expect(candidates.whole).toBe(0);
    expect(candidates.straddled).not.toBeNull();
    expect(candidates.straddled!.first).toBe(0);
    expect(candidates.straddled!.last).toBe(1);
    expect(candidates.straddled!.partCount).toBe(2);
    expect(candidates.straddled!.sizeBytes).toBe(sizeOf(messages.slice(0, 2)));
  });

  it('laisse partir un groupe entier quand la frontiere est apres lui', () => {
    const messages = [msg(part(1, 2)), msg(part(2, 2)), msg('c'), msg('d')];
    const candidates = archiveBoundaryCandidates(messages, 1, sizeOf);
    expect(candidates.cut).toBe(3);
    expect(candidates.whole).toBe(3);
    expect(candidates.straddled).toBeNull();
  });

  it('archive tout quand rien ne doit rester', () => {
    const messages = [msg('a'), msg('b')];
    const candidates = archiveBoundaryCandidates(messages, 0, sizeOf);
    expect(candidates.cut).toBe(2);
    expect(candidates.whole).toBe(2);
    expect(candidates.straddled).toBeNull();
  });

  it('ne garde rien a archiver quand keep depasse le nombre de messages', () => {
    const messages = [msg('a'), msg('b')];
    const candidates = archiveBoundaryCandidates(messages, 5, sizeOf);
    expect(candidates.cut).toBe(0);
    expect(candidates.whole).toBe(0);
    expect(candidates.straddled).toBeNull();
  });

  it('ne prend pas un groupe pour un autre (deux messages coupes en deux a la suite)', () => {
    const messages = [
      msg(part(1, 2)), msg(part(2, 2)),
      msg(part(1, 2)), msg(part(2, 2)),
      msg('c'), msg('d'),
    ];
    // keep 4 -> la frontiere positionnelle (6 - 4 = 2) tombe ENTRE les deux
    // messages (meme N) : aucun groupe n'est coupe.
    const between = archiveBoundaryCandidates(messages, 4, sizeOf);
    expect(between.cut).toBe(2);
    expect(between.whole).toBe(2);
    expect(between.straddled).toBeNull();
  });

  it('ne recule que jusqu a la premiere part du groupe coupe, pas jusqu au groupe precedent', () => {
    const messages = [
      msg(part(1, 2)), msg(part(2, 2)),
      msg(part(1, 2)), msg(part(2, 2)),
      msg('c'), msg('d'),
    ];
    // keep 3 -> la frontiere positionnelle (6 - 3 = 3) coupe le SECOND message
    // entre ses deux parts : la frontiere reculee recule d une part (index 2),
    // pas jusqu a l index 0.
    const candidates = archiveBoundaryCandidates(messages, 3, sizeOf);
    expect(candidates.cut).toBe(3);
    expect(candidates.whole).toBe(2);
    expect(candidates.straddled).not.toBeNull();
    expect(candidates.straddled!.first).toBe(2);
    expect(candidates.straddled!.last).toBe(3);
    expect(candidates.straddled!.partCount).toBe(2);
  });
});
