/**
 * Outil MCP : roosync_messages
 *
 * Outil consolide pour la messagerie inter-machines RooSync.
 * Regroupe : roosync_send + roosync_read + roosync_manage + roosync_attachments (4→1)
 *
 * Actions: send, reply, amend, inbox, message, mark_read, archive,
 *          bulk_mark_read, bulk_archive, cleanup, stats, attachments_list,
 *          attachments_get, attachments_delete
 *
 * @module tools/roosync/messages
 * @version 1.0.0
 * @see #1841 (Cluster G: messagerie)
 */

import { z } from 'zod';
import { roosyncSend } from './send.js';
import { roosyncRead } from './read.js';
import { roosyncManage } from './manage.js';
import { roosyncAttachments } from './roosync-attachments.tool.js';
import { createLogger } from '@vibesync/core/utils/logger';
import { StateManagerError } from '@vibesync/core/types/errors';
import {
  canonicalMachineId,
  parseMachineWorkspace,
  resolveCallerIdentity,
  getLocalMachineId,
  TRUSTED_CALLER_IDS_ENV,
} from '../../utils/message-helpers.js';

/**
 * #3702: the bulk actions honor the `workspace` override (#1498) the same way
 * `inbox` does — folded into the effective reader identity (`as`) instead of
 * silently dropped. Same machine only: a workspace override carrying a machine
 * part different from the caller's is an explicit identity conflict, never a
 * silent machine switch (#3177/#3591).
 */
function foldBulkWorkspace(callerAs: string | undefined, workspace: string | undefined): string | undefined {
  if (!workspace) return callerAs;
  let machinePart: string | undefined;
  let workspacePart = workspace;
  if (workspace.includes(':')) {
    const [m, ...rest] = workspace.split(':');
    machinePart = m;
    workspacePart = rest.join(':');
  }
  const baseMachine = callerAs
    ? parseMachineWorkspace(callerAs).machineId
    : getLocalMachineId();
  if (machinePart && machinePart.toLowerCase() !== baseMachine.toLowerCase()) {
    throw new StateManagerError(
      `Conflit d'identité : as="${callerAs ?? '(local)'}" mais workspace="${workspace}" désigne la machine "${machinePart}". ` +
        `Le bulk opère sur la machine de l'appelant — fournissez le workspace SEUL (#3177).`,
      'VALIDATION_FAILED',
      'RooSyncMessagesTool',
      { as: callerAs, workspace, machineFromWorkspace: machinePart }
    );
  }
  return workspacePart ? `${baseMachine}:${workspacePart}` : baseMachine;
}

const logger = createLogger('RooSyncMessagesTool');

// ====================================================================
// SHORTHAND RESOLUTION (#2241)
// ====================================================================

const SHORTHAND_MAP: Record<string, string> = {
  hermes: 'myia-po-2026:hermes-agent',
  nanoclaw: 'myia-ai-01:nanoclaw',
};

function resolveAddressShorthand(to: string | undefined): string | undefined {
  if (!to) return to;
  const resolved = SHORTHAND_MAP[to.toLowerCase()];
  if (resolved) {
    logger.info(`[#2241] Shorthand resolved: "${to}" → "${resolved}"`);
    return resolved;
  }
  return to;
}

// ====================================================================
// SCHEMA
// ====================================================================

export const MessagesArgsSchema = z.object({
  action: z.enum([
    // Send family
    'send', 'reply', 'amend',
    // Read family
    'inbox', 'message',
    // Manage family
    'mark_read', 'archive', 'bulk_mark_read', 'bulk_archive', 'cleanup', 'stats',
    // Attachments family
    'attachments_list', 'attachments_get', 'attachments_delete'
  ]).describe('Action a effectuer'),

  // --- Send/Reply/Amend params ---
  to: z.string().optional().describe('Destinataire (requis pour send): machine, machine:workspace, ou shorthand (hermes=po-2026:hermes-agent, nanoclaw=ai-01:nanoclaw) #2241'),
  subject: z.string().optional().describe('Sujet (requis pour send)'),
  body: z.string().optional().describe('Corps du message (requis pour send/reply)'),
  priority: z.enum(['LOW', 'MEDIUM', 'HIGH', 'URGENT']).optional().describe('Priorite. Send/reply (defaut serveur MEDIUM si omis — ne pas pre-remplir) + filtre inbox (egalite exacte, #3351 suite 07/09) + filtres bulk'),
  tags: z.array(z.string()).optional().describe('Tags optionnels'),
  thread_id: z.string().optional().describe('ID du thread pour regroupement'),
  reply_to: z.string().optional().describe('Reference message ID — uniquement pour action="send" (thread un nouveau message sur un message existant). NE PAS utiliser pour action="reply"/"amend"/"mark_read" : voir message_id. #3029'),
  // #3654 — optionnel sur action="send" (clé d'idempotence, miroir du
  // messageId du dashboard append #3276). Mécanique : si un message avec
  // exactement cet id existe déjà côté expéditeur (inbox+sent, sous le from
  // résolu), la 2e écriture est absorbée et un flag { deduplicated: true,
  // existingTimestamp } est retourné. Permet au caller de distinguer
  // « landé en >timeout client » de « jamais landé » quand un send timeout
  // (cf. po-2025 14/09 16:05Z : HIGH vers ai-01, 120s timeout, livraison
  // incertaine ; sans clé, le retry sur timeout fabrique un jumeau).
  messageId: z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/, '#3654 messageId invalide : caractères autorisés [A-Za-z0-9._:-], 1-128 caractères — l\'id devient un nom de fichier côté persistance').optional().describe('#1170 Cle d idempotence pour action="send" ET action="reply" (exclue de amend — rejet bruyant : amend mute un message existant, un retry au contenu identique est naturellement convergent, la clé n a pas de cible). Si un message du meme expediteur porte deja exactement cet id, la 2e operation est absorbee (miroir du messageId dashboard append #3276). Le caller peut ainsi distinguer « lande en >timeout » de « jamais lande » apres un timeout client. L id est PERSISTE tel quel (review #1157) : un retry avec la meme cle absorbe meme apres un nouveau process serveur.'),
  message_id: z.string().optional().describe('ID du message cible — requis pour actions reply/amend/mark_read/archive/message/attachments_list/get/delete. Alias rétro-compatible de reply_to accepté pour reply/amend. #3029'),
  new_content: z.string().optional().describe('Nouveau contenu (requis pour amend)'),
  reason: z.string().optional().describe('Raison de la modification (amend)'),
  auto_destruct: z.boolean().optional().describe('Auto-destruction apres lecture. #6040 : ignore pour une livraison de piece de cle (piece dont le nom annonce une cle) — le message est marque lu avant que la piece soit recuperee, une destruction a la lecture perdrait la cle'),
  destruct_after_read_by: z.array(z.string()).optional().describe('Machines devant lire avant destruction'),
  destruct_after: z.string().optional().describe('TTL avant destruction (ex: 30m, 2h, 1d). Seul (sans auto_destruct) = duree de vie sans destruction a la lecture (#6040)'),
  attachments: z.array(z.object({
    path: z.string(),
    filename: z.string().optional()
  })).optional().describe('Pieces jointes (pour send/reply). #6040 : une piece dont le NOM annonce une cle part avec 7 jours de vie par defaut, sans destruction a la lecture, et attachments_get n en rend jamais la valeur'),

  // --- Read/Inbox params ---
  status: z.enum(['unread', 'read', 'all']).optional().describe('Filtrer inbox par statut (defaut: all)'),
  limit: z.number().optional().describe('Max messages inbox'),
  page: z.number().optional().describe('Numero de page (1-based, requiert per_page)'),
  per_page: z.number().optional().describe('Messages par page (seul : page 1)'),
  // #5342 — borne de la lecture inbox : meme parametre, meme sens que la famille dashboard.
  maxChars: z.number().int().nonnegative().optional().describe('inbox: budget de caracteres servis (markdown defaut 8000, json sans defaut, 0 = pas de limite). Coupe par lignes entieres ; un resultat coupe porte un bloc truncation avec le nombre de non-lus non montres et l appel page/per_page de la tranche suivante'),
  mark_as_read: z.boolean().optional().describe('Marquer comme lu (mode message, defaut: false)'),
  deep: z.boolean().optional().describe('#3292 inbox: scanner TOUT le pool au lieu de la slice recente au cold-start (defaut: false = ~100 recents servis synchronement, hydratation du reste en arriere-plan)'),
  workspace: z.string().optional().describe('Override workspace filter (#1498). Identifiant de workspace SEUL — la machine reste la vôtre (ou to_machine). Passer "machine:workspace" ici produit une identité-valise inconnue de la flotte (#3177)'),
  to_machine: z.string().optional().describe('Override machine filter (#1498, avance). NB: pas "machineId" — ce param n existe pas et est rejeté depuis #3177'),

  // --- Manage bulk params (from/subject_contains also honored on inbox, #3351) ---
  from: z.string().optional().describe('Filtrer par expediteur — substring insensible a la casse (inbox + bulk)'),
  // #3996 — contrainte ISO-8601-Z : un datetime sans offset était parsé en TZ
  // LOCALE du serveur à la comparaison → la fenêtre glissait selon le siège.
  before_date: z.string().regex(
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/,
    'before_date doit être un timestamp ISO-8601 UTC avec suffixe Z, ex. "2026-10-01T00:00:00Z" — un datetime sans offset est parsé selon la TZ locale du serveur, la fenêtre de filtre glisserait selon la machine qui exécute (#3996)'
  ).optional().describe('Filtrer avant date — timestamp ISO-8601 UTC, suffixe Z obligatoire (#3996) ; bulk uniquement — rejeté sur inbox (#3351)'),
  subject_contains: z.string().optional().describe('Filtrer par sujet — substring insensible a la casse (inbox + bulk)'),
  tag: z.string().optional().describe('Filtrer par tag (bulk uniquement — rejeté sur inbox, #3351)'),

  // --- Attachments params ---
  uuid: z.string().optional().describe('UUID piece jointe (requis pour attachments_get/delete). Pour attachments_get, alternative #3256 : message_id + filename si l UUID est inconnu'),
  filename: z.string().optional().describe('#3256 — alternative a uuid pour attachments_get : nom du fichier, resolu via les refs du message_id fourni'),
  targetPath: z.string().optional().describe('Chemin destination pour attachments_get — #1105 : omettez-le pour recevoir le contenu en base64 dans le résultat MCP (client distant ; plafond inline 1 MB, #3997 : au-delà la lecture inline est refusée et exige targetPath), fournissez-le pour une copie SIDE-SERVEUR (chemin de l hôte RooSync, pas du client). #6040 : une pièce dont le NOM annonce une clé n est JAMAIS rendue en inline — targetPath est requis pour elle (la valeur est écrite dans ce chemin, le résultat ne rend que sa taille et son empreinte tronquée)'),

  // --- Caller identity (#3591) ---
  as: z.string().optional().describe('#3591 Caller identity assertion for gateway seats (chaîne mcp-remote/myia-mcp-proxy résout l appelant côté serveur comme l hôte proxy). Format "machine" ou "machine:workspace". Honoré uniquement si l env serveur ROOSYNC_TRUSTED_CALLER_IDS le liste — entrée "machine" (toute la machine) ou "machine:workspace" (cette seule voie) — sinon rejet bruyant. S applique à send/reply/amend (expéditeur), message/mark_read/archive (garde d accès), inbox/bulk/cleanup/stats (machine par défaut). Aucun effet (rejeté) sur attachments_*.'),

  // --- Output format ---
  format: z.enum(['json', 'markdown']).optional().describe('Format de sortie pour inbox/stats')
});

export type MessagesArgs = z.infer<typeof MessagesArgsSchema>;

// ====================================================================
// IMPLEMENTATION
// ====================================================================

// #3173/#3177 — Identifiants plausibles mais absents du schéma. Un appel inbox
// avec `machineId` rendait l'inbox de l'identité serveur sans erreur ni mention
// du param ignoré (mesuré po-2026 c.252 escaladé à tort en « filtrage cassé »,
// root-causé po-2025 #3177). Zod .strict() rejette toute clé inconnue, mais le
// message générique ne nomme pas le param réel — cette table le fait.
const KNOWN_ALIAS_HINTS: Record<string, { realParam: string; note: string }> = {
  machineId: { realParam: 'to_machine', note: 'override machine filter (avancé)' },
  machine_id: { realParam: 'to_machine', note: 'override machine filter (avancé)' },
};

// ====================================================================
// CALLER IDENTITY ASSERTION (#3591)
// ====================================================================

/**
 * Env var listing the identities whose assertion MAY be honored via `as` on
 * this RSM process. Set by the operator of the host that runs the process
 * (for the mcp-remote/myia-mcp-proxy chain: the proxy host's spawn env).
 * Comma-separated, entries are "machine" (the whole machine is trusted — the
 * workspace part of the assertion is then free) or "machine:workspace" (that
 * single lane only: the machine-only assertion and every other workspace of
 * that machine stay refused — decision user 19/10/2026). Single definition:
 * message-helpers (single choke point).
 */

/**
 * Canonicalize the `as` assertion and delegate the trust check to
 * resolveCallerIdentity (#3591, review #1154) — the SINGLE choke point that
 * the legacy registry path (direct roosync_send/read/manage calls) also
 * traverses. Delegating here keeps the loud rejection BEFORE the dispatcher
 * routes to the sub-tools, so an untrusted assertion never invokes them.
 *
 * A provided parameter must be honored or rejected loudly, never silently
 * ignored (#3177) — the trust gate itself lives in message-helpers.
 *
 * @returns the canonical asserted id ("machine" or "machine:workspace"),
 *          or undefined when no assertion was made
 */
function resolveAssertedCaller(as: string | undefined): string | undefined {
  // Blank = absent (mirror of resolveCallerIdentity's blank guard — a
  // whitespace-only `as` must not log a bogus "asserted" line).
  if (!as?.trim()) return undefined;
  const canonical = resolveCallerIdentity(as).fullId;
  logger.info(`[#3591] Caller identity asserted: "${canonical}" (trusted via ${TRUSTED_CALLER_IDS_ENV})`);
  return canonical;
}

export async function roosyncMessages(args: MessagesArgs) {
  // #3029 AC-4: MessagesArgsSchema consumed at runtime as the active validation layer,
  // not just a type source (z.infer). Throws ZodError on genuinely malformed input;
  // valid input passes through unchanged (handler cherry-picks known keys downstream).
  // #3177: .strict() — un param inconnu (ex: machineId) doit échouer l'appel,
  // jamais être strippe silencieusement puis résolu en identité serveur.
  // La détection d'alias précède le parse pour nommer le param réel dans le message.
  const unknownKeys = Object.keys(args).filter(
    (k) => !(k in MessagesArgsSchema.shape)
  );
  const aliasHint = unknownKeys
    .map((k) => KNOWN_ALIAS_HINTS[k])
    .filter(Boolean)[0];
  if (aliasHint) {
    // StateManagerError/VALIDATION_FAILED pour la cohérence avec la garde #3173
    // conversation_browser (rejectedParam/expectedParam), pas un Error brut.
    throw new StateManagerError(
      `Paramètre(s) inconnu(s) pour roosync_messages : ${unknownKeys.join(', ')}. ` +
      `Vouliez-vous "${aliasHint.realParam}" (${aliasHint.note}) ? ` +
      `Un paramètre fourni doit être honoré, jamais ignoré silencieusement (#3173/#3177).`,
      'VALIDATION_FAILED',
      'RooSyncMessagesTool',
      { rejectedParams: unknownKeys, expectedParam: aliasHint.realParam }
    );
  }

  // #1075 — un binding qui force-inclus les optionnels les sérialise en ''.
  // La garde inbox (plus bas) tolère déjà '', mais zod rejette '' sur l'enum
  // AVANT elle (invalid_enum_value) : la tolérance documentée était inatteignable.
  // On strip '' des champs filtres connus AVANT le parse pour la rendre effective.
  // messageId inclus (#3996 suite 02/10) : sa regex {1,128} rejetait '' avant
  // toute garde, laissant l'inbox illisible pour ces bindings (po-2025 CoursIA-2).
  for (const k of ['priority', 'before_date', 'tag', 'from', 'subject_contains', 'messageId'] as const) {
    if (args[k] === '') delete (args as Record<string, unknown>)[k];
  }

  const parsed = MessagesArgsSchema.strict().parse(args);
  args = parsed;
  const { action } = args;

  // --- #3591 caller identity assertion --------------------------------
  // `from` on the send family was the trap the po-2026 seat fell into:
  // "From mensonger malgré from: explicite" — the param is an inbox/bulk
  // filter and was silently unused by send/reply/amend. #3177: honor or
  // reject loudly, never ignore.
  if ((action === 'send' || action === 'reply' || action === 'amend') && args.from) {
    throw new StateManagerError(
      `Paramètre "from" n'est pas l'expéditeur : c'est un filtre inbox/bulk (substring). ` +
      `Pour fixer l'expéditeur d'un siège gateway (chaîne mcp-remote), utilisez "as" (#3591) — ` +
      `machine:workspace assertable si listée dans ${TRUSTED_CALLER_IDS_ENV} — entrée "machine" (toute la machine) ou "machine:workspace" (cette seule voie).`,
      'VALIDATION_FAILED',
      'RooSyncMessagesTool',
      { rejectedParams: ['from'], expectedParam: 'as' }
    );
  }
  if (args.as && (action === 'attachments_list' || action === 'attachments_get' || action === 'attachments_delete')) {
    throw new StateManagerError(
      `Paramètre "as" sans effet sur attachments_* : ces actions ne résolvent pas d'identité appelant. ` +
      `Un paramètre fourni doit être honoré, jamais ignoré silencieusement (#3177/#3591).`,
      'VALIDATION_FAILED',
      'RooSyncMessagesTool',
      { rejectedParams: ['as'] }
    );
  }
  const callerAs = resolveAssertedCaller(args.as);
  // Une assertion ET un override de machine explicites et divergents =
  // conflit d'identité, jamais to_machine-wins silencieux (miroir de la
  // garde #3177 de readInboxMode).
  if (callerAs && args.to_machine) {
    const asMachine = parseMachineWorkspace(callerAs).machineId.toLowerCase();
    const toMachine = canonicalMachineId(args.to_machine.trim()).toLowerCase();
    if (asMachine !== toMachine) {
      throw new StateManagerError(
        `Conflit d'identité : as="${callerAs}" mais to_machine="${args.to_machine}" désigne la machine "${toMachine}". ` +
        `Fournissez UNE identité de machine — un identifiant fourni doit être honoré, jamais ignoré (#3177/#3591).`,
        'VALIDATION_FAILED',
        'RooSyncMessagesTool',
        { to_machine: args.to_machine, as: callerAs }
      );
    }
  }

  switch (action) {
    // --- Send family ---
    case 'send':
      return roosyncSend({
        action: 'send',
        to: resolveAddressShorthand(args.to),
        subject: args.subject,
        body: args.body,
        priority: args.priority,
        tags: args.tags,
        thread_id: args.thread_id,
        reply_to: args.reply_to,
        // #3654: passe la clé d'idempotence à send.ts. La détection
        // d'alias (`KNOWN_ALIAS_HINTS`) ignore `messageId` à dessein —
        // c'est une clé MCP légitime, pas un alias d'un autre param.
        messageId: args.messageId,
        auto_destruct: args.auto_destruct,
        destruct_after_read_by: args.destruct_after_read_by,
        destruct_after: args.destruct_after,
        attachments: args.attachments,
        as: callerAs
      });

    case 'reply':
      // #3029: Alias reply_to → message_id pour rétro-compatibilité (agent passes reply_to expecting "the message to reply to").
      // L'alias est ignoré si message_id est déjà fourni.
      // #1170: messageId (clé d'idempotence) passe au même titre que sur send.
      // #3995: attachments passe AUSSI — le schéma les documente pour toute
      // action ; les dropper ici envoyait un reply sans PJ sous un succès muet.
      // #3995 suite (dispatch ai-01 09:09Z): idem auto_destruct/destruct_after/
      // destruct_after_read_by — acceptés par le schéma pour toute action, ils
      // étaient droppés ici : la réponse partait durable alors que l'appelant
      // avait demandé une éphémère.
      return roosyncSend({
        action: 'reply',
        message_id: args.message_id ?? args.reply_to,
        body: args.body,
        priority: args.priority,
        tags: args.tags,
        messageId: args.messageId,
        auto_destruct: args.auto_destruct,
        destruct_after_read_by: args.destruct_after_read_by,
        destruct_after: args.destruct_after,
        attachments: args.attachments,
        as: callerAs
      });

    case 'amend':
      // #3029: Idem — alias reply_to accepté pour amend (consistance avec reply).
      // #1170: messageId est forwardé pour être REJETÉ bruyamment par le
      // routeur send.ts (exclusion documentée) — jamais droppé en silence (#3177).
      // #3995: attachments suit la même voie — rejet explicite au routeur.
      return roosyncSend({
        action: 'amend',
        message_id: args.message_id ?? args.reply_to,
        new_content: args.new_content,
        reason: args.reason,
        messageId: args.messageId,
        attachments: args.attachments,
        as: callerAs
      });

    // --- Read family ---
    case 'inbox': {
      // #3351: from/subject_contains are honored (passed below), and since
      // 07/09 so is priority — the 06-07/09 retry loops (sessions IS-2026,
      // claudish : 20+ rejets identiques en 2 min, valeurs LOW réelles =
      // intention de filtrer + MEDIUM matérialisé du défaut documenté)
      // ont montré que le rejet bulk-only de priority produisait une boucle
      // sans issue : un paramètre fourni doit être HONORÉ (#3177), pas
      // transformé en erreur que le client réémet à l'identique.
      // Restent bulk-only : before_date, tag — aucun signal d'usage inbox.
      // '' ne compte pas : binding qui sérialise les optionnels vides (friction
      // po-2025 01/09) — pas une intention d'appelant, et chaque site aval
      // (manage hasAnyFilter, filtres MessageManager) traite déjà '' comme absent.
      const bulkOnlyParams = (['before_date', 'tag'] as const)
        .filter(p => args[p] !== undefined && args[p] !== '');
      if (bulkOnlyParams.length > 0) {
        throw new StateManagerError(
          `Paramètre(s) bulk-only pour roosync_messages inbox : ${bulkOnlyParams.join(', ')}. ` +
          `Ces filtres ne s'appliquent qu'aux actions bulk (bulk_mark_read / bulk_archive). ` +
          `Un paramètre fourni doit être honoré, jamais ignoré silencieusement (#3351/#3177).`,
          'VALIDATION_FAILED',
          'RooSyncMessagesTool',
          { rejectedParams: bulkOnlyParams, expectedParam: 'from | subject_contains | priority' }
        );
      }
      return roosyncRead({
        mode: 'inbox',
        status: args.status,
        limit: args.limit,
        page: args.page,
        per_page: args.per_page,
        maxChars: args.maxChars,
        workspace: args.workspace,
        to_machine: args.to_machine,
        format: args.format,
        deep: args.deep,
        from: args.from,
        subject_contains: args.subject_contains,
        priority: args.priority,
        as: callerAs
      });
    }

    case 'message':
      return roosyncRead({
        mode: 'message',
        message_id: args.message_id,
        mark_as_read: args.mark_as_read,
        as: callerAs
      });

    // --- Manage family ---
    case 'mark_read':
      return roosyncManage({ action: 'mark_read', message_id: args.message_id, as: callerAs });

    case 'archive':
      return roosyncManage({ action: 'archive', message_id: args.message_id, as: callerAs });

    case 'bulk_mark_read':
      return roosyncManage({
        action: 'bulk_mark_read',
        from: args.from,
        priority: args.priority,
        before_date: args.before_date,
        subject_contains: args.subject_contains,
        tag: args.tag,
        as: foldBulkWorkspace(callerAs, args.workspace)
      });

    case 'bulk_archive':
      return roosyncManage({
        action: 'bulk_archive',
        from: args.from,
        priority: args.priority,
        before_date: args.before_date,
        subject_contains: args.subject_contains,
        tag: args.tag,
        as: foldBulkWorkspace(callerAs, args.workspace)
      });

    case 'cleanup':
      return roosyncManage({ action: 'cleanup', as: callerAs });

    case 'stats':
      return roosyncManage({ action: 'stats', format: args.format, as: callerAs });

    // --- Attachments family ---
    case 'attachments_list':
      return roosyncAttachments({
        action: 'list',
        message_id: args.message_id,
        page: args.page,
        per_page: args.per_page
      });

    case 'attachments_get':
      return roosyncAttachments({
        action: 'get',
        uuid: args.uuid,
        filename: args.filename,
        message_id: args.message_id,
        targetPath: args.targetPath
      });

    case 'attachments_delete':
      return roosyncAttachments({
        action: 'delete',
        uuid: args.uuid
      });

    default: {
      const _exhaustive: never = action;
      throw new Error(`Unknown action: ${_exhaustive}`);
    }
  }
}
