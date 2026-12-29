/**
 * Non-blocking write-side guards of `roosync_dashboard append` (#5515, #5016 (d)).
 *
 * Two defects measured on the append path, both repaired as an ADVISORY in the
 * tool response — the message is written anyway:
 *
 * 1. #5515 — a first line carrying an `HH:MMZ` time MORE THAN 2 MINUTES AHEAD
 *    of the store time. Measured 16–18/12: 4 posts on 3 machines, up to
 *    +18 min (web2:Argumentum, `[DONE]` titled « a 18:33Z » posted 18:14:44Z).
 *    The lane estimates the time instead of reading it at write time; a title
 *    time is used as evidence and as a key by readers. The guard only says it
 *    — the appender sees the gap in its own ack. It also covers #5179 (local
 *    time labelled `Z`: a winter UTC+1 label is +60 min ahead, so it is said).
 *    A time that is behind, or ahead by 2 min or less, says nothing. Midnight
 *    crossing: the time is a clock face, so the gap is measured on the 24 h
 *    circle — `00:01Z` written at 23:58Z is +3 min (said), `23:59Z` written at
 *    00:01Z is −2 min (silent), not +23 h 58.
 *
 * 2. #5016 (d) — a `[REPAIRED]` post without a readable `scope:` / `portée:`
 *    line. The reader (`scripts/diagnostic/check-degraded-escalations.py`,
 *    #4746/#4779) reads a dedicated marker line or a recognized immediate
 *    scope after the token (#5874), outside fenced code blocks, and names by
 *    a `messageId`, an issue reference `#NNNN` or its POSE time `HH:MMZ`.
 *    Measured 05/12: 57 of 66 `WARN portee sans cible` came from a marker form
 *    the writer could refuse to repeat (#5016). No marker = lane declaration:
 *    it still closes EVERY earlier escalation of the lane — the advisory keeps
 *    that meaning and offers the template to copy.
 *
 * 3. #5753 — a DATED instant of the first line is not a clock face. The #5515
 *    guard reads the first `HH:MMZ` of the line and measures it on the 24 h
 *    circle — a DATE cannot be measured that way. Measured 24/12 on po-2027:
 *    the post `[DONE] c.61`, whose first line carried « horloge lue
 *    2026-12-24T06:30:40Z », drew « [WARN #5515] heure « 14:41Z » en avance de
 *    489 min 30 s » — « 14:41Z » being the login expiry relayed from the
 *    pre-flight (« [LOGIN-DATE] 2027-01-16 14:41Z », 21 days later), not the
 *    post's own time. The lane HAD read its clock (ISO, ignored by the #5515
 *    rule). Two rules, both of them REMOVE advisories:
 *    - a dated instant of the day, not ahead, is the post's own clock — the
 *      lane read it, nothing more is asked of it;
 *    - a clock face that belongs to a dated instant is that instant, never a
 *      title time.
 *    A dated instant that is ahead says nothing either: it is a relayed date.
 *
 * No refusal here: a refusal is a separate decision, to be taken on a week of
 * measured rate. The advisories are pure (synchronous, no I/O) and the checks
 * follow the reader's grammar so that a post the reader understands is never
 * flagged.
 */

/** A time on the first line strictly ahead of the store time by more than this. */
export const FUTURE_TITLE_THRESHOLD_MS = 2 * 60 * 1000;

/** 24 h in ms — the clock face the gap is measured on. */
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * `HH:MMZ` inside the first line. Explicit character classes only; the
 * lookbehind rejects the seconds of an ISO timestamp (`T18:33:00Z` contains
 * `33:00Z`) and a digit prefix, the lookahead a suffix (`18:33Z9`).
 */
const TITLE_TIME_RE = /(?<![0-9:])([01][0-9]|2[0-3]):([0-5][0-9])Z(?![0-9A-Za-z_:])/g;

/**
 * A DATED instant inside the first line (#5753): `YYYY-MM-DD`, `T` or a blank,
 * `HH:MM` or `HH:MM:SS` (fractional seconds accepted), `Z`. The lanes that
 * read their clock write it this way (« horloge lue 2026-12-24T06:30:40Z »); a
 * relayed deadline is dated too (« [LOGIN-DATE] 2027-01-16 14:41Z »). A date
 * is an INSTANT — the 24 h circle cannot measure it.
 */
const DATED_INSTANT_RE =
  /(?<![0-9])(\d{4})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])[T ]([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?(?:\.\d{1,9})?Z(?![0-9A-Za-z_:])/g;

export interface FutureTitleTimeCheck {
  /** The time as written in the first line, e.g. `18:33Z`. */
  written: string;
  /** The store time (UTC) as `HH:MMZ`. */
  store: string;
  /** How far ahead the written time is, in seconds (> 120). */
  aheadSeconds: number;
}

/** `HH:MMZ` of a UTC instant. */
function clockLabel(date: Date): string {
  const hh = String(date.getUTCHours()).padStart(2, '0');
  const mm = String(date.getUTCMinutes()).padStart(2, '0');
  return `${hh}:${mm}Z`;
}

/** `19 min`, `2 min 5 s` — the gap as measured, never rounded up to a minute. */
function formatAhead(seconds: number): string {
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  if (minutes === 0) return `${rest} s`;
  return rest === 0 ? `${minutes} min` : `${minutes} min ${rest} s`;
}

/**
 * First `HH:MMZ` of the first content line that is more than 2 minutes ahead
 * of `now` (UTC clock face, 24 h circle). `null` when none is.
 *
 * #5753 — a DATED instant of the line is read as an instant, never on the
 * 24 h circle:
 * - a dated instant of the day that is not ahead is the post's own clock: the
 *   lane read it at write time, the advisory has nothing left to say (an
 *   instant older than a day is a citation, it does not silence the guard);
 * - a clock face that belongs to a dated instant is that instant, not a title
 *   time; a dated instant that is ahead is a relayed date — it says nothing.
 */
export function checkFutureTitleTime(content: string, now: Date): FutureTitleTimeCheck | null {
  const firstLine = content.split(/\r?\n/, 1)[0] ?? '';
  const instantMs = now.getTime();
  const store = clockLabel(now);
  // The dated instants of the line, with the span each one occupies.
  const dated: { start: number; end: number; ms: number }[] = [];
  for (const match of firstLine.matchAll(DATED_INSTANT_RE)) {
    const start = match.index ?? 0;
    dated.push({
      start,
      end: start + match[0].length,
      ms: Date.UTC(
        Number(match[1]),
        Number(match[2]) - 1,
        Number(match[3]),
        Number(match[4]),
        Number(match[5]),
        Number(match[6] ?? 0),
      ),
    });
  }
  // The post's own clock: read, written as an instant, and not ahead.
  const ownClock = dated.find(
    (d) => d.ms - instantMs <= FUTURE_TITLE_THRESHOLD_MS && d.ms - instantMs >= -DAY_MS,
  );
  if (ownClock) return null;
  const nowMs =
    now.getUTCHours() * 3600000 +
    now.getUTCMinutes() * 60000 +
    now.getUTCSeconds() * 1000 +
    now.getUTCMilliseconds();
  for (const match of firstLine.matchAll(TITLE_TIME_RE)) {
    // A clock face inside a dated instant is that instant, not a title time.
    const at = match.index ?? 0;
    if (dated.some((d) => at >= d.start && at < d.end)) continue;
    const hh = Number(match[1]);
    const mm = Number(match[2]);
    const titleMs = hh * 3600000 + mm * 60000;
    let aheadMs = (titleMs - nowMs) % DAY_MS;
    if (aheadMs < 0) aheadMs += DAY_MS;
    // A gap above half a day reads as a time behind (yesterday's clock face),
    // not as tomorrow's — `23:59Z` written at 00:01Z is −2 min.
    if (aheadMs > DAY_MS / 2) aheadMs -= DAY_MS;
    if (aheadMs > FUTURE_TITLE_THRESHOLD_MS) {
      return {
        written: `${match[1]}:${match[2]}Z`,
        store,
        aheadSeconds: Math.round(aheadMs / 1000),
      };
    }
  }
  return null;
}

/** The advisory the append answers with, `undefined` when the title time is fine. */
export function formatFutureTitleTimeAdvisory(check: FutureTitleTimeCheck | null): string | undefined {
  if (!check) return undefined;
  return (
    `[WARN #5515] heure « ${check.written} » dans la première ligne, en avance de ${formatAhead(check.aheadSeconds)} ` +
    `sur l'heure du magasin (« ${check.store} ») — le message est écrit quand même ; ` +
    `écrire l'heure relue au moment du post (une heure à venir n'est pas une preuve).`
  );
}

/** Tag that marks the escalations ring itself: never a declaration (#4519). */
const RING_TAG = 'DEGRADED-ESCALATION';
const REPAIRED_TOKEN = /^\[REPAIRED\](?![A-Za-z0-9_-])/;
/** Header metadata lines the mirror serialises before the body (#368 grammar). */
const META_LINE = /^\[(?:msg|reply-to|ack|tags):[^\]]*\]$/;

/** Marker line of a scope (#4746): at most 3 leading spaces, `scope:` / `portée:`. */
const SCOPE_MARKER_RE = /^\s{0,3}(?:scope|port(?:ée|ee))\s*:\s*(.+?)\s*$/i;
/** Fence opener/closer (#4779): a `scope:` inside a fenced block is an example. */
const FENCE_RE = /^[ \t]{0,3}(`{3,}|~{3,})/;
/** #5874: immediate scope, only when its value is recognized by the reader. */
const INLINE_SCOPE_RE = /\[REPAIRED\](?![A-Za-z0-9_-])[ \t.,;:!?*_—–-]*(?:scope|port(?:ée|ee))[ \t*_]*:[ \t*_]*([^\n]+)/gi;

function recognizedInlineScope(raw: string): boolean {
  const value = raw.trim();
  if (ISSUE_REF_ANY.test(value) || SCOPE_TIME_ANY.test(value)) return true;
  const id = value.replace(/^[*_` \t]+|[*_` \t]+$/g, '');
  return /^[A-Za-z0-9_:.-]{8,}$/.test(id) && /[A-Za-z]/.test(id) && /[0-9]/.test(id) && /[-_]/.test(id)
    && !/(?<![0-9:])(?:2[4-9]|[3-9][0-9]):[0-5][0-9]Z(?![0-9A-Za-z_:])/.test(id)
    && !/(?<![0-9:])(?:[01][0-9]|2[0-3]):[0-5][0-9](?![0-9A-Za-z_:])/.test(id)
    && !/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?Z/.test(id)
    && !/(?<![0-9:])[0-2][0-9]:[0-5][0-9]:[0-5][0-9]/.test(id);
}

/**
 * The reader scans the marker VALUE with `findall` (#4746): ANY issue ref,
 * ANY `HH:MMZ`, or a messageId contained in it names a target — the writer
 * side mirrors that (a value is readable as soon as it holds one).
 */
const ISSUE_REF_ANY = /(?<![0-9])#[0-9]{2,}(?![0-9])/;
const SCOPE_TIME_ANY = /(?<![0-9:])([01][0-9]|2[0-3]):([0-5][0-9])Z(?![0-9A-Za-z_:])/;
/** Candidate id token: 8 chars minimum (reader's SCOPED_ID_MIN_CHARS), ids carry `:` (generated) or `-`. */
const ID_TOKEN_RE = /[A-Za-z0-9][A-Za-z0-9._:-]{7,}/g;

export interface RepairedScopeCheck {
  /** A `scope:` / `portée:` marker line exists (outside fenced code). */
  scoped: boolean;
  /** At least one marker value names a target the reader can use. */
  readable: boolean;
  /** Raw marker values read (trimmed), for the advisory. */
  values: string[];
}

/**
 * Is this append a `[REPAIRED]` declaration as the reader decides it (#4519)?
 * A tag `repaired` (case-insensitive) or `[REPAIRED]` as the first token of
 * the first useful line — never the ring itself (tag `DEGRADED-ESCALATION`).
 */
export function isRepairedDeclaration(tags: readonly string[] | undefined, content: string): boolean {
  const upper = (tags ?? []).map((t) => t.trim().toUpperCase());
  if (upper.includes(RING_TAG)) return false;
  if (upper.includes('REPAIRED')) return true;
  for (const raw of content.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || META_LINE.test(line)) continue;
    return REPAIRED_TOKEN.test(line);
  }
  return false;
}

/** Content lines outside fenced code blocks (an unclosed fence runs to the end). */
function linesOutsideFences(content: string): string[] {
  const out: string[] = [];
  let fence: { char: string; len: number } | null = null;
  for (const line of content.split(/\r?\n/)) {
    const m = FENCE_RE.exec(line);
    if (fence === null) {
      if (m) {
        fence = { char: m[1][0], len: m[1].length };
        continue;
      }
      out.push(line);
    } else if (m && m[1][0] === fence.char && m[1].length >= fence.len && line.trim() === m[1]) {
      fence = null;
    }
  }
  return out;
}

/**
 * A messageId-like token: a clock face with seconds (`15:24:54Z`, measured
 * po-2025:claudish 03/12 — the reader reads NOTHING from it) is not an id;
 * prose is not an id either (no `-`/`:`, no digit).
 */
function looksLikeMessageId(token: string): boolean {
  if (/^[0-9:]+Z?$/.test(token)) return false;
  return /[-:]/.test(token) || (/[A-Za-z]/.test(token) && /[0-9]/.test(token));
}

/**
 * Which kind of target a marker value names, `'none'` when the reader would
 * find nothing to close. Mirrors the reader's `repair_scope` / `repair_names`
 * (#4746): the value TEXT is scanned with the reader's own patterns.
 */
export function classifyScopeValue(raw: string): 'messageId' | 'issue' | 'time' | 'none' {
  const value = raw.trim();
  if (ISSUE_REF_ANY.test(value)) return 'issue';
  if (SCOPE_TIME_ANY.test(value)) return 'time';
  for (const m of value.matchAll(ID_TOKEN_RE)) {
    if (looksLikeMessageId(m[0])) return 'messageId';
  }
  return 'none';
}

/**
 * `null` when the append is not a `[REPAIRED]` declaration (nothing to check).
 * Otherwise the scope lines read from the body as the reader reads them.
 */
export function checkRepairedScope(tags: readonly string[] | undefined, content: string): RepairedScopeCheck | null {
  if (!isRepairedDeclaration(tags, content)) return null;
  const lines = linesOutsideFences(content);
  const values: string[] = [];
  for (const line of lines) {
    const m = SCOPE_MARKER_RE.exec(line);
    if (m) values.push(m[1].trim());
  }
  if (values.length > 0) {
    return { scoped: true, readable: values.some((v) => classifyScopeValue(v) !== 'none'), values };
  }
  for (const match of lines.join('\n').matchAll(INLINE_SCOPE_RE)) {
    const value = match[1].trim();
    if (recognizedInlineScope(value)) return { scoped: true, readable: true, values: [value] };
  }
  return { scoped: false, readable: false, values: [] };
}

/** The advisory the append answers with, `undefined` when the scope is readable. */
export function formatRepairedScopeAdvisory(check: RepairedScopeCheck | null): string | undefined {
  if (!check || check.readable) return undefined;
  const template =
    'scope: <messageId | #NNNN | HH:MMZ> — une ligne dédiée, au gabarit exact ' +
    '(HH:MMZ = heure de POSE de l\'escalade, jamais celle de l\'incident ; jamais de prose)';
  const head = '[REPAIRED #5016] l\'append est passé, sans blocage. ';
  if (!check.scoped) {
    return (
      head +
      'Aucune ligne « scope: » : sans portée, ce [REPAIRED] ferme TOUTES les escalades antérieures de la lane. ' +
      `Pour n'en fermer qu'une, ajoutez ${template}.`
    );
  }
  const shown = check.values.map((v) => `« ${v} »`).join(', ');
  return (
    head +
    `La ligne « scope: » ne nomme aucune cible lisible (valeur lue : ${shown}) — l'organe imprimera ` +
    `« WARN portee sans cible » et ne fermera rien. Gabarit : ${template}.`
  );
}
