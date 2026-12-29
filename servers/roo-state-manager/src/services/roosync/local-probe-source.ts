/**
 * Local readers of the death probes (#5295 volet 2 — roo-extensions #5509).
 *
 * Decision ai-01 19/12 : « Volet 2 (`file:`, `msg:`) can start with its own
 * claim. » — les lecteurs LOCAUX d'abord : ils ne demandent aucun accès
 * nouveau. Ce module branche les deux :
 *
 * - `file:<owner>/<name>:<path> exists|absent` — **existence seule** d'un
 *   chemin sous une **racine déclarée** pour ce dépôt
 *   (`ROOSYNC_USER_QUESTIONS_FILE_ROOTS`). Le contenu n'est jamais lu : un
 *   `stat` borné décide, point — il suit un lien symbolique et répond pour
 *   sa cible. Un registre partagé par toute la flotte porte
 *   ce chemin — la lecture est cadrée avant d'exister (rejet des chemins
 *   absolus, des remontées `..`, du NUL ; résolution puis contrôle « sous la
 *   racine »). Un dépôt sans racine déclarée sur le siège rend `undefined` :
 *   `source-unreadable`, INDÉTERMINÉE — jamais VIVANTE sur un silence.
 *   La racine déclarée doit **tenir** (elle existe et c'est un répertoire) :
 *   absente — faute de frappe, lecteur non monté, checkout déplacé — elle rend
 *   le même silence pour toute sonde sous elle. Sous une racine disparue,
 *   « n'existe pas » n'est que le silence du lecteur : lu comme une réponse,
 *   il ferait CADUQUE toute sonde `absent` (revue de ms#2268, 19/12).
 * - `msg:<id> replied` — le **journal PG du dashboard `global`** (les ids du
 *   corpus sont des ids d'entrée, pas des ids de messages RooSync — mesuré
 *   12/12). Lecture légère : la réponse est décidée en SQL (voir
 *   `fetchDashboardEntryRead`), bornée par le lecteur d'archive dédié, et
 *   mémoïsée par instance de source — une panne PG ne paie qu'une course.
 *
 * `pr:`, `issue:` et `label:` restent SANS lecteur (aucun accès GitHub
 * interne au RSM, mesuré 12/12) : `reader-absent`, INDÉTERMINÉE.
 *
 * Chaque lecteur borne ses lectures : « un lecteur qui ne rend pas la main
 * retient l'appel » (commentaire de `evaluateCollectorQuestionProbes`).
 *
 * @module services/roosync/local-probe-source
 */

import * as fsSync from 'fs';
import * as path from 'path';
import { fetchDashboardEntryRead } from '../unified-store/roosync-dashboard-store.js';
import type { DashboardEntryRead } from '../unified-store/types.js';
import type { FileRead, MessageRead, ProbeSource } from './user-question-death-probe.js';

/**
 * Racines locales des sondes `file:` — `owner/name=<chemin absolu>`, entrées
 * séparées par `;` (ou des retours à la ligne). Un dépôt sans entrée rend la
 * sonde INDÉTERMINÉE (`source-unreadable`) sur ce siège : la lecture d'un
 * chemin non déclaré n'existe pas.
 */
export const FILE_ROOTS_ENV_VAR = 'ROOSYNC_USER_QUESTIONS_FILE_ROOTS';

/**
 * La clé du journal que lisent les sondes `msg:` — le `global`, là où vit le
 * registre des questions user (l'entrée `ASK-USER` de chaque lane). La clé
 * borne aussi la requête : le journal se lit par clé, une entrée à la fois.
 */
export const ENTRY_JOURNAL_KEY = 'global';

/** Un `stat` de sonde rend la main avant cette borne (ms). */
const FILE_STAT_TIMEOUT_MS = 1_500;

export interface LocalProbeSourceOptions {
  /** Environnement lu pour les racines (défaut : `process.env`). */
  env?: NodeJS.ProcessEnv;
  /** Le `stat` (injecté par les tests ; défaut : `fs.promises.stat`). */
  stat?: (candidate: string) => Promise<fsSync.Stats>;
  /**
   * La lecture d'entrée du journal (injectée par les tests ; défaut :
   * `fetchDashboardEntryRead`, clé {@link ENTRY_JOURNAL_KEY}).
   */
  entryRead?: (key: string, entryId: string) => Promise<DashboardEntryRead | null>;
}

/** `owner/name` tel que la grammaire l'écrit (classes explicites, comme elle). */
const REPO_SHAPE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/**
 * Les racines déclarées, dans l'ordre d'écriture. Une entrée mal formée
 * (dépôt hors forme `owner/name`, chemin non absolu, sans `=`) est ignorée :
 * une déclaration illisible ne vaut pas une racine.
 */
export function parseFileRoots(raw: string | undefined): Map<string, string> {
  const roots = new Map<string, string>();
  if (typeof raw !== 'string') return roots;
  for (const chunk of raw.split(/[;\n]/)) {
    const entry = chunk.trim();
    if (entry === '') continue;
    const eq = entry.indexOf('=');
    if (eq <= 0) continue;
    const repo = entry.slice(0, eq).trim();
    const root = entry.slice(eq + 1).trim();
    if (!REPO_SHAPE.test(repo) || root === '' || !path.isAbsolute(root)) continue;
    roots.set(repo, root);
  }
  return roots;
}

function isNotFoundError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

/**
 * Un `stat` borné — celui d'une sonde comme celui de sa racine. Rend les
 * stats, `undefined` pour « n'existe pas » (`ENOENT`/`ENOTDIR`) ; à la borne
 * et sur toute autre erreur, il lève : la lecture est alors une panne
 * (`source-error`), pas une réponse.
 */
async function statBounded(
  stat: (candidate: string) => Promise<fsSync.Stats>,
  candidate: string,
  label: string,
): Promise<fsSync.Stats | undefined> {
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => { timedOut = true; resolve(null); }, FILE_STAT_TIMEOUT_MS);
  });
  try {
    const stats = await Promise.race([stat(candidate), timeout]);
    if (stats === null) {
      if (timedOut) {
        throw new Error(`stat dépassé (${FILE_STAT_TIMEOUT_MS} ms) : ${label}`);
      }
      return undefined;
    }
    return stats;
  } catch (error) {
    if (isNotFoundError(error)) return undefined;
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Le chemin d'une sonde, résolu SOUS la racine déclarée — ou `null` quand il
 * ne peut pas l'être : chemin absolu, vide, NUL, ou qui ressort de la racine
 * (`..`, disque différent). Le refus se lit comme une source muette
 * (INDÉTERMINÉE) : un chemin hors cadre ne se lit pas, il ne se refuse pas
 * en erreur non plus — la question reste à son arbitre.
 *
 * Le cadre ne dépend pas de la plateforme de l'hôte : une sonde s'écrit sur
 * n'importe quel siège, et `\` y est un séparateur comme `/`, jamais un
 * caractère d'un nom. Lu par le seul `path` de l'hôte, `..\x` est une
 * remontée sur Windows et un nom de fichier sur POSIX (constaté le 19/12 sur
 * le runner Linux de la CI : un chemin que Windows refuse y répond
 * `{exists:false}`). La remontée se compte donc ici, segment par segment, sur
 * la forme unifiée ; le `path` de l'hôte ne sert plus qu'à résoudre sous la
 * racine et à contrôler le résultat.
 */
function probePathUnderRoot(root: string, candidate: string): string | null {
  const trimmed = candidate.trim();
  if (trimmed === '' || trimmed.includes('\0')) return null;
  const unified = trimmed.replace(/\\/g, '/');
  if (path.posix.isAbsolute(unified) || path.win32.isAbsolute(unified)) return null;
  const segments: string[] = [];
  for (const segment of unified.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      if (segments.length === 0) return null;      // au-dessus de la racine : hors cadre
      segments.pop();
      continue;
    }
    segments.push(segment);
  }
  if (segments.length === 0) return null;          // la racine elle-même n'est pas une sonde
  const rootAbs = path.resolve(root);
  const target = path.resolve(rootAbs, segments.join('/'));
  const rel = path.relative(rootAbs, target);
  if (rel === '' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return null;
  return target;
}

/**
 * La source locale des sondes de mort : les lecteurs `file` et `entry` seuls.
 * La construction ne fait aucune entrée/sortie — les lectures partent des
 * appels (`evaluateCollectorQuestionProbes` ne consulte un lecteur que pour
 * une sonde qui se lit), et chaque lecture d'entrée est mémoïsée pour la vie
 * de l'instance : deux questions qui citent la même entrée ne la lisent qu'une
 * fois, et une source muette (PG en panne, dépôt non déclaré) ne paie qu'une
 * course. Une sonde `file` paie au plus deux `stat` bornés : la racine (une
 * fois tant qu'elle tient, de nouveau avant chaque « n'existe pas ») et la
 * cible — son résultat n'est pas mémoïsé.
 */
export function createLocalProbeSource(options: LocalProbeSourceOptions = {}): ProbeSource {
  const env = options.env ?? process.env;
  const roots = parseFileRoots(env[FILE_ROOTS_ENV_VAR]);
  const stat = options.stat ?? ((candidate: string) => fsSync.promises.stat(candidate));
  const entryRead = options.entryRead ?? fetchDashboardEntryRead;

  const entryCache = new Map<string, MessageRead | undefined>();

  // Les racines vérifiées : mémorisées tant qu'elles tiennent, elles se
  // revérifient avant tout « n'existe pas » — seules réponses qui peuvent
  // tuer une question.
  const rootsHeld = new Set<string>();

  /** La racine déclarée tient-elle : existe-t-elle, et est-ce un répertoire ? */
  async function rootHolds(root: string, repo: string): Promise<boolean> {
    if (rootsHeld.has(root)) return true;
    const stats = await statBounded(stat, root, `racine ${repo}`);
    if (stats === undefined || !stats.isDirectory()) return false;
    rootsHeld.add(root);
    return true;
  }

  return {
    file: async (repo, probePath): Promise<FileRead | undefined> => {
      const root = roots.get(repo);
      // Un dépôt non déclaré sur ce siège : source muette, jamais VIVANTE.
      if (root === undefined) return undefined;
      const target = probePathUnderRoot(root, probePath);
      // Hors cadre (absolu, `..`, vide) : même silence — INDÉTERMINÉE.
      if (target === null) return undefined;
      // La racine avant toute lecture : absente ou pas un répertoire, source
      // muette pour toute sonde sous elle — jamais VIVANTE ni CADUQUE.
      const checkedHere = !rootsHeld.has(root);
      if (!(await rootHolds(root, repo))) return undefined;
      const stats = await statBounded(stat, target, `${repo}:${probePath}`);
      if (stats !== undefined) return { exists: true };
      // « N'existe pas » est une réponse, pas une panne — c'est la sonde
      // `absent` qui en fait sa condition de mort. Mais seulement sous une
      // racine qui tient ENCORE : une racine vérifiée à une sonde précédente a
      // pu disparaître depuis (lecteur démonté, checkout déplacé), et son
      // silence se lit alors « n'existe pas » sur tout chemin.
      if (!checkedHere) {
        rootsHeld.delete(root);
        if (!(await rootHolds(root, repo))) return undefined;
      }
      return { exists: false };
    },
    entry: async (entryId): Promise<MessageRead | undefined> => {
      if (entryCache.has(entryId)) return entryCache.get(entryId);
      const read = await entryRead(ENTRY_JOURNAL_KEY, entryId);
      const result = read !== null && read.found ? { replied: read.replied } : undefined;
      entryCache.set(entryId, result);
      return result;
    },
  };
}
