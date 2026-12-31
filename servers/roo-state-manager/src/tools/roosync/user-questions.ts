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
 *      seule exception (#5722) : exit 1 avec une vue qui se dit elle-même
 *      dégradée (`degraded_source`) — cette vue est servie, avec son label ;
 *   2. la sortie dit d'où vient la vue (store PG ou miroir G:), telle que le
 *      collecteur la rapporte — un repli, un journal non servi ou un bloc
 *      épinglé non servi ne se lisent jamais comme une vue complète ; une
 *      sortie qui ne dit rien de sa provenance ne se lit pas « store PG » non
 *      plus : la source est alors `null` et la vue est dégradée avec une cause
 *      nommée ;
 *   3. le délai est borné.
 *
 * Les sondes de mort (tranche « sondes typées ») se lisent dans
 * `question_text` — le texte de chaque question, tel que le collecteur le rend
 * depuis roo-extensions #5295. Un parseur par grammaire : celle des ENTRÉES
 * reste au collecteur, celle des SONDES au module
 * `user-question-death-probe`. Un collecteur qui ne rend pas `question_text`
 * donne `probe-not-exposed`, comme avant. Le RSM branche les lecteurs LOCAUX
 * (volet 2 de #5509, décision ai-01 19/12) : `file:` sous une racine déclarée
 * et `msg:` dans le journal PG du `global` — module
 * `local-probe-source`, construit par défaut par `collectUserQuestions`.
 * `pr:`, `issue:` et `label:` restent sans lecteur (aucun accès GitHub
 * interne, mesuré 12/12) : `INDÉTERMINÉE` de cause `reader-absent`. Une
 * question n'est jamais présentée `VIVANTE` sur un silence ou une panne de
 * source : `source-unreadable` et `source-error` rendent INDÉTERMINÉE.
 *
 * @module tools/roosync/user-questions
 */

import { spawn } from 'child_process';
import * as fsSync from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { createPublicationMasker, maskSecretTextForPublication } from '@vibesync/core/utils/secret-redaction';
import {
  evaluateDeathProbe,
  parseDeathProbe,
  peekDeathProbe,
  probeNotExposed,
  type ProbeCause,
  type ProbeEvaluation,
  type ProbeParseResult,
  type ProbeSource,
  type ProbeVerdict,
} from '../../services/roosync/user-question-death-probe.js';
import { createLocalProbeSource } from '../../services/roosync/local-probe-source.js';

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

/**
 * Plafond du délai — celui que le canon `hc-claude-settings-2.0.0` donne au
 * client MCP (900 s). Au-delà, la cause nommée n'arriverait jamais : le client
 * aurait déjà abandonné l'appel. Toute valeur hors de `[1, MAX_TIMEOUT_MS]`
 * retombe donc sur le défaut, qui reste sous ce plafond.
 */
export const MAX_TIMEOUT_MS = 900_000;

/** Niveaux remontés depuis la racine du paquet serveur pour trouver le checkout. */
const MAX_ASCENT = 8;

/**
 * Sortie du collecteur tolérée (mesuré sur myia-po-2024 le 13/12 : 76 Ko sans
 * les textes de questions, 225 Ko avec ; large marge).
 */
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;

/**
 * Grâce laissée au collecteur entre SIGTERM et SIGKILL. Un collecteur qui
 * ignore SIGTERM doit quand même finir : sans cette grâce, l'appel resterait
 * ouvert sur un enfant vivant.
 */
export const KILL_GRACE_MS = 5_000;

/** Longueur gardée du début d'une sortie qui a causé un état dégradé. */
const HEAD_CHARS = 600;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type UserQuestionsDegradedCause =
  | 'python-missing'
  | 'collector-missing'
  /** Le chemin désigné existe mais n'est pas le script (c'est un dossier). */
  | 'collector-not-a-file'
  | 'timeout'
  /** Le collecteur a été tué par un signal — ce n'est pas un délai dépassé. */
  | 'collector-killed'
  | 'exit-not-zero'
  | 'invalid-json'
  /** La sortie a dépassé la borne tolérée. */
  | 'output-too-large'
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
  /**
   * La ligne de sonde telle qu'écrite — présente dès que la question en porte
   * une qui se lit : un appelant sans lecteur sait ainsi quoi vérifier lui-même.
   */
  raw?: string;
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
    /** `live` | `journal` | `pinned` — d'où le collecteur a lu l'entrée. */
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
  /**
   * `null` : la sortie ne dit pas d'où vient la vue. Une vue sans provenance
   * ne se lit jamais « store PG » — c'est une vue dégradée, cause nommée.
   */
  source: 'store PG' | 'miroir G:' | null;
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
  /**
   * Bloc épinglé du `global` — exposé par le collecteur depuis roo-extensions
   * #5353. ABSENT tant que le collecteur ne l'expose pas : la forme de la
   * provenance ne change pas, et rien n'est dégradé sur simple absence.
   */
  pinned?: {
    served: boolean;
    reason: string | null;
    count: number;
    declarations: number;
    lanes: number;
    /** Blocs illisibles : une lecture partielle est dite, jamais comptée en silence. */
    unread: string[];
  };
  lane_sources: {
    live: number;
    journal: number;
    /** N'existe que si le collecteur expose le bloc épinglé. */
    pinned?: number;
  };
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
  /** Le chemin existe mais n'est pas un fichier (c'est un dossier). */
  notAFile: boolean;
}

/**
 * Un chemin existe ET est un fichier. Un dossier n'est pas le script : python
 * l'exécuterait et rendrait exit 1, « exception d'import ou de transport » —
 * une cause qui ne dit rien du vrai problème.
 */
function defaultIsFile(candidate: string): boolean {
  try {
    return fsSync.existsSync(candidate) && fsSync.statSync(candidate).isFile();
  } catch {
    return false;
  }
}

/**
 * Chemin du collecteur : la variable d'environnement d'abord, sinon déduit de
 * l'emplacement du serveur — `mcps/internal` est dans le checkout
 * roo-extensions, on remonte depuis la racine du paquet jusqu'au répertoire
 * qui porte `scripts/diagnostic/collect_open_user_questions.py`.
 *
 * L'existence ne suffit pas : un dossier qui porte le nom du script est
 * refusé ici (`notAFile`), pour que la cause nommée dise « dossier » et non
 * « exception d'import côté organe ».
 */
export function resolveCollector(
  env: NodeJS.ProcessEnv,
  packageRoot: string,
  exists: (candidate: string) => boolean = fsSync.existsSync,
  isFile: (candidate: string) => boolean = defaultIsFile,
): CollectorResolution {
  const override = (env[COLLECTOR_ENV_VAR] ?? '').trim();
  if (override) {
    if (!exists(override)) return { scriptPath: null, lookedFor: override, source: 'env', notAFile: false };
    if (!isFile(override)) return { scriptPath: null, lookedFor: override, source: 'env', notAFile: true };
    return { scriptPath: override, lookedFor: override, source: 'env', notAFile: false };
  }
  let dir = packageRoot;
  let notAFile = false;
  for (let level = 0; level < MAX_ASCENT; level += 1) {
    const candidate = path.join(dir, COLLECTOR_RELATIVE_PATH);
    if (exists(candidate)) {
      if (isFile(candidate)) return { scriptPath: candidate, lookedFor: candidate, source: 'derived', notAFile: false };
      notAFile = true;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return { scriptPath: null, lookedFor: path.join(packageRoot, COLLECTOR_RELATIVE_PATH), source: 'derived', notAFile };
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

/**
 * Valeur fausse, vide ou hors limite : le défaut.
 *
 * Parsing ENTIER STRICT : uniquement des chiffres (`600000abc`, `1e6`, `1.5`,
 * `-5` sont tous refusés — `parseInt` en aurait gardé un préfixe trompeur),
 * et une borne haute `MAX_TIMEOUT_MS` (900 s, plafond du client MCP). Toute
 * valeur hors de `[1, MAX_TIMEOUT_MS]` retombe sur `DEFAULT_TIMEOUT_MS`.
 */
export function resolveTimeoutMs(env: NodeJS.ProcessEnv): number {
  const raw = (env[TIMEOUT_ENV_VAR] ?? '').trim();
  if (!/^\d+$/.test(raw)) return DEFAULT_TIMEOUT_MS;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed <= 0 || parsed > MAX_TIMEOUT_MS) return DEFAULT_TIMEOUT_MS;
  return parsed;
}

// ---------------------------------------------------------------------------
// Exécution du collecteur
// ---------------------------------------------------------------------------

export interface CollectorRunOptions {
  python: string;
  scriptPath: string;
  timeoutMs: number;
  /** Injection du `spawn` — les tests n'écrivent rien sur disque. */
  spawn?: SpawnFn;
  /** Grâce laissée au collecteur entre SIGTERM et SIGKILL. */
  killGraceMs?: number;
}

export type CollectorRunFailureKind =
  | 'python-missing'
  | 'timeout'
  | 'collector-killed'
  | 'exit-not-zero'
  | 'output-too-large'
  | 'spawn-error';

export type CollectorRunResult =
  | { ok: true; stdout: string }
  | {
    ok: false;
    kind: CollectorRunFailureKind;
    exitCode?: number;
    message: string;
    outputHead?: string;
    /** Sortie entière d'un exit ≠ 0 : le collecteur peut y avoir écrit sa vue (#5722). */
    stdout?: string;
  };

export type CollectorRunner = (options: CollectorRunOptions) => Promise<CollectorRunResult>;

/**
 * Enfant d'un `spawn` — le strict nécessaire pour piloter le collecteur, et
 * pour le rejouer en test (enfant factice : aucun processus, aucune écriture).
 */
export interface CollectorChild {
  stdout: NodeJS.ReadableStream | null;
  stderr: NodeJS.ReadableStream | null;
  on(event: string, listener: (...args: any[]) => void): unknown;
  kill(signal?: NodeJS.Signals | number): boolean;
  removeAllListeners?(event?: string): unknown;
}

export type SpawnFn = (
  command: string,
  args: string[],
  options: { cwd: string; windowsHide: boolean },
) => CollectorChild;

interface ExecFailure extends Error {
  code?: number | string;
  killed?: boolean;
  signal?: NodeJS.Signals | null;
  stdout?: string;
  stderr?: string;
  /** Le collecteur a ignoré SIGTERM : il a fallu SIGKILL. */
  ignoredSigterm?: boolean;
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

/**
 * Un échec d'exécution, avec sa cause nommée.
 *
 * Un délai dépassé est un cas particulier : c'est NOUS qui avons tué
 * l'enfant (`killed === true`). Un collecteur tué par un autre signal n'est
 * pas un dépassement de délai — le dire, sinon la cause nommée ment sur la
 * cause réelle.
 */
function toRunFailure(error: ExecFailure, python: string, timeoutMs: number): CollectorRunResult {
  const outputHead = headMasked(error.stderr) ?? headMasked(error.stdout);
  if (error.code === 'ENOENT') {
    return {
      ok: false,
      kind: 'python-missing',
      message: `l'interpréteur « ${python} » n'est pas sur le PATH de ce siège (définir ${PYTHON_ENV_VAR})`,
    };
  }
  if (error.killed === true) {
    return {
      ok: false,
      kind: 'timeout',
      message: error.ignoredSigterm === true
        ? `le collecteur n'a pas rendu sa vue en ${timeoutMs} ms et a ignoré SIGTERM : il a été tué de force (SIGKILL) (pour l'allonger : ${TIMEOUT_ENV_VAR})`
        : `le collecteur n'a pas rendu sa vue en ${timeoutMs} ms (pour l'allonger : ${TIMEOUT_ENV_VAR})`,
    };
  }
  if (error.signal != null) {
    return {
      ok: false,
      kind: 'collector-killed',
      message: `le collecteur a été tué par ${error.signal} — ce n'est pas un dépassement de délai`,
    };
  }
  if (typeof error.code === 'number') {
    return {
      ok: false,
      kind: 'exit-not-zero',
      exitCode: error.code,
      message: `le collecteur a rendu exit ${error.code} — ${collectorExitMeaning(error.code)}`,
      outputHead,
      stdout: error.stdout,
    };
  }
  return {
    ok: false,
    kind: 'spawn-error',
    message: `le collecteur n'a pas pu être lancé : ${error.message}`,
    outputHead,
  };
}

const defaultSpawn: SpawnFn = (command, args, options) =>
  spawn(command, args, { cwd: options.cwd, windowsHide: options.windowsHide }) as unknown as CollectorChild;

/**
 * Lanceur réel — asynchrone : un `spawnSync` bloquerait tout le serveur
 * (tous les hôtes MCP) pendant la durée du collecteur.
 *
 * `spawn` et non `execFile` : l'option `timeout` d'`execFile` envoie SIGTERM
 * et abandonne — un collecteur qui l'ignore resterait vivant et la promesse
 * ne se résoudrait jamais. Ici le délai est une promesse tenue : SIGTERM à
 * l'échéance, SIGKILL après la grâce, et l'appel se résout dans TOUS les cas
 * (succès, erreur, délai). Aucun enfant ne survit à l'appel, et les
 * écouteurs sont retirés dans tous les cas — rien ne traîne derrière.
 */
export const spawnCollectorRunner: CollectorRunner = async (options) => {
  const { python, scriptPath, timeoutMs } = options;
  const spawnFn = options.spawn ?? defaultSpawn;
  const graceMs = options.killGraceMs ?? KILL_GRACE_MS;
  // Répertoire de travail = la racine qui porte `scripts/` (même lancement
  // que depuis un shell du checkout) ; le dossier du script sinon.
  const repoRoot = path.resolve(scriptPath, '..', '..', '..');
  const cwd = fsSync.existsSync(repoRoot) ? repoRoot : path.dirname(scriptPath);

  return new Promise<CollectorRunResult>((resolve) => {
    let child: CollectorChild;
    try {
      child = spawnFn(python, [scriptPath, '--json'], { cwd, windowsHide: true });
    } catch (error) {
      resolve(toRunFailure(error as ExecFailure, python, timeoutMs));
      return;
    }

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    // La borne couvre les DEUX flux : `execFile` bornait `stdout` et `stderr`
    // ensemble (`maxBuffer`) ; un `stderr` sans borne ferait grandir l'hôte.
    let streamBytes = 0;
    let settled = false;
    let timedOut = false;
    let timeoutTimer: NodeJS.Timeout | undefined;
    let graceTimer: NodeJS.Timeout | undefined;

    const finish = (result: CollectorRunResult): void => {
      if (settled) return;
      settled = true;
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (graceTimer) clearTimeout(graceTimer);
      child.stdout?.removeAllListeners?.('data');
      child.stderr?.removeAllListeners?.('data');
      child.removeAllListeners?.('close');
      child.removeAllListeners?.('error');
      resolve(result);
    };

    const exceedsBound = (chunk: Buffer): boolean => {
      streamBytes += chunk.length;
      if (streamBytes <= MAX_OUTPUT_BYTES) return false;
      // Une sortie plus grosse que la borne n'est pas un échec de lancement :
      // c'est une sortie trop grosse, et elle se dit.
      child.kill('SIGKILL');
      finish({
        ok: false,
        kind: 'output-too-large',
        message: `la sortie du collecteur a dépassé la borne de ${MAX_OUTPUT_BYTES} octets (16 Mio)`,
      });
      return true;
    };

    const onStdout = (chunk: Buffer): void => {
      if (exceedsBound(chunk)) return;
      stdoutChunks.push(chunk);
    };

    const onStderr = (chunk: Buffer): void => {
      if (exceedsBound(chunk)) return;
      stderrChunks.push(chunk);
    };

    const onClose = (code: number | null, signal: NodeJS.Signals | null): void => {
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8');
      if (timedOut) {
        finish(toRunFailure(
          Object.assign(new Error('delai depasse'), { killed: true, stdout, stderr }),
          python,
          timeoutMs,
        ));
        return;
      }
      if (signal != null) {
        finish(toRunFailure(
          Object.assign(new Error(`signal ${signal}`), { signal, stdout, stderr }),
          python,
          timeoutMs,
        ));
        return;
      }
      if (code === null) {
        finish({
          ok: false,
          kind: 'spawn-error',
          message: "le collecteur s'est terminé sans code de sortie",
          outputHead: headMasked(stderr) ?? headMasked(stdout),
        });
        return;
      }
      if (code !== 0) {
        finish(toRunFailure(
          Object.assign(new Error(`exit ${code}`), { code, stdout, stderr }),
          python,
          timeoutMs,
        ));
        return;
      }
      finish({ ok: true, stdout });
    };

    const onError = (error: ExecFailure): void => {
      finish(toRunFailure(error, python, timeoutMs));
    };

    child.stdout?.on('data', onStdout);
    child.stderr?.on('data', onStderr);
    child.on('close', onClose);
    child.on('error', onError);

    timeoutTimer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      graceTimer = setTimeout(() => {
        // Le collecteur a ignoré SIGTERM : on le tue de force, et l'appel se
        // résout malgré tout — un enfant vivant ne doit pas pouvoir garder
        // l'appel ouvert.
        child.kill('SIGKILL');
        finish(toRunFailure(
          Object.assign(new Error('delai depasse'), { killed: true, ignoredSigterm: true }),
          python,
          timeoutMs,
        ));
      }, graceMs);
    }, timeoutMs);
  });
};

// ---------------------------------------------------------------------------
// Reformatage (pur)
// ---------------------------------------------------------------------------

const PROBE_NOT_READABLE_REASON =
  'sonde non lisible : la sortie --json du collecteur ne porte pas le texte de la question'
  + ' (collecteur sans `question_text`, antérieur à roo-extensions #5295)';

/**
 * Borne d'un champ de sonde servi (`probe.reason`, `probe.raw`). Une ligne de
 * sonde hors norme ne grossit pas la vue : revue indépendante du 13/12, une
 * ligne de 2 000 000 de caractères servait une vue de 4 Mo — la ligne deux
 * fois, dans `raw` et dans la phrase.
 */
const PROBE_FIELD_MAX_CHARS = 400;
const PROBE_FIELD_ELLIPSIS = ' …[tronqué]';

/** Le champ tel quel, ou coupé et marqué quand il dépasse la borne. */
function servedProbeField(value: string): string {
  return value.length <= PROBE_FIELD_MAX_CHARS
    ? value
    : value.slice(0, PROBE_FIELD_MAX_CHARS) + PROBE_FIELD_ELLIPSIS;
}

function probeState(evaluation: ProbeEvaluation, raw?: string): UserQuestionProbeState {
  const state: UserQuestionProbeState = {
    verdict: evaluation.state,
    cause: evaluation.cause,
    reason: evaluation.reason,
  };
  return raw === undefined ? state : { ...state, raw };
}

function rawOf(parsed: ProbeParseResult): string | undefined {
  return parsed.status === 'parsed' ? parsed.probe.raw : undefined;
}

/**
 * Le texte que la grammaire lit pour une question du collecteur. Pour une
 * question posée en tableau (sa première ligne est une rangée) : la rangée
 * seule. Le collecteur range sous la dernière rangée d'un tableau toutes
 * les lignes qui la suivent, et une rangée porte une question par issue :
 * une sonde écrite dessous ne dit pas laquelle elle vise. Sans cette borne,
 * toutes les questions d'une rangée lisaient la même sonde (revue
 * indépendante du 13/12).
 */
function textReadForProbe(questionText: string): string {
  const lineEnd = questionText.indexOf('\n');
  const firstLine = lineEnd === -1 ? questionText : questionText.slice(0, lineEnd);
  return firstLine.trimStart().startsWith('|') ? firstLine : questionText;
}

/**
 * La sonde d'une question du collecteur, ou `undefined` quand le collecteur
 * ne rend pas son texte (`question_text`) : la vue n'a alors rien à lire.
 */
function parseCollectorProbe(question: Record<string, unknown>): ProbeParseResult | undefined {
  const text = question.question_text;
  return typeof text === 'string' ? parseDeathProbe(textReadForProbe(text)) : undefined;
}

/**
 * État de sonde d'une question telle que la sortie du collecteur la sert,
 * décidé sans aucun lecteur de source — l'état SANS source (tests ; formes
 * sans lecteur local : `pr:`, `issue:`, `label:`, aucun accès GitHub interne,
 * mesuré 12/12) :
 *
 * - `probe-not-exposed` : le collecteur ne rend pas `question_text` ;
 * - `probe-absent` : la question ne porte pas de ligne de sonde — ou elle est
 *   posée en tableau, où une sonde n'en vise aucune en particulier ;
 * - `probe-malformed` : sa ligne de sonde ne respecte pas la grammaire ;
 * - `reader-absent` : la sonde se lit (la vue en rend la ligne, `raw`), mais
 *   rien ici ne peut lire sa source.
 *
 * Dans les quatre cas la question est `INDÉTERMINÉE` : une sonde illisible
 * n'est jamais présentée comme vivante.
 */
export function collectorQuestionProbeState(question: Record<string, unknown>): UserQuestionProbeState {
  const parsed = parseCollectorProbe(question);
  if (parsed === undefined) return probeState(probeNotExposed(PROBE_NOT_READABLE_REASON));
  return probeState(peekDeathProbe(parsed), rawOf(parsed));
}

/**
 * États de sonde évalués contre une source, rangés par enregistrement de
 * question du collecteur : `formatUserQuestionsView` retrouve chacun sans
 * seconde lecture de la sortie.
 */
export type QuestionProbeStates = Map<object, UserQuestionProbeState>;

/**
 * Évalue la sonde de chaque question de la sortie du collecteur contre une
 * source injectée — la lecture que `collectorQuestionProbeState` ne fait pas.
 * `evaluateDeathProbe` ne lève jamais : un lecteur muet, mal formé ou qui
 * lève rend `INDÉTERMINÉE` avec sa cause.
 *
 * Un lecteur qui ne rend jamais la main retient l'appel : une source branchée
 * en production borne ses lectures.
 */
async function evaluateCollectorQuestionProbes(
  raw: unknown,
  source: ProbeSource,
): Promise<QuestionProbeStates> {
  const states: QuestionProbeStates = new Map();
  const data = isRecord(raw) ? raw : {};
  const lanesRaw = Array.isArray(data.lanes) ? data.lanes : [];
  for (const lane of lanesRaw.filter(isRecord)) {
    const questionsRaw = Array.isArray(lane.questions) ? lane.questions : [];
    for (const question of questionsRaw.filter(isQuestion)) {
      const parsed = parseCollectorProbe(question);
      if (parsed === undefined) {
        states.set(question, collectorQuestionProbeState(question));
        continue;
      }
      states.set(question, probeState(await evaluateDeathProbe(parsed, source), rawOf(parsed)));
    }
  }
  return states;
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

/** Une entrée de la sortie du collecteur : un objet, ou rien de lisible. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Une question telle que le collecteur la sert : une entrée qui porte un
 * `qid`. Un objet sans `qid` (vide, ou réduit à un état) n'est pas une
 * question : listé, il se lirait comme une question sans nom (remarque 2 de
 * la revue du 13/12 sur ms#2160). Il compte comme illisible.
 */
function isQuestion(value: unknown): value is Record<string, unknown> {
  return isRecord(value) && typeof value.qid === 'string' && value.qid.trim() !== '';
}

/**
 * Reformate la sortie `--json` du collecteur en vue servie par l'action.
 * Ne lit rien, ne calcule rien d'autre que des comptes et la provenance.
 *
 * Une entrée illisible (`null`, une chaîne, un nombre) ne fait pas tomber la
 * vue entière : elle est IGNORÉE, et COMPTÉE — un compte qui ne ment pas en
 * silence. Les questions illisibles sont annoncées dans `warnings`.
 *
 * Les extraits et les avertissements passent par le masqueur de publication :
 * un jeton glissé dans un extrait ne doit pas être servi tel quel. Les états
 * de sonde aussi : leur phrase et leur ligne (`raw`) reprennent du texte libre
 * de la question (un label, un chemin).
 *
 * `probeStates` (source injectée) remplace l'état sans lecteur de chaque
 * question qu'il couvre ; une question qu'il ne couvre pas garde
 * `collectorQuestionProbeState`.
 */
export function formatUserQuestionsView(
  raw: unknown,
  elapsedMs: number,
  probeStates?: QuestionProbeStates,
): UserQuestionsView {
  const data = (raw ?? {}) as Record<string, unknown>;
  const lanesRaw = Array.isArray(data.lanes) ? data.lanes : [];
  const offGlobalRaw = Array.isArray(data.off_global) ? data.off_global : [];

  const mask = createPublicationMasker();
  // Masqué d'abord, borné ensuite : un jeton coupé avant d'être masqué ne
  // serait plus reconnu par le masqueur.
  const probeOf = (question: Record<string, unknown>): UserQuestionProbeState => {
    const state = probeStates?.get(question) ?? collectorQuestionProbeState(question);
    return {
      verdict: state.verdict,
      cause: state.cause,
      reason: servedProbeField(mask(state.reason)),
      ...(state.raw === undefined ? {} : { raw: servedProbeField(mask(state.raw)) }),
    };
  };

  const laneRecords = lanesRaw.filter(isRecord);
  const invalidLanes = lanesRaw.length - laneRecords.length;
  const offGlobalRecords = offGlobalRaw.filter(isRecord);
  const invalidOffGlobal = offGlobalRaw.length - offGlobalRecords.length;

  const lanes: UserQuestionsLane[] = [];
  let invalidQuestions = 0;
  for (const lane of [...laneRecords].sort((a, b) => (asString(a.lane) < asString(b.lane) ? -1 : asString(a.lane) > asString(b.lane) ? 1 : 0))) {
    const laneId = asString(lane.lane);
    const ts = asString(lane.entry_ts);
    const questionsRaw = Array.isArray(lane.questions) ? lane.questions : [];
    const questionRecords = questionsRaw.filter(isQuestion);
    invalidQuestions += questionsRaw.length - questionRecords.length;
    lanes.push({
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
      questions: questionRecords.map((question) => ({
        qid: asString(question.qid),
        age_days: asNumber(question.age_days),
        state: asString(question.state),
        excerpt: mask(asString(question.excerpt)),
        probe: probeOf(question),
      })),
    });
  }

  // --- Provenance : ce que la sortie DIT de sa source ------------------------
  // La sortie ne porte `degraded_source` que si le collecteur a lui-même
  // déclaré un repli (miroir G:). Son absence ne prouve PAS « store PG » :
  // sans bloc `journal` non plus, la sortie ne dit rien d'où vient la vue —
  // et une vue sans provenance ne se lit jamais comme une vue complète.
  const degradedSourceRaw = data.degraded_source;
  const hasDegradedSource = Object.prototype.hasOwnProperty.call(data, 'degraded_source');
  const degradedSourceLabel = typeof degradedSourceRaw === 'string' && degradedSourceRaw.trim()
    ? degradedSourceRaw.trim()
    : null;
  const journalRaw = (data.journal ?? null) as Record<string, unknown> | null;
  const read = journalRaw !== null;
  const served = read && journalRaw.served === true;
  const paged = (journalRaw?.paged ?? null) as Record<string, unknown> | null;
  const journalReason = read && !served
    ? asString(journalRaw.reason) || asString(journalRaw.instrument_error) || 'sans motif'
    : null;

  let source: 'store PG' | 'miroir G:' | null;
  let label: string | null;
  if (degradedSourceLabel !== null) {
    source = 'miroir G:';
    label = degradedSourceLabel;
  } else if (hasDegradedSource && typeof degradedSourceRaw !== 'string') {
    source = null;
    label = 'provenance illisible : la sortie porte une clé `degraded_source` qui n\'est pas un libellé';
  } else if (read) {
    // Le bloc `journal` a été lu : c'est la preuve que le store a répondu.
    source = 'store PG';
    label = null;
  } else {
    source = null;
    label = 'provenance absente : la sortie ne dit pas d\'où vient la vue';
  }

  // --- Bloc épinglé (collecteur de roo-extensions #5353) ---------------------
  // La clé peut être ABSENTE (avant #5353) : rien ne change, rien n'est
  // dégradé. Quand elle est présente, un bloc non servi OU illisible rend la
  // lecture PARTIELLE : la vue est dégradée avec une cause nommée, et les
  // blocs illisibles sont rendus dans la vue (jamais comptés en silence).
  const pinnedPresent = Object.prototype.hasOwnProperty.call(data, 'pinned');
  const pinnedRecord = isRecord(data.pinned) ? data.pinned : null;
  const pinned: UserQuestionsProvenance['pinned'] = pinnedPresent
    ? {
      served: pinnedRecord !== null && pinnedRecord.served === true,
      reason: pinnedRecord === null
        ? 'bloc épinglé illisible'
        : (asString(pinnedRecord.reason) || null),
      count: pinnedRecord === null ? 0 : asCount(pinnedRecord.count),
      declarations: pinnedRecord === null ? 0 : asCount(pinnedRecord.declarations),
      lanes: pinnedRecord === null ? 0 : asCount(pinnedRecord.lanes),
      unread: pinnedRecord !== null && Array.isArray(pinnedRecord.unread)
        ? pinnedRecord.unread.map(asString)
        : [],
    }
    : undefined;
  const pinnedDegraded = pinned !== undefined && (!pinned.served || pinned.unread.length > 0);

  const questions = lanes.flatMap((lane) => lane.questions);
  const indeterminee = questions.filter((q) => q.probe.verdict === 'INDÉTERMINÉE').length;
  const offGlobal = offGlobalRecords.map((entry) => ({
    lane: asString(entry.lane),
    dashboard: asString(entry.dashboard),
    ts: asString(entry.ts),
    age_days: asNumber(entry.age_days),
    excerpt: mask(asString(entry.excerpt)),
  }));

  const collectorWarnings = (Array.isArray(data.warnings) ? data.warnings : []).map((warning) => mask(asString(warning)));

  return {
    generated_at: asString(data.generated_at),
    provenance: {
      source,
      degraded: label !== null || (read && !served) || pinnedDegraded || source === null,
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
      ...(pinned !== undefined ? { pinned } : {}),
      lane_sources: {
        live: lanes.filter((lane) => lane.entry.source === 'live').length,
        journal: lanes.filter((lane) => lane.entry.source === 'journal').length,
        // Le bucket `pinned` n'existe que si le collecteur expose le bloc
        // épinglé : tant que la clé est absente, la forme ne change pas.
        ...(pinned !== undefined
          ? { pinned: lanes.filter((lane) => lane.entry.source === 'pinned').length }
          : {}),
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
      // Une lane illisible compte comme une lane au format non parsé : elle
      // n'est pas dans la vue, elle doit se voir dans les comptes.
      unparsed_lanes: lanes.filter((lane) => lane.unparsed_format).length + invalidLanes,
      superseded_entries: asCount(data.superseded_entries),
    },
    lanes,
    off_global: offGlobal,
    warnings: [
      ...collectorWarnings,
      ...(invalidQuestions > 0 ? [`${invalidQuestions} question(s) illisible(s) ignorée(s)`] : []),
      ...(invalidOffGlobal > 0 ? [`${invalidOffGlobal} question(s) hors global illisible(s) ignorée(s)`] : []),
    ],
    elapsed_ms: elapsedMs,
  };
}

/** La provenance et les comptes, en une phrase simple. */
export function summarizeUserQuestionsView(view: UserQuestionsView): string {
  const provenance = view.provenance;
  const defects: string[] = [];
  if (provenance.label !== null) defects.push(provenance.label);
  if (provenance.journal.read && !provenance.journal.served) {
    defects.push(`journal du global non servi (${provenance.journal.reason}) — vue vivante seule`);
  }
  if (provenance.pinned !== undefined) {
    if (!provenance.pinned.served) {
      defects.push(`bloc épinglé non servi (${provenance.pinned.reason ?? 'sans motif'}) — registre hors global incomplet`);
    }
    if (provenance.pinned.unread.length > 0) {
      defects.push(`${provenance.pinned.unread.length} bloc(s) épinglé(s) illisible(s) — lecture partielle`);
    }
  }
  const head = defects.length > 0
    ? `VUE DÉGRADÉE — ${defects.join(' ; ')} : ne pas la lire comme une vue complète. `
    : '';
  // Une vue sans provenance ne s'écrit pas « vue lue depuis le store PG ».
  const origin = provenance.source === null
    ? 'provenance inconnue (la sortie ne dit pas d\'où vient la vue)'
    : `vue lue depuis le ${provenance.source}`;
  // Les comptes de verdict portent sur les questions LISTÉES, ouvertes et
  // closes ; `open` et `closed` sont les comptes du collecteur. La phrase
  // dit les trois : « N ouvertes (X CADUQUE…) » se lisait comme un partage
  // des ouvertes — faux dès qu'une question close est listée (revue du 13/12).
  return head
    + `${view.totals.questions_listed} question(s) listée(s) — ${view.totals.open} ouverte(s), ${view.totals.closed} close(s) — `
    + `sur ${view.totals.lanes} lane(s) `
    + `(${view.totals.caduque} CADUQUE, ${view.totals.indeterminee} INDÉTERMINÉE, ${view.totals.vivante} VIVANTE)`
    + ` — ${origin}`
    + `, ${view.totals.unparsed_lanes} lane(s) au format non parsé`
    + `, ${view.totals.off_global} question(s) hors global`
    + ` — ${view.elapsed_ms} ms.`;
}

// ---------------------------------------------------------------------------
// Lecture bornée (roo-extensions #5342, case 2)
// ---------------------------------------------------------------------------

/**
 * #5342 — budget en caractères d'une lecture `user_questions`, par défaut.
 *
 * L'action n'a pas de forme markdown : ce défaut vaut pour TOUTE lecture —
 * `read` ne borne que la sienne. Sans borne, la vue partait entière (68 439
 * caractères sur 46 lanes, mesuré sur `myia-po-2024` le 31/12).
 *
 * Le double du défaut markdown de `read` (`DEFAULT_READ_INTERCOM_CHARS`),
 * pour une raison mesurée : chaque page coûte un lancer du collecteur
 * (3,99 s puis 18,6 s, deux lancers sur ce siège le 31/12 ; 15,6 à 267,7 s le
 * 12/12). Sur la vue mesurée, 8 000 donnent 13 pages, 16 000 en donnent 6.
 * `maxChars: 0` sert tout ; un plafond plus bas (`lanesFrom` + `maxChars`)
 * lit une seule lane.
 */
export const DEFAULT_USER_QUESTIONS_CHARS = 16_000;

/** #5342 — lanes restantes nommées dans le bloc `truncation` ; au-delà, leur seul compte. */
export const MAX_LISTED_REMAINING_LANES = 40;

export interface UserQuestionsPageArgs {
  maxChars?: number;
  /** Première lane servie (son id, inclus) : le pointeur `resume` d'une lecture coupée. */
  lanesFrom?: string;
}

/**
 * #5342 — ce qu'une lecture `user_questions` laisse hors de sa réponse.
 *
 * Présent dès que `lanes` ne porte pas toute la liste, et placé AVANT la vue :
 * une sortie coupée garde ses premières clés (#5042). `earlierLanes +
 * servedLanes + remainingLanes = totalLanes` : une page coupée ne se lit
 * jamais « c'est tout ».
 */
export interface UserQuestionsTruncation {
  /** Lanes de cette réponse. */
  servedLanes: number;
  /** Longueur de la liste entière. */
  totalLanes: number;
  /** Lanes d'avant `lanesFrom` : hors du champ demandé, ou servies par les pages précédentes. */
  earlierLanes: number;
  /** Lanes d'après cette page. */
  remainingLanes: number;
  /** Questions listées dans les lanes restantes, et leurs ouvertes. */
  remainingQuestions: number;
  remainingOpen: number;
  /** Ids des lanes restantes, dans l'ordre, tant qu'elles sont 40 ou moins. */
  remainingLaneIds: string[];
  /**
   * Caractères de la vue SERVIE, tels que le bord MCP la rend (JSON indenté de
   * deux espaces) — en-tête, `off_global` et `warnings` compris. Au-dessus de
   * `budgetChars` quand la première lane dépasse le budget : servie entière.
   */
  servedChars: number;
  /** Le budget appliqué. */
  budgetChars: number;
  /** Même appel avec ce `lanesFrom` sert la suite ; `null` = rien après cette page. */
  resume: { lanesFrom: string } | null;
}

/** Marge d'une lane sous `userQuestions.lanes` dans le JSON du bord MCP (indentation de deux espaces). */
const LANE_INDENT_CHARS = 6;

/**
 * Taille de la vue TELLE QUE le bord MCP la rend (`registry.ts` :
 * `JSON.stringify(…, null, 2)`), enveloppée comme dans la réponse. Les
 * caractères se comptent sur le rendu, pas sur une ligne compacte : ce qui
 * remplit une fenêtre de lecture, c'est le rendu.
 */
function renderedViewChars(view: UserQuestionsView): number {
  return JSON.stringify({ userQuestions: view }, null, 2).length;
}

/** Taille d'une lane dans ce même rendu : marge de six espaces par ligne, virgule et saut de ligne. */
function renderedLaneChars(lane: UserQuestionsLane): number {
  const json = JSON.stringify(lane, null, 2);
  return json.length + LANE_INDENT_CHARS * json.split('\n').length + 2;
}

/**
 * #5342 — prend une page de lanes dans la vue, par lanes entières.
 *
 * `totals` et `provenance` restent ceux de la vue ENTIÈRE (ce qui existe) ;
 * seuls `lanes` sont la page (ce que cette réponse porte). Le budget porte sur
 * la vue rendue, en-tête compris. Trois règles, pour que la lecture reprenne
 * sans rien perdre ni rien répéter :
 *   - une lane n'est jamais coupée ;
 *   - une page n'est jamais vide : sa première lane est servie entière, même
 *     plus grande que le budget — le bloc le dit par `servedChars` ;
 *   - une page ne commence qu'à une lane qu'un id désigne seule : une lane
 *     sans identifiant, ou de même id que la précédente (sortie mal formée du
 *     collecteur), reste avec celle-ci.
 *
 * Attend `view.lanes` triées par id, comme `formatUserQuestionsView` les rend.
 */
export function pageUserQuestionsView(
  view: UserQuestionsView,
  args: UserQuestionsPageArgs = {},
): { view: UserQuestionsView; truncation?: UserQuestionsTruncation } {
  const lanes = view.lanes;
  const budget = args.maxChars ?? DEFAULT_USER_QUESTIONS_CHARS;
  const anchor = args.lanesFrom?.trim() ?? '';
  const found = anchor === '' ? 0 : lanes.findIndex((lane) => lane.lane >= anchor);
  const start = found === -1 ? lanes.length : found;

  const headChars = renderedViewChars({ ...view, lanes: [] });
  let end = start;
  let lanesChars = 0;
  while (end < lanes.length) {
    const cost = renderedLaneChars(lanes[end]);
    // La première lane d'une page est servie ; une lane qu'aucun id ne désigne
    // seule reste avec la précédente.
    const canBreakHere = end > start && lanes[end].lane !== '' && lanes[end].lane !== lanes[end - 1].lane;
    if (budget > 0 && canBreakHere && headChars + lanesChars + cost > budget) break;
    lanesChars += cost;
    end++;
  }

  const remaining = lanes.slice(end);
  if (start === 0 && remaining.length === 0) return { view };

  const paged: UserQuestionsView = { ...view, lanes: lanes.slice(start, end) };
  return {
    view: paged,
    truncation: {
      servedLanes: end - start,
      totalLanes: lanes.length,
      earlierLanes: start,
      remainingLanes: remaining.length,
      remainingQuestions: remaining.reduce((sum, lane) => sum + lane.questions.length, 0),
      remainingOpen: remaining.reduce((sum, lane) => sum + lane.open, 0),
      remainingLaneIds: remaining.slice(0, MAX_LISTED_REMAINING_LANES).map((lane) => lane.lane),
      servedChars: renderedViewChars(paged),
      budgetChars: budget,
      resume: remaining.length > 0 ? { lanesFrom: remaining[0].lane } : null,
    },
  };
}

/**
 * #5342 — la page servie, en une phrase simple : ce qui reste et par où le
 * lire. `lanesFrom` : l'ancre demandée, pour nommer une page vide.
 */
export function describeUserQuestionsTruncation(truncation: UserQuestionsTruncation, lanesFrom?: string): string {
  const sizes = truncation.servedChars > truncation.budgetChars
    ? `${truncation.servedChars} caractères pour un plafond de ${truncation.budgetChars}, dépassé par une lane servie entière`
    : `${truncation.servedChars} caractères pour un plafond de ${truncation.budgetChars}`;
  const head = `${truncation.servedLanes} lane(s) servie(s) sur ${truncation.totalLanes} (${sizes})`;
  // Une page vide se dit : elle ne se lit jamais « zéro question » — `totals`
  // porte ceux de la vue entière.
  if (truncation.servedLanes === 0 && truncation.remainingLanes === 0) {
    return `${head} — aucune lane à partir de « ${lanesFrom ?? ''} » : les ${truncation.earlierLanes} sont avant.`;
  }
  if (truncation.remainingLanes === 0) return `${head} — rien après cette page.`;
  return `${head} — ${truncation.remainingLanes} lane(s) restante(s), hors de cette réponse : `
    + `${truncation.remainingOpen} question(s) ouverte(s), ${truncation.remainingQuestions} listée(s). `
    + `Suite : même appel avec lanesFrom: "${truncation.resume?.lanesFrom}". Tout servir : maxChars: 0.`;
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
    /** Injection du test « est-ce un fichier » — même raison que `exists`. */
    isFile?: (candidate: string) => boolean;
    runner?: CollectorRunner;
    now?: () => number;
    /**
     * Source des sondes de mort (roo-extensions #5295) — injectée par les
     * tests. Le DÉFAUT branche la source locale (volet 2 de #5509) :
     * lecteurs `file` (racines déclarées) et `entry` (journal PG du
     * `global`), lus de l'environnement par `createLocalProbeSource` ; les
     * lecteurs GitHub (`pr:`, `issue:`, `label:`) n'existent pas — aucun
     * accès interne, mesuré 12/12.
     */
    probeSource?: ProbeSource;
  } = {},
): Promise<UserQuestionsOutcome> {
  const env = options.env ?? process.env;
  // Volet 2 de #5509 : la source locale est le DÉFAUT — lecteurs `file` et
  // `entry` seulement (aucune entrée/sortie à la construction, chaque lecture
  // est bornée et mémoïsée dans la source). Les tests injectent la leur.
  const probeSource = options.probeSource ?? createLocalProbeSource({ env });
  const startedAt = (options.now ?? Date.now)();
  const elapsed = () => (options.now ?? Date.now)() - startedAt;
  const python = resolvePython(env);
  const timeoutMs = resolveTimeoutMs(env);
  const collector = resolveCollector(
    env,
    options.packageRoot ?? resolveServerPackageRoot(import.meta.url),
    options.exists ?? fsSync.existsSync,
    options.isFile ?? defaultIsFile,
  );
  const runner = options.runner ?? spawnCollectorRunner;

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
    if (collector.notAFile) {
      // Un dossier n'est pas le script : l'exécuter rendrait exit 1 et la
      // cause « exception d'import ou de transport » — qui ne dit rien du vrai
      // problème.
      return degraded(
        'collector-not-a-file',
        collector.source === 'env'
          ? `le chemin de surcharge (${COLLECTOR_ENV_VAR}) désigne un dossier, pas le script (« ${collector.lookedFor} »)`
          : `le chemin du collecteur désigne un dossier, pas le script (« ${collector.lookedFor} »)`,
      );
    }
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
      return parseCollectorOutput(result.stdout, elapsed(), degraded, probeSource);
    }
    const degradedView = selfDeclaredDegradedView(result);
    if (degradedView !== undefined) {
      return parseCollectorOutput(degradedView, elapsed(), degraded, probeSource);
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

/**
 * La vue qu'un collecteur a écrite tout en rendant exit 1, ou `undefined`.
 *
 * Depuis roo-extensions #5384, exit 1 a deux sens : une exception (rien sur
 * stdout), ou une lecture du miroir — la vue complète est alors sur stdout et
 * porte `degraded_source`. Jeter la seconde cachait les questions au moment où
 * le store est en panne (#5722). Sans ce libellé, l'exit reste un échec.
 */
function selfDeclaredDegradedView(failure: CollectorRunResult & { ok: false }): string | undefined {
  if (failure.kind !== 'exit-not-zero' || failure.exitCode !== 1 || !failure.stdout) return undefined;
  try {
    const parsed: unknown = JSON.parse(failure.stdout);
    return isRecord(parsed)
      && Array.isArray(parsed.lanes)
      && typeof parsed.degraded_source === 'string'
      && parsed.degraded_source.trim() !== ''
      ? failure.stdout
      : undefined;
  } catch {
    return undefined;
  }
}

/** Une sortie qui ne se parse pas, ou sans liste `lanes`, est un état dégradé — jamais une vue vide. */
async function parseCollectorOutput(
  stdout: string,
  elapsedMs: number,
  degraded: (cause: UserQuestionsDegradedCause, detail: string, extra?: { outputHead?: string }) => UserQuestionsOutcome,
  probeSource: ProbeSource | undefined,
): Promise<UserQuestionsOutcome> {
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
  const probeStates = probeSource === undefined
    ? undefined
    : await evaluateCollectorQuestionProbes(parsed, probeSource);
  return { kind: 'served', view: formatUserQuestionsView(parsed, elapsedMs, probeStates) };
}
