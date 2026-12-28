/**
 * roo-extensions #5884 — follow-up ms#2515 (ai-01 review, 28/12 20:58Z):
 * MASK FIRST, CUT AFTER.
 *
 * `makePgReadFailure` used to bound the error text at 200 characters BEFORE
 * the publication mask. A credential straddling that cut was sliced: the
 * fragment matched no pattern any more and its beginning stayed readable.
 * Measured on the old order: a DSN whose `@host` falls past the cut
 * (`postgres://user:SUPERSECRET588…`), a `PASSWORD=` value left with fewer
 * than 8 characters, an `sk-` key under 20. The mask now sees the whole text;
 * the cut only shortens an already-masked string.
 */

import { describe, it, expect } from 'vitest';
import { pgReadFailureReason, makePgReadFailure } from '../pg-read-failure.js';

describe('#5884 follow-up — mask first, cut after (pgReadFailureReason)', () => {
  it('a DSN credential straddling the 200-character cut is masked, not sliced', () => {
    const error = 'x'.repeat(170) + 'postgres://user:SUPERSECRET5884@db.example:5432/app';
    // the cut lands INSIDE the password, before the `@host` that completes the pattern
    expect(error.slice(0, 200)).toContain('SUPERSECRET588');
    expect(error.slice(0, 200)).not.toContain('@db.example');

    const reason = pgReadFailureReason(error);
    expect(reason).not.toContain('SUPERSECRET5884');
    expect(reason).toContain('postgres://<redacted>@');
  });

  it('a Bearer token straddling the cut is masked (the example of the review)', () => {
    const error = 'x'.repeat(170) + ' Bearer tok-5884-STRADDLE-ABCDEFGHIJKLMNOP';
    expect(error.slice(0, 200)).toContain('tok-5884');

    const reason = pgReadFailureReason(error);
    expect(reason).not.toContain('tok-5884');
    expect(reason).toContain('Bearer <redacted>');
  });

  it('a PASSWORD= value straddling the cut is masked, even when the cut leaves fewer than 8 characters', () => {
    const error = 'x'.repeat(186) + ' PASSWORD=abcdef123456';
    expect(error.slice(0, 200)).toContain('PASSWORD=abcd');

    const reason = pgReadFailureReason(error);
    expect(reason).not.toContain('abcdef123456');
    expect(reason).not.toContain('PASSWORD=abcd');
    expect(reason).toContain('PASSWORD=<red');
  });

  it('an sk- key straddling the cut is masked, even when the cut leaves fewer than 20 characters', () => {
    const error = 'x'.repeat(180) + ' sk-ABCDEFGHIJKLMNOPQRST';
    expect(error.slice(0, 200)).toContain('sk-ABCDEFGHIJKLMNOP');

    const reason = pgReadFailureReason(error);
    expect(reason).not.toContain('ABCDEFGHIJKLMNOP');
    expect(reason).toContain('<redacted-sk>');
  });

  it('the bound still applies AFTER the mask: long text is cut at 200 + ellipsis', () => {
    const error = 'y'.repeat(500);
    const reason = pgReadFailureReason(error);
    expect(reason).toHaveLength(201);
    expect(reason.endsWith('…')).toBe(true);
  });

  it('makePgReadFailure carries the masked text in `reason` (notice and fallback share it)', () => {
    const failure = makePgReadFailure(new Error('x'.repeat(170) + 'postgres://user:SUPERSECRET5884@db.example:5432/app'));
    expect(failure.reason).not.toContain('SUPERSECRET5884');
    expect(failure.reason).toContain('postgres://<redacted>@');
    expect(failure.seq).toBeGreaterThan(0);
  });
});
