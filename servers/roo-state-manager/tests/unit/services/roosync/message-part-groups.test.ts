/**
 * #5965 — les parts d'un même message voyagent ensemble.
 *
 * Le défaut mesuré : la condensation découpait la liste de messages par
 * position, et la frontière pouvait tomber ENTRE deux parts d'un même message
 * coupé en `[PART n/N]` — la première part partait à l'archive, sa jumelle
 * restait en surface vive, et le lecteur perdait la moitié du message
 * (6 questions sur 9 hors surface vive pendant ~40 h sur
 * `myia-po-2027:Maintenance`, 28/12-29/12).
 */

import { describe, it, expect } from 'vitest';
import {
  assignPartGroups,
  groupAwareArchiveSplit,
  parsePartMarker,
} from '../../../../src/services/roosync/message-part-groups.js';

const part = (index: number, total: number, body = 'x') =>
  `**[PART ${index}/${total}]**\n\n${body}`;

const msg = (content: string) => ({ id: content.slice(0, 12), content });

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

describe('groupAwareArchiveSplit', () => {
  it('decoupe comme le slice simple quand la frontiere ne coupe rien', () => {
    const messages = [msg('a'), msg('b'), msg('c'), msg('d')];
    const { toArchive, toKeep, splitGroupsKept } = groupAwareArchiveSplit(messages, 2);
    expect(toArchive.map(m => m.content)).toEqual(['a', 'b']);
    expect(toKeep.map(m => m.content)).toEqual(['c', 'd']);
    expect(splitGroupsKept).toBe(0);
  });

  it('ne coupe pas un groupe a la frontiere : le groupe entier reste lisible', () => {
    // 4 messages, keep 3 -> la frontiere tomberait entre la part 1 et la part 2
    const messages = [msg(part(1, 2)), msg(part(2, 2)), msg('c'), msg('d')];
    const { toArchive, toKeep, splitGroupsKept } = groupAwareArchiveSplit(messages, 3);
    expect(splitGroupsKept).toBe(1);
    expect(toArchive.map(m => m.content)).toEqual([]);
    expect(toKeep).toHaveLength(4);
    expect(toKeep[0].content).toBe(part(1, 2));
    expect(toKeep[1].content).toBe(part(2, 2));
  });

  it('laisse partir un groupe entier quand la frontiere est apres lui', () => {
    const messages = [msg(part(1, 2)), msg(part(2, 2)), msg('c'), msg('d')];
    const { toArchive, toKeep, splitGroupsKept } = groupAwareArchiveSplit(messages, 1);
    expect(splitGroupsKept).toBe(0);
    expect(toArchive).toHaveLength(3);
    expect(toKeep.map(m => m.content)).toEqual(['d']);
  });

  it('archive tout quand rien ne doit rester', () => {
    const messages = [msg('a'), msg('b')];
    const { toArchive, toKeep } = groupAwareArchiveSplit(messages, 0);
    expect(toArchive).toHaveLength(2);
    expect(toKeep).toHaveLength(0);
  });

  it('ne garde rien a archiver quand keep depasse le nombre de messages', () => {
    const messages = [msg('a'), msg('b')];
    const { toArchive, toKeep } = groupAwareArchiveSplit(messages, 5);
    expect(toArchive).toHaveLength(0);
    expect(toKeep).toHaveLength(2);
  });
});
