/**
 * #5965 — les parts d'un même message voyagent ensemble.
 *
 * Le store découpe tout message de tableau de bord au-delà de 4 096 o en
 * `[PART n/N]` (`tools/roosync/dashboard.ts`, `splitLargeMessage`). Chaque part
 * devient un message à part entière, donc une ligne du journal à part
 * entière. La condensation les archivait POSITIONNELLEMENT
 * (`messages.slice(0, len - keepCount)`) : rien n'empêchait la frontière de
 * tomber ENTRE deux parts d'un même message, et l'archivage emportait alors la
 * première moitié seule. Mesuré le 28/12 sur `myia-po-2027:Maintenance` : 6 de
 * ses 9 questions hors de la surface vive pendant ~40 h (issue #5965).
 *
 * Ce module rend le GROUPE d'un message explicite, à partir du marqueur que
 * le découpage pose déjà en tête de chaque part :
 *
 *   - un message qui porte `**[PART i/N]**` appartient au groupe de la run de
 *     parts consécutives qui commence à `i = 1` et porte le même `N` ;
 *   - deux messages distincts ne partagent jamais un groupe (le `i` doit
 *     croître de 1 d'une part à l'autre) ;
 *   - un message sans marqueur n'appartient à aucun groupe.
 *
 * Il ne décide PAS de la frontière : il donne les DEUX frontières candidates
 * (le groupe entier gardé en surface vive, ou le groupe coupé comme avant) et
 * le groupe que la frontière positionnelle couperait. Le choix appartient à
 * l'appelant, qui connaît la taille du tableau de bord et son seuil — c'est
 * lui qui peut dire si tenir le groupe entier laisse la surface viable.
 *
 * @module services/roosync/message-part-groups
 * @issue #5965
 */

/** Marqueur de part posé par `splitLargeMessage` en tête de chaque part. */
export const PART_MARKER_RE = /^\*\*\[PART (\d+)\/(\d+)\]\*\*/;

/** Une part lue : son rang et le nombre total de parts du message d'origine. */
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

/** Ce que le regroupement lit d'un message : son contenu et qui l'a posté. */
export interface PartCarrier {
  content?: string | null;
  author?: { machineId?: string | null; workspace?: string | null } | null;
}

/** L'auteur d'un message, comparable ; vide quand le message n'en porte pas. */
function authorKey(message: PartCarrier | undefined): string {
  const author = message?.author;
  return author ? `${author.machineId ?? ''}:${author.workspace ?? ''}`.toLowerCase() : '';
}

/**
 * Groupe de chaque message, dans l'ordre du tableau : `null` pour un message
 * qui n'est pas une part.
 *
 * Le groupe est identifié par la position de sa première part (`i = 1`) —
 * deux groupes distincts ont donc toujours des identifiants distincts, même
 * quand ils portent le même `N`.
 *
 * Les parts d'un message partagent leur auteur : une part d'un AUTRE auteur
 * n'est jamais la suite, même quand son marqueur s'y prête. Sans cette garde,
 * le texte d'une lane serait servi sous le nom d'une autre (revue ms#2569).
 */
export function assignPartGroups(messages: PartCarrier[]): (string | null)[] {
  const groups: (string | null)[] = new Array(messages.length).fill(null);
  let currentGroup: string | null = null;
  let currentIndex = 0;
  let currentTotal = 0;
  let currentAuthor = '';

  for (let i = 0; i < messages.length; i++) {
    const marker = parsePartMarker(messages[i]?.content);
    const author = authorKey(messages[i]);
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
      currentAuthor = author;
      groups[i] = currentGroup;
      continue;
    }
    if (
      currentGroup
      && author === currentAuthor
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
    currentAuthor = author;
    groups[i] = currentGroup;
  }
  return groups;
}

/**
 * Le marqueur de part, en tête d'un contenu, une fois retiré.
 *
 * `splitLargeMessage` écrit `**[PART n/N]**\n\n<chunk>` ; un auteur peut
 * écrire le marqueur seul sur sa ligne (`**[PART 1/2]**\n[ASK-USER] …`) ou
 * en tête de ligne (`**[PART 1/2]** [ASK-USER] …`). Les trois formes sont
 * retirées ; les lignes blanches laissées par le marqueur aussi.
 */
const PART_MARKER_PREFIX_RE = /^\*\*\[PART \d+\/\d+\]\*\*[ \t]*\n?/;

/** Le contenu d'une part sans son marqueur. */
export function stripPartMarker(content: string | null | undefined): string {
  if (!content) return '';
  return content.replace(PART_MARKER_PREFIX_RE, '').replace(/^(?:[ \t]*\n)+/, '');
}

/**
 * Reconstitue les messages : un GROUPE de parts devient UN message (#5965).
 *
 * Le lecture du tableau de bord servait chaque part comme un message à part
 * entière : un message de 12 ko en 3 parts se lisait comme 3 messages, la
 * page en servait 3, et le budget de caractères en coupait un au milieu —
 * une part servie sans dire que les deux autres existent.
 *
 * Ici les parts d'un même groupe sont ressoudées en un seul message, porteur
 * du premier (`id`, `timestamp`, `author`, `tags` — les parts partagent l'auteur
 * et les tags, `splitLargeMessage` ne fait qu'une découpe de taille) et d'un
 * contenu reassemblé sans les marqueurs.
 *
 * Un groupe INCOMPLET (une part manque : les autres sont à l'archive) garde
 * son marqueur de tête : le lecteur doit savoir que le message d'origine est
 * plus long que ce qu'il lit.
 */
export function mergePartGroups<T extends PartCarrier>(messages: T[]): T[] {
  const groups = assignPartGroups(messages);
  const merged: T[] = [];

  let currentGroup: string | null = null;
  let first: T | null = null;
  let chunks: string[] = [];
  let firstIndex = 0;
  let total = 0;

  const flush = () => {
    if (!first) return;
    const body = chunks.join('\n');
    // Groupe complet : le message d'origine, rendu d'un bloc. Groupe
    // incomplet : le marqueur reste — le lecteur doit savoir qu'il manque
    // des parts (elles sont à l'archive).
    const complete = firstIndex === 1 && chunks.length === total;
    const content = complete ? body : `**[PART ${firstIndex}/${total}]**\n${body}`;
    merged.push(Object.assign({}, first, { content }) as T);
    first = null;
    chunks = [];
  };

  for (let i = 0; i < messages.length; i++) {
    const group = groups[i];
    if (!group) {
      flush();
      currentGroup = null;
      merged.push(messages[i]);
      continue;
    }
    if (group !== currentGroup) {
      flush();
      currentGroup = group;
      first = messages[i];
      const marker = parsePartMarker(messages[i]?.content);
      firstIndex = marker?.index ?? 1;
      total = marker?.total ?? 1;
      chunks = [stripPartMarker(messages[i]?.content)];
      continue;
    }
    chunks.push(stripPartMarker(messages[i]?.content));
  }
  flush();
  return merged;
}

/** Le groupe qu'une frontière positionnelle couperait en deux. */
export interface StraddledGroup {
  /** Index de la première part du groupe. */
  first: number;
  /** Index de la dernière part du groupe. */
  last: number;
  /** Nombre de parts du groupe. */
  partCount: number;
  /** Taille du groupe (octets de contenu). */
  sizeBytes: number;
}

/** Les deux frontières candidates, et le groupe que la positionnelle coupe. */
export interface ArchiveBoundaryCandidates {
  /**
   * Frontière RECULÉE : le groupe entier reste en surface vive (les messages
   * qui le précèdent partent à l'archive).
   */
  whole: number;
  /**
   * Frontière POSITIONNELLE : le groupe est coupé comme avant (#1589) — la
   * première part part à l'archive, sa jumelle reste en surface vive.
   */
  cut: number;
  /** Le groupe coupé par la frontière positionnelle (null si elle n'en coupe aucun). */
  straddled: StraddledGroup | null;
}

/**
 * Les DEUX frontières candidates de l'archivage (#5965).
 *
 * - `whole` : la frontière recule jusqu'à la première part du groupe coupé —
 *   le message reste ENTIER en surface vive, il partira d'un bloc à la passe
 *   suivante (la frontière, elle, avance avec les nouveaux messages).
 * - `cut` : la frontière positionnelle d'avant (`len - keepCount`) — elle coupe
 *   le groupe en deux.
 *
 * Quand la frontière positionnelle ne coupe aucun groupe, les deux candidats
 * coïncident et `straddled` est `null`.
 *
 * `sizeOf` mesure la taille d'un ensemble de messages (octets) — c'est
 * l'appelant qui connaît la mesure du tableau de bord (en-tête + contenu).
 */
export function archiveBoundaryCandidates<T extends { content?: string | null }>(
  messages: T[],
  keepCount: number,
  sizeOf: (messages: T[]) => number
): ArchiveBoundaryCandidates {
  const boundary = messages.length - keepCount;
  if (boundary <= 0) {
    return { whole: 0, cut: 0, straddled: null };
  }
  if (boundary >= messages.length) {
    return { whole: messages.length, cut: messages.length, straddled: null };
  }

  const groups = assignPartGroups(messages);
  const leftGroup = groups[boundary - 1];
  const rightGroup = groups[boundary];
  if (!leftGroup || !rightGroup || leftGroup !== rightGroup) {
    return { whole: boundary, cut: boundary, straddled: null };
  }

  // La frontière coupe un groupe : on en mesure les bornes.
  let first = boundary - 1;
  while (first > 0 && groups[first - 1] === leftGroup) first--;
  let last = boundary;
  while (last + 1 < messages.length && groups[last + 1] === leftGroup) last++;

  return {
    whole: first,
    cut: boundary,
    straddled: {
      first,
      last,
      partCount: last - first + 1,
      sizeBytes: sizeOf(messages.slice(first, last + 1))
    }
  };
}
