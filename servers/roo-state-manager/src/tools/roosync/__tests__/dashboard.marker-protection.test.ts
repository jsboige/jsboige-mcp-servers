/**
 * #5930 (3, ai-01 30/12) — « Puces à ne jamais retirer ».
 *
 * La coupe protégeait la section « Blocages ». Une puce qui porte `[ASK-USER]`,
 * `[DEGRADED]` ou `[BLOCKED]` DANS UNE AUTRE SECTION partait encore, par le
 * retrait de puces (#5930 (2), trimBulletsToCap) comme par la coupe mécanique
 * (truncateBySections / truncateToMaxSize). Ces tests épinglent la protection :
 *
 *   - trimBulletsToCap : le bloc marqué n'est jamais candidat ; un autre bloc
 *     de la même section paie ; nul si seul le bloc marqué pouvait payer.
 *   - truncateBySections : une ligne marquée (et le bloc de puce qu'elle
 *     porte, suite comprise) n'est jamais retirée ; la section suivante ou les
 *     lignes voisines paient ; la part des blocages saute aussi la ligne
 *     marquée ; nul quand seul le squelette protégé reste au-dessus du plafond.
 *   - une ligne simple marquée (hors puce) est protégée seule.
 */
import { describe, it, expect, vi } from 'vitest';
import {
  trimBulletsToCap,
  truncateBySections,
  truncateToMaxSize,
  markerProtectedLines,
  isMarkerProtectedLine,
  PROTECTED_MARKER_RE,
} from '../dashboard.js';

vi.mock('@/services/openai', () => ({
  getChatOpenAIClient: () => null,
  resetChatOpenAIClient: vi.fn(),
  getLLMModelId: () => 'test-model',
  getFallbackChatOpenAIClient: () => null,
  getFallbackLLMModelId: () => 'test-fallback-model',
}));

const bytes = (s: string): number => Buffer.byteLength(s, 'utf8');
const NOW = new Date('2026-12-30T12:00:00Z');
const MARKER_RE = /^… (\d+) lignes omises\n/;
const bullet = (label: string, len: number): string => `- ${label} ${'x'.repeat(Math.max(0, len - label.length - 3))}`;
const ONE_LINE_MARKER = '… 1 lignes omises\n';

describe('#5930 (3) marker predicate', () => {
  it('matches the three fleet markers in capitals, and nothing else', () => {
    expect(isMarkerProtectedLine('- [ASK-USER] myia-po-2026:roo-extensions — Q-1')).toBe(true);
    expect(isMarkerProtectedLine('- [DEGRADED] codebase_search indisponible')).toBe(true);
    expect(isMarkerProtectedLine('- [BLOCKED] attend le GO')).toBe(true);
    expect(isMarkerProtectedLine('- [DONE] cycle clos')).toBe(false);
    expect(isMarkerProtectedLine('- [ask-user] minuscules')).toBe(false);
    expect(isMarkerProtectedLine('[ASK-USER sans crochet fermant')).toBe(false);
    expect(PROTECTED_MARKER_RE.test('[ASK-USER]')).toBe(true);
  });

  it('protects a marked bullet block whole, and a marked plain line alone', () => {
    const lines = [
      '## A',
      '- neutre',
      '- [BLOCKED] bloquee',
      '  suite du blocage',
      '',
      '[DEGRADED] ligne simple du registre',
      'texte ordinaire',
    ];
    // block {2,3} (marker on its first line) + plain marked line 5; nothing else
    expect([...markerProtectedLines(lines)].sort((a, b) => a - b)).toEqual([2, 3, 5]);
  });
});

describe('#5930 (3) trimBulletsToCap — a marked bullet never pays', () => {
  it('keeps the marked bullet and drops another block of the same section', () => {
    const marked = bullet('[ASK-USER] question ouverte au registre', 70);
    const dropped = bullet('ALPHA', 70);
    const text = [
      '## Décisions',
      dropped,
      marked,
      bullet('CHARLIE', 70),
    ].join('\n');
    const cap = bytes(text) - bytes(dropped) - 1 + bytes(ONE_LINE_MARKER) + 2;
    const out = trimBulletsToCap(text, cap, NOW);
    expect(out).not.toBeNull();
    expect(bytes(out!)).toBeLessThanOrEqual(cap);
    expect(out).toContain('[ASK-USER] question ouverte');
    expect(out).not.toContain('ALPHA'); // the unmarked block paid instead
    expect(out).toContain('CHARLIE'); // recency anchor
    const m = MARKER_RE.exec(out!);
    expect(Number(m![1])).toBe(1);
  });

  it('keeps a multi-line marked block WHOLE — its continuation never stays orphaned', () => {
    const text = [
      '## Décisions',
      bullet('ALPHA', 70),
      '- Q-1 porteuse',
      '  [DEGRADED] mcp muet depuis 10:00Z',
      '- CHARLIE fin',
    ].join('\n');
    const cap = bytes(text) - bytes(bullet('ALPHA', 70)) - 1 + bytes(ONE_LINE_MARKER) + 2;
    const out = trimBulletsToCap(text, cap, NOW);
    expect(out).not.toBeNull();
    expect(bytes(out!)).toBeLessThanOrEqual(cap);
    expect(out).toContain('- Q-1 porteuse');
    expect(out).toContain('[DEGRADED] mcp muet depuis 10:00Z'); // the continuation stays with its bullet
    expect(out).not.toContain('ALPHA');
  });

  it('returns null when only the marked bullet could pay — the floor keeps its turn', () => {
    const text = [
      '## Décisions',
      bullet('[BLOCKED] attend le GO', 120),
      bullet('CHARLIE fin', 70),
    ].join('\n');
    expect(trimBulletsToCap(text, bytes(text) - 60, NOW)).toBeNull();
  });

  it('still trims when a marked bullet sits in another section that is not the largest', () => {
    const text = [
      '## A',
      bullet('[ASK-USER] Q-1', 60),
      '## B',
      bullet('B1', 70),
      bullet('B2', 70),
      bullet('B3', 70),
      '',
      'fin',
    ].join('\n');
    const cap = bytes(text) - bytes(bullet('B3', 70)) - 1 + bytes(ONE_LINE_MARKER) + 2;
    const out = trimBulletsToCap(text, cap, NOW);
    expect(out).not.toBeNull();
    expect(bytes(out!)).toBeLessThanOrEqual(cap);
    expect(out).toContain('[ASK-USER] Q-1');
    expect(out).not.toContain('B3');
  });
});

describe('#5930 (3) truncateBySections — the mechanical cut spares marked bullets', () => {
  it('never removes the marked bullet, even topmost in the largest section', () => {
    const text = [
      '## État des systèmes',
      '- [DEGRADED] myia-po-2023 : MCP muet depuis 10:00Z',
      bullet('ligne neutre 1', 100),
      bullet('ligne neutre 2', 100),
      bullet('ligne neutre 3', 100),
      '## Décisions',
      bullet('décision A', 95),
      bullet('décision B', 95),
      'derniere ligne',
    ].join('\n');
    const cap = bytes(text) - 250;
    const out = truncateBySections(text, cap, 'Summary');
    expect(out).not.toBeNull();
    expect(bytes(out!)).toBeLessThanOrEqual(cap);
    expect(out).toContain('[DEGRADED] myia-po-2023 : MCP muet depuis 10:00Z');
    expect(out).toContain('## État des systèmes');
    expect(out).toContain('## Décisions');
    expect(out).toContain('derniere ligne');
    expect(out).not.toContain('ligne neutre 1'); // the topmost UNPROTECTED line pays instead
  });

  it('keeps the whole marked bullet block — its continuation too', () => {
    const text = [
      '## État',
      '- [ASK-USER] question ouverte au registre',
      '  detail de la question porte par la puce',
      bullet('neutre 1', 100),
      bullet('neutre 2', 100),
      '## Décisions',
      bullet('décision A', 95),
      'derniere ligne',
    ].join('\n');
    const cap = bytes(text) - 130;
    const out = truncateBySections(text, cap, 'Summary');
    expect(out).not.toBeNull();
    expect(bytes(out!)).toBeLessThanOrEqual(cap);
    expect(out).toContain('[ASK-USER] question ouverte au registre');
    expect(out).toContain('detail de la question porte par la puce');
    expect(out).not.toContain('neutre 1');
  });

  it('spares a marked line in the blockers share too (undated line that would rank first)', () => {
    const text = [
      '## Blocages structurels',
      '- [DEGRADED] ligne marquee non datee de la section blocages',
      '- [vérifié 20/12] blocage date recent ' + 'x'.repeat(120),
      '- [vérifié 19/12] blocage date ancien ' + 'x'.repeat(120),
      '## Décisions',
      bullet('décision A', 80),
      bullet('décision B', 80),
      'derniere ligne',
    ].join('\n');
    const cap = bytes(text) - 200;
    const out = truncateBySections(text, cap, 'Status');
    expect(out).not.toBeNull();
    expect(bytes(out!)).toBeLessThanOrEqual(cap);
    expect(out).toContain('[DEGRADED] ligne marquee non datee de la section blocages');
  });

  it('protects a marked plain line outside any bullet block', () => {
    const text = [
      '## État',
      '[BLOCKED] ligne simple du registre',
      bullet('neutre 1', 100),
      bullet('neutre 2', 100),
      '## Décisions',
      bullet('décision A', 95),
      'derniere ligne',
    ].join('\n');
    const cap = bytes(text) - 120;
    const out = truncateBySections(text, cap, 'Summary');
    expect(out).not.toBeNull();
    expect(bytes(out!)).toBeLessThanOrEqual(cap);
    expect(out).toContain('[BLOCKED] ligne simple du registre');
    expect(out).not.toContain('neutre 1');
  });

  it('returns null when only the protected skeleton is left over the cap', () => {
    const text = [
      '## A',
      bullet('[BLOCKED] bloc 1', 160),
      '## B',
      bullet('[DEGRADED] bloc 2', 160),
      'derniere ligne',
    ].join('\n');
    expect(truncateBySections(text, bytes(text) - 100, 'Summary')).toBeNull();
  });

  it('truncateToMaxSize keeps the marked bullet on the composed floor path', () => {
    const text = [
      '## État des systèmes',
      '- [BLOCKED] attend le GO de la lane voisine',
      bullet('ligne neutre 1', 100),
      bullet('ligne neutre 2', 100),
      '## Décisions',
      bullet('décision A', 95),
      bullet('décision B', 95),
      'derniere ligne',
    ].join('\n');
    const cap = bytes(text) - 200;
    const out = truncateToMaxSize(text, cap, 'Summary');
    expect(bytes(out)).toBeLessThanOrEqual(cap);
    expect(out).toContain('[BLOCKED] attend le GO de la lane voisine');
  });
});
