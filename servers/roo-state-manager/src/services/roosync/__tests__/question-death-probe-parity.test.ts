/**
 * Parity check against the published question corpus (roo-extensions#5295).
 *
 * The coordinator published the corpus of open user questions (09/12) as two
 * RooSync attachments and asked for the parity sample to be documented in the
 * PR: "the sample is the questions whose death condition fits one of the five
 * forms".
 *
 * The fixture records, per question: the probe line that expresses its death
 * condition, the verdict the CORPUS carried on 09/12, and the verdict the
 * probe produces on the GitHub state MEASURED on 12/12 (via the API). A
 * difference between the two is NOT taken at face value: every drifting line
 * carries the DATE of the change that happened after the corpus snapshot
 * (read back from the GitHub API), and the tests require that date to be
 * later than the snapshot — a drift without a dated change would be an
 * invented one (review of 12/12, finding 1).
 */

import { describe, test, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  parseDeathProbe,
  evaluateDeathProbe,
  type ProbeSource,
  type PullRequestRead,
  type IssueRead,
} from '../user-question-death-probe.js';

type SampleRole = 'death-condition' | 'second-probe' | 'weak-death-condition';

interface Sample {
  qid: string;
  lane: string;
  title: string;
  probe: string;
  role: SampleRole;
  corpus_verdict: string;
  expected: 'VIVANTE' | 'CADUQUE';
  changed_on?: string;
  weak_because?: string;
}

const here = dirname(fileURLToPath(import.meta.url));
const fixture = JSON.parse(
  readFileSync(join(here, 'fixtures', 'question-death-probe-parity.json'), 'utf-8'),
) as {
  corpus: Record<string, { bytes: number; sha256: string }>;
  corpus_frozen_on: string;
  samples: Sample[];
};

const keyOf = (sample: Sample): string => `${sample.qid} | ${sample.probe}`;

/** VIVANTE | CADUQUE | AUTRE from the corpus verdict line (AUTRE = already answered / other wording). */
function corpusStateOf(sample: Sample): 'VIVANTE' | 'CADUQUE' | 'AUTRE' {
  if (sample.corpus_verdict.startsWith('CADUQUE')) return 'CADUQUE';
  if (sample.corpus_verdict.startsWith('VIVANTE')) return 'VIVANTE';
  return 'AUTRE';
}

const drifted = fixture.samples.filter(
  (sample) => corpusStateOf(sample) !== 'AUTRE' && corpusStateOf(sample) !== sample.expected,
);

/**
 * The GitHub state measured on 12/12/2026 via `gh api`, for the objects the
 * parity sample names. Nothing else is readable — which is exactly why the
 * RSM renders INDÉTERMINÉE for a probe whose source it cannot read.
 */
const PULL_REQUESTS: Record<string, PullRequestRead> = {
  'jsboige/CoursIA#27857': { state: 'merged' },
  'jsboige/CoursIA#31225': { state: 'merged' },
  'jsboige/CoursIA#31280': { state: 'merged' },
  'jsboige/CoursIA#31290': { state: 'merged' },
  'jsboigeEPF/2026-MSMIN5IN43-Search-Symbolic-Min2#12': { state: 'open' },
};

const ISSUES: Record<string, IssueRead> = {
  'jsboige/CoursIA#13962': { closed: false, labels: ['enhancement', 'lean'] },
  'jsboige/CoursIA#29600': { closed: false, labels: ['candidate-delivered'] },
  'ArgumentumGames/Argumentum#134': { closed: false, labels: [] },
  'ArgumentumGames/Argumentum#2471': { closed: false, labels: [] },
};

const FILES: Record<string, boolean> = {
  'jsboige/CoursIA:AGENTS.md': true,
};

/**
 * The registry entry id the corpus cites. Measured on 12/12: the question is
 * still listed open in the live register view, so the entry has not been
 * answered — `replied: false`. The id is a DASHBOARD entry id, not a RooSync
 * message id (both return "message introuvable" in the RooSync store): an
 * entry reader must read the dashboard journal.
 */
const ENTRIES: Record<string, { replied: boolean }> = {
  'po2023-askuser-open-20261209-c': { replied: false },
};

const source: ProbeSource = {
  pullRequest: async (repo, number) => PULL_REQUESTS[`${repo}#${number}`],
  issue: async (repo, number) => ISSUES[`${repo}#${number}`],
  file: async (repo, path) => ({ exists: FILES[`${repo}:${path}`] === true }),
  entry: async (entryId) => ENTRIES[entryId],
};

describe('parity with the published question corpus (#5295)', () => {
  test('the corpus fixture records the two published attachments and their fingerprints', () => {
    expect(fixture.corpus['questions-2026-12-09.json']).toEqual({
      bytes: 78216,
      sha256: '78000c19f7afa8d16613e84c1a26c3b797612ab94ef5f023ecf81c0519aaa70a',
    });
    expect(fixture.corpus['fresh-assembly.md']).toEqual({
      bytes: 1212595,
      sha256: '57cd11c3998beb1bed4a836c351d9cf102768e6c82668549c4b7ec3dcc621fc5',
    });
  });

  test('the sample is stated exactly: 11 probes over 9 questions (review, finding 6)', () => {
    expect(fixture.samples).toHaveLength(11);
    const questions = new Set(fixture.samples.map((sample) => `${sample.lane} | ${sample.qid}`));
    expect(questions.size).toBe(9);
    const qids = new Set(fixture.samples.map((sample) => sample.qid));
    expect(qids.size).toBe(9);
    const secondProbes = fixture.samples.filter((sample) => sample.role === 'second-probe');
    expect(secondProbes.map(keyOf)).toEqual([
      'Q-31225 | file:jsboige/CoursIA:AGENTS.md exists',
      'Q-29600 | label:jsboige/CoursIA#29600 candidate-delivered',
    ]);
    const weak = fixture.samples.filter(
      (sample) => sample.role === 'weak-death-condition' || sample.weak_because !== undefined,
    );
    expect(weak.map(keyOf)).toEqual([
      'Q-29600 | pr:jsboige/CoursIA#31290 merged',
      'Q-29600 | label:jsboige/CoursIA#29600 candidate-delivered',
    ]);
    for (const sample of weak) {
      expect(sample.weak_because, keyOf(sample)).toBeTruthy();
    }
  });

  test('every sampled question parses to a probe', () => {
    for (const sample of fixture.samples) {
      const parsed = parseDeathProbe(sample.probe);
      expect(parsed.status, `${sample.qid}: ${sample.probe}`).toBe('parsed');
    }
  });

  test('the probe yields the verdict measured on 12/12 for every sample', async () => {
    for (const sample of fixture.samples) {
      const parsed = parseDeathProbe(sample.probe);
      const evaluation = await evaluateDeathProbe(parsed, source);
      expect(evaluation.state, `${sample.qid} — ${sample.probe}`).toBe(sample.expected);
    }
  });

  test('the sample covers all five probe forms', () => {
    const forms = new Set(fixture.samples.map((sample) => sample.probe.split(':')[0]));
    expect([...forms].sort()).toEqual(['file', 'issue', 'label', 'msg', 'pr']);
  });

  test('a sample whose probe names an object the source cannot read → INDÉTERMINÉE', async () => {
    // The corpus also holds questions whose death condition is NOT a probe
    // (a decision on content, a pause, a wording). A probe for such a
    // question must not be invented: with no readable source, the verdict is
    // INDÉTERMINÉE, never VIVANTE.
    const parsed = parseDeathProbe('pr:jsboige/CoursIA#999999 merged');
    const evaluation = await evaluateDeathProbe(parsed, source);
    expect(evaluation.state).toBe('INDÉTERMINÉE');
  });

  test('the drifting lines are the exact four, no more (review, finding 5)', () => {
    expect(drifted.map(keyOf)).toEqual([
      'Q-29600 | pr:jsboige/CoursIA#31290 merged',
      'Q-31225 | pr:jsboige/CoursIA#31225 merged',
      'Q-31225 | file:jsboige/CoursIA:AGENTS.md exists',
      'Q-29600 | label:jsboige/CoursIA#29600 candidate-delivered',
    ]);
  });

  test('every drifting line carries a change dated AFTER the corpus snapshot', () => {
    const frozen = Date.parse(fixture.corpus_frozen_on);
    expect(Number.isFinite(frozen)).toBe(true);
    for (const sample of drifted) {
      expect(sample.changed_on, keyOf(sample)).toBeDefined();
      const changed = Date.parse(sample.changed_on as string);
      expect(Number.isFinite(changed), keyOf(sample)).toBe(true);
      expect(changed, keyOf(sample)).toBeGreaterThan(frozen);
    }
  });

  test('a line that does not drift carries no change date', () => {
    const notDrifted = fixture.samples.filter((sample) => !drifted.includes(sample));
    expect(notDrifted.length).toBeGreaterThan(0);
    for (const sample of notDrifted) {
      expect(sample.changed_on, keyOf(sample)).toBeUndefined();
    }
  });
});
