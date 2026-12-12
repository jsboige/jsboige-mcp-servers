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
 * probe produces on the GitHub state MEASURED on 12/12 (via gh). A difference
 * between the two is not a probe defect: the corpus is a frozen snapshot and
 * the world moved since 09/12. Those lines document the drift.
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

const here = dirname(fileURLToPath(import.meta.url));
const fixture = JSON.parse(
  readFileSync(join(here, 'fixtures', 'question-death-probe-parity.json'), 'utf-8'),
) as {
  corpus: Record<string, { bytes: number; sha256: string }>;
  corpus_shape: { question_dossiers: number; dossiers_with_verified_state: number };
  samples: Array<{
    qid: string;
    lane: string;
    title: string;
    probe: string;
    corpus_verdict: string;
    expected: 'VIVANTE' | 'CADUQUE';
  }>;
};

/**
 * The GitHub state measured on 12/12/2026 via `gh api`, for the objects the
 * parity sample names. Nothing else is readable — which is exactly why the
 * RSM renders INDÉTERMINÉE for a probe whose source it cannot read.
 */
const PULL_REQUESTS: Record<string, PullRequestRead> = {
  'jsboige/CoursIA#27857': { state: 'merged' },
  'jsboige/CoursIA#30662': { state: 'merged' },
  'jsboige/CoursIA#31225': { state: 'merged' },
  'jsboige/CoursIA#31280': { state: 'merged' },
  'jsboige/CoursIA#31290': { state: 'merged' },
  'jsboigeEPF/2026-MSMIN5IN43-Search-Symbolic-Min2#12': { state: 'open' },
};

const ISSUES: Record<string, IssueRead> = {
  'jsboige/CoursIA#13962': { closed: false, labels: ['enhancement', 'lean'] },
  'jsboige/CoursIA#19571': { closed: false, labels: ['EPIC'] },
  'jsboige/CoursIA#29600': { closed: false, labels: ['candidate-delivered'] },
  'ArgumentumGames/Argumentum#134': { closed: false, labels: [] },
  'ArgumentumGames/Argumentum#2471': { closed: false, labels: [] },
};

const FILES: Record<string, boolean> = {
  'jsboige/CoursIA:AGENTS.md': true,
};

/**
 * The two registry entry ids the corpus cites. Measured on 12/12: both
 * questions are still listed open in the live register view, so neither
 * entry has been answered — `replied: false`. The ids are DASHBOARD entry
 * ids, not RooSync message ids (both return "message introuvable" in the
 * RooSync store): an entry reader must read the dashboard journal.
 */
const ENTRIES: Record<string, { replied: boolean }> = {
  'ask-user-po2024-maintenance-20261209-1945': { replied: false },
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

  test('the corpus verdicts and the measured verdicts are both recorded (drift is visible)', () => {
    const drifted = fixture.samples.filter((sample) => {
      const corpusState = sample.corpus_verdict.startsWith('CADUQUE')
        ? 'CADUQUE'
        : sample.corpus_verdict.startsWith('VIVANTE')
          ? 'VIVANTE'
          : 'AUTRE';
      return corpusState !== 'AUTRE' && corpusState !== sample.expected;
    });
    // The corpus is a 09/12 snapshot; the measured state is 12/12. The
    // drifted lines are the ones where the world moved in between — they are
    // kept in the fixture on purpose, not silently reconciled.
    expect(drifted.length).toBeGreaterThan(0);
    for (const sample of drifted) {
      expect(sample.corpus_verdict).not.toBe(sample.expected);
    }
  });
});
