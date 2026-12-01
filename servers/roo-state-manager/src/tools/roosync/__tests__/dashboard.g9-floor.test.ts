import { describe, expect, it } from 'vitest';
import { truncateWithOmissionMarker } from '../dashboard.js';

describe('#4434 G9 summary floor', () => {
  it('cuts ordinary sections before États transverses', () => {
    const text = ['### Thèmes principaux', '- ordinary one', '- ordinary two', '### États transverses', '- state one ' + 'x'.repeat(60), '- state two ' + 'y'.repeat(60), '- last'].join('\n');
    const result = truncateWithOmissionMarker(text, Buffer.byteLength(text) - 25, 'Summary');
    expect(result).toContain('- state one');
    expect(result).toContain('- state two');
    expect(Buffer.byteLength(result)).toBeLessThanOrEqual(Buffer.byteLength(text) - 25);
  });
});
