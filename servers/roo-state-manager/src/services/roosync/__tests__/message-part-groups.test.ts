/**
 * Tests unitaires du module des groupes de parts (#5965).
 *
 * @module tests/services/roosync/message-part-groups
 * @issue #5965
 */

import { describe, it, expect } from 'vitest';
import {
  assignPartGroups,
  archiveBoundaryCandidates,
  mergePartGroups,
  parsePartMarker,
  stripPartMarker,
} from '../message-part-groups.js';

interface Msg {
  id: string;
  content: string;
  timestamp: string;
  author: { machineId: string; workspace: string };
}

const mk = (contents: string[]): Msg[] =>
  contents.map((content, i) => ({
    id: `m${i}`,
    content,
    timestamp: `2026-12-30T00:00:${String(i).padStart(2, '0')}Z`,
    author: { machineId: 'test-machine', workspace: 'test-workspace' }
  }));

const part = (i: number, n: number, body: string) => `**[PART ${i}/${n}]**\n\n${body}`;

describe('parsePartMarker (#5965)', () => {
  it('lit le rang et le total d’une part', () => {
    expect(parsePartMarker(part(2, 3, 'x'))).toEqual({ index: 2, total: 3 });
  });

  it('rejette un contenu sans marqueur', () => {
    expect(parsePartMarker('un message ordinaire')).toBeNull();
    expect(parsePartMarker(null)).toBeNull();
    expect(parsePartMarker(undefined)).toBeNull();
  });

  it('rejette un marqueur incohérent (rang > total)', () => {
    expect(parsePartMarker('**[PART 4/2]**\n\nx')).toBeNull();
  });
});

describe('stripPartMarker (#5965)', () => {
  it('retire le marqueur d’une part découpée', () => {
    expect(stripPartMarker(part(1, 2, 'corps'))).toBe('corps');
  });

  it('retire le marqueur suivi de contenu sur la même ligne', () => {
    expect(stripPartMarker('**[PART 1/2]** [ASK-USER] lane')).toBe('[ASK-USER] lane');
  });

  it('retire le marqueur seul sur sa ligne', () => {
    expect(stripPartMarker('**[PART 1/2]**\n[ASK-USER] lane')).toBe('[ASK-USER] lane');
  });

  it('laisse un contenu sans marqueur intact', () => {
    expect(stripPartMarker('un message ordinaire')).toBe('un message ordinaire');
  });
});

describe('mergePartGroups (#5965) — un message coupé en parts se lit comme un seul', () => {
  it('ressoude les parts d’un groupe en UN message', () => {
    const messages = mk(['avant', part(1, 2, 'première moitié'), part(2, 2, 'seconde moitié'), 'après']);
    const merged = mergePartGroups(messages);

    expect(merged).toHaveLength(3);
    expect(merged[1].content).toBe('première moitié\nseconde moitié');
    expect(merged[1].content).not.toMatch(/\[PART/);
  });

  it('garde les métadonnées de la première part', () => {
    const messages = mk([part(1, 2, 'a'), part(2, 2, 'b')]);
    const merged = mergePartGroups(messages);

    expect(merged).toHaveLength(1);
    expect(merged[0].id).toBe('m0');
    expect(merged[0].timestamp).toBe(messages[0].timestamp);
    expect(merged[0].author).toEqual(messages[0].author);
  });

  it('ne touche pas aux messages qui ne sont pas des parts', () => {
    const messages = mk(['a', 'b', 'c']);
    expect(mergePartGroups(messages)).toEqual(messages);
  });

  it('n’assemble pas une part orpheline avec la part qui la suit', () => {
    // La part 1 manque (archivée) : la part 2 ne doit pas se fondre avec une
    // autre part d'un AUTRE groupe.
    const messages = mk([part(2, 2, 'orpheline'), part(1, 2, 'autre message')]);
    const merged = mergePartGroups(messages);
    expect(merged).toHaveLength(2);
  });

  it('garde le marqueur quand le groupe est INCOMPLET (une part manque)', () => {
    // Les parts 1 et 2 sont à l'archive : le lecteur doit savoir que le
    // message d'origine est plus long que ce qu'il lit.
    const messages = mk([part(3, 5, 'troisième'), part(4, 5, 'quatrième'), part(5, 5, 'cinquième')]);
    const merged = mergePartGroups(messages);

    expect(merged).toHaveLength(1);
    expect(merged[0].content.startsWith('**[PART 3/5]**')).toBe(true);
    expect(merged[0].content).toContain('troisième');
    expect(merged[0].content).toContain('cinquième');
  });

  it('ne fond jamais la part d’un AUTRE auteur dans un message', () => {
    // Deux lanes écrivent chacune un marqueur à la main, l'une après l'autre : les
    // marqueurs se suivent (1/2 puis 2/2), les messages n'ont rien à voir. Fondus, le
    // texte de B serait servi sous le nom de A.
    const a = { machineId: 'myia-a', workspace: 'w' };
    const b = { machineId: 'myia-b', workspace: 'w' };
    const messages = [
      { id: 'm0', content: part(1, 2, 'texte de A'), author: a },
      { id: 'm1', content: part(2, 2, 'texte de B'), author: b },
    ];
    const merged = mergePartGroups(messages);
    expect(merged.map((m) => m.author)).toEqual([a, b]);
    expect(merged[0].content).not.toContain('texte de B');
    // chaque moitié garde son marqueur : rien ne dit qu'elle est entière
    expect(merged[0].content.startsWith('**[PART 1/2]**')).toBe(true);
    expect(merged[1].content.startsWith('**[PART 2/2]**')).toBe(true);
  });

  it('un groupe complet ne garde aucun marqueur', () => {
    const messages = mk([part(1, 3, 'un'), part(2, 3, 'deux'), part(3, 3, 'trois')]);
    const merged = mergePartGroups(messages);

    expect(merged).toHaveLength(1);
    expect(merged[0].content).not.toMatch(/\[PART/);
  });

  it('laisse le tableau vide intact', () => {
    expect(mergePartGroups([])).toEqual([]);
  });
});

describe('assignPartGroups (#5965)', () => {
  it('nomme chaque groupe par la position de sa première part', () => {
    const groups = assignPartGroups(mk(['a', part(1, 2, 'x'), part(2, 2, 'y')]));
    expect(groups[0]).toBeNull();
    expect(groups[1]).toBe(groups[2]);
    expect(groups[1]).not.toBeNull();
  });
});

describe('archiveBoundaryCandidates (#5965)', () => {
  const sizeOf = (messages: Msg[]) => messages.reduce((sum, m) => sum + m.content.length, 0);

  it('donne les deux frontières quand la frontière positionnelle coupe un groupe', () => {
    const messages = mk(['a', 'b', part(1, 2, 'x'), part(2, 2, 'y'), 'c']);
    // keep 2 -> la frontière positionnelle (5 - 2 = 3) tombe ENTRE les deux
    // parts du même message.
    const candidates = archiveBoundaryCandidates(messages, 2, sizeOf);

    expect(candidates.cut).toBe(3);
    expect(candidates.whole).toBe(2);
    expect(candidates.straddled?.partCount).toBe(2);
  });

  it('les frontières coïncident quand aucun groupe n’est coupé', () => {
    const messages = mk(['a', 'b', 'c', 'd']);
    const candidates = archiveBoundaryCandidates(messages, 2, sizeOf);

    expect(candidates.cut).toBe(2);
    expect(candidates.whole).toBe(2);
    expect(candidates.straddled).toBeNull();
  });
});
