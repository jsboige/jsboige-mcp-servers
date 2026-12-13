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
import * as path from 'path';
import { EventEmitter } from 'events';
import {
  COLLECTOR_ENV_VAR,
  DEFAULT_TIMEOUT_MS,
  PYTHON_ENV_VAR,
  TIMEOUT_ENV_VAR,
  collectUserQuestions,
  formatUserQuestionsView,
  resolveCollector,
  resolvePython,
  resolveTimeoutMs,
  summarizeUserQuestionsView,
  type CollectorRunner,
} from '../user-questions.js';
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
