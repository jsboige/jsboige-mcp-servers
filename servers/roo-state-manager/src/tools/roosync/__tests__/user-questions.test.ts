/**
 * Tests de l'action `user_questions` (#5295, tranche 2).
 *
 * Ce qui est vérifié ici, c'est la DISCIPLINE de l'action, pas le collecteur :
 *   - un échec nomme sa cause (jamais une liste vide qui se lit « zéro
 *     question ») ;
 *   - la provenance servie est celle que le collecteur rapporte (store PG ou
 *     miroir G:), et une vue moins complète ne se lit jamais « complète » ;
 *   - le délai est borné, le chemin du collecteur est déduit de l'emplacement
 *     du serveur et surchargeable par variable d'environnement.
 *
 * Le collecteur n'est jamais lancé : le lanceur est injecté.
 */

import { describe, it, expect } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import * as path from 'path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'url';
import { EventEmitter } from 'events';
import {
  COLLECTOR_ENV_VAR,
  DEFAULT_TIMEOUT_MS,
  PYTHON_ENV_VAR,
  TIMEOUT_ENV_VAR,
  collectUserQuestions,
  collectorQuestionProbeState,
  formatUserQuestionsView,
  resolveCollector,
  resolvePython,
  resolveTimeoutMs,
  summarizeUserQuestionsView,
  type CollectorRunner,
} from '../user-questions.js';
import { FILE_ROOTS_ENV_VAR } from '../../../services/roosync/local-probe-source.js';
import type { ProbeSource } from '../../../services/roosync/user-question-death-probe.js';
// Import par espace de noms : les exports ajoutés par la revue (borne du
// délai, lanceur `spawn`) sont lus ICI, pour qu'un test rouge sur la source
// d'avant tombe sur CE test et pas sur tout le fichier.
import * as userQuestionsModule from '../user-questions.js';
import { DashboardArgsSchema, dashboardToolMetadata } from '../dashboard-schemas.js';

const PKG_ROOT = path.join('D:', 'checkout', 'mcps', 'internal', 'servers', 'roo-state-manager');
const REPO_ROOT = path.join('D:', 'checkout');

/** Un chemin existe ET est un fichier — les tests n'écrivent rien sur disque. */
const isFile = () => true;

/** Une sortie `--json` du collecteur, réduite à sa matière. */
function collectorJson(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    generated_at: '2026-12-12T16:02:33.527274+00:00',
    lanes: [
      {
        lane: 'myia-po-2024|roo-extensions',
        entry_ts: '2026-12-12T10:00:00+00:00',
        entry_age_days: 0,
        source: 'live',
        excerpt: '[ASK-USER] myia-po-2024:roo-extensions — registre',
        questions: [
          { qid: 'Q-A2', age_days: 4, excerpt: 'Question A2', state: 'open' },
          { qid: 'Q-A1', age_days: 0, excerpt: 'Question A1', state: 'open' },
        ],
        question_count_open: 2,
        question_count_closed: 0,
        unparsed_format: false,
        status: 'open',
        closure: null,
        announced_open: 2,
        declaration_notes: [],
      },
      {
        lane: 'myia-po-2023|claudish',
        entry_ts: '2026-12-11T09:00:00+00:00',
        entry_age_days: 1,
        source: 'journal',
        excerpt: '[ASK-USER] myia-po-2023:claudish — 1 question ouverte',
        questions: [{ qid: 'Q-B1', age_days: 3, excerpt: 'Question B1', state: 'closed' }],
        question_count_open: 0,
        question_count_closed: 1,
        unparsed_format: false,
        status: 'open',
        closure: null,
        announced_open: 1,
        declaration_notes: [],
      },
    ],
    superseded_entries: 0,
    off_global: [
      { lane: 'myia-po-2025|vllm', dashboard: 'machine-myia-po-2025.md', ts: '2026-12-10T08:00:00+00:00', age_days: 2, excerpt: '[ASK-USER] …' },
    ],
    unparsed_lanes: [],
    declaration_note_lanes: [],
    warnings: ['myia-po-2024|CoursIA : 6 question(s) lue(s) pour 3 annoncee(s)'],
    journal: {
      key: 'global', days: 7, since: '2026-12-05T16:02:33.527+00:00', time_budget: 600,
      served: true, elapsed_s: 2.903, count: 1022, unserved: [], paged: { global: 10 }, lanes_restored: 59,
    },
    ...overrides,
  });
}

// === Résolution du chemin, de python et du délai ===

describe('resolveCollector', () => {
  it('suit la variable d\'environnement quand elle est posée', () => {
    const override = path.join('D:', 'autre', 'collect_open_user_questions.py');
    const resolution = resolveCollector({ [COLLECTOR_ENV_VAR]: override }, PKG_ROOT, () => true, isFile);
    expect(resolution.source).toBe('env');
    expect(resolution.scriptPath).toBe(override);
  });

  it('déduit le chemin depuis l\'emplacement du serveur quand rien n\'est posé', () => {
    const expected = path.join(REPO_ROOT, 'scripts', 'diagnostic', 'collect_open_user_questions.py');
    const resolution = resolveCollector({}, PKG_ROOT, (candidate) => candidate === expected, (candidate) => candidate === expected);
    expect(resolution.source).toBe('derived');
    expect(resolution.scriptPath).toBe(expected);
  });

  it('rend un chemin introuvable quand le collecteur n\'est pas là', () => {
    const resolution = resolveCollector({}, PKG_ROOT, () => false, () => false);
    expect(resolution.scriptPath).toBeNull();
    expect(resolution.lookedFor).toContain('collect_open_user_questions.py');
  });

  it('respecte une surcharge qui pointe dans le vide', () => {
    const override = path.join('D:', 'absent', 'collect_open_user_questions.py');
    const resolution = resolveCollector({ [COLLECTOR_ENV_VAR]: override }, PKG_ROOT, () => false, () => false);
    expect(resolution.source).toBe('env');
    expect(resolution.scriptPath).toBeNull();
    expect(resolution.lookedFor).toBe(override);
  });

  it('refuse une surcharge qui désigne un dossier, pas le script', () => {
    const override = path.join('D:', 'dossier', 'collect_open_user_questions.py');
    const resolution = resolveCollector({ [COLLECTOR_ENV_VAR]: override }, PKG_ROOT, () => true, () => false);
    expect(resolution.scriptPath).toBeNull();
    expect(resolution.notAFile).toBe(true);
    expect(resolution.lookedFor).toBe(override);
  });
});

describe('resolvePython', () => {
  it('respecte la variable d\'environnement', () => {
    const resolution = resolvePython({ [PYTHON_ENV_VAR]: 'C:\\Python313\\python.exe' });
    expect(resolution.source).toBe('env');
    expect(resolution.candidates).toEqual(['C:\\Python313\\python.exe']);
  });

  it('propose des candidats par défaut', () => {
    const resolution = resolvePython({});
    expect(resolution.source).toBe('default');
    expect(resolution.candidates.length).toBeGreaterThan(0);
  });
});

describe('resolveTimeoutMs', () => {
  it('vaut le défaut sans variable', () => {
    expect(resolveTimeoutMs({})).toBe(DEFAULT_TIMEOUT_MS);
  });

  it('un défaut qui couvre le plus lent mesuré et reste sous le délai du client MCP', () => {
    // Mesures du collecteur sur po-2024 le 12/12 : 15,6 s / 158,8 s / 267,7 s.
    // Un défaut de 120 s coupait un collecteur sain sur un siège calme.
    const slowestMeasuredMs = 267_700;
    expect(DEFAULT_TIMEOUT_MS).toBeGreaterThan(slowestMeasuredMs * 2);
    // Canon hc-claude-settings-2.0.0 : MCP_TOOL_TIMEOUT = 900000 ms. La cause
    // nommée doit arriver avant l'abandon du client.
    const clientToolTimeoutMs = 900_000;
    expect(DEFAULT_TIMEOUT_MS).toBeLessThan(clientToolTimeoutMs);
  });

  it('respecte la variable', () => {
    expect(resolveTimeoutMs({ [TIMEOUT_ENV_VAR]: '45000' })).toBe(45000);
  });

  it('retombe sur le défaut quand la valeur est illisible', () => {
    expect(resolveTimeoutMs({ [TIMEOUT_ENV_VAR]: 'bientot' })).toBe(DEFAULT_TIMEOUT_MS);
    expect(resolveTimeoutMs({ [TIMEOUT_ENV_VAR]: '-5' })).toBe(DEFAULT_TIMEOUT_MS);
  });
});

// === Reformatage ===

describe('formatUserQuestionsView', () => {
  it('range les lanes par nom et compte les questions', () => {
    const view = formatUserQuestionsView(JSON.parse(collectorJson()), 120);
    expect(view.lanes.map((lane) => lane.lane)).toEqual([
      'myia-po-2023|claudish',
      'myia-po-2024|roo-extensions',
    ]);
    expect(view.totals.lanes).toBe(2);
    expect(view.totals.questions_listed).toBe(3);
    expect(view.totals.open).toBe(2);
    expect(view.totals.closed).toBe(1);
    expect(view.totals.off_global).toBe(1);
  });

  it('dit d\'où vient la vue quand le store PG a répondu', () => {
    const view = formatUserQuestionsView(JSON.parse(collectorJson()), 120);
    expect(view.provenance.source).toBe('store PG');
    expect(view.provenance.degraded).toBe(false);
    expect(view.provenance.journal.served).toBe(true);
    expect(view.provenance.journal.count).toBe(1022);
    expect(view.provenance.lane_sources).toEqual({ live: 1, journal: 1 });
  });

  it('nomme le repli miroir et ne le présente pas comme une vue complète', () => {
    const raw = JSON.parse(collectorJson());
    raw.degraded_source = 'miroir G: (repli — store PG illisible)';
    raw.journal = null;
    const view = formatUserQuestionsView(raw, 120);
    expect(view.provenance.source).toBe('miroir G:');
    expect(view.provenance.degraded).toBe(true);
    expect(view.provenance.label).toContain('miroir G:');
    expect(view.provenance.journal.read).toBe(false);
    expect(summarizeUserQuestionsView(view)).toContain('VUE DÉGRADÉE');
  });

  it('signale un journal non servi', () => {
    const raw = JSON.parse(collectorJson());
    raw.journal = { read: true, served: false, reason: 'pg-unavailable', count: 0, elapsed_s: 0.1, unserved: ['global'] };
    const view = formatUserQuestionsView(raw, 120);
    expect(view.provenance.degraded).toBe(true);
    expect(view.provenance.journal.reason).toBe('pg-unavailable');
    expect(view.provenance.journal.unserved).toEqual(['global']);
    expect(summarizeUserQuestionsView(view)).toContain('VUE DÉGRADÉE');
  });

  it('rend INDÉTERMINÉE pour une question dont la sonde n\'est pas lisible', () => {
    const view = formatUserQuestionsView(JSON.parse(collectorJson()), 120);
    const question = view.lanes[1].questions[0];
    expect(question.probe.verdict).toBe('INDÉTERMINÉE');
    expect(question.probe.cause).toBe('probe-not-exposed');
    expect(question.probe.reason).toContain('collecteur');
    expect(view.totals.caduque).toBe(0);
    expect(view.totals.vivante).toBe(0);
    expect(view.totals.indeterminee).toBe(3);
  });

  it('garde le lien vers l\'entrée de chaque lane', () => {
    const view = formatUserQuestionsView(JSON.parse(collectorJson()), 120);
    expect(view.lanes[0].entry.dashboard).toBe('global');
    expect(view.lanes[0].entry.ts).toBe('2026-12-11T09:00:00+00:00');
    expect(view.lanes[0].locator).toContain('myia-po-2023|claudish');
  });
});

// === Exécution : un échec nomme sa cause ===

describe('collectUserQuestions', () => {
  const env = { [COLLECTOR_ENV_VAR]: path.join('D:', 'checkout', 'scripts', 'diagnostic', 'collect_open_user_questions.py') };
  const exists = () => true;

  it('sert la vue quand le collecteur répond', async () => {
    const runner: CollectorRunner = async () => ({ ok: true, stdout: collectorJson() });
    const outcome = await collectUserQuestions({ env, packageRoot: PKG_ROOT, exists, isFile, runner });
    expect(outcome.kind).toBe('served');
  });

  it('nomme la cause quand le collecteur est introuvable — et ne lance rien', async () => {
    let called = false;
    const runner: CollectorRunner = async () => {
      called = true;
      return { ok: true, stdout: collectorJson() };
    };
    const absent = path.join('D:', 'absent', 'collect.py');
    const outcome = await collectUserQuestions({
      env: { [COLLECTOR_ENV_VAR]: absent },
      packageRoot: PKG_ROOT,
      exists: (candidate) => candidate !== absent,
      isFile: (candidate) => candidate !== absent,
      runner,
    });
    expect(called).toBe(false);
    expect(outcome.kind).toBe('degraded');
    if (outcome.kind === 'degraded') {
      expect(outcome.degraded.cause).toBe('collector-missing');
      expect(outcome.degraded.detail).toContain(COLLECTOR_ENV_VAR);
    }
  });

  it('nomme le dossier quand la surcharge ne désigne pas le script — et ne lance rien', async () => {
    let called = false;
    const runner: CollectorRunner = async () => {
      called = true;
      return { ok: true, stdout: collectorJson() };
    };
    const folder = path.join('D:', 'dossier', 'collect_open_user_questions.py');
    const outcome = await collectUserQuestions({
      env: { [COLLECTOR_ENV_VAR]: folder },
      packageRoot: PKG_ROOT,
      exists: () => true,
      isFile: () => false,
      runner,
    });
    expect(called).toBe(false);
    expect(outcome.kind).toBe('degraded');
    if (outcome.kind === 'degraded') {
      expect(outcome.degraded.cause).toBe('collector-not-a-file');
      expect(outcome.degraded.detail).toContain('dossier');
      expect(outcome.degraded.detail).toContain(COLLECTOR_ENV_VAR);
    }
  });

  it('essaie le candidat python suivant quand le premier est absent', async () => {
    const seen: string[] = [];
    const runner: CollectorRunner = async ({ python }) => {
      seen.push(python);
      // Le premier candidat dépend de la plateforme (`python` sous Windows,
      // `python3` ailleurs) : c'est le premier essai qui échoue, pas un nom.
      if (seen.length === 1) return { ok: false, kind: 'python-missing', message: 'absent' };
      return { ok: true, stdout: collectorJson() };
    };
    const outcome = await collectUserQuestions({ env, packageRoot: PKG_ROOT, exists, isFile, runner });
    expect(seen).toHaveLength(2);
    expect(new Set(seen).size).toBe(2);
    expect(outcome.kind).toBe('served');
  });

  it('nomme python-missing quand aucun interpréteur ne démarre', async () => {
    const runner: CollectorRunner = async () => ({ ok: false, kind: 'python-missing', message: 'absent' });
    const outcome = await collectUserQuestions({ env, packageRoot: PKG_ROOT, exists, isFile, runner });
    expect(outcome.kind).toBe('degraded');
    if (outcome.kind === 'degraded') {
      expect(outcome.degraded.cause).toBe('python-missing');
      expect(outcome.degraded.invocation.timeoutMs).toBe(DEFAULT_TIMEOUT_MS);
    }
  });

  it('nomme le dépassement de délai', async () => {
    const runner: CollectorRunner = async () => ({ ok: false, kind: 'timeout', message: 'délai dépassé' });
    const outcome = await collectUserQuestions({ env, packageRoot: PKG_ROOT, exists, isFile, runner });
    expect(outcome.kind).toBe('degraded');
    if (outcome.kind === 'degraded') {
      expect(outcome.degraded.cause).toBe('timeout');
    }
  });

  it('nomme un exit non nul et garde son code', async () => {
    const runner: CollectorRunner = async () => ({
      ok: false, kind: 'exit-not-zero', exitCode: 2, message: 'exit 2', outputHead: 'instrument defaillant',
    });
    const outcome = await collectUserQuestions({ env, packageRoot: PKG_ROOT, exists, isFile, runner });
    expect(outcome.kind).toBe('degraded');
    if (outcome.kind === 'degraded') {
      expect(outcome.degraded.cause).toBe('exit-not-zero');
      expect(outcome.degraded.exitCode).toBe(2);
      expect(outcome.degraded.outputHead).toBe('instrument defaillant');
    }
  });

  it('sert la vue dégradée d\'un exit 1 : le collecteur a lu le miroir (#5722)', async () => {
    const stdout = collectorJson({ degraded_source: 'miroir G: (repli — store PG illisible)', journal: null });
    const runner: CollectorRunner = async () => ({
      ok: false, kind: 'exit-not-zero', exitCode: 1, message: 'exit 1', stdout,
    });
    const outcome = await collectUserQuestions({ env, packageRoot: PKG_ROOT, exists, isFile, runner });
    expect(outcome.kind).toBe('served');
    if (outcome.kind === 'served') {
      expect(outcome.view.lanes).toHaveLength(2);
      expect(outcome.view.provenance.degraded).toBe(true);
      expect(outcome.view.provenance.label).toContain('store PG illisible');
      expect(summarizeUserQuestionsView(outcome.view)).toContain('VUE DÉGRADÉE');
    }
  });

  it.each([
    ['exit 1 sans rien sur stdout', 1, ''],
    ['exit 1 avec une sortie qui n\'est pas du JSON', 1, 'Traceback (most recent call last)'],
    ['exit 1 avec une vue qui ne se dit pas dégradée', 1, collectorJson()],
    ['exit 1 dégradé mais sans liste de lanes', 1, JSON.stringify({ degraded_source: 'miroir G:' })],
    ['exit 2 avec une vue dégradée', 2, collectorJson({ degraded_source: 'miroir G:' })],
  ])('reste un échec nommé : %s (#5722)', async (_label, exitCode, stdout) => {
    const runner: CollectorRunner = async () => ({
      ok: false, kind: 'exit-not-zero', exitCode, message: `exit ${exitCode}`, stdout,
    });
    const outcome = await collectUserQuestions({ env, packageRoot: PKG_ROOT, exists, isFile, runner });
    expect(outcome.kind).toBe('degraded');
    if (outcome.kind === 'degraded') {
      expect(outcome.degraded.cause).toBe('exit-not-zero');
      expect(outcome.degraded.exitCode).toBe(exitCode);
      expect(outcome.degraded).not.toHaveProperty('stdout');
    }
  });

  it('nomme une sortie illisible au lieu de servir une liste vide', async () => {
    const runner: CollectorRunner = async () => ({ ok: true, stdout: 'pas du json' });
    const outcome = await collectUserQuestions({ env, packageRoot: PKG_ROOT, exists, isFile, runner });
    expect(outcome.kind).toBe('degraded');
    if (outcome.kind === 'degraded') {
      expect(outcome.degraded.cause).toBe('invalid-json');
    }
  });

  it('refuse une sortie JSON sans liste de lanes', async () => {
    const runner: CollectorRunner = async () => ({ ok: true, stdout: JSON.stringify({ generated_at: 'x' }) });
    const outcome = await collectUserQuestions({ env, packageRoot: PKG_ROOT, exists, isFile, runner });
    expect(outcome.kind).toBe('degraded');
    if (outcome.kind === 'degraded') {
      expect(outcome.degraded.cause).toBe('invalid-json');
    }
  });
});

// === La provenance ne se devine pas (revue NanoClaw) ===

describe('provenance', () => {
  it('ne lit pas « store PG » quand la sortie ne dit rien de sa source', () => {
    const raw = JSON.parse(collectorJson());
    delete raw.journal;
    delete raw.degraded_source;
    const view = formatUserQuestionsView(raw, 120);
    expect(view.provenance.source).toBeNull();
    expect(view.provenance.degraded).toBe(true);
    expect(view.provenance.label).toContain('provenance absente');
    const summary = summarizeUserQuestionsView(view);
    expect(summary).toContain('VUE DÉGRADÉE');
    expect(summary).not.toContain('store PG');
  });

  it('ne lit pas « store PG » quand la provenance est illisible', () => {
    const raw = JSON.parse(collectorJson());
    raw.degraded_source = 5;
    const view = formatUserQuestionsView(raw, 120);
    expect(view.provenance.source).toBeNull();
    expect(view.provenance.degraded).toBe(true);
    expect(view.provenance.label).toContain('provenance illisible');
  });
});

// === Une entrée illisible ne fait pas tomber la vue ===

describe('entrées illisibles', () => {
  it('ignore une lane illisible et la compte comme non parsée', () => {
    const raw = JSON.parse(collectorJson());
    raw.lanes = [null, ...raw.lanes];
    const view = formatUserQuestionsView(raw, 120);
    expect(view.lanes).toHaveLength(2);
    expect(view.totals.lanes).toBe(2);
    expect(view.totals.unparsed_lanes).toBe(1);
  });

  it('ignore une question illisible et l\'annonce', () => {
    const raw = JSON.parse(collectorJson());
    raw.lanes[0].questions = [null, ...raw.lanes[0].questions];
    const view = formatUserQuestionsView(raw, 120);
    expect(view.totals.questions_listed).toBe(3);
    expect(view.warnings).toContain('1 question(s) illisible(s) ignorée(s)');
  });

  it('un objet sans `qid` n\'est pas une question : ignoré et annoncé', () => {
    const raw = JSON.parse(collectorJson());
    raw.lanes[0].questions = [{}, { qid: '  ', state: 'open' }, { state: 'open' }, ...raw.lanes[0].questions];
    const view = formatUserQuestionsView(raw, 120);
    expect(view.totals.questions_listed).toBe(3);
    expect(view.lanes.flatMap((lane) => lane.questions).map((q) => q.qid)).not.toContain('');
    expect(view.warnings).toContain('3 question(s) illisible(s) ignorée(s)');
  });

  it('ignore une entrée hors global illisible et l\'annonce', () => {
    const raw = JSON.parse(collectorJson());
    raw.off_global = [null, ...raw.off_global];
    const view = formatUserQuestionsView(raw, 120);
    expect(view.totals.off_global).toBe(1);
    expect(view.warnings.join(' ')).toContain('1 question(s) hors global illisible(s) ignorée(s)');
  });
});

// === La vue servie ne porte pas de secret ===

describe('masquage des extraits', () => {
  it('masque un jeton glissé dans un extrait ou un avertissement', () => {
    const raw = JSON.parse(collectorJson());
    raw.lanes[0].questions[0].excerpt = 'jeton sk-ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 glissé';
    raw.off_global[0].excerpt = 'jeton ghp_' + 'a'.repeat(36);
    raw.warnings = ['avertissement ghp_' + 'b'.repeat(36)];
    const view = formatUserQuestionsView(raw, 120);
    const lane = view.lanes.find((candidate) => candidate.lane === 'myia-po-2024|roo-extensions');
    expect(lane?.questions[0].excerpt).not.toContain('sk-ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789');
    expect(lane?.questions[0].excerpt).toContain('<redacted-sk>');
    expect(view.off_global[0].excerpt).not.toContain('ghp_');
    expect(view.off_global[0].excerpt).toContain('<redacted-gh>');
    expect(view.warnings[0]).not.toContain('ghp_');
    expect(view.warnings[0]).toContain('<redacted-gh>');
  });
});

// === Les sondes typées se lisent dans `question_text` (roo-extensions #5295) ===

/** Une question de la sortie du collecteur — avec son texte quand le collecteur le rend. */
function collectorQuestion(qid: string, text?: string): Record<string, unknown> {
  const record: Record<string, unknown> = { qid, age_days: 1, excerpt: `Extrait ${qid}`, state: 'open' };
  return text === undefined ? record : { ...record, question_text: text };
}

/**
 * La sortie de `collectorJson`, la lane `po-2024` portant trois questions :
 * sans texte (collecteur ancien), texte sans sonde, texte avec la sonde
 * `probeLine`.
 */
function probeJson(probeLine: string): string {
  const raw = JSON.parse(collectorJson());
  raw.lanes[0].questions = [
    collectorQuestion('Q-S0'),
    collectorQuestion('Q-S1', '**Q-S1 — question sans sonde**\n\n(2) ce qui est demandé : oui ou non.'),
    collectorQuestion('Q-S2', `**Q-S2 — question avec sonde**\n\n(5) échéance : 7 j.\n${probeLine}`),
  ];
  raw.lanes[0].question_count_open = 3;
  return JSON.stringify(raw);
}

const PROBE_LINE = 'pr:owner/repo#12 merged';
const PROBE_LANE = 'myia-po-2024|roo-extensions';

function probesOf(view: ReturnType<typeof formatUserQuestionsView>): Record<string, ReturnType<typeof collectorQuestionProbeState>> {
  const lane = view.lanes.find((candidate) => candidate.lane === PROBE_LANE);
  return Object.fromEntries((lane?.questions ?? []).map((item) => [item.qid, item.probe]));
}

async function collectWith(stdout: string, probeSource?: ProbeSource) {
  const runner: CollectorRunner = async () => ({ ok: true, stdout });
  const outcome = await collectUserQuestions({
    env: { [COLLECTOR_ENV_VAR]: path.join('D:', 'checkout', 'scripts', 'diagnostic', 'collect_open_user_questions.py') },
    packageRoot: PKG_ROOT,
    exists: () => true,
    isFile,
    runner,
    probeSource,
  });
  if (outcome.kind !== 'served') throw new Error(outcome.degraded.detail);
  return outcome.view;
}

describe('sondes typées — l\'état sans lecteur', () => {
  it('un collecteur qui ne rend pas `question_text` : probe-not-exposed, comme avant', () => {
    for (const record of [{}, { question_text: 42 }, { question_text: null }]) {
      const probe = collectorQuestionProbeState(record);
      expect(probe).toMatchObject({ verdict: 'INDÉTERMINÉE', cause: 'probe-not-exposed' });
      expect(probe.reason).toContain('collecteur');
      expect('raw' in probe).toBe(false);
    }
  });

  it('une question sans ligne de sonde : probe-absent', () => {
    const probe = collectorQuestionProbeState(collectorQuestion('Q', 'Veux-tu la route (a) ou (b) ?\nregarde pr:owner/repo#12 merged stp'));
    expect(probe).toMatchObject({ verdict: 'INDÉTERMINÉE', cause: 'probe-absent' });
    expect('raw' in probe).toBe(false);
  });

  it('une sonde qui se lit : reader-absent, et la ligne de sonde est rendue', () => {
    const probe = collectorQuestionProbeState(collectorQuestion('Q', `Faut-il fermer ?\n- ${PROBE_LINE}`));
    expect(probe).toMatchObject({ verdict: 'INDÉTERMINÉE', cause: 'reader-absent', raw: PROBE_LINE });
    expect(probe.reason).toContain(PROBE_LINE);
  });

  it('une sonde hors grammaire : probe-malformed, sans ligne rendue', () => {
    const probe = collectorQuestionProbeState(collectorQuestion('Q', 'Faut-il fermer ?\npr:owner#12 merged'));
    expect(probe).toMatchObject({ verdict: 'INDÉTERMINÉE', cause: 'probe-malformed' });
    expect('raw' in probe).toBe(false);
  });
});

describe('sondes typées — la vue servie', () => {
  it('sert la cause de chaque question et n\'en présente aucune vivante', () => {
    const view = formatUserQuestionsView(JSON.parse(probeJson(PROBE_LINE)), 120);
    const probes = probesOf(view);
    expect(probes['Q-S0']?.cause).toBe('probe-not-exposed');
    expect(probes['Q-S1']?.cause).toBe('probe-absent');
    expect(probes['Q-S2']?.cause).toBe('reader-absent');
    expect(probes['Q-S2']?.raw).toBe(PROBE_LINE);
    expect(view.totals).toMatchObject({ questions_listed: 4, vivante: 0, caduque: 0, indeterminee: 4 });
  });

  it('ne sert pas le texte de la question', () => {
    const view = formatUserQuestionsView(JSON.parse(probeJson(PROBE_LINE)), 120);
    const served = JSON.stringify(view);
    expect(served).not.toContain('"question_text":');
    expect(served).not.toContain('ce qui est demandé : oui ou non');
    expect(served).not.toContain('échéance : 7 j.');
  });

  it('masque un jeton glissé dans une ligne de sonde', () => {
    const view = formatUserQuestionsView(JSON.parse(probeJson('label:owner/repo#7 jeton ghp_' + 'c'.repeat(36))), 120);
    expect(JSON.stringify(view)).not.toContain('ghp_');
    expect(probesOf(view)['Q-S2']?.raw).toContain('<redacted-gh>');
  });
});

describe('sondes typées — une source injectée décide la sonde', () => {
  it('CADUQUE quand la condition de la sonde est vraie — et les comptes suivent', async () => {
    const read: Array<[string, number]> = [];
    const view = await collectWith(probeJson(PROBE_LINE), {
      pullRequest: async (repo, number) => {
        read.push([repo, number]);
        return { state: 'merged' };
      },
    });
    expect(read).toEqual([['owner/repo', 12]]);
    const probes = probesOf(view);
    expect(probes['Q-S2']).toMatchObject({ verdict: 'CADUQUE', cause: 'condition-met', raw: PROBE_LINE });
    expect(probes['Q-S1']?.cause).toBe('probe-absent');
    expect(probes['Q-S0']?.cause).toBe('probe-not-exposed');
    expect(view.totals).toMatchObject({ caduque: 1, vivante: 0, indeterminee: 3 });
    expect(summarizeUserQuestionsView(view)).toContain('1 CADUQUE, 3 INDÉTERMINÉE, 0 VIVANTE');
  });

  it('VIVANTE seulement quand le lecteur dit la condition fausse', async () => {
    const view = await collectWith(probeJson(PROBE_LINE), { pullRequest: async () => ({ state: 'open' }) });
    expect(probesOf(view)['Q-S2']).toMatchObject({ verdict: 'VIVANTE', cause: 'condition-not-met' });
    expect(view.totals.vivante).toBe(1);
  });

  it('une source sans le lecteur de cette sonde, ou qui lève : INDÉTERMINÉE, la cause nommée', async () => {
    const issueOnly = await collectWith(probeJson(PROBE_LINE), { issue: async () => ({ closed: false, labels: [] }) });
    expect(probesOf(issueOnly)['Q-S2']).toMatchObject({ verdict: 'INDÉTERMINÉE', cause: 'reader-absent' });
    const throwing = await collectWith(probeJson(PROBE_LINE), {
      pullRequest: async () => {
        throw new Error('gh 502');
      },
    });
    expect(probesOf(throwing)['Q-S2']).toMatchObject({ verdict: 'INDÉTERMINÉE', cause: 'source-error' });
  });

  it('sans source injectée l\'action ne lit rien : l\'état vient du seul texte', async () => {
    const view = await collectWith(probeJson(PROBE_LINE));
    expect(probesOf(view)['Q-S2']?.cause).toBe('reader-absent');
    expect(view.totals.vivante).toBe(0);
  });

  it('une entrée illisible n\'arrête pas l\'évaluation contre une source', async () => {
    const raw = JSON.parse(probeJson(PROBE_LINE));
    raw.lanes = [null, ...raw.lanes];
    raw.lanes[1].questions = [null, {}, ...raw.lanes[1].questions];
    const view = await collectWith(JSON.stringify(raw), { pullRequest: async () => ({ state: 'merged' }) });
    expect(view.totals).toMatchObject({ caduque: 1, indeterminee: 3, unparsed_lanes: 1 });
    expect(view.warnings).toContain('2 question(s) illisible(s) ignorée(s)');
  });
});

describe('sondes typées — la source LOCALE est le défaut (volet 2, roo-extensions #5509)', () => {
  it('sans injection, file: rend source-unreadable (dépôt sans racine déclarée) — le lecteur existe et répond', async () => {
    const view = await collectWith(probeJson('file:owner/repo:docs/a.md exists'));
    expect(probesOf(view)['Q-S2']).toMatchObject({ verdict: 'INDÉTERMINÉE', cause: 'source-unreadable' });
    expect(probesOf(view)['Q-S2']?.raw).toBe('file:owner/repo:docs/a.md exists');
    expect(view.totals.vivante).toBe(0);
  });

  it('sans injection, pr: reste reader-absent — la source locale n\'a aucun lecteur GitHub', async () => {
    const view = await collectWith(probeJson(PROBE_LINE));
    expect(probesOf(view)['Q-S2']?.cause).toBe('reader-absent');
  });

  it('une racine déclarée dans l\'environnement est lue : CADUQUE sur un fichier présent', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'uq-roots-'));
    writeFileSync(path.join(root, 'preuve.md'), 'x');
    try {
      const runner: CollectorRunner = async () => ({ ok: true, stdout: probeJson('file:owner/repo:preuve.md exists') });
      const outcome = await collectUserQuestions({
        env: {
          [COLLECTOR_ENV_VAR]: path.join('D:', 'checkout', 'scripts', 'diagnostic', 'collect_open_user_questions.py'),
          [FILE_ROOTS_ENV_VAR]: `owner/repo=${root}`,
        },
        packageRoot: PKG_ROOT,
        exists: () => true,
        isFile,
        runner,
      });
      if (outcome.kind !== 'served') throw new Error(outcome.degraded.detail);
      expect(probesOf(outcome.view)['Q-S2']).toMatchObject({ verdict: 'CADUQUE', cause: 'condition-met' });
      expect(outcome.view.totals.caduque).toBe(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// === Le raccord avec le collecteur : sa VRAIE sortie, rejouée ===

/**
 * Sortie `--json` du collecteur de roo-extensions (#5295, champ
 * `question_text`), telle qu'il l'a rendue — hors réseau — sur un dashboard
 * `global` synthétique : six questions, cinq portent une ligne de sonde, dont
 * une imbriquée sous deux puces. Les tests au-dessus écrivent la sortie à la
 * main ; celui-ci relit la forme RÉELLE, pour qu'un changement du collecteur
 * se voie ici.
 *
 * Régénérer : `python scripts/diagnostic/collect_open_user_questions.py
 * --dashboard-file <global.md> --now 2026-12-13T10:00:00Z --journal-days 0
 * --env-file= --json`.
 */
const seamFixture = JSON.parse(
  readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'user-questions-question-text.json'), 'utf-8'),
);

function seamProbes(view: Awaited<ReturnType<typeof collectWith>>) {
  return Object.fromEntries(view.lanes[0].questions.map((item) => [item.qid, item.probe]));
}

describe('sondes typées — raccord avec la sortie réelle du collecteur', () => {
  it('lit chaque sonde là où le collecteur la rend', () => {
    const view = formatUserQuestionsView(seamFixture, 120);
    const probes = seamProbes(view);
    expect(view.lanes[0].questions.map((item) => item.qid)).toEqual(['Q1', 'Q2', 'Q3', 'Q4', 'Q6', 'Q5']);
    expect(probes.Q1).toMatchObject({ verdict: 'INDÉTERMINÉE', cause: 'reader-absent', raw: 'pr:owner/repo#12 merged' });
    expect(probes.Q2).toMatchObject({ verdict: 'INDÉTERMINÉE', cause: 'reader-absent', raw: 'issue:owner/repo#40 closed' });
    // `pr:owner#7 merged` : pas de dépôt en deux morceaux — hors grammaire.
    expect(probes.Q3).toMatchObject({ verdict: 'INDÉTERMINÉE', cause: 'probe-malformed' });
    expect('raw' in probes.Q3).toBe(false);
    // Des puces devant la sonde sont tolérées ; la ligne rendue n'en garde aucune.
    expect(probes.Q4).toMatchObject({ verdict: 'INDÉTERMINÉE', cause: 'reader-absent', raw: 'label:owner/repo#9 claude-only' });
    // Le collecteur ne retire que l'indentation : deux puces restent deux.
    expect(probes.Q6).toMatchObject({ verdict: 'INDÉTERMINÉE', cause: 'reader-absent', raw: 'pr:owner/repo#99 merged' });
    // « Morte si : … » en prose n'est pas une sonde.
    expect(probes.Q5).toMatchObject({ verdict: 'INDÉTERMINÉE', cause: 'probe-absent' });
    // Une sonde en exemple, dans un clauseau de code, n'en est pas une : le
    // collecteur ne la met pas dans le texte de la question.
    expect(JSON.stringify(view)).not.toContain('issue:owner/repo#1 closed');
    expect(view.totals).toMatchObject({ questions_listed: 6, vivante: 0, caduque: 0, indeterminee: 6 });
  });

  it('la même sortie, décidée par une source injectée', async () => {
    const view = await collectWith(JSON.stringify(seamFixture), {
      pullRequest: async () => ({ state: 'merged' }),
      issue: async () => ({ closed: true, labels: ['bug'] }),
    });
    const probes = seamProbes(view);
    expect(probes.Q1?.verdict).toBe('CADUQUE');
    expect(probes.Q2?.verdict).toBe('CADUQUE');
    expect(probes.Q3?.verdict).toBe('INDÉTERMINÉE');
    expect(probes.Q4?.verdict).toBe('VIVANTE');
    expect(probes.Q6?.verdict).toBe('CADUQUE');
    expect(probes.Q5?.verdict).toBe('INDÉTERMINÉE');
    expect(view.totals).toMatchObject({ caduque: 3, vivante: 1, indeterminee: 2 });
    expect(summarizeUserQuestionsView(view)).toContain('3 CADUQUE, 2 INDÉTERMINÉE, 1 VIVANTE');
  });
});

// === Revue indépendante du 13/12 : ce que la vue ne doit pas servir ===

describe('sondes typées — revue indépendante du 13/12', () => {
  it('une question posée en tableau ne lit aucune sonde, même écrite dessous', async () => {
    // Le collecteur range sous la dernière rangée d'un tableau les lignes
    // qui le suivent, et une rangée porte une question par issue : une sonde
    // écrite là ne dit pas laquelle elle vise.
    const row = '| **A** (3 j) | panel humain — #20222, #10355 | 0 j |';
    const read: Array<[string, number]> = [];
    const raw = JSON.parse(probeJson(PROBE_LINE));
    raw.lanes[0].questions = [
      collectorQuestion('Q-T1', '| **Q-T1** (2 j) | oui/non | réponse |'),
      collectorQuestion('#20222', `${row}\n- pr:owner/repo#55 merged`),
      collectorQuestion('#10355', `${row}\n- pr:owner/repo#55 merged`),
    ];
    raw.lanes[0].question_count_open = 3;
    const view = await collectWith(JSON.stringify(raw), {
      pullRequest: async (repo, number) => {
        read.push([repo, number]);
        return { state: 'merged' };
      },
    });
    const probes = probesOf(view);
    expect(probes['Q-T1']?.cause).toBe('probe-absent');
    expect(probes['#20222']).toMatchObject({ verdict: 'INDÉTERMINÉE', cause: 'probe-absent' });
    expect(probes['#10355']).toMatchObject({ verdict: 'INDÉTERMINÉE', cause: 'probe-absent' });
    // La sonde du dessous n'a été soumise à aucun lecteur.
    expect(read).toEqual([]);
    expect(view.totals).toMatchObject({ questions_listed: 4, caduque: 0, vivante: 0, indeterminee: 4 });
  });

  it('une sonde dans une cellule ne se lit pas ; une puce suivie d\'un tableau garde la sienne', () => {
    const inCell = collectorQuestionProbeState(collectorQuestion('Q7', '| **Q7** (2 j) | oui/non | pr:owner/repo#77 merged |'));
    expect(inCell).toMatchObject({ verdict: 'INDÉTERMINÉE', cause: 'probe-absent' });
    // La règle regarde la PREMIÈRE ligne : une question en puce, dont le
    // texte contient ensuite un tableau, lit toujours sa sonde.
    const bullet = collectorQuestionProbeState(collectorQuestion('Q8', `- **Q8** (1 j) — oui ou non ?\n${PROBE_LINE}\n|suite|---|`));
    expect(bullet).toMatchObject({ verdict: 'INDÉTERMINÉE', cause: 'reader-absent', raw: PROBE_LINE });
  });

  it('la phrase de résumé ne présente pas les verdicts comme un partage des ouvertes', async () => {
    // Une question close est listée, et sa sonde est dite vraie : elle compte
    // dans les verdicts, pas dans les ouvertes.
    const raw = JSON.parse(probeJson(PROBE_LINE));
    raw.lanes[1].questions = [
      { ...collectorQuestion('Q-C1', `**Q-C1** — close le 10/12\n${PROBE_LINE}`), state: 'closed' },
    ];
    const view = await collectWith(JSON.stringify(raw), { pullRequest: async () => ({ state: 'merged' }) });
    expect(view.totals).toMatchObject({ questions_listed: 4, open: 3, closed: 1, caduque: 2, indeterminee: 2, vivante: 0 });
    const sentence = summarizeUserQuestionsView(view);
    expect(sentence).toContain('4 question(s) listée(s) — 3 ouverte(s), 1 close(s) — sur 2 lane(s)');
    expect(sentence).toContain('(2 CADUQUE, 2 INDÉTERMINÉE, 0 VIVANTE)');
    expect(sentence).not.toContain('question(s) ouverte(s) sur');
  });

  it('un champ de sonde hors norme est borné : la vue ne grossit pas', () => {
    const line = 'label:owner/repo#12 ' + 'x'.repeat(2_000_000);
    const view = formatUserQuestionsView(JSON.parse(probeJson(line)), 120);
    const probe = probesOf(view)['Q-S2'];
    expect(probe?.cause).toBe('reader-absent');
    expect(probe?.raw?.startsWith('label:owner/repo#12 xxxx')).toBe(true);
    expect(probe?.raw?.length).toBeLessThan(500);
    expect(probe?.raw?.endsWith('…[tronqué]')).toBe(true);
    expect(probe?.reason.length).toBeLessThan(600);
    expect(JSON.stringify(view).length).toBeLessThan(10_000);
  });
});

// === Le délai est borné, et vraiment ===

describe('resolveTimeoutMs — borne stricte', () => {
  it('expose le plafond du client MCP', () => {
    expect(userQuestionsModule.MAX_TIMEOUT_MS).toBe(900_000);
  });

  it('accepte la borne haute et refuse tout ce qui la dépasse', () => {
    expect(resolveTimeoutMs({ [TIMEOUT_ENV_VAR]: '900000' })).toBe(900_000);
    expect(resolveTimeoutMs({ [TIMEOUT_ENV_VAR]: '900001' })).toBe(DEFAULT_TIMEOUT_MS);
  });

  it('refuse une valeur qui n\'est pas un entier', () => {
    expect(resolveTimeoutMs({ [TIMEOUT_ENV_VAR]: '600000abc' })).toBe(DEFAULT_TIMEOUT_MS);
    expect(resolveTimeoutMs({ [TIMEOUT_ENV_VAR]: '1e6' })).toBe(DEFAULT_TIMEOUT_MS);
    expect(resolveTimeoutMs({ [TIMEOUT_ENV_VAR]: '1.5' })).toBe(DEFAULT_TIMEOUT_MS);
    expect(resolveTimeoutMs({ [TIMEOUT_ENV_VAR]: '0' })).toBe(DEFAULT_TIMEOUT_MS);
  });
});

// === Le lanceur : un délai tenu, une cause exacte ===

/** Un enfant factice : aucun processus, aucune écriture. */
interface FakeChild extends EventEmitter {
  stdout: NodeJS.ReadableStream;
  stderr: NodeJS.ReadableStream;
  kills: string[];
  kill(signal?: NodeJS.Signals | number): boolean;
}

function fakeChild(): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.stdout = new EventEmitter() as unknown as NodeJS.ReadableStream;
  child.stderr = new EventEmitter() as unknown as NodeJS.ReadableStream;
  child.kills = [];
  child.kill = (signal?: NodeJS.Signals | number): boolean => {
    child.kills.push(String(signal ?? 'SIGTERM'));
    return true;
  };
  return child;
}

describe('spawnCollectorRunner', () => {
  const scriptPath = path.join('D:', 'checkout', 'scripts', 'diagnostic', 'collect_open_user_questions.py');

  it('nomme le signal quand le collecteur est tué — ce n\'est pas un délai dépassé', async () => {
    const child = fakeChild();
    const promise = userQuestionsModule.spawnCollectorRunner({
      python: 'python',
      scriptPath,
      timeoutMs: 5_000,
      spawn: () => child,
    });
    child.emit('close', null, 'SIGSEGV');
    const result = await promise;
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.kind).toBe('collector-killed');
      expect(result.message).toContain('SIGSEGV');
      expect(result.message).toContain('pas un dépassement de délai');
    }
  });

  it('rend la sortie entière d\'un exit 1, au-delà de l\'extrait (#5722)', async () => {
    const child = fakeChild();
    const promise = userQuestionsModule.spawnCollectorRunner({
      python: 'python',
      scriptPath,
      timeoutMs: 5_000,
      spawn: () => child,
    });
    const view = collectorJson({ degraded_source: 'miroir G: (repli — store PG illisible)' });
    (child.stdout as unknown as EventEmitter).emit('data', Buffer.from(view, 'utf8'));
    (child.stderr as unknown as EventEmitter).emit('data', Buffer.from('store PG illisible — repli miroir', 'utf8'));
    child.emit('close', 1, null);
    const result = await promise;
    expect(result).toMatchObject({ ok: false, kind: 'exit-not-zero', exitCode: 1, stdout: view });
  });

  it('tue le collecteur à l\'échéance du délai', async () => {
    const child = fakeChild();
    child.kill = (signal?: NodeJS.Signals | number): boolean => {
      child.kills.push(String(signal ?? 'SIGTERM'));
      setImmediate(() => child.emit('close', null, 'SIGTERM'));
      return true;
    };
    const promise = userQuestionsModule.spawnCollectorRunner({
      python: 'python',
      scriptPath,
      timeoutMs: 20,
      killGraceMs: 20,
      spawn: () => child,
    });
    const result = await promise;
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.kind).toBe('timeout');
    }
    expect(child.kills).toEqual(['SIGTERM']);
  });

  it('résout malgré tout quand le collecteur ignore SIGTERM', async () => {
    const child = fakeChild();
    const promise = userQuestionsModule.spawnCollectorRunner({
      python: 'python',
      scriptPath,
      timeoutMs: 20,
      killGraceMs: 20,
      spawn: () => child,
    });
    const result = await promise;
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.kind).toBe('timeout');
      expect(result.message).toContain('SIGTERM');
      expect(result.message).toContain('SIGKILL');
    }
    expect(child.kills).toEqual(['SIGTERM', 'SIGKILL']);
    // Rien ne doit traîner derrière l'appel.
    expect(child.listenerCount('close')).toBe(0);
    expect(child.listenerCount('error')).toBe(0);
    expect((child.stdout as unknown as EventEmitter).listenerCount('data')).toBe(0);
  });

  it('nomme la sortie trop grosse au lieu d\'un échec de lancement', async () => {
    const child = fakeChild();
    const promise = userQuestionsModule.spawnCollectorRunner({
      python: 'python',
      scriptPath,
      timeoutMs: 5_000,
      spawn: () => child,
    });
    (child.stdout as unknown as EventEmitter).emit('data', Buffer.alloc(17 * 1024 * 1024, 0x61));
    const result = await promise;
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.kind).toBe('output-too-large');
      expect(result.message).toContain('16 Mio');
    }
    expect(child.kills).toContain('SIGKILL');
  });

  it('borne aussi stderr — comme `execFile` bornait les deux flux', async () => {
    const child = fakeChild();
    const promise = userQuestionsModule.spawnCollectorRunner({
      python: 'python',
      scriptPath,
      timeoutMs: 5_000,
      spawn: () => child,
    });
    (child.stderr as unknown as EventEmitter).emit('data', Buffer.alloc(17 * 1024 * 1024, 0x61));
    const result = await promise;
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.kind).toBe('output-too-large');
    }
    expect(child.kills).toContain('SIGKILL');
    // Rien ne doit traîner derrière l'appel.
    expect(child.listenerCount('close')).toBe(0);
    expect((child.stderr as unknown as EventEmitter).listenerCount('data')).toBe(0);
  });
});

// === Le bloc épinglé (collecteur de roo-extensions #5353) ===

describe('bloc épinglé', () => {
  it('ne dégrade rien tant que le collecteur n\'expose pas la clé', () => {
    const view = formatUserQuestionsView(JSON.parse(collectorJson()), 120);
    expect(view.provenance.pinned).toBeUndefined();
    expect(view.provenance.degraded).toBe(false);
    expect(view.provenance.lane_sources).toEqual({ live: 1, journal: 1 });
  });

  it('dégrade avec une cause nommée quand le bloc épinglé n\'est pas servi', () => {
    const raw = JSON.parse(collectorJson());
    raw.pinned = { served: false, reason: 'pinned-unreadable', count: 0, declarations: 0, lanes: 0, unread: [] };
    const view = formatUserQuestionsView(raw, 120);
    expect(view.provenance.degraded).toBe(true);
    expect(view.provenance.pinned?.served).toBe(false);
    expect(view.provenance.pinned?.reason).toBe('pinned-unreadable');
    const summary = summarizeUserQuestionsView(view);
    expect(summary).toContain('VUE DÉGRADÉE');
    expect(summary).toContain('pinned-unreadable');
  });

  it('compte les lanes venues d\'un bloc épinglé quand le collecteur l\'expose', () => {
    const raw = JSON.parse(collectorJson());
    raw.pinned = { served: true, reason: null, count: 3, declarations: 1, lanes: 1, unread: [] };
    raw.lanes[0].source = 'pinned';
    const view = formatUserQuestionsView(raw, 120);
    expect(view.provenance.pinned?.served).toBe(true);
    expect(view.provenance.degraded).toBe(false);
    expect(view.provenance.lane_sources.pinned).toBe(1);
  });

  it('dit la lecture partielle quand un bloc épinglé est illisible', () => {
    const raw = JSON.parse(collectorJson());
    raw.pinned = { served: true, reason: null, count: 3, declarations: 1, lanes: 2, unread: ['myia-po-2026|X'] };
    const view = formatUserQuestionsView(raw, 120);
    expect(view.provenance.degraded).toBe(true);
    expect(view.provenance.pinned?.unread).toEqual(['myia-po-2026|X']);
    expect(summarizeUserQuestionsView(view)).toContain('illisible');
  });
});

// === Schéma de l'outil ===

describe('DashboardArgsSchema — user_questions', () => {
  it('accepte l\'action sans type', () => {
    const result = DashboardArgsSchema.safeParse({ action: 'user_questions' });
    expect(result.success).toBe(true);
  });

  it('expose l\'action dans la valeur parsee', () => {
    const result = DashboardArgsSchema.safeParse({ action: 'user_questions' });
    expect(result.success).toBe(true);
    if (result.success) {
      expect((result.data as any).action).toBe('user_questions');
    }
  });

  it('nomme census parmi les actions qui peuvent omettre `type`', () => {
    const schema = dashboardToolMetadata.inputSchema as any;
    const description = schema.properties.type.description ?? '';
    expect(description).toContain('census');
    expect(description).toContain('user_questions');
  });
});
