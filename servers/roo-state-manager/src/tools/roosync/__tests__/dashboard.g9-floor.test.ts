/**
 * #4434 G9 (d) — the status cap re-applied AFTER the pass's last addition
 * (decision ai-01 c.7280397209 ; defect #4942).
 *
 * Pure contract of `reapplyStatusCapAfterAdditions`:
 *   - a no-op within the cap;
 *   - over the cap, the bytes of the post-cap additions (#1502/#3803 markers,
 *     census line) are reserved and the BODY alone is cut;
 *   - the omission count stays true: a head marker already there is merged with
 *     the lines this pass cuts;
 *   - an addition is never cut: when head + additions fill the cap, the status
 *     is returned unchanged (`applied: false`).
 *
 * The end-to-end witnesses (published status and digest) live in
 * dashboard.g9-witness.test.ts.
 *
 * @module tools/roosync/__tests__/dashboard.g9-floor
 */

import { describe, expect, it } from 'vitest';
import { reapplyStatusCapAfterAdditions, CONDENSE_CUT_MARKER } from '../dashboard.js';

const bytes = (s: string): number => Buffer.byteLength(s, 'utf8');
const CENSUS = 'Fallback-truncated (48h): 2 archives on this key in the last 48h — machine-counted from the archive listing (#3962)';
const C1502 = '<!-- #1502 CONTRADICTION: vllm has conflicting states: UP vs DOWN — lines: «- vllm est UP et DOWN» -->';
const C3803 = '<!-- #3803 RECONCILED: qdrant kept «- qdrant UP (02/11)» (02/11) — dropped 1 older contradictory line(s): «- qdrant DOWN (01/11)» (01/11) -->';

describe('#4434 G9 (d) — status cap re-applied after the pass additions', () => {
  const body = (n: number): string[] => [
    '## Statut',
    '',
    '### Faits récents',
    ...Array.from({ length: n }, (_, i) => `- item ${i} ${'é'.repeat(30)}`),
    '',
    '### Divers',
    '- divers un',
    '- divers deux',
  ];

  it('is a no-op within the cap', () => {
    const status = [...body(20), '', CENSUS].join('\n');
    const result = reapplyStatusCapAfterAdditions(status, bytes(status));
    expect(result).toMatchObject({ text: status, applied: false, removedLines: 0, afterBytes: bytes(status) });
  });

  it('over the cap: cuts the body only, keeps the census line, counts exactly what it cut', () => {
    const status = [...body(40), '', CENSUS].join('\n');
    const result = reapplyStatusCapAfterAdditions(status, 900);
    expect(result.applied).toBe(true);
    expect(bytes(result.text)).toBeLessThanOrEqual(900);
    expect(result.text.endsWith(`\n\n${CENSUS}`)).toBe(true);
    // marker + body + blank + census: the count is the number of lines lost.
    expect(result.text.match(/^… (\d+) lignes omises\n/)![1]).toBe(String(result.removedLines));
    expect(result.removedLines).toBe(status.split('\n').length - result.text.split('\n').length + 1);
    expect(result.tailBytes).toBe(bytes(`\n\n${CENSUS}`));
  });

  it('merges a pre-existing head marker, under a #4872 cut marker, with the lines it cuts', () => {
    const tail = `\n\n${C1502}\n\n${C3803}\n\n${CENSUS}`;
    const status = `${CONDENSE_CUT_MARKER}\n… 9 lignes omises\n${body(40).join('\n')}${tail}`;
    const result = reapplyStatusCapAfterAdditions(status, 1200);
    expect(result.applied).toBe(true);
    expect(result.priorOmitted).toBe(9);
    expect(result.removedLines).toBeGreaterThan(0);
    expect(bytes(result.text)).toBeLessThanOrEqual(1200);
    expect(result.text.startsWith(`${CONDENSE_CUT_MARKER}\n… ${9 + result.removedLines} lignes omises\n`)).toBe(true);
    // Every addition survives, byte for byte, in its order.
    expect(result.text.endsWith(tail)).toBe(true);
    expect(result.tailBytes).toBe(bytes(tail));
    // One head marker line in, one out: lines in − lines out = lines cut.
    expect(status.split('\n').length - result.text.split('\n').length).toBe(result.removedLines);
  });

  it('never cuts an addition: when they fill the cap, the status is returned unchanged', () => {
    const status = `## Statut\n- body\n\n${C1502.replace('UP vs DOWN', `UP vs ${'x'.repeat(200)}`)}`;
    const result = reapplyStatusCapAfterAdditions(status, 100);
    expect(result).toMatchObject({ text: status, applied: false, removedLines: 0 });
    expect(result.tailBytes).toBeGreaterThan(0);
  });

  it('returns an additions-only status unchanged', () => {
    const status = `… 3 lignes omises\n\n${CENSUS}`;
    expect(reapplyStatusCapAfterAdditions(status, 20)).toMatchObject({ text: status, applied: false, priorOmitted: 3 });
  });

  it('sweep: never over the cap, the count always true, whatever the boundary', () => {
    const lines = Array.from({ length: 60 }, (_, i) => `- item ${i} ${'x'.repeat((i * 7) % 40)}`);
    const shapes: Array<{ prior: number; cut: boolean; tail: string }> = [
      { prior: 0, cut: false, tail: '' },
      { prior: 0, cut: false, tail: `\n\n${CENSUS}` },
      { prior: 4, cut: false, tail: `\n\n${C1502}\n\n${C3803}\n\n${CENSUS}` },
      { prior: 12, cut: true, tail: `\n\n${C1502}` },
    ];
    let applied = 0;
    for (const shape of shapes) {
      const head = `${shape.cut ? `${CONDENSE_CUT_MARKER}\n` : ''}${shape.prior > 0 ? `… ${shape.prior} lignes omises\n` : ''}`;
      const status = `${head}## Statut\n${lines.join('\n')}${shape.tail}`;
      const total = bytes(status);
      for (let cap = 60; cap < total; cap += 13) {
        const result = reapplyStatusCapAfterAdditions(status, cap);
        // Additions that fill the cap on their own: unchanged, honestly reported.
        if (!result.applied) {
          expect(result.text).toBe(status);
          continue;
        }
        applied++;
        expect(bytes(result.text)).toBeLessThanOrEqual(cap);
        // The additions are never cut.
        expect(result.text.endsWith(shape.tail)).toBe(true);
        const marker = result.text.match(/^… (\d+) lignes omises\n/m);
        if (marker) {
          const lost = status.split('\n').length - result.text.split('\n').length;
          expect(Number(marker[1])).toBe(shape.prior + Math.max(0, lost) + (shape.prior > 0 ? 0 : 1));
        }
      }
    }
    expect(applied).toBeGreaterThan(300);
  });
});
