/**
 * #5965 — les parts d'un même message voyagent ensemble.
 *
 * Le store découpe tout message de tableau de bord au-delà de 4 096 o en
 * `[PART n/N]` (`tools/roosync/dashboard.ts`, `splitLargeMessage`). Chaque part
 * devient un message à part entière, donc une ligne du journal à part
 * entière. La condensation les archive POSITIONNELLEMENT
 * (`messages.slice(0, len - keepCount)`) : rien n'empêche la frontière de
 * tomber ENTRE deux parts d'un même message, et l'archivage emporte alors la
 * première moitié seule. Mesuré le 28/12 sur `myia-po-2027:Maintenance` : 6 de
 * ses 9 questions hors de la surface vive pendant ~40 h (issue #5965).
 *
 * Ce module rend le GROUPE d'un message explicite, à partir du marqueur que
 * le découpage pose déjà en tête de chaque part :
 *
 *   - un message qui porte `**[PART i/N]**` appartient au groupe de la run de
 *     parts consécutives qui commence à `i = 1` et porte le même `N` ;
 *   - deux messages distincts ne partagent jamais un groupe (le `i` doit
 *     croître de 1 d'une part à l'autre : deux messages coupés en 2 se
 *     succèdent sans que leurs marqueurs se suivent) ;
 *   - un message sans marqueur n'appartient à aucun groupe.
 *
 * La frontière d'archivage ne coupe donc plus un groupe : le groupe entier
 * reste en surface vive (le contenu reste lisible par l'user, qui lit la
 * surface vive), et il part au bloc à la passe suivante — la passe suivante
 * voit la frontière advanced plus loin et l'archive le groupe d'un seul tenant.
 *
 * @module services/roosync/message-part-groups
 * @issue #5965
 */

/** Marqueur de part posé par `splitLargeMessage` en tête de chaque part. */
export const PART_MARKER_RE = /^\*\*\[PART (\d+)\/(\d+)\]\*\*/;

/** Une part lue : son rang et le nombre total de parts du message. */
export interface PartMarker {
  /** Rang de la part, à partir de 1. */
  index: number;
  /** Nombre total de parts du message d'origine. */
  total: number;
}

/**
 * Lit le marqueur de part d'un contenu. `null` quand le message n'est pas une
 * part (le message n'a pas été découpé, ou son marqueur a été masqué).
 */
export function parsePartMarker(content: string | undefined | null): PartMarker | null {
  if (!content) return null;
  const match = PART_MARKER_RE.exec(content);
  if (!match) return null;
  const index = Number(match[1]);
  const total = Number(match[2]);
  if (!Number.isInteger(index) || !Number.isInteger(total)) return null;
  if (index < 1 || total < 1 || index > total) return null;
  return { index, total };
}

/**
 * Groupe de chaque message, dans l'ordre du tableau : `null` pour un message
 * qui n'est pas une part.
 *
 * Le groupe est identifié par la position de sa première part (`i = 1`) —
 * deux groupes distincts ont donc toujours des identifiants distincts, même
 * quand ils portent le même `N`.
 */
export function assignPartGroups(messages: { content?: string | null }[]): (string | null)[] {
  const groups: (string | null)[] = new Array(messages.length).fill(null);
  let currentGroup: string | null = null;
  let currentIndex = 0;
  let currentTotal = 0;

  for (let i = 0; i < messages.length; i++) {
    const marker = parsePartMarker(messages[i]?.content);
    if (!marker) {
      currentGroup = null;
      currentIndex = 0;
      currentTotal = 0;
      continue;
    }
    if (marker.index === 1) {
      // Première part : un groupe neuf, nommé par sa position.
      currentGroup = `g${i}-${marker.total}`;
      currentIndex = marker.index;
      currentTotal = marker.total;
      groups[i] = currentGroup;
      continue;
    }
    if (
      currentGroup
      && marker.total === currentTotal
      && marker.index === currentIndex + 1
    ) {
      // Part suivante du groupe courant.
      currentIndex = marker.index;
      groups[i] = currentGroup;
      continue;
    }
    // Part orpheline (son `i = 1` n'est pas là) : groupe à elle seule.
    currentGroup = `g${i}-${marker.total}`;
    currentIndex = marker.index;
    currentTotal = marker.total;
    groups[i] = currentGroup;
  }
  return groups;
}

/** Le découpage d'archivage, et ce qu'il a dû laisser en surface vive. */
export interface ArchiveSplit<T> {
  /** Messages à archiver (les plus anciens). */
  toArchive: T[];
  /** Messages conservés en surface vive. */
  toKeep: T[];
  /** Groupes coupés par la frontière et laissés entiers en surface vive. */
  splitGroupsKept: number;
}

/**
 * La frontière d'archivage, **par groupes** (#5965).
 *
 * Le découpage simple (`messages.slice(0, len - keepCount)`) peut couper un
 * message en deux : la première part part à l'archive, la seconde reste en
 * surface vive — et le lecteur perd la moitié du message. Ici, la frontière
 * recule jusqu'au début du groupe coupé : le groupe entier reste lisible, et
 * il sera archivé d'un bloc à la passe suivante (la frontière, elle, avance
 * avec les nouveaux messages).
 */
export function groupAwareArchiveSplit<T extends { content?: string | null }>(
  messages: T[],
  keepCount: number
): ArchiveSplit<T> {
  const boundary = messages.length - keepCount;
  if (boundary <= 0) {
    return { toArchive: [], toKeep: [...messages], splitGroupsKept: 0 };
  }
  if (boundary >= messages.length) {
    return { toArchive: [...messages], toKeep: [], splitGroupsKept: 0 };
  }

  const groups = assignPartGroups(messages);
  const leftGroup = groups[boundary - 1];
  const rightGroup = groups[boundary];
  if (!leftGroup || !rightGroup || leftGroup !== rightGroup) {
    return {
      toArchive: messages.slice(0, boundary),
      toKeep: messages.slice(boundary),
      splitGroupsKept: 0
    };
  }

  // La frontière coupe un groupe : on recule jusqu'à sa première part.
  let cut = boundary - 1;
  while (cut > 0 && groups[cut - 1] === leftGroup) cut--;

  return {
    toArchive: messages.slice(0, cut),
    toKeep: messages.slice(cut),
    splitGroupsKept: 1
  };
}
