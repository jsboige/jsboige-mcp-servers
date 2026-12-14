/**
 * Typed death probes (#5295, tranche 1) — acceptance shape from the issue:
 * one probe per type, each living AND dead, plus an unreadable probe that
 * yields INDÉTERMINÉE (never presented as alive).
 */

import { describe, test, expect } from 'vitest';
import {
  parseDeathProbe,
  evaluateDeathProbe,
  peekDeathProbe,
  probeNotExposed,
  type ProbeEvaluation,
  type ProbeParseResult,
  type ProbeSource,
} from '../user-question-death-probe.js';

async function verdict(text: string, source?: ProbeSource) {
  const parsed = parseDeathProbe(text);
  return evaluateDeathProbe(parsed, source);
}

const noSource: ProbeSource = {};

describe('parseDeathProbe — grammar', () => {
  test('a question without a probe line is absent', () => {
    expect(parseDeathProbe('Veux-tu la route (a) ou (b) ?')).toEqual({ status: 'absent' });
    expect(parseDeathProbe('l1\nl2\nl3')).toEqual({ status: 'absent' });
  });

  test('a probe prefix inside a line is NOT a probe (no \\b semantics needed)', () => {
    expect(parseDeathProbe('regarde pr:jsboige/roo-extensions#5334 merged stp')).toEqual({ status: 'absent' });
    expect(parseDeathProbe('le label:jsboige/roo-extensions#123 claude-only pose question')).toEqual({
      status: 'absent',
    });
  });

  test('a probe nested under its question reads the same, however deep (seam with the collector, 13/12)', () => {
    // The collector strips the indentation only: a probe two bullets down
    // comes back `- - pr:…`. Read as absent, it was a silent miss.
    const expected = 'pr:jsboige/roo-extensions#5334 merged';
    for (const written of [
      `- ${expected}`,
      `- - ${expected}`,
      `- - - ${expected}`,
      `> ${expected}`,
      `> - ${expected}`,
      `* * ${expected}`,
    ]) {
      const parsed = parseDeathProbe(`Faut-il fusionner ?\n${written}`);
      expect(parsed.status, written).toBe('parsed');
      if (parsed.status === 'parsed') expect(parsed.probe.raw, written).toBe(expected);
    }
    // Markers do not move a prefix that sits inside the line.
    expect(parseDeathProbe('- - regarde pr:jsboige/roo-extensions#5334 merged stp').status).toBe('absent');
  });

  test('pr: parses repo, number and death', () => {
    const parsed = parseDeathProbe('Question ?\npr:jsboige/roo-extensions#5334 merged');
    expect(parsed).toEqual({
      status: 'parsed',
      probe: { kind: 'pr', repo: 'jsboige/roo-extensions', number: 5334, death: 'merged', raw: 'pr:jsboige/roo-extensions#5334 merged' },
    });
  });

  test('issue: parses and only accepts closed', () => {
    const parsed = parseDeathProbe('issue:jsboige/roo-extensions#5295 closed');
    expect(parsed.status).toBe('parsed');
    if (parsed.status === 'parsed') {
      expect(parsed.probe).toMatchObject({ kind: 'issue', repo: 'jsboige/roo-extensions', number: 5295 });
    }
    expect(parseDeathProbe('issue:jsboige/roo-extensions#5295 merged').status).toBe('malformed');
  });

  test('file: supports spaces and colons in the path (repo = before FIRST colon)', () => {
    const parsed = parseDeathProbe('file:jsboige/roo-extensions:docs/harness/ref a b:c.md absent');
    expect(parsed.status).toBe('parsed');
    if (parsed.status === 'parsed' && parsed.probe.kind === 'file') {
      expect(parsed.probe.repo).toBe('jsboige/roo-extensions');
      expect(parsed.probe.path).toBe('docs/harness/ref a b:c.md');
      expect(parsed.probe.death).toBe('absent');
    }
  });

  test('msg: parses the message id', () => {
    const parsed = parseDeathProbe('msg:po2024-4131-p4-result-20261212T1310Z replied');
    expect(parsed).toEqual({
      status: 'parsed',
      probe: { kind: 'msg', messageId: 'po2024-4131-p4-result-20261212T1310Z', raw: 'msg:po2024-4131-p4-result-20261212T1310Z replied' },
    });
  });

  test('label: keeps free text (labels may contain spaces)', () => {
    const parsed = parseDeathProbe('label:jsboige/roo-extensions#5104 needs user approval');
    expect(parsed.status).toBe('parsed');
    if (parsed.status === 'parsed' && parsed.probe.kind === 'label') {
      expect(parsed.probe.label).toBe('needs user approval');
      expect(parsed.probe.number).toBe(5104);
    }
  });

  test('a leading markdown bullet or quote is tolerated', () => {
    expect(parseDeathProbe('- pr:jsboige/roo-extensions#1 closed').status).toBe('parsed');
    expect(parseDeathProbe('> pr:jsboige/roo-extensions#1 closed').status).toBe('parsed');
    expect(parseDeathProbe('* msg:abc-123 replied').status).toBe('parsed');
  });

  test('the first probe line of the question decides', () => {
    const parsed = parseDeathProbe('intro\nmsg:abc replied\npr:jsboige/roo-extensions#1 merged');
    expect(parsed.status).toBe('parsed');
    if (parsed.status === 'parsed') expect(parsed.probe.kind).toBe('msg');
  });

  test('unparsable probe lines are malformed, with the expected shape', () => {
    const parsed = parseDeathProbe('pr:jsboige/roo-extensions#abc merged');
    expect(parsed.status).toBe('malformed');
    if (parsed.status === 'malformed') {
      expect(parsed.fragment).toBe('jsboige/roo-extensions#abc merged');
      expect(parsed.reason).toContain('pr:');
    }
    expect(parseDeathProbe('file:jsboige/roo-extensions:docs/a.md').status).toBe('malformed');
    expect(parseDeathProbe('pr:jsboige/roo-extensions#12 merged extra').status).toBe('malformed');
    expect(parseDeathProbe('file:repo: exists').status).toBe('malformed');
    expect(parseDeathProbe('msg:un id replied').status).toBe('malformed');
  });
});

describe('evaluateDeathProbe — one probe per type, alive and dead', () => {
  test('pr: merged — VIVANTE on open, CADUQUE on merged', async () => {
    const source: ProbeSource = {
      pullRequest: async () => ({ state: 'open' }),
    };
    expect((await verdict('pr:jsboige/roo-extensions#5334 merged', source)).state).toBe('VIVANTE');
    const merged: ProbeSource = { pullRequest: async () => ({ state: 'merged' }) };
    expect((await verdict('pr:jsboige/roo-extensions#5334 merged', merged)).state).toBe('CADUQUE');
  });

  test('pr: closed — CADUQUE on closed AND on merged (a merged PR is closed)', async () => {
    const closed: ProbeSource = { pullRequest: async () => ({ state: 'closed' }) };
    expect((await verdict('pr:jsboige/roo-extensions#5334 closed', closed)).state).toBe('CADUQUE');
    const merged: ProbeSource = { pullRequest: async () => ({ state: 'merged' }) };
    expect((await verdict('pr:jsboige/roo-extensions#5334 closed', merged)).state).toBe('CADUQUE');
    const open: ProbeSource = { pullRequest: async () => ({ state: 'open' }) };
    expect((await verdict('pr:jsboige/roo-extensions#5334 closed', open)).state).toBe('VIVANTE');
  });

  test('issue: closed — VIVANTE on open, CADUQUE on closed', async () => {
    const open: ProbeSource = { issue: async () => ({ closed: false, labels: [] }) };
    expect((await verdict('issue:jsboige/roo-extensions#5295 closed', open)).state).toBe('VIVANTE');
    const closed: ProbeSource = { issue: async () => ({ closed: true, labels: [] }) };
    expect((await verdict('issue:jsboige/roo-extensions#5295 closed', closed)).state).toBe('CADUQUE');
  });

  test('file: exists — VIVANTE when missing, CADUQUE when present', async () => {
    const missing: ProbeSource = { file: async () => ({ exists: false }) };
    expect((await verdict('file:jsboige/roo-extensions:docs/a.md exists', missing)).state).toBe('VIVANTE');
    const present: ProbeSource = { file: async () => ({ exists: true }) };
    expect((await verdict('file:jsboige/roo-extensions:docs/a.md exists', present)).state).toBe('CADUQUE');
  });

  test('file: absent — CADUQUE when missing, VIVANTE when present', async () => {
    const missing: ProbeSource = { file: async () => ({ exists: false }) };
    expect((await verdict('file:jsboige/roo-extensions:docs/a.md absent', missing)).state).toBe('CADUQUE');
    const present: ProbeSource = { file: async () => ({ exists: true }) };
    expect((await verdict('file:jsboige/roo-extensions:docs/a.md absent', present)).state).toBe('VIVANTE');
  });

  test('msg: replied — VIVANTE without reply, CADUQUE with one', async () => {
    const noReply: ProbeSource = { entry: async () => ({ replied: false }) };
    expect((await verdict('msg:po2024-4131-p4-result replied', noReply)).state).toBe('VIVANTE');
    const replied: ProbeSource = { entry: async () => ({ replied: true }) };
    expect((await verdict('msg:po2024-4131-p4-result replied', replied)).state).toBe('CADUQUE');
  });

  test('label: VIVANTE without the label, CADUQUE with it (case-insensitive)', async () => {
    const without: ProbeSource = { issue: async () => ({ closed: false, labels: ['bug'] }) };
    expect((await verdict('label:jsboige/roo-extensions#5104 claude-only', without)).state).toBe('VIVANTE');
    const withIt: ProbeSource = { issue: async () => ({ closed: false, labels: ['bug', 'Claude-Only'] }) };
    expect((await verdict('label:jsboige/roo-extensions#5104 claude-only', withIt)).state).toBe('CADUQUE');
  });
});

describe('evaluateDeathProbe — INDÉTERMINÉE, never presented as alive', () => {
  test('unreadable (malformed) probe → INDÉTERMINÉE', async () => {
    const evaluation = await verdict('pr:jsboige/roo-extensions#abc merged', noSource);
    expect(evaluation.state).toBe('INDÉTERMINÉE');
    expect(evaluation.reason).toContain('sonde illisible');
  });

  test('absent probe → INDÉTERMINÉE', async () => {
    const evaluation = await verdict('aucune sonde ici', noSource);
    expect(evaluation.state).toBe('INDÉTERMINÉE');
    expect(evaluation.reason).toContain('sonde absente');
  });

  test('missing reader (RSM has no internal GitHub access today) → INDÉTERMINÉE', async () => {
    const evaluation = await verdict('pr:jsboige/roo-extensions#5334 merged', noSource);
    expect(evaluation.state).toBe('INDÉTERMINÉE');
    expect(evaluation.reason).toContain('source absente');

    const labelOnly: ProbeSource = { issue: async () => ({ closed: false, labels: [] }) };
    const fileProbe = await verdict('file:jsboige/roo-extensions:docs/a.md exists', labelOnly);
    expect(fileProbe.state).toBe('INDÉTERMINÉE');
  });

  test('undefined read (unreadable object) → INDÉTERMINÉE', async () => {
    const silent: ProbeSource = { issue: async () => undefined };
    const evaluation = await verdict('issue:jsboige/roo-extensions#5295 closed', silent);
    expect(evaluation.state).toBe('INDÉTERMINÉE');
    expect(evaluation.reason).toContain('source muette');
  });

  test('throwing reader → INDÉTERMINÉE, never a crash', async () => {
    const throwing: ProbeSource = {
      pullRequest: async () => {
        throw new Error('gh 502');
      },
    };
    const evaluation = await verdict('pr:jsboige/roo-extensions#5334 merged', throwing);
    expect(evaluation.state).toBe('INDÉTERMINÉE');
    expect(evaluation.reason).toContain('gh 502');
  });
});

describe('parseDeathProbe + evaluateDeathProbe — contract details', () => {
  test('parse is pure: same input, same result', () => {
    const text = 'question\npr:jsboige/roo-extensions#5334 merged';
    expect(parseDeathProbe(text)).toEqual(parseDeathProbe(text));
  });

  test('evaluate accepts a pre-parsed result (two-step use for tranche 2)', async () => {
    const parsed: ProbeParseResult = parseDeathProbe('issue:jsboige/roo-extensions#5295 closed');
    const evaluation = await evaluateDeathProbe(parsed, { issue: async () => ({ closed: true, labels: [] }) });
    expect(evaluation.state).toBe('CADUQUE');
  });

  test('multi-line question with bullet probe evaluates end to end', async () => {
    const question = [
      'Faut-il publier le corpus des questions sur un chemin servi ?',
      '- (a) chemin servi par le dépôt',
      '- msg:po2024-ask-5295-20261212 replied',
    ].join('\n');
    const source: ProbeSource = { entry: async () => ({ replied: true }) };
    const evaluation = await verdict(question, source);
    expect(evaluation.state).toBe('CADUQUE');
  });
});

describe('evaluateDeathProbe — every read is validated before a verdict rests on it', () => {
  // A reader that returns an object of the wrong shape (typed `never` on
  // purpose: the type system must not be what protects the verdict).
  const empty: ProbeSource = {
    pullRequest: async () => ({} as never),
    issue: async () => ({} as never),
    file: async () => ({} as never),
    entry: async () => ({} as never),
  };

  test('an empty read is INDÉTERMINÉE on the five forms — never VIVANTE', async () => {
    const lines = [
      'pr:jsboige/roo-extensions#5334 merged',
      'issue:jsboige/roo-extensions#5295 closed',
      'file:jsboige/roo-extensions:docs/a.md exists',
      'msg:abc-123 replied',
      'label:jsboige/roo-extensions#5104 claude-only',
    ];
    for (const line of lines) {
      const evaluation = await verdict(line, empty);
      expect(evaluation.state, line).toBe('INDÉTERMINÉE');
      expect(evaluation.cause, line).toBe('read-malformed');
      expect(evaluation.reason, line).toContain('lecture mal formée');
    }
  });

  test('a PR read with an unknown state or a non-boolean merged flag is malformed', async () => {
    const draft: ProbeSource = { pullRequest: async () => ({ state: 'draft' } as never) };
    expect((await verdict('pr:jsboige/roo-extensions#5334 closed', draft)).cause).toBe('read-malformed');
    const textual: ProbeSource = { pullRequest: async () => ({ state: 'closed', merged: 'yes' } as never) };
    expect((await verdict('pr:jsboige/roo-extensions#5334 merged', textual)).cause).toBe('read-malformed');
  });

  test('a native GitHub read (a merged PR reported closed) never reads as VIVANTE on a merged probe', async () => {
    const native: ProbeSource = { pullRequest: async () => ({ state: 'closed' }) };
    const ambiguous = await verdict('pr:jsboige/roo-extensions#5334 merged', native);
    expect(ambiguous.state).toBe('INDÉTERMINÉE');
    expect(ambiguous.cause).toBe('read-ambiguous');
    // … but it decides a `closed` probe: merged or not, the PR is closed.
    expect((await verdict('pr:jsboige/roo-extensions#5334 closed', native)).state).toBe('CADUQUE');
  });

  test('the merged flag decides a closed read both ways', async () => {
    const merged: ProbeSource = { pullRequest: async () => ({ state: 'closed', merged: true }) };
    expect((await verdict('pr:jsboige/roo-extensions#5334 merged', merged)).state).toBe('CADUQUE');
    const unmerged: ProbeSource = { pullRequest: async () => ({ state: 'closed', merged: false }) };
    const evaluation = await verdict('pr:jsboige/roo-extensions#5334 merged', unmerged);
    expect(evaluation.state).toBe('VIVANTE');
    expect(evaluation.reason).toContain('closed');
  });

  test('an issue read without a string[] labels field is malformed, on both issue forms', async () => {
    const noLabels: ProbeSource = { issue: async () => ({ closed: false } as never) };
    expect((await verdict('issue:jsboige/roo-extensions#5295 closed', noLabels)).cause).toBe('read-malformed');
    expect((await verdict('label:jsboige/roo-extensions#5104 claude-only', noLabels)).cause).toBe('read-malformed');
    const mixed: ProbeSource = { issue: async () => ({ closed: false, labels: ['bug', 7] } as never) };
    expect((await verdict('label:jsboige/roo-extensions#5104 claude-only', mixed)).cause).toBe('read-malformed');
  });

  test('a truthy read that is not an object is malformed', async () => {
    const textual: ProbeSource = { file: async () => ('exists' as never) };
    expect((await verdict('file:jsboige/roo-extensions:docs/a.md exists', textual)).cause).toBe('read-malformed');
  });
});

describe('ProbeEvaluation.cause — a discriminator, not a sentence to parse', () => {
  test('each INDÉTERMINÉE path names its cause', async () => {
    expect((await verdict('aucune sonde', noSource)).cause).toBe('probe-absent');
    expect((await verdict('pr:jsboige/roo-extensions#abc merged', noSource)).cause).toBe('probe-malformed');
    expect((await verdict('pr:jsboige/roo-extensions#5334 merged', noSource)).cause).toBe('reader-absent');
    const silent: ProbeSource = { issue: async () => undefined };
    expect((await verdict('issue:jsboige/roo-extensions#5295 closed', silent)).cause).toBe('source-unreadable');
    const throwing: ProbeSource = {
      entry: async () => {
        throw new Error('boom');
      },
    };
    expect((await verdict('msg:abc replied', throwing)).cause).toBe('source-error');
  });

  test('a decided verdict names whether the condition is met', async () => {
    const closed: ProbeSource = { issue: async () => ({ closed: true, labels: [] }) };
    expect(await verdict('issue:jsboige/roo-extensions#5295 closed', closed)).toMatchObject({
      state: 'CADUQUE',
      cause: 'condition-met',
    });
    const open: ProbeSource = { issue: async () => ({ closed: false, labels: [] }) };
    expect(await verdict('issue:jsboige/roo-extensions#5295 closed', open)).toMatchObject({
      state: 'VIVANTE',
      cause: 'condition-not-met',
    });
  });

  test('state and cause always agree, across every path', async () => {
    const closedIssue: ProbeSource = { issue: async () => ({ closed: true, labels: [] }) };
    const throwing: ProbeSource = {
      file: async () => {
        throw new Error('boom');
      },
    };
    const evaluations: ProbeEvaluation[] = await Promise.all([
      verdict('aucune sonde', noSource),
      verdict('pr:x#1 merged', noSource),
      verdict('pr:jsboige/roo-extensions#1 merged', noSource),
      verdict('issue:jsboige/roo-extensions#1 closed', { issue: async () => undefined }),
      verdict('msg:abc replied', { entry: async () => ({} as never) }),
      verdict('pr:jsboige/roo-extensions#1 merged', { pullRequest: async () => ({ state: 'closed' }) }),
      verdict('file:jsboige/roo-extensions:a absent', throwing),
      verdict('issue:jsboige/roo-extensions#1 closed', closedIssue),
      verdict('file:jsboige/roo-extensions:a absent', { file: async () => ({ exists: true }) }),
      probeNotExposed('non exposée'),
    ]);
    const decided = ['condition-met', 'condition-not-met'];
    for (const evaluation of evaluations) {
      if (evaluation.state === 'CADUQUE') expect(evaluation.cause).toBe('condition-met');
      else if (evaluation.state === 'VIVANTE') expect(evaluation.cause).toBe('condition-not-met');
      else {
        expect(evaluation.state).toBe('INDÉTERMINÉE');
        expect(decided).not.toContain(evaluation.cause);
      }
    }
  });

  test('probeNotExposed: a view that does not carry the probe line yields INDÉTERMINÉE', () => {
    expect(probeNotExposed('la vue ne porte pas la ligne de sonde')).toEqual({
      state: 'INDÉTERMINÉE',
      cause: 'probe-not-exposed',
      reason: 'la vue ne porte pas la ligne de sonde',
    });
  });
});

describe('peekDeathProbe — what a probe says before any reader is consulted', () => {
  const fiveLines = [
    'pr:jsboige/roo-extensions#5334 merged',
    'issue:jsboige/roo-extensions#5295 closed',
    'file:jsboige/roo-extensions:docs/a.md exists',
    'msg:abc-123 replied',
    'label:jsboige/roo-extensions#5104 claude-only',
  ];
  const issueOnly: ProbeSource = { issue: async () => ({ closed: false, labels: [] }) };
  const entryOnly: ProbeSource = { entry: async () => ({ replied: false }) };

  test('without a source the peek IS the evaluation: same state, cause and sentence, on every path', async () => {
    for (const text of ['aucune sonde', 'pr:x#1 merged', ...fiveLines]) {
      const parsed = parseDeathProbe(text);
      expect(peekDeathProbe(parsed), text).toEqual(await evaluateDeathProbe(parsed, undefined));
      expect(peekDeathProbe(parsed).state, text).toBe('INDÉTERMINÉE');
    }
  });

  test('an absent or malformed probe is definite whatever the source holds', () => {
    const full: ProbeSource = {
      pullRequest: async () => ({ state: 'open' }),
      issue: async () => ({ closed: false, labels: [] }),
      file: async () => ({ exists: true }),
      entry: async () => ({ replied: false }),
    };
    expect(peekDeathProbe(parseDeathProbe('aucune sonde'), full)?.cause).toBe('probe-absent');
    expect(peekDeathProbe(parseDeathProbe('pr:x#1 merged'), full)?.cause).toBe('probe-malformed');
  });

  test('reader-absent, with the evaluation\'s own sentence, when the source lacks the reader of the kind', async () => {
    const lacking: Array<[string, ProbeSource | undefined]> = [
      ['pr:jsboige/roo-extensions#5334 merged', undefined],
      ['pr:jsboige/roo-extensions#5334 merged', issueOnly],
      ['issue:jsboige/roo-extensions#5295 closed', entryOnly],
      ['file:jsboige/roo-extensions:docs/a.md exists', issueOnly],
      ['msg:abc-123 replied', issueOnly],
      ['label:jsboige/roo-extensions#5104 claude-only', entryOnly],
    ];
    for (const [line, source] of lacking) {
      const parsed = parseDeathProbe(line);
      const peeked = peekDeathProbe(parsed, source);
      expect(peeked?.cause, line).toBe('reader-absent');
      expect(peeked, line).toEqual(await evaluateDeathProbe(parsed, source));
    }
  });

  test('null exactly when the source holds the reader of the probe kind: the read must happen', () => {
    expect(peekDeathProbe(parseDeathProbe('pr:jsboige/roo-extensions#5334 merged'), { pullRequest: async () => ({ state: 'open' }) })).toBeNull();
    expect(peekDeathProbe(parseDeathProbe('issue:jsboige/roo-extensions#5295 closed'), issueOnly)).toBeNull();
    expect(peekDeathProbe(parseDeathProbe('label:jsboige/roo-extensions#5104 claude-only'), issueOnly)).toBeNull();
    expect(peekDeathProbe(parseDeathProbe('file:jsboige/roo-extensions:docs/a.md exists'), { file: async () => ({ exists: true }) })).toBeNull();
    expect(peekDeathProbe(parseDeathProbe('msg:abc-123 replied'), entryOnly)).toBeNull();
  });
});
