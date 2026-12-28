/**
 * Helpers pour la mise à jour automatique du dashboard RooSync
 *
 * @module utils/dashboard-helpers
 * @version 1.1.0
 * @issue #546 Phase 2
 */

import * as fs from 'fs/promises';
import * as path from 'path';
import { exec } from 'child_process';
import { promisify } from 'util';
import { getSharedStatePath } from './shared-state-path.js';
import { getLocalMachineId, parseMachineWorkspace, normalizeWorkspaceId } from './message-helpers.js';
import { createLogger, Logger } from '@vibesync/core/utils/logger';
import { getMessageManager } from '../services/MessageManager.js';
import { tryLoadRooSyncConfig } from '../config/roosync-config.js';
import type { Mention, UserId } from '../tools/roosync/dashboard.js';

const execAsync = promisify(exec);
const logger: Logger = createLogger('DashboardHelpers');

/**
 * Interface pour les métriques GitHub Project
 */
interface GitHubProjectMetrics {
  totalItems: number;
  doneItems: number;
  inProgressItems: number;
  todoItems: number;
  openIssues: number;
}

/**
 * Récupère les métriques du GitHub Project #67 via gh CLI
 */
async function fetchGitHubProjectMetrics(): Promise<GitHubProjectMetrics | null> {
  try {
    // Récupérer les stats du Project #67
    const query = `{
      user(login: "jsboige") {
        projectV2(number: 67) {
          items(first: 1) { totalCount }
        }
      }
    }`;

    const { stdout } = await execAsync(
      `gh api graphql -f query='${query}'`,
      { encoding: 'utf8', timeout: 30000 }
    );

    const data = JSON.parse(stdout);
    const totalItems = data?.data?.user?.projectV2?.items?.totalCount || 0;

    // Compter les issues ouvertes
    const { stdout: issuesStdout } = await execAsync(
      'gh issue list --repo jsboige/roo-extensions --state open --limit 1 --json number | jq "length"',
      { encoding: 'utf8', timeout: 30000 }
    );

    const openIssues = parseInt(issuesStdout.trim(), 10) || 0;

    return {
      totalItems,
      doneItems: 0, // Non disponible sans itérer tous les items
      inProgressItems: 0,
      todoItems: 0,
      openIssues
    };
  } catch (error) {
    logger.debug('Failed to fetch GitHub metrics', { error: String(error) });
    return null;
  }
}

/**
 * Met à jour la section machine du dashboard avec une activité récente
 *
 * Cette fonction est conçue pour être appelée en fire-and-forget
 * (non bloquante) après les opérations RooSync.
 *
 * @param activity Description de l'activité (ex: "Message envoyé à myia-ai-01")
 * @param details Détails additionnels optionnels (ex: ID du message, sujet)
 */
export async function updateDashboardActivityAsync(
  activity: string,
  details?: { messageId?: string; subject?: string; [key: string]: any }
): Promise<void> {
  try {
    const sharedStatePath = getSharedStatePath();
    const dashboardPath = path.join(sharedStatePath, 'DASHBOARD.md');

    // Vérifier que le dashboard existe
    try {
      await fs.access(dashboardPath);
    } catch {
      // Le dashboard n'existe pas encore, silencieux
      logger.debug('Dashboard does not exist yet, skipping update');
      return;
    }

    const machineId = getLocalMachineId();
    const now = new Date().toISOString().replace('T', ' ').substring(0, 19);

    // Construire le contenu markdown de l'activité
    const content = `#### Dernière activité (${now})
- **Action :** ${activity}
${details?.messageId ? `- **Message ID :** \`${details.messageId}\`` : ''}
${details?.subject ? `- **Sujet :** ${details.subject}` : ''}
`;

    // Lire le dashboard actuel
    const dashboardContent = await fs.readFile(dashboardPath, 'utf8');
    const lines = dashboardContent.split('\n');

    // Trouver la section de la machine
    const machineHeaderIndex = lines.findIndex(line =>
      line.includes(`### ${machineId}`)
    );

    if (machineHeaderIndex === -1) {
      // Section machine non trouvée, silencieux
      logger.debug('Machine section not found in dashboard', { machineId });
      return;
    }

    // Trouver la sous-section "roo-extensions" ou la créer après la ligne du header
    const workspace = 'roo-extensions';
    const workspaceHeaderIndex = lines.findIndex((line, idx) =>
      idx > machineHeaderIndex && line.trim().startsWith('####') && line.toLowerCase().includes(workspace.toLowerCase())
    );

    let insertIndex: number;

    if (workspaceHeaderIndex !== -1) {
      // Remplacer le contenu de la sous-section workspace
      insertIndex = workspaceHeaderIndex;
      // Supprimer les lignes existantes de la sous-section jusqu'au prochain #### ou ###
      let deleteCount = 1;
      while (
        insertIndex + deleteCount < lines.length &&
        !lines[insertIndex + deleteCount].trim().startsWith('###') &&
        !lines[insertIndex + deleteCount].trim().startsWith('##')
      ) {
        deleteCount++;
      }
      lines.splice(insertIndex, deleteCount);
    } else {
      // Créer la sous-section après le header machine
      insertIndex = machineHeaderIndex + 1;
      // Insérer un saut de ligne si nécessaire
      if (insertIndex < lines.length && lines[insertIndex].trim() !== '') {
        lines.splice(insertIndex, 0, '');
        insertIndex++;
      }
    }

    // Insérer le nouveau contenu
    lines.splice(insertIndex, 0, content);

    // Mettre à jour l'horodatage global du dashboard
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].includes('Dernière mise à jour:')) {
        lines[i] = `**Dernière mise à jour:** ${now} par ${machineId}:${workspace}`;
        break;
      }
    }

    // Écrire le dashboard mis à jour
    await fs.writeFile(dashboardPath, lines.join('\n'), 'utf8');

    logger.debug('Dashboard activity updated', { activity, machineId });
  } catch (error) {
    // Fire-and-forget : ne pas propager l'erreur
    logger.debug('Dashboard update failed (non-critical)', { error: String(error) });
  }
}

/**
 * Interface pour les mentions détectées dans les messages dashboard
 */
interface ParsedMention {
  type: 'machine' | 'agent' | 'user' | 'message';
  target: string;
  pattern: string;
}

/**
 * Forme d'un identifiant de machine de la flotte : `myia-*`.
 *
 * Mesuré le 2026-10-08 sur la liste de flotte du shared-state
 * (`.shared-state/configs/`, 8/8 répertoires machine : `myia-ai-01`,
 * `myia-po-2023..2027`, `myia-web1`, `myia-web2`).
 *
 * La validation d'id de machine de RSM (`/^[a-z0-9_-]+$/`,
 * `config/roosync-config.ts`) est bien trop lâche pour filtrer des mentions :
 * elle accepte tout token capté par le pattern catch-all `@mention` dans de la
 * prose libre — `@head`, `@main`, `@v4`, `@gmail`, `@11`, un SHA de commit,
 * `@vscode`, `@NanoClaw` — c'est-à-dire exactement la population orpheline de
 * #2591.
 *
 * Sensible à la casse, volontairement : une graphie `@Myia-Po-2027` est
 * écartée (fail-closed) plutôt que transformée en destinataire que nul inbox
 * ne lit.
 */
export const FLEET_MACHINE_PATTERN = /^myia-[a-z0-9]+(?:-[a-z0-9]+)*$/;

/**
 * Destinataires légitimes **hors forme** `myia-*` — consommateurs vivants, mesurés.
 *
 * Un seul cas connu (review ms#1408, mesuré sur ai-01 le 08/10) : le poller
 * NanoClaw (`NanoClawRooSyncInboxWatcher`, `D:\nanoclaw\src\roosync-inbox-standalone.ts`)
 * ne lit que les messages dont le `to` figure dans son `EXPECTED_TARGETS`. Son
 * `.env` réel : `ROOSYNC_MACHINE_ID=nanoclaw-cluster` (+ extra targets à deux-points,
 * qui passent par la voie v3 structurée, non gardée — cibles choisies, pas parsées).
 * Une mention `@nanoclaw-cluster` en prose est donc parsée par la voie v1 et DOIT
 * continuer à produire une notification, sinon le bot n'est plus réveillé — le défaut
 * précis que le code nanoclaw dit éviter (*« mentions aimed at the bot's own user-id
 * are silently dropped »*).
 *
 * Distinct de `ROO_FLEET_ROSTER` (qui pilote aussi le partitionnement d'indexation) :
 * cette liste n'a AUCUN autre effet que d'élargir la garde des mentions v1.
 * `ROO_MENTION_EXTRA_RECIPIENTS` (comma-separated) **étend** la liste par défaut —
 * un siège peut ajouter un destinataire hors forme sans toucher au code ; il ne peut
 * pas retirer le défaut (c'est le sens : le défaut est un consommateur vivant).
 *
 * Review ms#1413 — la liste porte aussi les cibles à deux-points du poller
 * (`nanoclaw:agent`, `nanoclaw:nanoclaw`) : le poller lit ces adresses, donc une
 * notification qui y est destinée est du courrier vivant. `cluster-manager:nanoclaw-cluster`
 * est ajouté **conservatoirement** — non mesuré comme consommateur, et le coût des deux
 * erreurs n'est pas symétrique : garder une notification morte coûte une entrée de
 * répertoire, archiver une notification vivante perd un message en silence.
 *
 * Doit rester **identique** à `DEFAULT_EXTRA_MENTION_RECIPIENTS` de
 * `scripts/archive-orphan-mention-notifications.mjs` (le test d'alignement
 * `tests/unit/archive-orphan-mention-notifications.test.ts` compare les deux listes).
 *
 * Ne PAS y ajouter `NanoClaw`, `Hermes`, `hermes-pr-review` : mesurés 87/56/25 non lus
 * sans consommateur (review ms#1408, PG central) — ce sont des orphelines, la garde
 * a raison de les jeter. Et ne pas ajouter un `nanoclaw` nu : il garderait `nanoclaw:*`
 * par la règle de tête ci-dessous, ce qui blanchirait la classe orpheline entière.
 *
 * @issue #2591
 */
const DEFAULT_EXTRA_MENTION_RECIPIENTS: readonly string[] = [
  'nanoclaw-cluster',
  'nanoclaw:agent',
  'nanoclaw:nanoclaw',
  'cluster-manager:nanoclaw-cluster'
];

/**
 * Liste effective des destinataires hors forme : défaut ∪ `ROO_MENTION_EXTRA_RECIPIENTS`.
 * Lecture à l'appel (pas au chargement du module) — testable et chaude en rechargement.
 *
 * @issue #2591
 */
export function loadExtraMentionRecipients(): string[] {
  const raw = process.env.ROO_MENTION_EXTRA_RECIPIENTS;
  const parsed = raw
    ? raw.split(',').map(s => s.trim().toLowerCase()).filter(Boolean)
    : [];
  return [...new Set([...DEFAULT_EXTRA_MENTION_RECIPIENTS, ...parsed])];
}

/**
 * Décide si un destinataire de mention peut être une machine de la flotte.
 *
 * Trois sources indépendantes, en UNION (et non en intersection) :
 *
 * 1. **La forme `myia-*`** — toujours active, aucune configuration requise.
 *    C'est le garde principal, et c'est lui qui rend la validation indépendante
 *    du partitionnement d'indexation : `ROO_FLEET_ROSTER` pilote AUSSI le
 *    partitionnement du task-space (`state.fleetRoster`, `background-services.ts`),
 *    on ne peut donc pas « corriger » les orphelines en posant la variable.
 * 2. **La liste explicite des destinataires hors forme** (défaut + env) — les
 *    consommateurs vivants qui ne suivent pas la convention de nommage. Le
 *    rapprochement est **symétrique de la forme `myia-*`** : l'adresse exacte
 *    (insensible à la casse), **plus** — pour une entrée nue, sans `:` — ses
 *    propres adresses de lane `entrée:<workspace>`. La comparaison par adresse
 *    seule (review ms#1413) laissait tomber `nanoclaw-cluster:nanoclaw` dans la
 *    classe orpheline : une cible vivante du poller, archivable par le sweep.
 * 3. **Le roster**, quand il est configuré — dernière voie d'acceptation, pour une
 *    machine dont l'id ne suivrait pas la convention.
 *
 * L'union est délibérée : une intersection ferait perdre des notifications
 * réelles sur un roster divergent (#2591, mesuré le 07/10 — `myia-po-2027` absent
 * du roster du projet vllm, `myia-web2` absent des deux valeurs connues).
 *
 * @issue #2591
 */
export function isFleetRecipient(machine: string, roster: string[] | null, extra?: readonly string[]): boolean {
  if (FLEET_MACHINE_PATTERN.test(machine)) return true;
  if (extra && extraMentionMatches(machine, extra)) return true;
  return roster !== null && roster.includes(machine);
}

/**
 * Rapprochement d'une adresse avec la liste hors forme — sémantique PARTAGÉE
 * avec `scripts/archive-orphan-mention-notifications.mjs` (le test d'alignement
 * exerce les deux sur un corpus identique).
 *
 * Deux règles, et l'union est délibérée :
 * 1. l'adresse exacte, insensible à la casse (la liste est minusculée au
 *    chargement) ;
 * 2. pour une entrée **nue** (sans `:`) seulement, ses propres adresses de lane
 *    `entrée:<workspace>` — la même générosité que `FLEET_MACHINE_PATTERN`
 *    accorde à `myia-*`. Une entrée portant déjà un `:` reste exacte : on ne
 *    veut pas qu'une cible à deux-points blanchisse sa tête.
 *
 * @issue #2591 / review ms#1413
 */
function extraMentionMatches(recipient: string, extras: readonly string[]): boolean {
  const r = recipient.toLowerCase();
  return extras.some(e => r === e || (!e.includes(':') && r.startsWith(`${e}:`)));
}

/**
 * Verdict du garde à l'envoi (#4206) — `ok: false` porte un `reason` humain et,
 * quand la correction est évidente, la `suggestion` à utiliser.
 */
export interface SendRecipientVerdict {
  ok: boolean;
  reason?: string;
  suggestion?: string;
}

/**
 * Clés de dashboard qui ressemblent à un destinataire sans en être un —
 * ce sont des valeurs du paramètre `type` de `roosync_dashboard`, pas des
 * adresses RooSync. Les 27 orphelines mesurées (#4206 recensement) en
 * contiennent : envoyées comme `to`, personne ne les lit jamais.
 */
const DASHBOARD_RESERVED_KEYS: ReadonlySet<string> = new Set(['global', 'machine', 'workspace']);

/**
 * Garde à l'envoi (#4206) — refuse un destinataire malformé AVANT écriture.
 *
 * La file `messages/` contient des messages orphelins produits par un `to`
 * mal formé qui n'échoue nulle part : le message s'écrit, personne ne le lit.
 * Cette garde ferme la porte à l'envoi (elle ne purge pas l'existant —
 * les 27 orphelines déjà là relèvent du recensement, pas de ce ticket) :
 *
 * 1. **machine répétée** (`myia-ai-01:myia-ai-01:CoursIA-2`) — suggestion :
 *    la forme dédupliquée ;
 * 2. **machine inconnue** — ni `myia-*` (forme), ni l'extra-liste famille B,
 *    ni le roster. Le cas mesuré est le préfixe oublié (`po-2023` nu,
 *    `po-204`) — suggestion évidente `myia-<x>` quand `myia-<x>` serait
 *    valide ;
 * 3. **clé de dashboard comme destinataire** (`global`, `machine`,
 *    `workspace`) — suggestion : la forme de destinataire attendue.
 *
 * Passe : `all`, toute machine `myia-*` (seule ou `machine:workspace`), et
 * la famille B (`nanoclaw-cluster`, `nanoclaw:agent`, `cluster-manager:…`)
 * via {@link loadExtraMentionRecipients} — la même union que la garde des
 * mentions ms#1413, pour ne pas couper un consommateur vivant. Le test de
 * l'extra-liste se fait sur l'adresse **complète** avant découpage : une
 * entrée à deux-points (`cluster-manager:nanoclaw-cluster`) ne blanchit pas
 * sa tête seule.
 *
 * Sensible à la casse, comme {@link FLEET_MACHINE_PATTERN} : une graphie
 * `MYIA-PO-2023` est refusée (fail-closed) plutôt que transformée.
 *
 * Pure : roster et extra-liste en paramètres (défauts évalués à l'appel),
 * aucune écriture, aucun effet de bord — testable en table.
 *
 * @issue #4206
 */
export function validateSendMessageRecipient(
  to: string,
  roster: string[] | null = tryLoadRooSyncConfig()?.fleetRoster ?? null,
  extra: readonly string[] = loadExtraMentionRecipients()
): SendRecipientVerdict {
  const raw = to.trim();
  if (!raw) {
    return { ok: false, reason: 'destinataire vide' };
  }
  if (raw === 'all') {
    return { ok: true };
  }

  // Famille B : adresse complète contre l'extra-liste, AVANT le découpage —
  // `cluster-manager:nanoclaw-cluster` est une entrée exacte, pas une tête
  // `cluster-manager` qui blanchirait ses propres lanes.
  if (extraMentionMatches(raw, extra)) {
    return { ok: true };
  }

  // Clé de dashboard prise pour un destinataire (familles #4206) : ce sont
  // des valeurs de `roosync_dashboard.type`, aucune inbox ne s'appelle ainsi.
  if (DASHBOARD_RESERVED_KEYS.has(raw.toLowerCase())) {
    return {
      ok: false,
      reason: `"${raw}" est une clé de dashboard (paramètre type de roosync_dashboard), pas un destinataire de message`,
      suggestion: 'all | myia-po-2023 | myia-po-2023:roo-extensions'
    };
  }

  const parts = raw.split(':');
  if (parts.length > 2) {
    // Machine répétée (X:X:workspace) : la tête se retrouve deux fois de
    // suite. Suggestion = la forme dédupliquée, sinon la forme attendue.
    const [head, second, ...rest] = parts;
    if (head === second && FLEET_MACHINE_PATTERN.test(head)) {
      const deduped = [head, ...rest].join(':');
      return {
        ok: false,
        reason: `machine répétée "${head}:${second}"`,
        suggestion: deduped
      };
    }
    return {
      ok: false,
      reason: 'trop de segments (attendu : machine | machine:workspace | all)',
      suggestion: `${parts[0]}${parts[1] ? `:${parts[1]}` : ''}`
    };
  }

  const machine = parts[0];
  const workspace = parts.length === 2 ? parts[1] : null;
  if (!machine || workspace === '') {
    return {
      ok: false,
      reason: 'machine ou workspace vide',
      suggestion: raw.replace(/:+$/, '')
    };
  }

  // Workspace auto-nommé (#4206 famille D, ex. mesuré `myia-po-2025:Microsoft
  // VS Code` — le nom de workspace PAR DÉFAUT de VS Code, #1861) : une lane
  // réelle est un slug sans espace (aucune lane connue n'en contient, et un
  // espace casserait le chemin d'inbox). La machine est connue — la
  // suggestion évidente est la machine seule.
  if (workspace !== null && /\s/.test(workspace)) {
    return {
      ok: false,
      reason: `workspace "${workspace}" invalide (espace dans le nom — workspace auto-nommé, pas une lane)`,
      suggestion: machine
    };
  }

  if (isFleetRecipient(machine, roster, extra)) {
    return { ok: true };
  }

  // Refus : machine inconnue. Suggestion évidente quand le seul défaut est
  // le préfixe oublié (`po-2023` → `myia-po-2023`).
  const prefixed = `myia-${machine.toLowerCase()}`;
  const suggestion = FLEET_MACHINE_PATTERN.test(prefixed) || (roster?.includes(prefixed) ?? false)
    ? (workspace !== null ? `${prefixed}:${workspace}` : prefixed)
    : 'all | myia-po-2023 | myia-po-2023:roo-extensions';
  return {
    ok: false,
    reason: `machine "${machine}" inconnue de la flotte`,
    suggestion
  };
}

// ============================================================================
// #5411 — mention-notification policy (priority from the source message tag,
// workspace-aware self-mention guard)
// ============================================================================

/** Priority classes a mention notification can take (#5411). */
export type MentionNotificationPriority = 'HIGH' | 'MEDIUM';

/**
 * Source tags that raise a mention notification to HIGH (#5411).
 *
 * The alert tags (DEGRADED, ESCALATE, FLEET-ALERT) are listed on purpose: an
 * unlisted tag is ignored, so a mixed title such as `[ESCALATE][INFO]` sent
 * nothing and `[DEGRADED][WARN]` fell to MEDIUM. Listed, the most urgent tag
 * wins over the lower classes.
 */
const MENTION_HIGH_TAGS: ReadonlySet<string> = new Set([
  'ERROR',
  'BLOCKED',
  'ASK',
  'DEGRADED',
  'ESCALATE',
  'FLEET-ALERT'
]);

/** Source tags that lower a mention notification to MEDIUM (#5411). */
const MENTION_MEDIUM_TAGS: ReadonlySet<string> = new Set(['TASK', 'PROPOSAL', 'WARN', 'REPLY']);

/** Source tags that send NO mention message at all (#5411). */
const MENTION_SILENT_TAGS: ReadonlySet<string> = new Set(['ACK', 'INFO', 'DONE', 'IDLE']);

/**
 * #5411 — derive the mention-notification priority from the source message tags.
 *
 * - `HIGH`   : ERROR, BLOCKED, ASK, DEGRADED, ESCALATE, FLEET-ALERT, WAKE-* (prefix) ;
 * - `MEDIUM` : TASK, PROPOSAL, WARN, REPLY ;
 * - `null`   : ACK, INFO, DONE, IDLE — no mention message is sent.
 *
 * Only the tags named above decide: HIGH wins over MEDIUM, MEDIUM over the
 * silent class. Any other tag (CLAIMED, audience tags such as
 * `claude-interactive`) is ignored, so it never lifts a DONE back to HIGH.
 * A message carrying none of the named tags keeps the pre-#5411 HIGH.
 *
 * Comparison is case-insensitive: canonical tags are persisted uppercase
 * (#4003) but free-form tags (WAKE-*) pass through `normalizeDashboardTag`
 * verbatim, in whatever spelling the lane wrote.
 */
export function mentionNotificationPriority(
  sourceTags: readonly string[] | undefined
): MentionNotificationPriority | null {
  const tags = (sourceTags ?? []).map(t => t.trim().toUpperCase());
  if (tags.some(t => MENTION_HIGH_TAGS.has(t) || t.startsWith('WAKE-'))) return 'HIGH';
  if (tags.some(t => MENTION_MEDIUM_TAGS.has(t))) return 'MEDIUM';
  if (tags.some(t => MENTION_SILENT_TAGS.has(t))) return null;
  return 'HIGH';
}

/** The run of `[...]` markers that opens a title line, markdown prefix included. */
const LEADING_MARKERS_RE = /^[\s#>*_-]*(?:\[[^\]\n]*\][\s*_:—–-]*)+/;
/** A `[TAG]` marker, any casing. */
const TAG_MARKER_RE = /\[([A-Za-z][A-Za-z0-9_-]{1,30})\]/g;
/** A `[WAKE-*]` opening a line or a heading — the wake-listener contract. */
const WAKE_LINE_RE = /^\s{0,3}(?:#{1,3}\s+)?\[(WAKE-[A-Za-z0-9_-]{1,30})\]/gim;

/**
 * #5411 — the tags that classify a source dashboard message: the structured
 * `tags` array, the markers that open its title line (the whole title line when
 * it does not open with one), and any line-leading `[WAKE-*]`. Markers quoted
 * further in the title or in the body (« [DONE] fixed the [ERROR] ») and code
 * blocks do not count.
 */
export function collectMentionSourceTags(
  tags: readonly string[] | undefined,
  content: string
): string[] {
  const prose = content.replace(/```[\s\S]*?```/g, '');
  const title = prose.split('\n').find(line => line.trim() !== '') ?? '';
  const head = title.match(LEADING_MARKERS_RE)?.[0] ?? title;
  return [
    ...(tags ?? []),
    ...Array.from(head.matchAll(TAG_MARKER_RE), m => m[1]),
    ...Array.from(prose.matchAll(WAKE_LINE_RE), m => m[1])
  ];
}

/**
 * #5411 — workspaces written as `@<mention>:<workspace>` in the content. The v1
 * @-pattern stops at the colon, so the parsed mention never carries them.
 */
function workspacesNamedAfter(content: string, mentions: ParsedMention[]): string[] {
  const names = new Set<string>();
  for (const mention of mentions) {
    const escaped = mention.pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`${escaped}:([A-Za-z0-9](?:[A-Za-z0-9_.-]*[A-Za-z0-9_])?)`, 'g');
    for (const m of content.matchAll(re)) names.add(m[1]);
  }
  return [...names];
}

/**
 * Options added to the mention senders by #5411. All optional: absent options
 * keep the pre-#5411 behavior (HIGH priority, no self-mention guard).
 */
export interface MentionNotificationOptions {
  /** Source message tags driving the notification priority (#5411). */
  sourceTags?: readonly string[];
  /** Machine of the author lane — v1 self-mention guard (#5411). */
  authorMachineId?: string;
  /** Workspace of the author lane — v1 self-mention guard (#5411). */
  authorWorkspaceId?: string;
}

/**
 * Envoie des notifications RooSync automatiques quand un message mentionne d'autres machines/agents
 *
 * Cette fonction est fire-and-forget et n'interrompt pas le flux principal.
 *
 * @param messageId ID du message dashboard contenant les mentions
 * @param mentions Liste des mentions détectées
 * @param dashboardKey Clé du dashboard (ex: workspace-roo-extensions)
 * @param contentExcerpt Extrait du contenu du message (pour la notification)
 * @param options #5411 — tags source (priorité) et machine auteure (garde anti-auto-mention)
 * @issue #1363
 */
export async function sendMentionNotificationsAsync(
  messageId: string,
  mentions: ParsedMention[],
  dashboardKey: string,
  contentExcerpt: string,
  options?: MentionNotificationOptions
): Promise<void> {
  try {
    // #5411 — the priority derives from the source message tags; the silent
    // class (ACK, INFO, DONE, IDLE) sends no mention message at all.
    const priority = mentionNotificationPriority(options?.sourceTags);
    if (priority === null) {
      logger.debug('Mention notification skipped — silent source tag class (#5411)', {
        messageId,
        sourceTags: options?.sourceTags ?? []
      });
      return;
    }

    // Grouper les mentions par machine pour envoyer un seul message par machine
    const mentionsByMachine = new Map<string, ParsedMention[]>();

    for (const mention of mentions) {
      if (mention.type === 'machine' || mention.type === 'agent') {
        // Extract machine ID: for agent types like "roo-myia-ai-01", get "myia-ai-01"
        const machine = mention.type === 'machine' ? mention.target : mention.target.split('-').slice(1).join('-');
        if (!mentionsByMachine.has(machine)) {
          mentionsByMachine.set(machine, []);
        }
        mentionsByMachine.get(machine)!.push(mention);
      }
    }

    // Construire et envoyer les notifications.
    // #2591 — validation du destinataire. Le garde d'origine était conditionné à
    // un roster configuré, donc inerte là où ROO_FLEET_ROSTER est absent : chaque
    // token de prose capté par le pattern catch-all devenait une notification
    // orpheline vers un destinataire inexistant. La garde ne dépend plus du
    // roster (cf. isFleetRecipient : forme + liste explicite hors forme + roster).
    const roster = tryLoadRooSyncConfig()?.fleetRoster ?? null;
    const extra = loadExtraMentionRecipients();

    for (const [machine, machineMentions] of mentionsByMachine) {
      if (!isFleetRecipient(machine, roster, extra)) {
        logger.debug('Skipping mention notification to non-fleet recipient (#2591)', {
          messageId,
          machine,
          rosterSize: roster?.length ?? null
        });
        continue;
      }

      // #5411 — a lane mentioning its OWN machine must not notify the entire
      // machine; only the OTHER workspaces it names (`@machine:workspace`)
      // are notified. A mention of another machine is unaffected.
      let recipients = [machine];
      if (
        options?.authorMachineId !== undefined &&
        parseMachineWorkspace(machine).machineId ===
          parseMachineWorkspace(options.authorMachineId).machineId
      ) {
        const ownWorkspace = normalizeWorkspaceId(options.authorWorkspaceId ?? '');
        recipients = workspacesNamedAfter(contentExcerpt, machineMentions)
          .filter(ws => normalizeWorkspaceId(ws) !== ownWorkspace)
          .map(ws => `${machine}:${ws}`);
        if (recipients.length === 0) {
          logger.debug('Mention notification skipped — lane mentions its own machine (#5411)', {
            messageId,
            machine
          });
        }
      }

      const mentionList = machineMentions
        .map(m => `- @${m.target}${m.type === 'agent' ? ' (agent)' : ''}`)
        .join('\n');

      const body = `Un message a été posté sur le dashboard mentionnant votre machine.

**Message ID:** \`${messageId}\`
**Dashboard:** ${dashboardKey}

**Mentions:**
${mentionList}

**Extrait:**
${contentExcerpt.substring(0, 200)}${contentExcerpt.length > 200 ? '...' : ''}`;

      for (const recipient of recipients) {
        try {
          // Appel fire-and-forget: on ne blockera pas le flux principal
          const messageManager = getMessageManager();

          // Envoyer le message RooSync de notification
          await messageManager.sendMessage(
            getLocalMachineId(),
            recipient,
            `[MENTION] Nouveau message dashboard mentionnant @${recipient}`,
            body,
            priority,
            ['mention', 'notification']
          );

          logger.debug('Mention notification sent via RooSync', {
            messageId,
            recipient,
            mentionCount: machineMentions.length
          });
        } catch (error) {
          logger.debug('Failed to send mention notification (non-critical)', {
            error: String(error),
            messageId,
            recipient
          });
        }
      }
    }
  } catch (error) {
    // Fire-and-forget : ne pas propager l'erreur
    logger.debug('Mention notification sending failed (non-critical)', {
      error: String(error),
      messageId
    });
  }
}

/**
 * Résout la cible d'une mention v3 en un UserId canonique.
 *
 * - Si la mention porte `userId`, on le renvoie tel quel.
 * - Si la mention porte `messageId` (format `machineId:workspace:ic-...`),
 *   on extrait les deux premiers segments comme userId (= auteur du message référencé).
 *
 * Le schéma Zod garantit qu'exactement un des deux champs est fourni (XOR refine),
 * donc cette fonction n'a pas de branche d'erreur runtime en pratique.
 *
 * @issue #1363
 */
export function resolveMentionTarget(mention: Mention): UserId {
  if (mention.userId !== undefined) {
    return mention.userId;
  }
  if (mention.messageId !== undefined) {
    // Format v3: ${machineId}:${workspace}:ic-${ts}-${rand}
    // Splitter sur les DEUX premiers ':' uniquement — le 3e segment contient lui-même des '-' voire des ':'.
    const firstColon = mention.messageId.indexOf(':');
    const secondColon = firstColon >= 0 ? mention.messageId.indexOf(':', firstColon + 1) : -1;
    if (firstColon < 0 || secondColon < 0) {
      throw new Error(`Invalid messageId format: '${mention.messageId}' (expected machineId:workspace:id)`);
    }
    return {
      machineId: mention.messageId.substring(0, firstColon),
      workspace: mention.messageId.substring(firstColon + 1, secondColon)
    };
  }
  throw new Error('Mention has neither userId nor messageId (schema XOR invariant violated)');
}

/**
 * Envoie des notifications RooSync pour des mentions v3 structurées.
 *
 * Contrairement à `sendMentionNotificationsAsync` (v1, pattern @machine parsé),
 * cette variante prend directement des UserId résolus. Une notification par
 * (machineId, workspace) distinct — le dédoublonnage par machineId seul
 * (historique pre-#1472) perdait le workspace avant la comparaison anti-auto-
 * message, bloquant à tort cross-workspace same-machine.
 *
 * Fire-and-forget : aucune erreur n'est propagée au flux principal.
 *
 * @param fromUserId   UserId de l'émetteur (auteur du message dashboard) —
 *                     machineId+workspace portés ensemble pour préserver le
 *                     workspace jusqu'au check anti-auto-message de MessageManager.
 * @param messageId    ID du message dashboard (format v3: machineId:workspace:ic-...)
 * @param targets      UserIds résolus via `resolveMentionTarget`
 * @param dashboardKey Clé du dashboard source (ex: workspace-roo-extensions)
 * @param excerpt      Extrait du contenu (tronqué à 200 chars)
 * @param options      #5411 — source tags driving the notification priority
 * @issue #1363 (feature), #1472 (workspace-loss fix)
 */
export async function sendStructuredMentionNotificationsAsync(
  fromUserId: UserId,
  messageId: string,
  targets: UserId[],
  dashboardKey: string,
  excerpt: string,
  options?: Pick<MentionNotificationOptions, 'sourceTags'>
): Promise<void> {
  try {
    // #5411 — same tag-driven priority as the v1 path; the silent class
    // (ACK, INFO, DONE, IDLE) sends no mention message at all.
    const priority = mentionNotificationPriority(options?.sourceTags);
    if (priority === null) {
      logger.debug('Structured mention notification skipped — silent source tag class (#5411)', {
        messageId,
        sourceTags: options?.sourceTags ?? []
      });
      return;
    }

    // Dédupliquer par (machineId, workspace). Un message mentionnant 2 workspaces
    // sur une même machine produit 2 notifs distinctes (une par target précis).
    // Clé qualifiée = permet à MessageManager.sendMessage de comparer correctement
    // from.workspace vs to.workspace pour l'anti-auto-message.
    const byTarget = new Map<string, UserId>();
    for (const t of targets) {
      const key = `${t.machineId}:${t.workspace}`;
      if (!byTarget.has(key)) {
        byTarget.set(key, t);
      }
    }

    const messageManager = getMessageManager();
    const from = `${fromUserId.machineId}:${fromUserId.workspace}`;
    const fromParsed = parseMachineWorkspace(from);

    for (const [qualifiedTarget, _target] of byTarget) {
      // #5411 — workspace-aware self-mention guard: a lane mentioning its own
      // machine must not notify the ENTIRE machine. A structured target always
      // names a workspace, so a same-machine target remains eligible ONLY when
      // it explicitly names another workspace (#1472). A bare/empty workspace
      // half would resolve machine-wide, and the author's own workspace is the
      // author itself (MessageManager refuses that send too — anti-auto-message).
      const toParsed = parseMachineWorkspace(qualifiedTarget);
      if (toParsed.machineId === fromParsed.machineId) {
        const machineWide = !toParsed.workspaceId;
        const ownWorkspace =
          normalizeWorkspaceId(toParsed.workspaceId ?? '') ===
          normalizeWorkspaceId(fromParsed.workspaceId ?? '');
        if (machineWide || ownWorkspace) {
          logger.debug('Structured mention notification skipped — self mention (#5411)', {
            messageId,
            from,
            target: qualifiedTarget,
            machineWide,
            ownWorkspace
          });
          continue;
        }
      }

      const subject = `[MENTION] Dashboard ${dashboardKey} → ${qualifiedTarget}`;
      const body = `Un message dashboard mentionne votre userId.

**Message ID:** \`${messageId}\`
**Dashboard source:** \`${dashboardKey}\`

**UserId ciblé:**
- \`${qualifiedTarget}\`

**Extrait:**
${excerpt.substring(0, 200)}${excerpt.length > 200 ? '...' : ''}`;

      try {
        await messageManager.sendMessage(
          from,
          qualifiedTarget,
          subject,
          body,
          priority,
          ['mention', 'notification', 'v3']
        );

        logger.debug('Structured mention notification sent via RooSync', {
          messageId,
          from,
          target: qualifiedTarget
        });
      } catch (error) {
        // #1472: log at WARN for non-self-message rejections so future dispatch
        // failures don't get silently swallowed like the workspace-loss bug did.
        const msg = String(error);
        const isSelfBlock = msg.includes('Auto-message interdit');
        // La méthode doit rester attachée : une référence détachée perd `this`,
        // jette TypeError depuis l'intérieur de ce catch et masque l'erreur d'origine.
        if (isSelfBlock) {
          logger.debug(
            'Failed to send structured mention notification',
            { error: msg, messageId, from, target: qualifiedTarget, selfBlock: isSelfBlock }
          );
        } else {
          logger.warn(
            'Failed to send structured mention notification',
            { error: msg, messageId, from, target: qualifiedTarget, selfBlock: isSelfBlock }
          );
        }
      }
    }
  } catch (error) {
    // Fire-and-forget — outer catch for unexpected throws (e.g. getMessageManager fails).
    logger.warn('Structured mention notification dispatch failed', {
      error: String(error),
      messageId
    });
  }
}

/**
 * Met à jour la section Métriques du dashboard avec les données GitHub
 *
 * @issue #546 Phase 2
 */
export async function updateDashboardMetricsAsync(): Promise<void> {
  try {
    const sharedStatePath = getSharedStatePath();
    const dashboardPath = path.join(sharedStatePath, 'DASHBOARD.md');

    // Vérifier que le dashboard existe
    try {
      await fs.access(dashboardPath);
    } catch {
      logger.debug('Dashboard does not exist yet, skipping metrics update');
      return;
    }

    // Récupérer les métriques GitHub
    const metrics = await fetchGitHubProjectMetrics();
    if (!metrics) {
      logger.debug('Could not fetch GitHub metrics, skipping update');
      return;
    }

    const now = new Date().toISOString().replace('T', ' ').substring(0, 19);

    // Lire le dashboard actuel
    const dashboardContent = await fs.readFile(dashboardPath, 'utf8');
    const lines = dashboardContent.split('\n');

    // Trouver la section Métriques
    const metricsHeaderIndex = lines.findIndex(line =>
      line.includes('## Métriques')
    );

    if (metricsHeaderIndex === -1) {
      logger.debug('Métriques section not found in dashboard');
      return;
    }

    // Trouver la fin de la section Métriques (prochain ##)
    let metricsEndIndex = lines.findIndex((line, idx) =>
      idx > metricsHeaderIndex && line.startsWith('##')
    );
    if (metricsEndIndex === -1) {
      metricsEndIndex = lines.length;
    }

    // Construire le nouveau contenu de la section Métriques
    const newMetricsContent = `## Métriques

| Métrique | Valeur | Source |
|----------|--------|--------|
| **GitHub Project #67** | ${metrics.totalItems} items | gh api graphql |
| **Issues ouvertes** | ${metrics.openIssues} | gh issue list |

### Dernière activité par machine

| Machine | Dernière update | Status |
|---------|----------------|--------|
| myia-ai-01 | ${now} | 🟢 |
| myia-po-2026 | ${now} | 🟢 |
| myia-web1 | - | 🟡 |
| myia-po-2023 | - | 🟡 |
| myia-po-2024 | - | 🟡 |
| myia-po-2025 | - | 🟡 |
`;

    // Remplacer la section Métriques
    const beforeMetrics = lines.slice(0, metricsHeaderIndex);
    const afterMetrics = lines.slice(metricsEndIndex);

    const newLines = [
      ...beforeMetrics,
      newMetricsContent,
      '',
      ...afterMetrics
    ];

    // Mettre à jour l'horodatage global
    const machineId = getLocalMachineId();
    for (let i = 0; i < newLines.length; i++) {
      if (newLines[i].includes('Dernière mise à jour:')) {
        newLines[i] = `**Dernière mise à jour:** ${now} par ${machineId}:roo-extensions`;
        break;
      }
    }

    // Écrire le dashboard mis à jour
    await fs.writeFile(dashboardPath, newLines.join('\n'), 'utf8');

    logger.info('Dashboard metrics updated', { totalItems: metrics.totalItems, openIssues: metrics.openIssues });
  } catch (error) {
    logger.debug('Dashboard metrics update failed (non-critical)', { error: String(error) });
  }
}
