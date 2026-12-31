/**
 * Outil MCP : roosync_send
 *
 * Envoi, réponse, et amendement de messages RooSync.
 *
 * @module roosync/send
 * @version 1.0.0
 */

import { MessageManager, getMessageManager } from '../../services/MessageManager.js';
import { AttachmentManager } from '../../services/roosync/AttachmentManager.js';
import {
  isSecretShapedFilename,
  SECRET_ATTACHMENT_DEFAULT_TTL,
} from '../../services/roosync/secret-attachment.js';
import { getSharedStatePath } from '../../utils/shared-state-path.js';
import { createLogger, Logger } from '@vibesync/core/utils/logger';
import { recordRooSyncActivityAsync } from './heartbeat-activity.js';
import { MessageManagerError, MessageManagerErrorCode } from '@vibesync/core/types/errors';
import {
  formatDate,
  formatDateFull,
  getPriorityIcon,
  getStatusIcon,
  getLocalMachineId,
  resolveCallerIdentity
} from '../../utils/message-helpers.js';
import { maskSecretTextForPublication } from '@vibesync/core/utils/secret-redaction';
import { getRooSyncService } from '../../services/lazy-roosync.js';
import { updateDashboardActivityAsync, validateSendMessageRecipient } from '../../utils/dashboard-helpers.js';
// #5884 — PG-primaire armé et l'écriture PostgreSQL refusée : le message n'est
// que sur le Drive, le destinataire (lecture PG) ne peut pas le lire. La
// réponse doit le dire au lieu d'un succès plat.
import { getChannelMessageStorageOutcome } from '../../services/unified-store/channel-storage-outcome.js';

/**
 * #3584 — frontière unique de masquage pour les messages RooSync (send/reply/amend).
 *
 * Masque les champs texte d'un message à la frontière de publication, AVANT que la valeur
 * ne touche le stockage partagé. Couvre :
 *   - les formes auto-descriptives (FORM_LAYER_MARKER : sk-, ghp_, Bearer, ...) ;
 *   - les valeurs secrètes connues du process (env du serveur MCP, .env.secrets, etc.).
 *
 * Volet rétention : la condensation/archivage des dashboards est déjà protégée par
 * `redactMessagesForPublication` côté dashboard.ts ; ici on protège le canal DM, qui
 * n'était PAS couvert par le premier vol de #3584 (incident fondateur : clé embeddings
 * publiée sur le dashboard global le 11/09).
 */
function redactMessageForPublication<T extends { body?: string; subject?: string; new_content?: string }>(args: T): T {
  const originalBody = args.body;
  const originalSubject = args.subject;
  const originalNewContent = args.new_content;

  const maskedBody = args.body !== undefined ? maskSecretTextForPublication(args.body) : args.body;
  const maskedSubject = args.subject !== undefined ? maskSecretTextForPublication(args.subject) : args.subject;
  const maskedNewContent = args.new_content !== undefined ? maskSecretTextForPublication(args.new_content) : args.new_content;

  const fieldsMasked =
    (maskedBody !== originalBody ? 1 : 0) +
    (maskedSubject !== originalSubject ? 1 : 0) +
    (maskedNewContent !== originalNewContent ? 1 : 0);

  if (fieldsMasked === 0) return args;

  logger.warn('[MESSAGE-REDACTION] secret masqué à la publication (#3584)', {
    fieldsMasked,
    bodyMasked: maskedBody !== originalBody,
    subjectMasked: maskedSubject !== originalSubject,
    newContentMasked: maskedNewContent !== originalNewContent,
    to: (args as any).to,
    action: (args as any).action
  });

  return {
    ...args,
    body: maskedBody,
    subject: maskedSubject,
    new_content: maskedNewContent
  } as T;
}

// Logger instance for send tool
const logger: Logger = createLogger('RooSyncSendTool');

/**
 * Tronque un body pour l'aperçu dans la sortie MCP.
 * Montre les 2 premières et 2 dernières lignes non-vides.
 * Utile car Claude Code (VS Code) n'affiche pas les paramètres d'input.
 */
function truncateBodyPreview(body: string, headLines: number = 2, tailLines: number = 2): string {
  const lines = body.split('\n').filter(l => l.trim().length > 0);
  if (lines.length <= headLines + tailLines) {
    return lines.join('\n');
  }
  const head = lines.slice(0, headLines).join('\n');
  const tail = lines.slice(-tailLines).join('\n');
  return `${head}\n[... ${lines.length - headLines - tailLines} lignes masquées ...]\n${tail}`;
}

/**
 * Arguments de l'outil roosync_send
 */
interface RooSyncSendArgs {
  /** Mode d'envoi : 'send', 'reply', ou 'amend' */
  action: 'send' | 'reply' | 'amend';

  // Pour action 'send'
  to?: string;
  subject?: string;
  body?: string;
  priority?: 'LOW' | 'MEDIUM' | 'HIGH' | 'URGENT';
  tags?: string[];
  thread_id?: string;
  reply_to?: string;

  // Pour action 'reply'
  message_id?: string;

  // Pour action 'amend'
  new_content?: string;
  reason?: string;

  // Auto-destruction (#629)
  auto_destruct?: boolean;
  destruct_after_read_by?: string[];
  destruct_after?: string;

  // Pièces jointes (#674)
  attachments?: Array<{
    path: string;
    filename?: string;
  }>;

  /** #3591: asserted caller identity (gateway seats) — canonicalized + gate-checked in resolveCallerIdentity (single choke point) */
  as?: string;

  // #3654/#1170 — clé d'idempotence optionnelle pour action="send" ET
  // action="reply". Si un message du même expéditeur porte déjà exactement cet
  // id, la 2e écriture est absorbée (skip) et le retour contient
  // `deduplicated: true` + l'id existant + son timestamp. Permet au caller de
  // distinguer « landé en >timeout client » de « jamais landé » quand un
  // send/reply timeout (sans clé, le retry sur timeout fabrique un jumeau,
  // comme sur po-2025 14/09 16:05Z). EXCLU de action="amend" (rejet bruyant au
  // routeur : amend mute un message existant, ne crée rien — le retry y est
  // naturellement convergent, une clé d'idempotence n'a pas de cible).
  messageId?: string;
}

/**
 * #6040 B — la durée de vie d'une livraison.
 *
 * Une pièce dont le NOM annonce une clé part avec une durée de vie (7 jours par
 * défaut — celle que l'expéditeur demande si il en demande une) et SANS
 * destruction à la lecture : le message est marqué lu AVANT que la pièce soit
 * récupérée, et une destruction à la lecture perdrait la clé (#6040).
 *
 * Une livraison qui ne porte aucune pièce de clé garde le comportement d'avant :
 * `auto_destruct` vaut ce que l'expéditeur a demandé, et rien d'autre.
 */
function lifetimeOptions(args: RooSyncSendArgs): {
  options: {
    auto_destruct?: boolean;
    destruct_after_read_by?: string[];
    destruct_after?: string;
  } | undefined;
  keyPieces: string[];
  ttl?: string;
} {
  const keyPieces = (args.attachments ?? [])
    .map((a) => a.filename ?? a.path)
    .filter((name) => isSecretShapedFilename(name));
  const ttl =
    args.destruct_after ??
    (keyPieces.length > 0 ? SECRET_ATTACHMENT_DEFAULT_TTL : undefined);
  // La destruction à la lecture est désactivée pour une pièce de clé : le
  // message est marqué lu avant que la pièce soit récupérée — la clé serait
  // perdue. Le reste du message garde le TTL demandé.
  const autoDestruct = args.auto_destruct === true && keyPieces.length === 0;
  if (!autoDestruct && !ttl) {
    return { options: undefined, keyPieces };
  }
  return {
    options: {
      ...(autoDestruct
        ? {
            auto_destruct: true,
            ...(args.destruct_after_read_by
              ? { destruct_after_read_by: args.destruct_after_read_by }
              : {}),
          }
        : {}),
      ...(ttl ? { destruct_after: ttl } : {}),
    },
    keyPieces,
    ttl,
  };
}

/**
 * #6040 B — la ligne de durée de vie d'une livraison de pièce de clé.
 * L'expéditeur voit ce que sa pièce devient : une durée de vie, pas une
 * destruction à la lecture.
 */
function keyPieceInfo(
  message: {
    destruct_after?: string;
    expires_at?: string;
  },
  keyPieces: string[],
  // Revue ms#2581 (Hermes P3) : la durée demandée, celle que
  // `lifetimeOptions` a retenue — pas celle lue sur le message rangé.
  requestedTtl?: string
): string {
  if (keyPieces.length === 0) return '';
  const ttl = requestedTtl ?? message.destruct_after ?? SECRET_ATTACHMENT_DEFAULT_TTL;
  const expires = message.expires_at
    ? ` (expire le ${formatDateFull(message.expires_at)})`
    : '';
  return `\n**🔐 Pièce de clé :** ${keyPieces.map((n) => `\`${n}\``).join(', ')} — durée de vie **${ttl}**${expires}, **destruction à la lecture désactivée** (#6040 : le message est marqué lu avant que la pièce soit récupérée — la clé serait perdue).`;
}

/**
 * Envoie un nouveau message à une autre machine
 *
 * @param args Arguments de l'outil
 * @param messageManager Instance de MessageManager
 * @returns Résultat de l'envoi
 */
async function sendNewMessage(
  args: RooSyncSendArgs,
  messageManager: MessageManager
): Promise<string> {
  logger.info('🚀 Starting send message operation');

  // Validation des paramètres requis
  if (!args.to) {
    throw new MessageManagerError(
      'Paramètre "to" requis : ID de la machine destinataire',
      MessageManagerErrorCode.INVALID_MESSAGE_FORMAT,
      { missingParam: 'to', providedArgs: Object.keys(args) }
    );
  }

  // #4206 — garde à l'envoi : un `to` mal formé s'écrivait sans échouer et
  // personne ne le lisait (27 orphelines recensées). Refus AVANT toute
  // écriture, avec la correction quand elle est évidente (`po-2023` →
  // `myia-po-2023`). Même union d'acceptation que la garde des mentions
  // ms#1413 (forme myia-* ∪ extra-liste famille B ∪ roster) pour ne pas
  // couper un consommateur vivant (poller NanoClaw).
  const recipientVerdict = validateSendMessageRecipient(args.to);
  if (!recipientVerdict.ok) {
    const hint = recipientVerdict.suggestion
      ? ` (suggestion : ${recipientVerdict.suggestion})`
      : '';
    throw new MessageManagerError(
      `Destinataire invalide "${args.to}" : ${recipientVerdict.reason}${hint}. Forme attendue : all | myia-po-2023 | myia-po-2023:roo-extensions`,
      MessageManagerErrorCode.INVALID_MESSAGE_FORMAT,
      {
        to: args.to,
        reason: recipientVerdict.reason,
        suggestion: recipientVerdict.suggestion,
        guard: '#4206 send-time recipient guard'
      }
    );
  }

  if (!args.subject) {
    throw new MessageManagerError(
      'Paramètre "subject" requis : Sujet du message',
      MessageManagerErrorCode.INVALID_MESSAGE_FORMAT,
      { missingParam: 'subject', providedArgs: Object.keys(args) }
    );
  }

  if (!args.body) {
    throw new MessageManagerError(
      'Paramètre "body" requis : Corps du message',
      MessageManagerErrorCode.INVALID_MESSAGE_FORMAT,
      { missingParam: 'body', providedArgs: Object.keys(args) }
    );
  }

  // Obtenir l'ID complet local (machine + workspace si configuré).
  // #3591 : un siège gateway asserte son identité réelle via `as` (gate
  // ROOSYNC_TRUSTED_CALLER_IDS dans resolveCallerIdentity, appelée ici) —
  // sinon le from hérite de l'hôte proxy et les réponses arrivent dans la
  // mauvaise mailbox.
  // ms#1339 : la dérivation process (`as` absent) est EXPOSÉE dans l'ack —
  // l'héritage silencieux de la lane hôte a estampillé des messages du nom
  // de la passerelle (03/10, classe #3591/#3230).
  const callerIdentity = resolveCallerIdentity(args.as);
  const from = callerIdentity.fullId;
  logger.debug('📍 Message routing', { from, to: args.to });

  // #3654 — idempotence sur action="send" : si le caller a passé un messageId
  // explicite, on regarde d'abord si un message existe déjà avec cet id.
  // Si oui, on absorbe la 2e écriture (pas de sendMessage, pas de pièce jointe,
  // pas de heartbeat parasite) et on retourne un résultat qui annonce
  // `deduplicated: true` + `existingTimestamp` — c'est exactement ce qui
  // manque au caller pour distinguer « landé en >timeout client » de
  // « jamais landé » quand un send timeout (po-2025 14/09 16:05Z, HIGH DM,
  // 120 s timeout, livraison incertaine → retry = jumeau sans cette clé).
  //
  // Miroir de l'idempotence messageId du dashboard append (#3276) :
  // déterministe, opts-in (id auto-généré = jamais de collision possible
  // sur 2 appels successifs, et `deduplicated: true` n'apparaît que sur
  // les résultats où le caller a explicitement opté pour la clé).
  //
  // NB : on ne vérifie que les chemins où l'expéditeur « détient » le
  // message — sa `inbox/` (reçu en miroir d'un send où il est aussi `to`)
  // et sa `sent/`. Si un autre expéditeur a utilisé le même id, ce n'est
  // PAS notre problème (#3654 demande « mon propre message réémis »).
  if (args.messageId) {
    const dedupStart = Date.now();
    const existing = await messageManager.getMessage(args.messageId, from, 'read', { outgoingKey: true });
    const dedupMs = Date.now() - dedupStart;
    if (existing) {
      // Garde-fou cohérence : si l'existant n'est PAS du même expéditeur,
      // c'est une collision d'id (un autre seat a utilisé le même messageId).
      // On n'absorbe pas, on log un warning, et on laisse le sendMessage
      // partir — il va de toute façon générer un id différent côté MessageManager
      // (le path de génération est distinct, voir MessageManager.sendMessage).
      // Le warning permet au caller de comprendre pourquoi sa clé a été
      // ignorée sans pour autant bloquer l'envoi.
      if (existing.from && existing.from !== from) {
        logger.warn('[#3654] messageId collision — id already used by a different sender, send proceeds with auto-generated id', {
          messageId: args.messageId,
          existingFrom: existing.from,
          callerFrom: from,
          to: args.to
        });
      } else {
        logger.info('[#3654] Send deduplicated — explicit messageId already present', {
          messageId: args.messageId,
          existingTimestamp: existing.timestamp,
          dedupMs
        });
        // #5884 pt1 — l'existant retrouvé n'est que sur le Drive (PG muet) :
        // le rejeu absorbé porte le même avertissement que la 1re tentative.
        const absorbedDriveOnly = getChannelMessageStorageOutcome(existing) === 'drive-only';
        const absorbedPgWarning = absorbedDriveOnly
          ? `\n\n⚠️ **[PG-REFUS #5884] Ce message n'existe QUE sur le Drive (G:), pas dans le magasin PostgreSQL** — PostgreSQL n'a pas répondu : la copie trouvée est celle de la tentative précédente. Les sièges qui lisent PostgreSQL ne le voient pas — **le destinataire ${existing.to} ne peut pas le lire**. Une fois PostgreSQL rétabli, **renvoyer avec le même \`messageId\` : \`${existing.id}\`** (renvoi idempotent, aucun doublon).`
          : '';
        const contentMismatch = (existing.body ?? '') !== (args.body ?? '');
        return `♻️ **Message absorbé par idempotence (#3654)** — un message avec l'id \`${args.messageId}\` existe déjà (envoyé le ${formatDateFull(existing.timestamp)}, depuis \`${existing.from}\`). La réémission a été ignorée.

**ID :** \`${existing.id}\`
**De :** ${existing.from}
**À :** ${existing.to}
**Sujet :** ${existing.subject}
**Priorité :** ${getPriorityIcon(existing.priority)} ${existing.priority}
**Timestamp :** ${formatDate(existing.timestamp)}${contentMismatch ? `\n\n⚠️ **Avertissement :** le \`body\` du nouvel appel diffère de l'existant — l'entrée existante est conservée (${existing.timestamp}). Si l'intention est de remplacer le contenu, utilisez \`action: "amend"\` à la place.` : ''}${absorbedPgWarning}

---

💡 **Pourquoi ce retour existe.** Un timeout client (cf. \`#2267\`) sur un send ne signifie PAS que l'envoi a échoué : la persistance GDrive peut continuer après que la course contre le timer ait été perdue. Sans clé d'idempotence, tout retry sur timeout fabrique un **jumeau**. Avec \`messageId\` explicite, le 2e appel détecte l'entrée existante et absorbe — le caller peut alors conclure « landé en >timeout » sans dupliquer.`;
      }
    }
    logger.debug('[#3654] messageId not found locally, proceeding with send', {
      messageId: args.messageId,
      lookupMs: dedupMs
    });
  }

  // Build auto-destruct options (#629)
  // #6040 B — une livraison de pièce de clé porte une durée de vie (7 jours par
  // défaut) et jamais une destruction à la lecture.
  const lifetime = lifetimeOptions(args);
  const autoDestructOpts = lifetime.options;

  // #3654 — instrumentation côté serveur : mesurer la durée RÉELLE du write
  // (sendMessage = persistance GDrive + miroir PG, ce qui pend en cas de
  // timeout client). Cette durée est loggée avec le résultat succès et
  // ajoutée au résultat retourné au caller via une ligne dédiée, pour qu'un
  // timeout client (cf. #2267) suivi d'un retour retry ne fasse plus jamais
  // fabriquer un jumeau dans l'ignorance : si le log serveur dit
  // `writeMs: 45000` ET un send ultérieur absorbe (idempotence messageId),
  // le caller peut conclure « landé en 45 s, le timeout client était trop
  // court » ; si le log serveur ne montre pas de send passé, c'est que le
  // write a été tué avant d'atterrir et le retry est légitime.
  const writeStart = Date.now();
  // Envoyer le message — la clé d'idempotence explicite voyage jusqu'à la
  // persistance (review #1157 : consultée seule, elle ne pouvait jamais
  // absorber un retry ; cf. MessageManager.sendMessage options.messageId).
  const message = await messageManager.sendMessage(
    from,
    args.to,
    args.subject,
    args.body,
    args.priority || 'MEDIUM',
    args.tags,
    args.thread_id,
    args.reply_to,
    args.messageId
      ? { ...(autoDestructOpts ?? {}), messageId: args.messageId }
      : autoDestructOpts
  );
  const writeMs = Date.now() - writeStart;
  // #5884 — 'drive-only' = PG-primaire armé, insert refusé par PostgreSQL.
  const driveOnly = getChannelMessageStorageOutcome(message) === 'drive-only';

  // Traiter les pièces jointes (#674)
  let attachmentRefs: Array<{ uuid: string; filename: string; sizeBytes: number }> = [];
  let refsPersisted = true;
  // #3997 — les échecs d'upload restent non-fatals (le message part), mais ne
  // sont plus muets : chaque fichier NON joint est collecté ici pour figurer
  // dans le résultat. Sans cela, le caller lit « Message envoyé avec succès »
  // et croit la pièce livrée (incident po-2027 30/09 : clé servie « en PJ »,
  // upload échoué, aucune trace côté appelant).
  const failedAttachments: Array<{ path: string; error: string }> = [];
  if (args.attachments && args.attachments.length > 0) {
    const sharedStatePath = getSharedStatePath();
    const attachmentManager = new AttachmentManager(sharedStatePath);
    const uploaderMachineId = from;

    for (const att of args.attachments) {
      try {
        const ref = await attachmentManager.uploadAttachment(att.path, uploaderMachineId, att.filename, message.id);
        attachmentRefs.push(ref);
        logger.info('📎 Attachment uploaded for message', { uuid: ref.uuid, filename: ref.filename, messageId: message.id });
      } catch (err) {
        failedAttachments.push({ path: att.path, error: err instanceof Error ? err.message : String(err) });
        logger.warn('⚠️ Failed to upload attachment (non-fatal)', { path: att.path, error: String(err) });
      }
    }

    // Mettre à jour le message JSON avec les refs d'attachments.
    // #3270 — le rapport ci-dessous dérive de l'issue de cette persistance,
    // pas du tableau local : sous PG-primary un échec d'écriture des refs
    // rend les blobs introuvables côté destinataire (source de vérité
    // depuis #3256 : attachments_list lit Message.attachments[]).
    if (attachmentRefs.length > 0) {
      message.attachments = attachmentRefs;
      // Re-sauvegarder le message avec les attachments
      refsPersisted = await messageManager.updateMessageAttachments(message.id, attachmentRefs);
    }
  }

  // Formater le résultat
  const autoDestructInfo = message.auto_destruct
    ? `\n**🔥 Auto-destruction :** Activée${message.destruct_after ? ` (TTL: ${message.destruct_after})` : ''}${message.destruct_after_read_by ? ` (après lecture par: ${message.destruct_after_read_by.join(', ')})` : ' (après lecture par destinataire)'}${message.expires_at ? `\n**⏰ Expire :** ${formatDateFull(message.expires_at)}` : ''}`
    : '';
  // #6040 B — la durée de vie de la pièce de clé, lisible par l'expéditeur.
  const keyPieceLifetimeInfo = keyPieceInfo(message, lifetime.keyPieces, lifetime.ttl);
  const attachmentDetail = attachmentRefs
    .map(a => `  - \`${a.uuid}\` → ${a.filename} (${a.sizeBytes} octets)`)
    .join('\n');
  const attachmentInfo = attachmentRefs.length > 0
    ? (refsPersisted
      ? `\n**📎 Pièces jointes :** ${attachmentRefs.length} fichier(s) attaché(s)\n${attachmentDetail}`
      : `\n**⚠️ Pièces jointes :** ${attachmentRefs.length} fichier(s) uploadé(s), mais la persistance des RÉFÉRENCES a échoué — le destinataire ne pourra PAS les retrouver (la liste des pièces jointes sera vide pour ce message). Vérifiez la disponibilité du store principal puis renvoyez le message avec ses pièces jointes.\n${attachmentDetail}`)
    : '';
  // #3997 — rapport d'échec d'upload : jamais un succès muet sur un fichier
  // manquant. Le message est bien parti — ce qui a échoué est la pièce jointe.
  const failedDetail = failedAttachments
    .map(f => `  - \`${f.path}\` — ${f.error}`)
    .join('\n');
  const failedAttachmentInfo = failedAttachments.length > 0
    ? `\n**⚠️ Pièces jointes en échec :** ${failedAttachments.length}/${args.attachments!.length} fichier(s) NON joint(s) — le message ci-dessus est parti **sans** ces fichiers.\n${failedDetail}\nVérifiez que le chemin existe côté serveur puis renvoyez les fichiers (envoi séparé ou nouvel envoi).\n`
    : '';
  // ms#1339 — l'expéditeur dérivé du process hôte est visible dans l'ack :
  // le siège passerelle voit l'écart au moment du geste, pas 3 h plus tard
  // au watchdog. Délibérément absent quand `as` est asserté.
  const fromDerivedNote = callerIdentity.derived
    ? `\n⚠️ **Expéditeur résolu du process hôte** (\`as\` absent) — si ce message doit porter une autre lane (siège passerelle), renvoyer avec \`as: "<machine>:<workspace>".\n`
    : '';
  const pgRefusedHeader = '⚠️ **Message gardé sur le Drive seulement — l\'écriture PostgreSQL a ÉCHOUÉ**';
  const pgRefusedBody = driveOnly
    ? `\n\n---\n\n⚠️ **[PG-REFUS #5884] PostgreSQL a refusé l'écriture** : ce message n'existe QUE dans les fichiers du Drive (G:), pas dans le magasin PostgreSQL. Les sièges qui lisent PostgreSQL ne le voient pas — **le destinataire ${message.to} ne peut pas le lire**. Une fois PostgreSQL rétabli, **renvoyer le message avec le même \`messageId\` : \`${message.id}\`** (renvoi idempotent, aucun doublon).`
    : '';
  const result = `${driveOnly ? pgRefusedHeader : '✅ **Message envoyé avec succès**'}

**ID :** ${message.id}
**De :** ${message.from}${fromDerivedNote}
**À :** ${message.to}
**Sujet :** ${message.subject}
**Priorité :** ${getPriorityIcon(message.priority)} ${message.priority}
**Timestamp :** ${formatDate(message.timestamp)}
${args.tags && args.tags.length > 0 ? `**Tags :** ${args.tags.join(', ')}\n` : ''}${args.thread_id ? `**Thread :** ${args.thread_id}\n` : ''}${args.reply_to ? `**En réponse à :** ${args.reply_to}\n` : ''}${autoDestructInfo}${keyPieceLifetimeInfo}${attachmentInfo}${failedAttachmentInfo}
${driveOnly
    ? `⚠️ **Message NON livré** : gardé sur le Drive seulement ; **${message.to} ne peut pas le lire**. Renvoyer avec le même \`messageId\` : \`${message.id}\`.`
    : `Le message a été livré dans l'inbox de **${args.to}**.`}${pgRefusedBody}
${writeMs > 1000 ? `\n⏱️ **Durée réelle du write côté serveur (#3654) :** ${writeMs} ms — c'est ce que la persistance GDrive+PG a pris ; un timeout client >cette valeur mais <quelques minutes peut quand même laisser le write atterrir (cf. po-2025 14/09 : writeMs≈63s, timeout client 120s, messageId absorbé au retry).` : ''}

---

## 📄 Aperçu du contenu envoyé

${truncateBodyPreview(args.body!)}

---

## 💡 Actions disponibles

- 📋 **Voir le message** : Utilisez \`roosync_messages\` avec \`action: "message"\` et \`message_id: ${message.id}\`
- 📬 **Lire l'inbox** : Utilisez \`roosync_messages\` avec \`action: "inbox"\` pour voir les messages reçus
- 📤 **Répondre** : Utilisez \`roosync_messages\` avec \`action: "reply"\` et \`message_id: ${message.id}\``;

  logger.info('✅ Message sent successfully', { messageId: message.id, to: args.to, writeMs, from });
  // Fire-and-forget heartbeat update: sending a message proves the machine is active
  // #4293: the service resolution itself can throw when ROOSYNC_SHARED_PATH is
  // absent (G: down) — the message was already persisted (PG-primary), so a
  // failing heartbeat must never turn a delivered send into a reported error.
  try {
    (await getRooSyncService()).getHeartbeatService()
      .registerHeartbeat(getLocalMachineId(), { lastActivity: 'roosync_send', messageId: message.id })
      .catch(err => logger.debug('Heartbeat update skipped (non-critical)', { error: String(err) }));
  } catch (err) {
    logger.debug('Heartbeat update skipped (non-critical)', { error: String(err) });
  }
  // Fire-and-forget dashboard update: track last activity (#546 Phase 2)
  updateDashboardActivityAsync(`Message envoyé à ${args.to}`, { messageId: message.id, subject: args.subject })
    .catch(err => logger.debug('Dashboard update skipped (non-critical)', { error: String(err) }));
  return result;
}

/**
 * Répond à un message existant
 *
 * @param args Arguments de l'outil
 * @param messageManager Instance de MessageManager
 * @returns Résultat de la réponse
 */
async function replyToMessage(
  args: RooSyncSendArgs,
  messageManager: MessageManager
): Promise<string> {
  logger.info('💬 Starting reply message operation');

  // Validation des paramètres requis
  if (!args.message_id) {
    throw new MessageManagerError(
      // #3029: Message d'erreur informatif — redirige l'agent vers le bon paramètre.
      // reply_to est l'alias sémantique naturel ("le message auquel je réponds") mais
      // le champ runtime est message_id (consistance avec mark_read/archive/message/etc.).
      'Paramètre "message_id" requis : ID du message auquel répondre. ' +
      'Note : "reply_to" est réservé à action="send" (pour threader un nouveau message). ' +
      'Pour action="reply"/"amend"/"mark_read"/"archive", utiliser "message_id".',
      MessageManagerErrorCode.INVALID_MESSAGE_FORMAT,
      { missingParam: 'message_id', providedArgs: Object.keys(args) }
    );
  }

  if (!args.body) {
    throw new MessageManagerError(
      'Paramètre "body" requis : Corps de la réponse',
      MessageManagerErrorCode.INVALID_MESSAGE_FORMAT,
      { missingParam: 'body', providedArgs: Object.keys(args) }
    );
  }

  // #3591 : `as` fait foi pour un siège gateway (gate dans resolveCallerIdentity, single choke point).
  // ms#1339 : la dérivation process est exposée dans l'ack (même note que send).
  const replyIdentity = resolveCallerIdentity(args.as);
  const replyFrom = replyIdentity.fullId;

  // Récupérer le message original
  // #4131 : avec l'identité de l'appelant. getMessage ne consulte PG que si un
  // callerId est fourni (MessageManager.getMessage) ; sans lui, la recherche se
  // bornait aux fichiers inbox/sent/archive, et un message que seul PG porte —
  // tout message envoyé par un siège sous UNIFIED_STORE_CHANNEL_PG_PRIMARY —
  // rendait « Message original introuvable » (mesuré ai-01, 25/10 14:45Z).
  // Même verdict d'accès que action="message" : on répond à ce qu'on peut lire.
  logger.debug('🔍 Fetching original message', { messageId: args.message_id });
  const originalMessage = await messageManager.getMessage(args.message_id, replyFrom);

  // Cas : message introuvable
  if (!originalMessage) {
    return `❌ **Message original introuvable**

**ID recherché :** ${args.message_id}

Impossible de répondre car le message original n'a pas été trouvé dans :
- ❌ messages/inbox/
- ❌ messages/sent/
- ❌ messages/archive/

**Suggestions :**
- Vérifiez que l'ID du message est correct
- Le message a peut-être été supprimé
- Utilisez \`roosync_messages\` avec \`action: "inbox"\` pour lister les messages disponibles`;
  }

  // Construire la réponse
  logger.debug('💬 Building reply message');

  // Inversion from/to pour la réponse
  // replyFrom = la machine locale (celle qui répond), pas originalMessage.to
  // car si originalMessage.to = "all", on ne veut pas "all" comme expéditeur
  // (replyIdentity / replyFrom : résolus avant la lecture de l'original, ci-dessus)
  const replyTo = originalMessage.from;

  // Sujet avec préfixe "Re: "
  const replySubject = originalMessage.subject.startsWith('Re: ')
    ? originalMessage.subject
    : `Re: ${originalMessage.subject}`;

  // Thread ID : utiliser le thread existant ou créer avec l'ID original
  const threadId = originalMessage.thread_id || originalMessage.id;

  // Priorité : utiliser celle fournie ou reprendre celle de l'original
  const priority = args.priority || originalMessage.priority || 'MEDIUM';

  // Tags : ajouter "reply" aux tags fournis
  const replyTags = args.tags ? [...args.tags, 'reply'] : ['reply'];

  // #1170 — idempotence sur action="reply", miroir exact du path send
  // (#3654, lignes ci-dessus de sendNewMessage) : un timeout client suivi d'un
  // retry fabriquait une réponse jumelle (le reply ne transmettait AUCUNE clé
  // à sendMessage). Avec un messageId explicite : lookup d'abord, absorption
  // si l'entrée existe déjà sous NOTRE expéditeur (le replyFrom), warning +
  // envoi avec id auto si collision d'un autre expéditeur (le manager-layer
  // refait sa propre garde, idempotente même après restart serveur).
  if (args.messageId) {
    const existing = await messageManager.getMessage(args.messageId, replyFrom, 'read', { outgoingKey: true });
    if (existing) {
      if (existing.from && existing.from !== replyFrom) {
        logger.warn('[#1170] messageId collision sur reply — id déjà utilisé par un autre expéditeur, envoi avec id auto', {
          messageId: args.messageId,
          existingFrom: existing.from,
          callerFrom: replyFrom,
          replyTo
        });
      } else {
        logger.info('[#1170] Reply absorbé — messageId explicite déjà persisté', {
          messageId: args.messageId,
          existingTimestamp: existing.timestamp,
          inReplyTo: args.message_id
        });
        // #5884 pt1 — miroir du send : une réponse absorbée dont la copie
        // n'est que sur le Drive (PG muet) porte le même avertissement.
        const replyAbsorbedDriveOnly = getChannelMessageStorageOutcome(existing) === 'drive-only';
        const replyAbsorbedPgWarning = replyAbsorbedDriveOnly
          ? `\n\n⚠️ **[PG-REFUS #5884] Cette réponse n'existe QUE sur le Drive (G:), pas dans le magasin PostgreSQL** — PostgreSQL n'a pas répondu : la copie trouvée est celle de la tentative précédente. Les sièges qui lisent PostgreSQL ne la voient pas — **le destinataire ${existing.to} ne peut pas la lire**. Une fois PostgreSQL rétabli, **renvoyer la réponse avec le même \`messageId\` : \`${existing.id}\`** (renvoi idempotent, aucun doublon).`
          : '';
        const contentMismatch = (existing.body ?? '') !== (args.body ?? '');
        return `♻️ **Réponse absorbée par idempotence (#1170)** — une réponse avec l'id \`${args.messageId}\` existe déjà (envoyée le ${formatDateFull(existing.timestamp)}, depuis \`${existing.from}\`). La réémission a été ignorée.

**ID :** \`${existing.id}\`
**De :** ${existing.from}
**À :** ${existing.to}
**Sujet :** ${existing.subject}
**Priorité :** ${getPriorityIcon(existing.priority)} ${existing.priority}
**Timestamp :** ${formatDateFull(existing.timestamp)}${existing.thread_id ? `\n**Thread :** \`${existing.thread_id}\`` : ''}
**En réponse à :** \`${args.message_id}\`${contentMismatch ? `\n\n⚠️ **Avertissement :** le \`body\` du nouvel appel diffère de l'existant — l'entrée existante est conservée (${existing.timestamp}). Si l'intention est de remplacer le contenu, utilisez \`action: "amend"\` avec \`message_id: ${existing.id}\` à la place.` : ''}${replyAbsorbedPgWarning}

---

💡 **Pourquoi ce retour existe.** Un timeout client (cf. \`#2267\`) sur un reply ne signifie PAS que l'envoi a échoué : la persistance GDrive/PG peut continuer après que la course contre le timer ait été perdue. Sans clé d'idempotence, tout retry sur timeout fabrique une **réponse jumelle** dans le thread. Avec \`messageId\` explicite, le 2e appel détecte l'entrée existante et absorbe — le caller peut conclure « landé en >timeout » sans dupliquer.`;
      }
    }
    logger.debug('[#1170] messageId non trouvé, envoi du reply', { messageId: args.messageId });
  }

  // Envoyer la réponse
  logger.info('📤 Sending reply message');
  // #3995 (suite, dispatch ai-01 09:09Z) — auto-destruction sur reply : le
  // schéma accepte auto_destruct/destruct_after/destruct_after_read_by pour
  // toutes les actions, mais le reply ne les transmettait pas — même classe
  // de drop silencieux que les attachments (accepté-puis-perdu sous succès
  // exit 0). Miroir exact de sendNewMessage (#629).
  const lifetime = lifetimeOptions(args);
  const autoDestructOpts = lifetime.options;
  // #1170 — la clé d'idempotence VOYAGE jusqu'à la persistance (leçon review
  // #1157 : consultée seule, elle ne pouvait jamais absorber un retry).
  const replyMessageObj = await messageManager.sendMessage(
    replyFrom,
    replyTo,
    replySubject,
    args.body,
    priority,
    replyTags,
    threadId,
    args.message_id,  // reply_to pointe vers l'original
    args.messageId
      ? { ...(autoDestructOpts ?? {}), messageId: args.messageId }
      : autoDestructOpts
  );

  // #3995 — les attachments sur reply étaient droppées en silence par le
  // dispatcher de roosync_messages (le schéma les accepte pour toute action,
  // le handler ne les transmettait pas). Même pipeline que sendNewMessage :
  // upload non-fatal (logger.warn), puis persistance des refs via
  // updateMessageAttachments — source de vérité de attachments_list (#3256).
  let attachmentRefs: Array<{ uuid: string; filename: string; sizeBytes: number }> = [];
  let refsPersisted = true;
  // #3995 follow-up : même collecte que sendNewMessage (#1290) — un upload en
  // échec ne reste pas un logger.warn muet, il est listé au caller.
  const failedAttachments: Array<{ path: string; error: string }> = [];
  if (args.attachments && args.attachments.length > 0) {
    const sharedStatePath = getSharedStatePath();
    const attachmentManager = new AttachmentManager(sharedStatePath);
    for (const att of args.attachments) {
      try {
        const ref = await attachmentManager.uploadAttachment(att.path, replyFrom, att.filename, replyMessageObj.id);
        attachmentRefs.push(ref);
        logger.info('📎 Attachment uploaded for reply', { uuid: ref.uuid, filename: ref.filename, messageId: replyMessageObj.id });
      } catch (err) {
        failedAttachments.push({ path: att.path, error: err instanceof Error ? err.message : String(err) });
        logger.warn('⚠️ Failed to upload attachment (non-fatal)', { path: att.path, error: String(err) });
      }
    }
    if (attachmentRefs.length > 0) {
      replyMessageObj.attachments = attachmentRefs;
      // Re-sauvegarder le message avec les attachments (cf. #3270)
      refsPersisted = await messageManager.updateMessageAttachments(replyMessageObj.id, attachmentRefs);
    }
  }

  // Icônes pour le formatage
  const originalPriorityIcon = getPriorityIcon(originalMessage.priority);
  const replyPriorityIcon = getPriorityIcon(priority);

  // Formater le résultat
  // #3995 (suite) — ligne auto-destruction, parité avec le path send : le
  // caller doit voir que sa réponse est éphémère (sinon il cherche plus tard
  // un message déjà détruit).
  const autoDestructInfo = replyMessageObj.auto_destruct
    ? `\n**🔥 Auto-destruction :** Activée${replyMessageObj.destruct_after ? ` (TTL: ${replyMessageObj.destruct_after})` : ''}${replyMessageObj.destruct_after_read_by ? ` (après lecture par: ${replyMessageObj.destruct_after_read_by.join(', ')})` : ' (après lecture par destinataire)'}${replyMessageObj.expires_at ? `\n**⏰ Expire :** ${formatDateFull(replyMessageObj.expires_at)}` : ''}`
    : '';
  // #6040 B — la durée de vie de la pièce de clé, lisible par l'expéditeur.
  const keyPieceLifetimeInfo = keyPieceInfo(replyMessageObj, lifetime.keyPieces, lifetime.ttl);
  // #5884 — PG-primaire armé et insert refusé : la réponse n'est pas partie
  // dans PostgreSQL, seulement sur le Drive — plus un succès plat.
  const replyDriveOnly = getChannelMessageStorageOutcome(replyMessageObj) === 'drive-only';
  let result = `${replyDriveOnly
    ? '⚠️ **Réponse gardée sur le Drive seulement — l\'écriture PostgreSQL a ÉCHOUÉ**'
    : '✅ **Réponse envoyée avec succès**'}

---

## 📨 Message Original

**ID :** \`${originalMessage.id}\`
**Sujet :** ${originalMessage.subject}
**De :** ${originalMessage.from}
**À :** ${originalMessage.to}
**Date :** ${formatDateFull(originalMessage.timestamp)}
**Priorité :** ${originalPriorityIcon} ${originalMessage.priority}`;

  if (originalMessage.tags && originalMessage.tags.length > 0) {
    result += `\n**Tags :** ${originalMessage.tags.map(t => `\`${t}\``).join(', ')}`;
  }

  result += `

---

## 💬 Votre Réponse

**ID :** \`${replyMessageObj.id}\`
**Sujet :** ${replySubject}
**De :** ${replyFrom} *(inversé)*${replyIdentity.derived ? '\n⚠️ **Expéditeur résolu du process hôte** (`as` absent) — si cette réponse doit porter une autre lane (siège passerelle), renvoyer avec `as: "<machine>:<workspace>".' : ''}
**À :** ${replyTo} *(inversé)*
**Date :** ${formatDateFull(replyMessageObj.timestamp)}
**Priorité :** ${replyPriorityIcon} ${priority}
**Tags :** ${replyTags.map(t => `\`${t}\``).join(', ')}
**Thread ID :** \`${threadId}\`
**En réponse à :** \`${args.message_id}\`${autoDestructInfo}${keyPieceLifetimeInfo}

---

## 📄 Aperçu du contenu envoyé

${truncateBodyPreview(args.body!)}

---

## 💡 Actions disponibles

- 📋 **Voir la réponse** : Utilisez \`roosync_messages\` avec \`action: "message"\` et \`message_id: ${replyMessageObj.id}\`
- 🔗 **Voir le thread** : Filtrez par thread_id \`${threadId}\` dans \`roosync_messages\` avec \`action: "inbox"\`
- 📦 **Archiver l'original** : Utilisez \`roosync_messages\` avec \`action: "archive"\` et \`message_id: ${originalMessage.id}\``;

  // #5884 — PG-primaire armé, insert refusé : le dire, avec l'id pour renvoyer.
  if (replyDriveOnly) {
    result += `\n\n---\n\n⚠️ **[PG-REFUS #5884] PostgreSQL a refusé l'écriture** : cette réponse n'existe QUE dans les fichiers du Drive (G:), pas dans le magasin PostgreSQL. Les sièges qui lisent PostgreSQL ne la voient pas — **le destinataire ${replyTo} ne peut pas la lire**. Une fois PostgreSQL rétabli, **renvoyer la réponse avec le même \`messageId\` : \`${replyMessageObj.id}\`** (renvoi idempotent, aucun doublon).\n`;
  }

  // #3995 — rapport des attachments, miroir du send : visibles au caller,
  // échec de persistance des refs annoncé (jamais un succès muet).
  const attachmentDetail = attachmentRefs
    .map(a => `  - \`${a.uuid}\` → ${a.filename} (${a.sizeBytes} octets)`)
    .join('\n');
  if (attachmentRefs.length > 0) {
    result += refsPersisted
      ? `\n**📎 Pièces jointes :** ${attachmentRefs.length} fichier(s) attaché(s)\n${attachmentDetail}\n`
      : `\n**⚠️ Pièces jointes :** ${attachmentRefs.length} fichier(s) uploadé(s), mais la persistance des RÉFÉRENCES a échoué — le destinataire ne pourra PAS les retrouver (la liste des pièces jointes sera vide pour ce message). Renvoyez le message avec ses pièces jointes.\n${attachmentDetail}\n`;
  }
  // #3995 follow-up — alignement sur le send (#1290/#3997) : un upload en échec
  // est listé au caller, pas seulement logger.warn. La réponse est bien partie —
  // ce qui a échoué est la pièce jointe.
  const failedDetail = failedAttachments
    .map(f => `  - \`${f.path}\` — ${f.error}`)
    .join('\n');
  if (failedAttachments.length > 0) {
    result += `\n**⚠️ Pièces jointes en échec :** ${failedAttachments.length}/${args.attachments!.length} fichier(s) NON joint(s) — la réponse ci-dessus est partie **sans** ces fichiers.\n${failedDetail}\nVérifiez que le chemin existe côté serveur puis renvoyez les fichiers (envoi séparé ou nouvel envoi).\n`;
  }

  logger.info('✅ Reply sent successfully', { replyId: replyMessageObj.id, threadId });
  // Fire-and-forget heartbeat update: sending a reply proves the machine is active
  // #4293: same contract as roosyncSend — a heartbeat failure must not report a
  // persisted reply as failed when the shared store is down.
  try {
    (await getRooSyncService()).getHeartbeatService()
      .registerHeartbeat(getLocalMachineId(), { lastActivity: 'roosync_reply', messageId: replyMessageObj.id })
      .catch(err => logger.debug('Heartbeat update skipped (non-critical)', { error: String(err) }));
  } catch (err) {
    logger.debug('Heartbeat update skipped (non-critical)', { error: String(err) });
  }
  // Fire-and-forget dashboard update: track last activity (#546 Phase 2)
  updateDashboardActivityAsync(`Réponse envoyée à ${replyTo}`, { messageId: replyMessageObj.id, subject: replySubject })
    .catch(err => logger.debug('Dashboard update skipped (non-critical)', { error: String(err) }));
  return result;
}

/**
 * Amende le contenu d'un message envoyé
 *
 * @param args Arguments de l'outil
 * @param messageManager Instance de MessageManager
 * @returns Résultat de l'amendement
 */
async function amendMessage(
  args: RooSyncSendArgs,
  messageManager: MessageManager
): Promise<string> {
  logger.info('✏️ Starting amend message operation');

  // Validation des paramètres requis
  if (!args.message_id) {
    throw new MessageManagerError(
      'Paramètre "message_id" requis : ID du message à modifier',
      MessageManagerErrorCode.INVALID_MESSAGE_FORMAT,
      { missingParam: 'message_id', providedArgs: Object.keys(args) }
    );
  }

  if (!args.new_content) {
    throw new MessageManagerError(
      'Paramètre "new_content" requis : Nouveau contenu du message',
      MessageManagerErrorCode.INVALID_MESSAGE_FORMAT,
      { missingParam: 'new_content', providedArgs: Object.keys(args) }
    );
  }

  // Obtenir l'ID complet local (émetteur, inclut workspace si configuré)
  // #3591 : `as` fait foi pour un siège gateway (gate dans resolveCallerIdentity, single choke point).
  const callerIdentity = resolveCallerIdentity(args.as);
  const senderId = callerIdentity.fullId;
  logger.debug('🔐 Sender ID identified', { senderId, derived: callerIdentity.derived });

  // Amender le message via MessageManager
  logger.info('✏️ Amending message', { messageId: args.message_id });
  const result = await messageManager.amendMessage(
    args.message_id,
    senderId,
    args.new_content,
    args.reason
  );

  // Formater le résultat
  // ms#1339 résidu 2 — `amend` autorise l'émetteur via `resolveCallerIdentity(args.as)`,
  // mais son ack ne disait jamais que l'identité venait du process hôte : un siège
  // passerelle amendait donc sous l'identité de l'hôte sans le voir. Même note que
  // send/reply, délibérément absente quand `as` est asserté.
  const amendedByDerivedNote = callerIdentity.derived
    ? `\n⚠️ **Expéditeur résolu du process hôte** (\`as\` absent) — si cet amendement doit porter une autre lane (siège passerelle), renvoyer avec \`as: "<machine>:<workspace>".\n`
    : '';
  const successMessage = `✅ **Message amendé avec succès**

**ID :** \`${result.message_id}\`${amendedByDerivedNote}
**Amendé le :** ${formatDateFull(result.amended_at)}
**Raison :** ${result.reason || 'Non spécifiée'}

📋 **Contenu original préservé :** ${result.original_content_preserved ? '✅ Oui (sauvegardé dans metadata)' : '❌ Non'}

---

## 📄 Aperçu du nouveau contenu

${truncateBodyPreview(args.new_content!)}

---

## 📝 Informations importantes

Le message a été mis à jour dans :
- ✅ \`messages/sent/${result.message_id}.json\` (expéditeur)
- ✅ \`messages/inbox/${result.message_id}.json\` (destinataire, si présent)

Le destinataire verra le **nouveau contenu** lorsqu'il lira le message.

Le **contenu original** est préservé dans \`metadata.original_content\` pour traçabilité.

---

## ⚠️ Contraintes

- ❌ Impossible d'amender un message déjà lu
- ❌ Impossible d'amender un message archivé
- ✅ Seul l'émetteur peut amender ses messages
- ✅ Amendements multiples possibles (original toujours préservé)

---

## 💡 Actions disponibles

- 📋 **Voir le message** : Utilisez \`roosync_messages\` avec \`action: "message"\` et \`message_id: ${result.message_id}\`
- 📬 **Lire l'inbox** : Utilisez \`roosync_messages\` avec \`action: "inbox"\` pour voir les messages reçus`;

  logger.info('✅ Message amended successfully', { messageId: args.message_id });
  return successMessage;
}

/**
 * Fonction principale de l'outil roosync_send
 *
 * Route vers la fonction appropriée selon l'action demandée
 *
 * @param args Arguments de l'outil
 * @returns Résultat de l'opération
 */
export async function roosyncSend(
  args: RooSyncSendArgs
): Promise<{ content: Array<{ type: string; text: string }> }> {
  logger.info('🚀 RooSync Send tool called', { action: args.action });

  try {
    // Validation du mode
    if (!args.action) {
      throw new MessageManagerError(
        'Paramètre "action" requis : send, reply, ou amend',
        MessageManagerErrorCode.INVALID_MESSAGE_FORMAT,
        { missingParam: 'action', providedArgs: Object.keys(args) }
      );
    }

    // #1170 — décision EXPLICITE pour amend : messageId y est exclu, et le
    // rejet est bruyant (#3177 : un paramètre fourni doit être honoré ou
    // rejeté, jamais ignoré silencieusement). Raison de l'exclusion : amend
    // NE CRÉE PAS de message — il mute le message identifié par son propre
    // message_id (body écrasé, metadata.amendment_* écrasés, original_content
    // capturé au PREMIER amendement seulement). Un retry d'amend au contenu
    // identique converge donc naturellement vers le même état final : pas de
    // jumeau possible, une clé d'idempotence n'a pas de cible. Testé dans
    // MessageManager.amend-retry-convergence (#1170).
    if (args.action === 'amend' && args.messageId) {
      throw new MessageManagerError(
        `Paramètre "messageId" sans effet sur action="amend" : une clé d'idempotence ne s'applique qu'aux opérations qui CRÉENT un message (send, reply). ` +
        `Amend mute le message identifié par "message_id" — un retry au contenu identique est naturellement convergent (aucun jumeau possible, cf. #1170). ` +
        `Retirez "messageId" de l'appel.`,
        MessageManagerErrorCode.INVALID_MESSAGE_FORMAT,
        { rejectedParams: ['messageId'], action: 'amend', issue: '#1170' }
      );
    }

    // #3995 — même décision EXPLICITE pour amend + attachments : le schéma
    // de roosync_messages les accepte pour toute action, mais amend mute un
    // message existant — il n'a pas de sémantique d'attachement (ajouter une
    // PJ à un message déjà lu/archivé n'est pas défini). Avant ce garde, les
    // attachments fournies sur amend étaient droppées en silence par le
    // dispatcher : accepté-then-dropped est le pire des deux mondes (#3177).
    if (args.action === 'amend' && args.attachments && args.attachments.length > 0) {
      throw new MessageManagerError(
        `Paramètre "attachments" non supporté sur action="amend" : amend mute le contenu d'un message existant et ne peut pas y attacher de fichiers. ` +
        `Pour joindre un fichier en restant dans un thread, utilisez action="send" avec "reply_to" (l'ID du message) et "thread_id".`,
        MessageManagerErrorCode.INVALID_MESSAGE_FORMAT,
        { rejectedParams: ['attachments'], action: 'amend', issue: '#3995' }
      );
    }

    // #3584 — frontière unique de masquage pour send/reply/amend.
    // On masque ICI, au niveau du routeur, AVANT toute persistance GDrive/PG :
    //   - body / subject sont concernés par 'send' et 'reply' ;
    //   - new_content est concerné par 'amend' (le sujet reste l'original,
    //     mais le contenu corrigé doit aussi passer la frontière).
    // Le masque retourne l'objet d'origine par identité si rien n'a bougé,
    // donc le coût est nul sur le chemin commun.
    args = redactMessageForPublication(args);

    // Initialiser le MessageManager (singleton)
    const messageManager = getMessageManager();

    // Routing selon action
    let result: string;

    switch (args.action) {
      case 'send':
        result = await sendNewMessage(args, messageManager);
        break;

      case 'reply':
        result = await replyToMessage(args, messageManager);
        break;

      case 'amend':
        result = await amendMessage(args, messageManager);
        break;

      default:
        throw new MessageManagerError(
          `Action non reconnue : ${args.action}. Actions valides : send, reply, amend`,
          MessageManagerErrorCode.INVALID_MESSAGE_FORMAT,
          { action: args.action }
        );
    }

    // Enregistrer l'activité comme preuve de vie heartbeat (#501)
    recordRooSyncActivityAsync('send', { action: args.action });

    return {
      content: [{ type: 'text', text: result }]
    };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    logger.error('❌ RooSync Send error', error instanceof Error ? error : new Error(errorMessage));

    return {
      content: [{
        type: 'text',
        text: `❌ **Erreur lors de l'opération RooSync Send**

**Action :** ${args.action}
**Message d'erreur :** ${errorMessage}

**Vérifications :**
- Le répertoire .shared-state est-il accessible ?
- Le fichier sync-config.json existe-t-il ?
- Les permissions d'écriture sont-elles correctes ?
- Les paramètres fournis sont-ils valides ?

**Suggestions :**
- Vérifiez que l'action est correcte (send, reply, amend)
- Pour \`send\` : to, subject, body sont requis
- Pour \`reply\` : message_id, body sont requis
- Pour \`amend\` : message_id, new_content sont requis`
      }]
    };
  }
}
