/**
 * #4131 Phase D — sauvegarde PG de l'inventaire : retry borné + refus du
 * repli fichier sous PG_PRIMARY.
 *
 * Décision ai-01 (04/12 19:46Z, commentaire 7422365817) : sous
 * `UNIFIED_STORE_INVENTORY_PG_PRIMARY`, la ligne PG fait foi ; le repli
 * fichier sur échec PG était un écrivain G: comme un autre, qui rendait le
 * gel de la Phase D intenable par construction. Sous PG_PRIMARY, un échec PG
 * ne réécrit donc plus le fichier — la ligne de log le nomme, et la
 * sauvegarde suivante réessaie.
 *
 * Le retry est BORNÉ : deux tentatives au total, backoff court, et UNIQUEMENT
 * sur les pannes transitoires (`timeout expired`, `Connection terminated
 * unexpectedly`). Une erreur de requête (contrainte, schéma) n'est pas
 * transitoire : la rejouer ne rendrait rien et retarderait l'échec visible.
 *
 * Deux writers partagent ce chemin : `InventoryService.saveToSharedState`
 * (fichier `{machineId}.json`) et `InventoryCollector.saveToSharedState`
 * (fichier horodaté). Ils doivent décider pareil, sinon l'un des deux reste
 * un écrivain G: après un échec PG.
 */

import { upsertStoreMetaValue } from '../unified-store/store-meta.js';
import { describeError } from '../../utils/error-format.js';

/** Nombre TOTAL de tentatives (1 essai + 1 retry), borne par ai-01 le 04/12. */
export const INVENTORY_PG_SAVE_MAX_ATTEMPTS = 2;

/** Backoff entre les deux tentatives — court, et borné en temps. */
export const INVENTORY_PG_SAVE_RETRY_BACKOFF_MS = 250;

/**
 * Signatures transitoires : la connexion PG n'a pas abouti dans le délai, le
 * socket a été coupé. Tout le reste (contrainte, schéma, SQL invalide) est
 * définitif — un retry y serait du temps perdu.
 *
 * Borné à ces DEUX marqueurs, comme arbitré le 04/12. Les autres classes
 * d'échec de connexion PG (`ECONNREFUSED`, `ECONNRESET`, `57014`
 * statement_timeout) ne sont donc PAS rejouées : c'est une observation
 * remontée au coordinateur, pas un élargissement de périmètre ici.
 */
const TRANSIENT_PG_MARKERS = ['timeout expired', 'connection terminated unexpectedly'];

/** Le libellé de la ligne de log nommée par ai-01 (04/12). */
export const INVENTORY_PG_FAILED_NO_MIRROR_LOG = 'mirror NOT written (PG_PRIMARY)';

/** Un rejet est-il transitoire (pannes de connexion) ou définitif (requête) ? */
export function isTransientPgSaveError(error: unknown): boolean {
  let text: string;
  try {
    text = describeError(error).toLowerCase();
  } catch {
    // La classification ne doit jamais faire échouer l'appelant : un texte
    // illisible est traité comme un rejet NON transitoire (donc pas de retry).
    return false;
  }
  return TRANSIENT_PG_MARKERS.some((marker) => text.includes(marker));
}

/**
 * Le compte de tentatives, dans la ligne nommée.
 *
 * Le pluriel est FIXE (« attempts ») : une sonde qui grep
 * `after \d+ attempts` doit voir les échecs NON transitoires (1 tentative)
 * comme les transitoires (2 tentatives) — sinon le cas le plus fréquent
 * (contrainte, connexion refusée) disparaît de la mesure.
 */
export function formatAttempts(attempts: number): string {
  return `${attempts} attempts`;
}

/**
 * La ligne de log nommée par ai-01 (04/12) — identique dans les deux
 * writers, pour qu'une sonde n'ait qu'une forme à chercher.
 */
export function formatPgSaveFailedLog(attempts: number): string {
  return `[inventory] PG save failed after ${formatAttempts(attempts)} — ${INVENTORY_PG_FAILED_NO_MIRROR_LOG}`;
}

export interface InventoryPgSaveOutcome {
  /** PG a-t-il pris l'écriture ? */
  saved: boolean;
  /** Combien de tentatives ont été faites (1 = pas de retry). */
  attempts: number;
  /** La dernière erreur, quand `saved` est false. */
  error?: unknown;
}

/**
 * Écrit la ligne PG avec un retry borné sur les pannes transitoires.
 *
 * La fonction ne lève jamais : l'appelant décide de ce qu'il fait d'un échec
 * (historiquement : repli fichier — voir le kill-switch `PG_PRIMARY=0`).
 */
export async function saveInventoryToPgWithBoundedRetry(
  key: string,
  value: string
): Promise<InventoryPgSaveOutcome> {
  let attempts = 0;
  let lastError: unknown;

  while (attempts < INVENTORY_PG_SAVE_MAX_ATTEMPTS) {
    attempts += 1;
    try {
      await upsertStoreMetaValue(key, value);
      return { saved: true, attempts };
    } catch (error) {
      lastError = error;
      if (!isTransientPgSaveError(error) || attempts >= INVENTORY_PG_SAVE_MAX_ATTEMPTS) {
        return { saved: false, attempts, error };
      }
      await new Promise((resolve) => setTimeout(resolve, INVENTORY_PG_SAVE_RETRY_BACKOFF_MS));
    }
  }

  // Atteignable seulement si INVENTORY_PG_SAVE_MAX_ATTEMPTS ≤ 0 — garde
  // pour le compilateur (la boucle ci-dessus rend toujours).
  return { saved: false, attempts, error: lastError };
}
