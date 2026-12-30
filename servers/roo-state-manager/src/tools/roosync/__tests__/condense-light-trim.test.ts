/**
 * #5930 (2) — a complete, guard-valid answer that overshoots the cap by a LIGHT
 * margin is brought under the cap by removing WHOLE bullets (section headings
 * intact, no LLM call) instead of paying a corrective/tighter pass.
 *
 * The threshold is measured (po-2026 RSM logs, 180 over-cap answers, 22–29/12):
 * p10 1.04, p20 1.10, p25 1.14, p50 1.32 — the issue's own case is 5.2 KB for
 * a 5 KB cap (1.04). LIGHT_OVERSHOOT_MAX_RATIO = 1.10 covers the low tail.
 *
 * These tests pin the deterministic helper contract: whole blocks only, never a
 * heading, never a section emptied, blockers protected, recency anchor kept,
 * drop order = largest section first (ties: later), dated oldest first then
 * undated from the tail, null when bullets cannot suffice.
 */
import { describe, it, expect } from 'vitest';
import {
  LIGHT_OVERSHOOT_MAX_RATIO,
  isLightCapOvershoot,
  trimBulletsToCap,
} from '../dashboard.js';

const bytes = (s: string): number => Buffer.byteLength(s, 'utf8');
const NOW = new Date('2026-12-29T12:00:00Z');
const MARKER_RE = /^… (\d+) lignes omises\n/;
const bullet = (label: string, len: number): string => `- ${label} ${'x'.repeat(Math.max(0, len - label.length - 3))}`;

describe('#5930 (2) isLightCapOvershoot — the measured light margin', () => {
  it('pins the ratio to the measured distribution (1.10: p20 of 180 real answers)', () => {
    expect(LIGHT_OVERSHOOT_MAX_RATIO).toBe(1.10);
  });

  it('accepts the issue’s case (5.2 KB for a 5 KB cap) and its light neighbours up to 1.10', () => {
    expect(isLightCapOvershoot(5325, 5120)).toBe(true);  // 5.2 KB / 5 KB (issue example)
    expect(isLightCapOvershoot(5121, 5120)).toBe(true);  // barely over
    expect(isLightCapOvershoot(5632, 5120)).toBe(true);  // exact 1.10 boundary
  });

  it('refuses a text within the cap and a heavy overshoot (the passes keep their turn)', () => {
    expect(isLightCapOvershoot(5120, 5120)).toBe(false); // not over
    expect(isLightCapOvershoot(5633, 5120)).toBe(false); // 1.10 + 1 byte
    expect(isLightCapOvershoot(7500, 5120)).toBe(false); // 1.46
    expect(isLightCapOvershoot(2049, 2048)).toBe(true);
    expect(isLightCapOvershoot(2252, 2048)).toBe(true);  // floor(2048 × 1.10)
    expect(isLightCapOvershoot(2253, 2048)).toBe(false);
  });
});

describe('#5930 (2) trimBulletsToCap — whole bullets out, headings intact', () => {
  it('returns an under-cap text unchanged', () => {
    const t = '## A\n- b\n- c';
    expect(trimBulletsToCap(t, 2048, NOW)).toBe(t);
  });

  it('drops undated blocks from the TAIL of the largest section and announces the count', () => {
    const text = [
      '## Titre',
      bullet('B1', 65),
      bullet('B2', 65),
      bullet('B3', 65),
      bullet('B4', 65),
      '',
      'derniere ligne',
    ].join('\n');
    const cap = bytes(text) - 28;
    const out = trimBulletsToCap(text, cap, NOW);
    expect(out).not.toBeNull();
    expect(bytes(out!)).toBeLessThanOrEqual(cap);
    const m = MARKER_RE.exec(out!);
    expect(m, 'the omission marker must open the output').not.toBeNull();
    expect(Number(m![1])).toBe(1); // one physical line removed
    const body = out!.slice(m![0].length);
    expect(body).toContain('B1');
    expect(body).toContain('B2');
    expect(body).toContain('B3');
    expect(body).not.toContain('B4'); // tail-first among the undated blocks
    expect(body).toContain('derniere ligne'); // recency anchor kept
    expect(body).toContain('## Titre'); // heading kept
    // the count is TRUE: body lines = original lines − removed
    expect(body.split('\n').length).toBe(text.split('\n').length - 1);
  });

  it('drops dated blocks before undated ones, oldest stamp first', () => {
    const text = [
      '## Décisions',
      bullet('[vérifié 28/12] RECENTE', 70),
      bullet('[vérifié 01/12] ANCIENNE', 70),
      bullet('[vérifié 20/12] MOYENNE', 70),
      bullet('SANS DATE', 70),
      'fin',
    ].join('\n');
    const cap = bytes(text) - 36; // one block's worth
    const out = trimBulletsToCap(text, cap, NOW);
    expect(out).not.toBeNull();
    expect(bytes(out!)).toBeLessThanOrEqual(cap);
    expect(out).not.toContain('ANCIENNE'); // the oldest dated block goes first
    expect(out).toContain('MOYENNE');
    expect(out).toContain('RECENTE');
    expect(out).toContain('SANS DATE');
  });

  it('removes a multi-line block WHOLE — continuation lines never stay orphaned', () => {
    const text = [
      '## A',
      '- P1 debut',
      '  suite de P1',
      '- P2 debut',
      '  suite de P2',
      '- P3 fin',
    ].join('\n');
    const cap = bytes(text) - 3; // P2 must leave (with its marker), nothing else needs to
    const out = trimBulletsToCap(text, cap, NOW);
    expect(out).not.toBeNull();
    expect(bytes(out!)).toBeLessThanOrEqual(cap);
    expect(out).not.toContain('P2 debut');
    expect(out).not.toContain('suite de P2'); // no orphan continuation
    expect(out).toContain('P1 debut');
    expect(out).toContain('suite de P1');
    expect(out).toContain('P3 fin');
    const m = MARKER_RE.exec(out!);
    expect(Number(m![1])).toBe(2); // two physical lines left
  });

  it('pays from the LARGEST section first, leaving the smaller one intact', () => {
    const text = [
      '## A',
      bullet('A1', 60),
      bullet('A2', 60),
      '## B',
      bullet('B1', 100),
      bullet('B2', 100),
      bullet('B3', 100),
      bullet('B4', 100),
      '',
      'fin',
    ].join('\n');
    const cap = bytes(text) - 34;
    const out = trimBulletsToCap(text, cap, NOW);
    expect(out).not.toBeNull();
    expect(bytes(out!)).toBeLessThanOrEqual(cap);
    expect(out).toContain('A1');
    expect(out).toContain('A2');
    expect(out).not.toContain('B4'); // the tail block of the largest section pays
    expect(out).toContain('B1');
  });

  it('tie between equal sections: the LATER section pays', () => {
    const text = [
      '## S1',
      bullet('X1', 45),
      bullet('X2', 45),
      bullet('X3', 45),
      '## S2',
      bullet('Y1', 45),
      bullet('Y2', 45),
      bullet('Y3', 45),
    ].join('\n');
    const cap = bytes(text) - 18;
    const out = trimBulletsToCap(text, cap, NOW);
    expect(out).not.toBeNull();
    expect(bytes(out!)).toBeLessThanOrEqual(cap);
    expect(out).toContain('X1');
    expect(out).toContain('X2');
    expect(out).toContain('X3'); // the earlier section is untouched
    expect(out).not.toContain('Y2'); // tail-first undated block of the later section
    expect(out).toContain('Y3'); // last non-blank line = recency anchor, kept
  });

  it('never empties a section: a single-block section keeps its block, the excess falls elsewhere', () => {
    const text = [
      '## A',
      bullet('SEULE', 200),
      '## B',
      bullet('B1', 60),
      bullet('B2', 60),
    ].join('\n');
    const cap = bytes(text) - 25; // B1 only, marker included
    const out = trimBulletsToCap(text, cap, NOW);
    expect(out).not.toBeNull();
    expect(bytes(out!)).toBeLessThanOrEqual(cap);
    expect(out).toContain('SEULE'); // section A is one block: never emptied
    expect(out).not.toContain('B1');
    expect(out).toContain('B2'); // recency anchor
  });

  it('returns null when fitting would require emptying a single-block section or the last line', () => {
    const single = `## A\n${bullet('SEULE', 200)}`;
    expect(trimBulletsToCap(single, bytes(single) - 50, NOW)).toBeNull();
    const twoSections = [
      '## A',
      bullet('SEULE', 200),
      '## B',
      bullet('B1', 60),
      bullet('B2', 60),
    ].join('\n');
    // Needs far more than the one droppable block can give.
    expect(trimBulletsToCap(twoSections, bytes(twoSections) - 250, NOW)).toBeNull();
  });

  it('protects the blockers section: the operational core is never a trim source', () => {
    const text = [
      '## Blocages structurels',
      bullet('[vérifié 01/12] GROS BLOCAGE', 220),
      bullet('[vérifié 02/12] AUTRE BLOCAGE', 220),
      '## Décisions',
      bullet('ALPHA', 70),
      bullet('BRAVO', 70),
      bullet('CHARLIE', 70),
    ].join('\n');
    const dropped = bullet('BRAVO', 70); // tail-first removable block of the Décisions section
    const cap = bytes(text) - bytes(dropped) - 1 + 22; // that one block + its marker, 2 B slack
    const out = trimBulletsToCap(text, cap, NOW);
    expect(out).not.toBeNull();
    expect(bytes(out!)).toBeLessThanOrEqual(cap);
    expect(out).toContain('GROS BLOCAGE'); // blockers intact, even though they are the largest section
    expect(out).toContain('AUTRE BLOCAGE');
    expect(out).not.toContain('BRAVO');
    expect(out).toContain('ALPHA');
    expect(out).toContain('CHARLIE'); // recency anchor
  });

  it('returns null for a text without removable bullets (prose stays on the historical path)', () => {
    expect(trimBulletsToCap('a'.repeat(2100), 2048, NOW)).toBeNull();
    expect(trimBulletsToCap(`${'ligne de prose\n'.repeat(200)}`, 2048, NOW)).toBeNull();
    expect(trimBulletsToCap('## A\n- seul\n' + 'prose '.repeat(400), 2048, NOW)).toBeNull();
  });

  it('reserves the marker’s own bytes: marker + body always fits the cap', () => {
    const text = [
      '## Titre',
      bullet('B1', 65),
      bullet('B2', 65),
      bullet('B3', 65),
      bullet('B4', 65),
      'derniere ligne',
    ].join('\n');
    for (let over = 1; over <= 66; over++) {
      const cap = bytes(text) - over;
      const out = trimBulletsToCap(text, cap, NOW);
      expect(out).not.toBeNull();
      expect(bytes(out!)).toBeLessThanOrEqual(cap);
      expect(MARKER_RE.exec(out!)).not.toBeNull();
      expect(out).toContain('## Titre');
      expect(out).toContain('derniere ligne');
    }
  });
});
