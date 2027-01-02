/**
 * Outils MCP pour la gestion des pièces jointes RooSync (#674)
 *
 * - roosync_list_attachments : Lister les attachments d'un message
 * - roosync_get_attachment   : Récupérer un attachment (copie locale)
 * - roosync_delete_attachment: Supprimer un attachment
 *
 * @module tools/roosync/roosync-attachments
 * @version 1.0.0
 */

import { AttachmentManager, type AttachmentListStats } from '../../services/roosync/AttachmentManager.js';
import { getMessageManager } from '../../services/MessageManager.js';
import { getSharedStatePath, assertSharedStoreAccessible } from '../../utils/shared-state-path.js';
import { getAttachmentPgReader, scanAttachmentMetadataFromPg } from '../../services/unified-store/roosync-attachment-pg.js';
import { getChannelMessageFromPg } from '../../services/unified-store/roosync-channel-read.js';
import { isSecretShapedFilename, truncatedDigest } from '../../services/roosync/secret-attachment.js';
import { createLogger } from '@vibesync/core/utils/logger';
import { writeFile } from 'fs/promises';

const logger = createLogger('RooSyncAttachmentTools');

/**
 * #3997 — plafond du mode inline de roosync_get_attachment. Au-delà, le base64
 * (~1,37x la taille binaire) ne doit pas transiter dans le résultat MCP : une
 * pièce de 50 MB y deviendrait ~67 MB de texte dans le contexte de l'appelant.
 * Refus avec redirection vers `targetPath` (copie fichier côté hôte).
 */
const INLINE_ATTACHMENT_MAX_BYTES = 1024 * 1024; // 1 MB

/**
 * #4293 — accessibilité du store sans nouvel export de shared-state-path :
 * la surface historique est celle que portent les mocks de tests existants.
 */
function isStoreAccessible(): boolean {
  try {
    assertSharedStoreAccessible();
    return true;
  } catch {
    return false;
  }
}

/** #4293 — les deux moitiés sont muettes : erreur explicite, jamais un vide. */
function storeAndPgUnavailableError(): Error {
  let storePath = 'variable non définie';
  try { storePath = getSharedStatePath(); } catch { /* unset */ }
  return new Error(
    `ROOSYNC_SHARED_PATH inaccessible (${storePath}) : le magasin partagé RooSync est absent du système de fichiers. ` +
    `La lecture PostgreSQL de secours n'a rien rendu non plus : aucune des deux moitiés du magasin ne peut servir cette lecture.`
  );
}

/**
 * #3256 — Résout les refs d'attachments d'un message SANS parcourir le store.
 *
 * `getMessage` cherche en O(1) (PG si gate + caller fourni, sinon inbox → sent
 * → archive → cache) et le message porte ses refs (`attachments[]`, maintenues
 * par `updateMessageAttachments`). Retourne :
 *   - `null` quand le message est introuvable des deux moitiés (fichiers,
 *     puis PG) — l'appelant retombe alors sur le scan complet
 *     `listAttachments(messageId)` (comportement historique, seul chemin pour
 *     un id inconnu) ;
 *   - `[]` quand le message existe mais n'a aucune pièce jointe — miss
 *     définitif, répondable sans toucher au store du tout.
 */
async function resolveMessageAttachmentRefs(
  messageId: string,
  storeAccessible: boolean,
): Promise<Array<{ uuid: string; filename: string; sizeBytes: number }> | null> {
  // Moitié fichier d'abord : un message qui a encore son fichier y porte ses refs.
  if (storeAccessible) {
    const message = await getMessageManager().getMessage(messageId);
    if (message) return message.attachments ?? [];
  }
  // #4293 (store absent), #5186 (message PG-seul, store présent) : getMessage est
  // appelé SANS callerId — cette surface n'en résout pas (`as` est refusé sur
  // attachments_*, messages.ts) — donc il reste borné aux fichiers et ne consulte
  // jamais PG ; sur un siège PG-primary un message n'a plus de fichier. Les refs
  // sont alors lues directement dans PG.
  // PG miss ou échec → null : l'appelant retombe sur le scan (store absent, un
  // vide issu de ce repli devient une erreur explicite plus bas).
  const reader = getAttachmentPgReader();
  if (reader) {
    const pgMessage = await getChannelMessageFromPg(reader, messageId);
    if (pgMessage) return pgMessage.attachments ?? [];
  }
  return null;
}

// ============================================================
// roosync_list_attachments
// ============================================================

/**
 * roo-extensions#5342 — attachments listed per page unless `per_page` says otherwise.
 * A row is about 190 characters: a page is about the 8 000 of a default `inbox` read.
 * Measured on 2 January 2027: the whole list of the store was 190 000 characters.
 */
export const DEFAULT_ATTACHMENTS_PER_PAGE = 40;

export async function roosyncListAttachments(
  args: { message_id?: string; page?: number; per_page?: number }
): Promise<{ content: Array<{ type: string; text: string }> }> {
  logger.info('📎 roosync_list_attachments called', { messageId: args.message_id });

  try {
    // #3459: fail-closed — an unreachable store must not render "Aucune pièce jointe".
    // #4293: unless the PG reader can carry the read — then an absent G: is not
    // a reason to refuse, and the empty-result guard below keeps the fail-closed
    // intent when PG cannot answer either.
    const storeAccessible = isStoreAccessible();
    const pgReader = getAttachmentPgReader();
    if (!storeAccessible && !pgReader) {
      // No PG half to carry the read: raise the #3459 error verbatim.
      assertSharedStoreAccessible();
    } else if (!storeAccessible) {
      logger.warn('[#4293] magasin partagé absent — liste d’attachments tentée sur PG');
    }
    const sharedStatePath = getSharedStatePath();
    const manager = new AttachmentManager(sharedStatePath);
    // Pass-by-reference accumulator so the tool response can say *how many*
    // entries were dropped and *why* — distinguishing a partial list from a
    // complete one (#3013). Filter `messageId` is NOT aggregated here.
    const stats: AttachmentListStats = { missingMetadata: 0, readTimeout: 0, parseError: 0 };

    // #3256 — chemin ciblé : un message trouvé répond depuis SES refs en O(k),
    // jamais depuis un parcours du store (O(N_flotte), 17,9 s mesurés pour un
    // miss). `null` (message inconnu) seul retombe sur le scan historique.
    let attachments;
    let refsDefinitiveEmpty = false;
    // #4293 — store absent : le scan est lu directement dans PG, pour savoir
    // s'il a RÉPONDU. `listAttachments` retombe en silence sur un disque absent
    // quand PG échoue, et rendrait alors un vide indiscernable d'un vrai vide.
    let pgScanAnswered = false;
    if (args.message_id) {
      const refs = await resolveMessageAttachmentRefs(args.message_id, storeAccessible);
      refsDefinitiveEmpty = refs !== null && refs.length === 0;
      if (refs !== null) {
        attachments = await manager.listAttachmentsByRefs(refs.map((r) => r.uuid), stats);
      } else if (!storeAccessible) {
        const scanned = await scanAttachmentMetadataFromPg(args.message_id);
        pgScanAnswered = scanned !== null;
        attachments = scanned ?? [];
      } else {
        attachments = await manager.listAttachments(args.message_id, stats);
      }
    } else if (!storeAccessible) {
      const scanned = await scanAttachmentMetadataFromPg();
      pgScanAnswered = scanned !== null;
      attachments = scanned ?? [];
    } else {
      attachments = await manager.listAttachments(undefined, stats);
    }

    if (attachments.length === 0) {
      // #4293 — store absent : [] n'est probant que si le message a été lu dans
      // PG et ne portait aucune ref, ou si le scan PG a effectivement répondu
      // (PG-primary). Un drapeau à 1 ne prouve rien : PG peut être tombé.
      // Sinon ni PG ni le disque n'ont pu répondre : erreur explicite, jamais
      // « aucune pièce jointe » (#3459).
      if (!storeAccessible && !refsDefinitiveEmpty && !pgScanAnswered) {
        throw storeAndPgUnavailableError();
      }
      const scopeLabel = args.message_id ? `le message \`${args.message_id}\`` : 'le stockage partagé';
      return {
        content: [{
          type: 'text',
          text: `📭 **Aucune pièce jointe trouvée** pour ${scopeLabel}.`
        }]
      };
    }

    // #5342 — one page, the newest first: the two readers do not promise the same order.
    const perPage = Math.max(1, Math.floor(args.per_page ?? DEFAULT_ATTACHMENTS_PER_PAGE));
    const page = Math.max(1, Math.floor(args.page ?? 1));
    const pages = Math.ceil(attachments.length / perPage);
    const served = [...attachments]
      .sort((a, b) => b.uploadedAt.localeCompare(a.uploadedAt))
      .slice((page - 1) * perPage, page * perPage);
    const pageLine = pages > 1 || page > 1
      ? `\n**Page :** ${page} sur ${pages}, ${served.length} servie(s), les plus récentes d'abord.`
        + (page < pages
          ? ` Suite : même appel avec \`page: ${page + 1}\`${args.per_page !== undefined ? ` et \`per_page: ${perPage}\`` : ''}.`
          : page > pages ? ` Rien à cette page : la dernière est la ${pages}.` : '')
      : '';

    const rows = served.map(a =>
      `| \`${a.uuid}\` | ${a.originalName} | ${formatSize(a.sizeBytes)} | ${a.mimeType} | ${a.uploadedAt.slice(0, 10)} | ${a.uploaderMachineId} | ${a.messageId || '—'} |`
    ).join('\n');

    const scopeLabel = args.message_id
      ? `Message \`${args.message_id}\``
      : 'Tous les attachments';

    // Silent in normal regime (total = 0). When entries were dropped, the line
    // tells the caller how many are missing and the cause breakdown — the
    // principle violated by the historical per-read path: a diagnosable signal
    // beats a silently truncated list (#3013).
    const totalSkipped = stats.readTimeout + stats.missingMetadata + stats.parseError;
    const skipLine = totalSkipped > 0
      ? `\n\n⚠️ **${totalSkipped} entrée(s) omise(s)** — timeout ${stats.readTimeout} · metadata absente ${stats.missingMetadata} · parse ${stats.parseError}`
      : '';

    const text = `## 📎 Pièces Jointes — ${scopeLabel}

**Total :** ${attachments.length}${pageLine}
${skipLine}
| UUID | Fichier | Taille | Type | Date | Machine | Message |
|------|---------|--------|------|------|---------|---------|
${rows}

---

💡 **Actions :**
- **Récupérer :** \`roosync_messages\` avec \`action: "attachments_get"\`, \`uuid\` et \`targetPath\`
- **Supprimer :** \`roosync_messages\` avec \`action: "attachments_delete"\` et \`uuid\``;

    return { content: [{ type: 'text', text }] };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    logger.error('❌ roosync_list_attachments error', error instanceof Error ? error : new Error(msg));
    return {
      content: [{
        type: 'text',
        text: `❌ **Erreur roosync_list_attachments :** ${msg}`
      }]
    };
  }
}

// ============================================================
// roosync_get_attachment
// ============================================================

export async function roosyncGetAttachment(
  args: { uuid?: string; targetPath?: string; message_id?: string; filename?: string }
): Promise<{ content: Array<{ type: string; text: string }> }> {
  logger.info('📥 roosync_get_attachment called', { uuid: args.uuid, targetPath: args.targetPath });

  // #3256 — breaker de la boucle fermée : l'UUID n'est découvrable que par
  // `attachments_list`, qui timeout sur les stores saturés. `(message_id,
  // filename)` le résout en O(1) depuis les refs du message, sans listing.
  let uuid = args.uuid;
  // #6040 C — posé quand la pièce écrite est une pièce de clé : le conseil
  // d'erreur ne doit pas alors proposer le mode inline (refusé par construction).
  let secretShaped = false;
  if (!uuid) {
    if (!args.message_id || !args.filename) {
      return { content: [{ type: 'text', text: '❌ Paramètre `uuid` requis (ou `message_id` + `filename` — #3256).' }] };
    }
    const refs = await resolveMessageAttachmentRefs(args.message_id, isStoreAccessible());
    if (refs === null) {
      return { content: [{ type: 'text', text: `❌ Message introuvable : \`${args.message_id}\` — impossible de résoudre \`filename\` sans UUID.` }] };
    }
    if (refs.length === 0) {
      return { content: [{ type: 'text', text: `❌ Le message \`${args.message_id}\` n'a aucune pièce jointe.` }] };
    }
    const ref = refs.find((r) => r.filename === args.filename);
    if (!ref) {
      const available = refs.map((r) => `\`${r.filename}\``).join(', ');
      return { content: [{ type: 'text', text: `❌ Aucune pièce jointe nommée \`${args.filename}\` sur \`${args.message_id}\`. Disponibles : ${available}` }] };
    }
    uuid = ref.uuid;
  }

  try {
    const sharedStatePath = getSharedStatePath();
    const manager = new AttachmentManager(sharedStatePath);

    // #1105 — `targetPath` est résolu côté serveur. Sans lui (mode inline), le
    // contenu est remonté en mémoire et renvoyé en base64 dans le résultat MCP,
    // pour qu'un client distant (sans montage .shared-state) reçoive le blob au
    // lieu d'un ENOENT déguisé en échec de source.
    if (!args.targetPath) {
      const { content, meta } = await manager.readAttachment(uuid);
      // #6040 C — une pièce dont le NOM annonce une clé n'est pas RENDUE : la
      // valeur partirait en base64 dans le contexte de l'appelant (constat
      // #5917 : une pièce de clé est ressortie en base64 dans une
      // conversation). Elle s'écrit dans le chemin demandé ; le résultat ne
      // porte que sa taille et son empreinte tronquée.
      if (isSecretShapedFilename(meta.originalName)) {
        const text = `🔐 **Pièce de clé — contenu non rendu (#6040)**

| Champ | Valeur |
|-------|--------|
| **UUID** | \`${meta.uuid}\` |
| **Fichier** | ${meta.originalName} |
| **Taille** | ${formatSize(content.length)} |
| **Type** | ${meta.mimeType} |
| **Uploadé le** | ${meta.uploadedAt} |
| **Par** | ${meta.uploaderMachineId} |
| **Message lié** | ${meta.messageId || '—'} |

🚫 **Le contenu n'est pas rendu** — le nom de la pièce annonce une clé, et une valeur de clé ne transite pas dans un résultat d'outil (elle y resterait lisible par tout le monde).

💡 **Relancez avec \`targetPath\`** : la valeur sera écrite dans ce chemin (côté serveur), et le résultat ne rendra que sa taille et son empreinte tronquée.
\`roosync_messages\` → \`action: "attachments_get"\`, \`uuid: ${meta.uuid}\`, \`targetPath: <chemin sur l'hôte RooSync>\` (chemin serveur, pas un chemin de votre client distant).`;
        return { content: [{ type: 'text', text }] };
      }
      // #3997 — refus au-delà du plafond : le blob ne doit pas gonfler le
      // contexte de l'appelant. La sortie reste un succès de lecture serveur,
      // mais SANS le contenu — la copie fichier est le chemin prévu.
      if (content.length > INLINE_ATTACHMENT_MAX_BYTES) {
        const b64Size = Math.ceil((content.length * 4) / 3);
        const text = `❌ **Pièce jointe trop volumineuse pour le mode inline (#3997)**

| Champ | Valeur |
|-------|--------|
| **UUID** | \`${meta.uuid}\` |
| **Fichier** | ${meta.originalName} |
| **Taille** | ${formatSize(content.length)} |
| **Plafond inline** | ${formatSize(INLINE_ATTACHMENT_MAX_BYTES)} |

Le contenu base64 (~${formatSize(b64Size)}) ne transite pas dans ce résultat MCP — une pièce de cette taille gonflerait votre contexte au lieu de le servir.

💡 **Relancez avec \`targetPath\`** pour une copie fichier côté hôte :
\`roosync_messages\` → \`action: "attachments_get"\`, \`uuid: ${meta.uuid}\`, \`targetPath: <chemin sur l'hôte RooSync>\` (chemin serveur, pas un chemin de votre client distant).`;
        return { content: [{ type: 'text', text }] };
      }
      const b64 = content.toString('base64');
      const text = `✅ **Pièce jointe récupérée (inline)**

| Champ | Valeur |
|-------|--------|
| **UUID** | \`${meta.uuid}\` |
| **Fichier** | ${meta.originalName} |
| **Taille** | ${formatSize(content.length)} |
| **Type** | ${meta.mimeType} |
| **Uploadé le** | ${meta.uploadedAt} |
| **Par** | ${meta.uploaderMachineId} |
| **Message lié** | ${meta.messageId || '—'} |

🔐 **Contenu (base64) :**
\`\`\`
${b64}
\`\`\`

💡 **Mode inline** — \`targetPath\` omis : le contenu voyage dans ce résultat MCP.
Décodez le base64 côté client (blob). Pour une copie **sur l'hôte**, fournissez
\`targetPath\` (chemin serveur, pas un chemin du client distant).`;
      return { content: [{ type: 'text', text }] };
    }

    // #6040 C — copie SIDE-SERVEUR. Une pièce de clé est ÉCRITE (la valeur va
    // dans le chemin demandé) et le résultat ne rend que sa TAILLE et son
    // EMPREINTE TRONQUÉE : la valeur ne sort jamais dans un résultat d'outil.
    const knownMeta = await manager.getAttachmentMetadata(uuid);
    if (knownMeta && isSecretShapedFilename(knownMeta.originalName)) {
      secretShaped = true;
      const { content, meta } = await manager.readAttachment(uuid);
      // `mode: 0o600` (revue ms#2581) : la copie naît lisible par son seul
      // propriétaire — un fichier de clé en 0o644 l'expose à tout compte de
      // l'hôte. S'applique à la CRÉATION (POSIX) ; un fichier déjà présent
      // garde son mode, et Windows n'applique pas ces bits.
      await writeFile(args.targetPath, content, { mode: 0o600 });
      logger.info('📥 Attachment (pièce de clé) écrit, valeur non rendue', {
        uuid,
        targetPath: args.targetPath,
        sizeBytes: content.length,
      });
      const text = `✅ **Pièce de clé récupérée (écrite, non rendue)**

| Champ | Valeur |
|-------|--------|
| **UUID** | \`${meta.uuid}\` |
| **Fichier** | ${meta.originalName} |
| **Taille** | ${formatSize(content.length)} |
| **Empreinte (tronquée)** | \`sha256:${truncatedDigest(content)}\` |
| **Type** | ${meta.mimeType} |
| **Uploadé le** | ${meta.uploadedAt} |
| **Par** | ${meta.uploaderMachineId} |
| **Message lié** | ${meta.messageId || '—'} |

📁 **Copié vers :** \`${args.targetPath}\`

🔐 **La valeur n'est pas rendue** (#6040) : elle est dans le fichier écrit. L'empreinte tronquée permet de vérifier que la copie est bien celle attendue (comparez-la à votre copie locale).`;
      return { content: [{ type: 'text', text }] };
    }

    const meta = await manager.getAttachment(uuid, args.targetPath);

    const text = `✅ **Pièce jointe récupérée**

| Champ | Valeur |
|-------|--------|
| **UUID** | \`${meta.uuid}\` |
| **Fichier** | ${meta.originalName} |
| **Taille** | ${formatSize(meta.sizeBytes)} |
| **Type** | ${meta.mimeType} |
| **Uploadé le** | ${meta.uploadedAt} |
| **Par** | ${meta.uploaderMachineId} |
| **Message lié** | ${meta.messageId || '—'} |

📁 **Copié vers :** \`${args.targetPath}\``;

    return { content: [{ type: 'text', text }] };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    logger.error('❌ roosync_get_attachment error', error instanceof Error ? error : new Error(msg));
    const code = (error as { code?: string } | null)?.code;
    const isEnoent = code === 'ENOENT';
    // #6040 C — pour une pièce de clé, le mode inline N'EST PAS une sortie de
    // secours : il est refusé par construction. Le conseil « omettez
    // targetPath » y mènerait l'appelant d'un refus à l'autre.
    const enoentHint = isEnoent
      ? (secretShaped
        ? `\n\n⚠️ **ENOENT sur la destination ?** \`targetPath\` est résolu **côté serveur** (hôte RooSync), pas chez le client.\nUn chemin de client distant (ex: \`/opt/data/...\` POSIX) n'existe pas sur cet hôte.\n→ **Pièce de clé (#6040) : le mode inline est refusé** — donnez un chemin accessible en écriture sur l'hôte serveur.`
        : `\n\n⚠️ **ENOENT sur la destination ?** \`targetPath\` est résolu **côté serveur** (hôte RooSync), pas chez le client.\nUn chemin de client distant (ex: \`/opt/data/...\` POSIX) n'existe pas sur cet hôte.\n→ **Omettez \`targetPath\`** pour recevoir le contenu en base64 dans ce résultat MCP.`)
      : '';
    const destCheck = args.targetPath
      ? `- Le répertoire cible \`${args.targetPath}\` est-il accessible en écriture **sur cet hôte serveur** ?\n  (pas sur la machine du client — voir note ci-dessus)`
      : '';

    return {
      content: [{
        type: 'text',
        text: `❌ **Erreur roosync_get_attachment :** ${msg}${enoentHint}

**Vérifications :**
- L'UUID \`${uuid}\` est-il correct ?
${destCheck}
- Utilisez \`roosync_list_attachments\` pour voir les UUIDs disponibles.`
      }]
    };
  }
}

// ============================================================
// roosync_delete_attachment
// ============================================================

export async function roosyncDeleteAttachment(
  args: { uuid: string }
): Promise<{ content: Array<{ type: string; text: string }> }> {
  logger.info('🗑️ roosync_delete_attachment called', { uuid: args.uuid });

  if (!args.uuid) {
    return { content: [{ type: 'text', text: '❌ Paramètre `uuid` requis.' }] };
  }

  try {
    const sharedStatePath = getSharedStatePath();
    const manager = new AttachmentManager(sharedStatePath);

    // Read metadata before deleting (for confirmation output)
    const meta = await manager.getAttachmentMetadata(args.uuid);
    if (!meta) {
      return {
        content: [{
          type: 'text',
          text: `❌ **Attachment introuvable :** \`${args.uuid}\`

Utilisez \`roosync_list_attachments\` pour voir les UUIDs disponibles.`
        }]
      };
    }

    await manager.deleteAttachment(args.uuid);

    return {
      content: [{
        type: 'text',
        text: `✅ **Pièce jointe supprimée**

| Champ | Valeur |
|-------|--------|
| **UUID** | \`${meta.uuid}\` |
| **Fichier supprimé** | ${meta.originalName} |
| **Taille libérée** | ${formatSize(meta.sizeBytes)} |
| **Message lié** | ${meta.messageId || '—'} |

⚠️ Cette action est irréversible.`
      }]
    };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    logger.error('❌ roosync_delete_attachment error', error instanceof Error ? error : new Error(msg));
    return {
      content: [{
        type: 'text',
        text: `❌ **Erreur roosync_delete_attachment :** ${msg}`
      }]
    };
  }
}

// ============================================================
// CONS-7: Outil consolidé roosync_attachments (list + get + delete → 1)
// ============================================================

export async function roosyncAttachments(
  args: {
    action: 'list' | 'get' | 'delete'; message_id?: string; uuid?: string; filename?: string; targetPath?: string;
    page?: number; per_page?: number;
  }
): Promise<{ content: Array<{ type: string; text: string }> }> {
  logger.info('📎 roosync_attachments called', { action: args.action, uuid: args.uuid });

  switch (args.action) {
    case 'list':
      return roosyncListAttachments({ message_id: args.message_id, page: args.page, per_page: args.per_page });

    case 'get':
      // #3256 — uuid OU (message_id + filename) ; la résolution vit dans
      // roosyncGetAttachment pour un seul point de vérité.
      if (!args.uuid && !(args.message_id && args.filename)) {
        return { content: [{ type: 'text', text: '❌ Paramètre `uuid` requis pour action=get (ou `message_id` + `filename` — #3256).' }] };
      }
      // #1105 — `targetPath` devient optionnel : omettez-le pour recevoir le
      // contenu en base64 (client distant), fournissez-le pour une copie serveur.
      return roosyncGetAttachment({
        uuid: args.uuid,
        targetPath: args.targetPath,
        message_id: args.message_id,
        filename: args.filename,
      });

    case 'delete':
      if (!args.uuid) return { content: [{ type: 'text', text: '❌ Paramètre `uuid` requis pour action=delete.' }] };
      return roosyncDeleteAttachment({ uuid: args.uuid });

    default:
      return { content: [{ type: 'text', text: `❌ Action inconnue : ${(args as any).action}. Valeurs valides : list, get, delete.` }] };
  }
}

// ============================================================
// Helper
// ============================================================

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
