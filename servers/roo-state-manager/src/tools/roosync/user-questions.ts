/**
 * Outil MCP : roosync_dashboard — action `user_questions`
 *
 * Vue transverse, en lecture seule, des questions posées au user (entrées
 * `ASK-USER` du dashboard `global`) — roo-extensions #5295, tranche 2.
 *
 * Un seul parseur. La grammaire des entrées et des questions reste celle de
 * `scripts/diagnostic/collect_open_user_questions.py` (#4821, #5104) : cette
 * action l'appelle en `--json` et ne fait que reformater sa sortie (décision
 * `myia-ai-01` du 12/12, chemin (a)). Rien n'est réécrit : l'entrée `ASK-USER`
 * de chaque lane reste l'unique état.
 *
 * Trois garanties, telles que la décision les pose :
 *   1. JAMAIS une liste vide qui se lise comme « zéro question » — python
 *      absent, collecteur introuvable, délai dépassé, exit ≠ 0 ou sortie
 *      illisible rendent un état DÉGRADÉ qui nomme la cause, sans vue ;
 *   2. la sortie dit d'où vient la vue (store PG ou miroir G:), telle que le
 *      collecteur la rapporte — un repli ou un journal non servi ne se lit
 *      jamais comme une vue complète ;
 *   3. le délai est borné.
 *
 * Limitation mesurée (12/12, fixture rejouée par le collecteur, sans réseau) :
 * sa sortie `--json` ne porte AUCUNE ligne de sonde — l'extrait d'une question
 * est tronqué à 90 caractères, et la ligne `sonde : …` placée sous la question
 * n'est pas reprise. L'action ne peut donc pas lire une sonde ici : chaque
 * question est rendue `INDÉTERMINÉE`, jamais `VIVANTE`.
 *
 * @module tools/roosync/user-questions
 */

import { execFile } from 'child_process';
import * as fsSync from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { maskSecretTextForPublication } from '@vibesync/core/utils/secret-redaction';
import { probeNotExposed, type ProbeCause, type ProbeVerdict } from '../../services/roosync/user-question-death-probe.js';

// ---------------------------------------------------------------------------
// Réglages
// ---------------------------------------------------------------------------

/** Chemin du collecteur, relatif à la racine du checkout roo-extensions. */
export const COLLECTOR_RELATIVE_PATH = path.join('scripts', 'diagnostic', 'collect_open_user_questions.py');

/** Surcharge du chemin du collecteur (chemin absolu du script). */
export const COLLECTOR_ENV_VAR = 'ROOSYNC_USER_QUESTIONS_COLLECTOR';
/** Surcharge de l'interpréteur python. */
export const PYTHON_ENV_VAR = 'ROOSYNC_USER_QUESTIONS_PYTHON';
/** Surcharge du délai borné, en millisecondes. */
export const TIMEOUT_ENV_VAR = 'ROOSYNC_USER_QUESTIONS_TIMEOUT_MS';

/**
 * Délai borné, par défaut.
 *
 * Fixé sur trois mesures du même collecteur sur myia-po-2024 le 12/12, en
 * moins de 70 minutes : 15,6 s (16:02Z), 158,8 s (17:12Z, siège calme),
 * 267,7 s (17:03Z, suite CI concurrente) — même vue, exit 0 chacune, sans
 * repli sur le miroir. Une seule mesure rapide ne fonde donc pas une borne
 * serrée : un défaut de 120 s coupait un collecteur sain sur un siège calme
 * (mesuré par cette action elle-même).
 *
 * Le temps se partage entre la lecture du store (un `list` puis un `read`
 * séquentiel par dashboard, 10 s chacun) et celle du journal (7 j, ~10 pages,
 * budget propre du collecteur : 600 s). Le défaut vaut ce budget : il laisse
 * au collecteur le temps de se dégrader lui-même (journal non servi) avant
 * d'être coupé, couvre 2,2× la mesure la plus lente, et reste sous le délai
 * que le canon `hc-claude-settings-2.0.0` donne au client MCP (900 s) — pour
 * que la cause nommée arrive avant l'abandon du client.
 */
export const DEFAULT_TIMEOUT_MS = 600_000;

/** Niveaux remontés depuis la racine du paquet serveur pour trouver le checkout. */
const MAX_ASCENT = 8;

/** Sortie du collecteur tolérée (mesuré : 78 Ko ; large marge). */
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;

/** Longueur gardée du début d'une sortie qui a causé un état dégradé. */
const HEAD_CHARS = 600;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type UserQuestionsDegradedCause =
  | 'python-missing'
  | 'collector-missing'
  | 'timeout'
  | 'exit-not-zero'
  | 'invalid-json'
  | 'spawn-error';

/** État dégradé : aucune vue n'est servie, la cause est nommée. */
export interface UserQuestionsDegraded {
  cause: UserQuestionsDegradedCause;
  /** Phrase simple : ce qui s'est passé, et par où le réparer. */
  detail: string;
  /** Ce que l'action a cherché à exécuter — lisible depuis un autre siège, sans relancer. */
  invocation: {
    python: string;
    pythonSource: 'env' | 'default';
    collector: string | null;
    collectorLookedFor: string;
    collectorSource: 'env' | 'derived';
    timeoutMs: number;
  };
  elapsedMs: number;
  /** Exit du collecteur quand il a tourné. */
  exitCode?: number;
  /** Début de sa sortie, secrets masqués ; absent si elle était vide. */
  outputHead?: string;
}

export interface UserQuestionProbeState {
  verdict: ProbeVerdict;
  /** Discriminant structuré de l'état de sonde : un appelant branch sur lui, jamais sur la phrase `reason`. */
  cause: ProbeCause;
  reason: string;
}

export interface UserQuestionItem {
  qid: string;
  age_days: number | null;
  /** Tel que le collecteur le rend (`open` | `closed`). */
  state: string;
  excerpt: string;
  probe: UserQuestionProbeState;
}

export interface UserQuestionsLane {
  lane: string;
  /** Le lien vers l'entrée `ASK-USER` de la lane. */
  entry: {
    dashboard: string;
    ts: string;
    age_days: number | null;
    /** `live` | `journal` — d'où le collecteur a lu l'entrée. */
    source: string | null;
  };
  locator: string;
  status: string | null;
  open: number;
  closed: number;
  unparsed_format: boolean;
  questions: UserQuestionItem[];
}

export interface UserQuestionsProvenance {
  source: 'store PG' | 'miroir G:';
  /** Le collecteur a servi une vue moins complète que celle du store. */
  degraded: boolean;
  /** Libellé du collecteur quand il a lui-même déclaré un repli. */
  label: string | null;
  journal: {
    read: boolean;
    served: boolean;
    reason: string | null;
    count: number;
    elapsed_s: number;
    pages: number | null;
    unserved: string[];
  };
  lane_sources: { live: number; journal: number };
}

export interface UserQuestionsView {
  generated_at: string;
  provenance: UserQuestionsProvenance;
  totals: {
    lanes: number;
    questions_listed: number;
    open: number;
    closed: number;
    vivante: number;
    caduque: number;
    indeterminee: number;
    off_global: number;
    unparsed_lanes: number;
    superseded_entries: number;
  };
  lanes: UserQuestionsLane[];
  off_global: Array<{ lane: string; dashboard: string; ts: string; age_days: number | null; excerpt: string }>;
  warnings: string[];
  elapsed_ms: number;
}

export type UserQuestionsOutcome =
  | { kind: 'served'; view: UserQuestionsView }
  | { kind: 'degraded'; degraded: UserQuestionsDegraded };

// ---------------------------------------------------------------------------
// Résolution (pure : l'environnement et l'existence des fichiers sont injectables)
// ---------------------------------------------------------------------------

/**
 * Racine du paquet serveur (`…/servers/roo-state-manager`) — même résultat
 * depuis `src/tools/roosync/` et depuis un vintage publié `build-<id>/tools/roosync/`.
 */
export function resolveServerPackageRoot(moduleUrl: string): string {
  return path.resolve(path.dirname(fileURLToPath(moduleUrl)), '..', '..', '..');
}

export interface CollectorResolution {
  /** `null` : introuvable. */
  scriptPath: string | null;
  lookedFor: string;
  source: 'env' | 'derived';
}

/**
 * Chemin du collecteur : la variable d'environnement d'abord, sinon déduit de
 * l'emplacement du serveur — `mcps/internal` est dans le checkout
 * roo-extensions, on remonte depuis la racine du paquet jusqu'au répertoire
 * qui porte `scripts/diagnostic/collect_open_user_questions.py`.
 */
export function resolveCollector(
  env: NodeJS.ProcessEnv,
  packageRoot: string,
  exists: (candidate: string) => boolean = fsSync.existsSync,
): CollectorResolution {
  const override = (env[COLLECTOR_ENV_VAR] ?? '').trim();
  if (override) {
    return { scriptPath: exists(override) ? override : null, lookedFor: override, source: 'env' };
  }
  let dir = packageRoot;
  for (let level = 0; level < MAX_ASCENT; level += 1) {
    const candidate = path.join(dir, COLLECTOR_RELATIVE_PATH);
    if (exists(candidate)) return { scriptPath: candidate, lookedFor: candidate, source: 'derived' };
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return { scriptPath: null, lookedFor: path.join(packageRoot, COLLECTOR_RELATIVE_PATH), source: 'derived' };
}

export interface PythonResolution {
  candidates: string[];
  source: 'env' | 'default';
}

/** Interpréteurs essayés dans l'ordre ; le premier qui démarre le collecteur est retenu. */
export function resolvePython(env: NodeJS.ProcessEnv): PythonResolution {
  const override = (env[PYTHON_ENV_VAR] ?? '').trim();
  if (override) return { candidates: [override], source: 'env' };
  return process.platform === 'win32'
    ? { candidates: ['python', 'python3'], source: 'default' }
    : { candidates: ['python3', 'python'], source: 'default' };
}

/** Valeur fausse, vide ou hors limite : le défaut. */
export function resolveTimeoutMs(env: NodeJS.ProcessEnv): number {
  const parsed = Number.parseInt((env[TIMEOUT_ENV_VAR] ?? '').trim(), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_TIMEOUT_MS;
}

// ---------------------------------------------------------------------------
// Exécution du collecteur
// ---------------------------------------------------------------------------

export interface CollectorRunOptions {
  python: string;
  scriptPath: string;
  timeoutMs: number;
}

export type CollectorRunFailureKind = 'python-missing' | 'timeout' | 'exit-not-zero' | 'spawn-error';

export type CollectorRunResult =
  | { ok: true; stdout: string }
  | { ok: false; kind: CollectorRunFailureKind; exitCode?: number; message: string; outputHead?: string };

export type CollectorRunner = (options: CollectorRunOptions) => Promise<CollectorRunResult>;

interface ExecFailure extends Error {
  code?: number | string;
  killed?: boolean;
  signal?: NodeJS.Signals | null;
  stdout?: string;
  stderr?: string;
}

/** Début d'une sortie, secrets masqués ; `undefined` si elle est vide. */
function headMasked(text: unknown): string | undefined {
  const cleaned = typeof text === 'string' ? maskSecretTextForPublication(text).trim() : '';
  if (!cleaned) return undefined;
  return cleaned.length > HEAD_CHARS ? `${cleaned.slice(0, HEAD_CHARS)}…` : cleaned;
}

/** Sens des exits du collecteur, tels que son `main()` les rend. */
function collectorExitMeaning(exitCode: number): string {
  if (exitCode === 1) return 'exception d\'import ou de transport côté organe';
  if (exitCode === 2) return 'instrument défaillant ou source absente : le collecteur refuse de rendre un verdict de fond';
  return 'motif inconnu de cette action';
}

function toRunFailure(error: ExecFailure, python: string, timeoutMs: number): CollectorRunResult {
  const outputHead = headMasked(error.stderr) ?? headMasked(error.stdout);
  if (error.code === 'ENOENT') {
    return {
      ok: false,
      kind: 'python-missing',
      message: `l'interpréteur « ${python} » n'est pas sur le PATH de ce siège (définir ${PYTHON_ENV_VAR})`,
    };
  }
  if (error.killed === true || error.signal != null) {
    return {
      ok: false,
      kind: 'timeout',
      message: `le collecteur n'a pas rendu sa vue en ${timeoutMs} ms (pour l'allonger : ${TIMEOUT_ENV_VAR})`,
    };
  }
  if (typeof error.code === 'number') {
    return {
      ok: false,
      kind: 'exit-not-zero',
      exitCode: error.code,
      message: `le collecteur a rendu exit ${error.code} — ${collectorExitMeaning(error.code)}`,
      outputHead,
    };
  }
  return {
    ok: false,
    kind: 'spawn-error',
    message: `le collecteur n'a pas pu être lancé : ${error.message}`,
    outputHead,
  };
}

function execFileText(
  command: string,
  args: string[],
  options: { timeout: number; maxBuffer: number; cwd: string },
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(command, args, { ...options, encoding: 'utf8', windowsHide: true }, (error, stdout, stderr) => {
      if (error) {
        reject(Object.assign(error, { stdout, stderr }));
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

/**
 * Lanceur réel — asynchrone : un `spawnSync` bloquerait tout le serveur
 * (tous les hôtes MCP) pendant la durée du collecteur.
 */
export const execFileCollectorRunner: CollectorRunner = async ({ python, scriptPath, timeoutMs }) => {
  // Répertoire de travail = la racine qui porte `scripts/` (même lancement
  // que depuis un shell du checkout) ; le dossier du script sinon.
  const repoRoot = path.resolve(scriptPath, '..', '..', '..');
  const cwd = fsSync.existsSync(repoRoot) ? repoRoot : path.dirname(scriptPath);
  try {
    const { stdout } = await execFileText(python, [scriptPath, '--json'], {
      timeout: timeoutMs,
      maxBuffer: MAX_OUTPUT_BYTES,
      cwd,
    });
    return { ok: true, stdout };
  } catch (error) {
    return toRunFailure(error as ExecFailure, python, timeoutMs);
  }
};

// ---------------------------------------------------------------------------
// Reformatage (pur)
// ---------------------------------------------------------------------------

const PROBE_NOT_READABLE_REASON =
  'sonde non lisible : la sortie --json du collecteur ne porte pas la ligne de sonde';

/**
 * État de sonde d'une question telle que la sortie du collecteur la sert.
 *
 * Toujours `INDÉTERMINÉE`, de cause `probe-not-exposed` : la vue que cette
 * action tient ne porte pas la ligne de sonde. Une question dont la sonde
 * n'est pas lisible n'est jamais présentée comme vivante.
 */
export function collectorQuestionProbeState(): UserQuestionProbeState {
  const evaluation = probeNotExposed(PROBE_NOT_READABLE_REASON);
  return { verdict: evaluation.state, cause: evaluation.cause, reason: evaluation.reason };
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : value == null ? '' : String(value);
}

function asNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function asCount(value: unknown): number {
  return asNumber(value) ?? 0;
}

function locatorOf(dashboard: string, lane: string, ts: string): string {
  return `${dashboard} · ${lane} · ${ts}`;
}

/**
 * Reformate la sortie `--json` du collecteur en vue servie par l'action.
 * Ne lit rien, ne calcule rien d'autre que des comptes et la provenance.
 */
export function formatUserQuestionsView(raw: unknown, elapsedMs: number): UserQuestionsView {
  const data = (raw ?? {}) as Record<string, unknown>;
  const lanesRaw = (Array.isArray(data.lanes) ? data.lanes : []) as Record<string, unknown>[];
  const offGlobalRaw = (Array.isArray(data.off_global) ? data.off_global : []) as Record<string, unknown>[];

  const lanes: UserQuestionsLane[] = [...lanesRaw]
    .sort((a, b) => (asString(a.lane) < asString(b.lane) ? -1 : asString(a.lane) > asString(b.lane) ? 1 : 0))
    .map((lane) => {
      const laneId = asString(lane.lane);
      const ts = asString(lane.entry_ts);
      const questionsRaw = (Array.isArray(lane.questions) ? lane.questions : []) as Record<string, unknown>[];
      return {
        lane: laneId,
        entry: {
          dashboard: 'global',
          ts,
          age_days: asNumber(lane.entry_age_days),
          source: lane.source == null ? null : asString(lane.source),
        },
        locator: locatorOf('global', laneId, ts),
        status: lane.status == null ? null : asString(lane.status),
        open: asCount(lane.question_count_open),
        closed: asCount(lane.question_count_closed),
        unparsed_format: lane.unparsed_format === true,
        questions: questionsRaw.map((question) => ({
          qid: asString(question.qid),
          age_days: asNumber(question.age_days),
          state: asString(question.state),
          excerpt: asString(question.excerpt),
          probe: collectorQuestionProbeState(),
        })),
      };
    });

  const label = typeof data.degraded_source === 'string' && data.degraded_source.trim() ? data.degraded_source : null;
  const journalRaw = (data.journal ?? null) as Record<string, unknown> | null;
  const read = journalRaw !== null;
  const served = read && journalRaw.served === true;
  const paged = (journalRaw?.paged ?? null) as Record<string, unknown> | null;
  const journalReason = read && !served
    ? asString(journalRaw.reason) || asString(journalRaw.instrument_error) || 'sans motif'
    : null;

  const questions = lanes.flatMap((lane) => lane.questions);
  const indeterminee = questions.filter((q) => q.probe.verdict === 'INDÉTERMINÉE').length;
  const offGlobal = offGlobalRaw.map((entry) => ({
    lane: asString(entry.lane),
    dashboard: asString(entry.dashboard),
    ts: asString(entry.ts),
    age_days: asNumber(entry.age_days),
    excerpt: asString(entry.excerpt),
  }));

  return {
    generated_at: asString(data.generated_at),
    provenance: {
      source: label !== null ? 'miroir G:' : 'store PG',
      degraded: label !== null || (read && !served),
      label,
      journal: {
        read,
        served,
        reason: journalReason,
        count: read ? asCount(journalRaw.count) : 0,
        elapsed_s: read ? asCount(journalRaw.elapsed_s) : 0,
        pages: paged ? asNumber(paged.global) : null,
        unserved: read && Array.isArray(journalRaw.unserved) ? journalRaw.unserved.map(asString) : [],
      },
      lane_sources: {
        live: lanes.filter((lane) => lane.entry.source === 'live').length,
        journal: lanes.filter((lane) => lane.entry.source === 'journal').length,
      },
    },
    totals: {
      lanes: lanes.length,
      questions_listed: questions.length,
      open: lanes.reduce((sum, lane) => sum + lane.open, 0),
      closed: lanes.reduce((sum, lane) => sum + lane.closed, 0),
      vivante: questions.filter((q) => q.probe.verdict === 'VIVANTE').length,
      caduque: questions.filter((q) => q.probe.verdict === 'CADUQUE').length,
      indeterminee,
      off_global: offGlobal.length,
      unparsed_lanes: lanes.filter((lane) => lane.unparsed_format).length,
      superseded_entries: asCount(data.superseded_entries),
    },
    lanes,
    off_global: offGlobal,
    warnings: (Array.isArray(data.warnings) ? data.warnings : []).map(asString),
    elapsed_ms: elapsedMs,
  };
}

/** La provenance et les comptes, en une phrase simple. */
export function summarizeUserQuestionsView(view: UserQuestionsView): string {
  const provenance = view.provenance;
  const defect = provenance.label
    ?? (provenance.journal.read && !provenance.journal.served
      ? `journal du global non servi (${provenance.journal.reason}) — vue vivante seule`
      : null);
  const head = defect
    ? `VUE DÉGRADÉE — ${defect} : ne pas la lire comme une vue complète. `
    : '';
  return head
    + `${view.totals.open} question(s) ouverte(s) sur ${view.totals.lanes} lane(s) `
    + `(${view.totals.caduque} CADUQUE, ${view.totals.indeterminee} INDÉTERMINÉE, ${view.totals.vivante} VIVANTE)`
    + ` — vue lue depuis le ${provenance.source}`
    + `, ${view.totals.unparsed_lanes} lane(s) au format non parsé`
    + `, ${view.totals.off_global} question(s) hors global`
    + ` — ${view.elapsed_ms} ms.`;
}

// ---------------------------------------------------------------------------
// Entrée du handler
// ---------------------------------------------------------------------------

/**
 * Sert la vue des questions posées au user : lance le collecteur et reformate
 * sa sortie, ou rend un état dégradé qui nomme la cause.
 */
export async function collectUserQuestions(
  options: {
    env?: NodeJS.ProcessEnv;
    packageRoot?: string;
    /** Injection de l'existence des fichiers — les tests n'écrivent rien sur disque. */
    exists?: (candidate: string) => boolean;
    runner?: CollectorRunner;
    now?: () => number;
  } = {},
): Promise<UserQuestionsOutcome> {
  const env = options.env ?? process.env;
  const startedAt = (options.now ?? Date.now)();
  const elapsed = () => (options.now ?? Date.now)() - startedAt;
  const python = resolvePython(env);
  const timeoutMs = resolveTimeoutMs(env);
  const collector = resolveCollector(
    env,
    options.packageRoot ?? resolveServerPackageRoot(import.meta.url),
    options.exists ?? fsSync.existsSync,
  );
  const runner = options.runner ?? execFileCollectorRunner;

  const degraded = (
    cause: UserQuestionsDegradedCause,
    detail: string,
    extra: { exitCode?: number; outputHead?: string } = {},
  ): UserQuestionsOutcome => ({
    kind: 'degraded',
    degraded: {
      cause,
      detail,
      invocation: {
        python: python.candidates.join(' | '),
        pythonSource: python.source,
        collector: collector.scriptPath,
        collectorLookedFor: collector.lookedFor,
        collectorSource: collector.source,
        timeoutMs,
      },
      elapsedMs: elapsed(),
      ...extra,
    },
  });

  if (collector.scriptPath === null) {
    return degraded(
      'collector-missing',
      `le collecteur est introuvable sur ce siège (« ${collector.lookedFor} »)`
        + ` — définir ${COLLECTOR_ENV_VAR} avec le chemin absolu de collect_open_user_questions.py`,
    );
  }

  // Un interpréteur absent n'est pas une cause définitive tant qu'il reste un
  // candidat ; elle le devient quand aucun n'a démarré.
  let lastFailure: CollectorRunResult | null = null;
  for (const candidate of python.candidates) {
    const result = await runner({ python: candidate, scriptPath: collector.scriptPath, timeoutMs });
    if (result.ok) {
      return parseCollectorOutput(result.stdout, elapsed(), degraded);
    }
    lastFailure = result;
    if (result.kind !== 'python-missing') break;
  }

  const failure = lastFailure as (CollectorRunResult & { ok: false }) | null;
  if (failure === null) {
    return degraded('spawn-error', "le collecteur n'a pas pu être lancé : aucun interpréteur à essayer");
  }
  const where = `python « ${failure.kind === 'python-missing' ? python.candidates.join(' | ') : python.candidates[0]} »`
    + ` + ${collector.scriptPath}`;
  return degraded(failure.kind, `${failure.message} (${where})`, {
    exitCode: failure.exitCode,
    outputHead: failure.outputHead,
  });
}

/** Une sortie qui ne se parse pas, ou sans liste `lanes`, est un état dégradé — jamais une vue vide. */
function parseCollectorOutput(
  stdout: string,
  elapsedMs: number,
  degraded: (cause: UserQuestionsDegradedCause, detail: string, extra?: { outputHead?: string }) => UserQuestionsOutcome,
): UserQuestionsOutcome {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return degraded(
      'invalid-json',
      `la sortie du collecteur n'est pas du JSON (${stdout.length} caractère(s) reçus)`,
      { outputHead: headMasked(stdout) },
    );
  }
  if (parsed === null || typeof parsed !== 'object' || !Array.isArray((parsed as Record<string, unknown>).lanes)) {
    return degraded('invalid-json', "la sortie du collecteur ne porte pas de liste `lanes`");
  }
  return { kind: 'served', view: formatUserQuestionsView(parsed, elapsedMs) };
}
