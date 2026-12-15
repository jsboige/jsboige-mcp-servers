/**
 * Mandate fields of an ASK-USER entry, checked at append time (#5295, tranche 3).
 *
 * The user-arbitration mandate (2026-09-25) gives an ASK-USER entry five
 * fields: (1) ce qui se passe, (2) ce qui est demandé (oui/non, a/b/c), (3) ce
 * qui arrive sans réponse, (4) ce que la lane recommande, (5) l'échéance —
 * "s'il y en a une". An entry that lacks one of them cannot be arbitrated as
 * written: the user has to ask what is being decided.
 *
 * At `append`, an ASK-USER declaration that lacks a REQUIRED field (1–4) is
 * still written — the response names the fields it does not carry. A refusal
 * is a separate decision, to be taken on a week of measured rate of
 * incomplete entries (#5295). The échéance is facultative: an entry without
 * one is complete, its absence is only reported (`deadlineAbsent`).
 *
 * What is checked: the ENTRY. A field is present when the appended content
 * carries its label or key phrase anywhere — a free read, as the collector
 * (`collect_open_user_questions.py`) reads the mandate families on a
 * declaration line (MANDATE_FAMILIES), plus the field labels FIELD_LABEL_RE
 * lists. The three writing forms in circulation (numbered fields, title +
 * fields, table — #5104) all carry those words. A consolidated entry that
 * lists several questions is read as a whole: this module does not cut an
 * entry into questions. That read belongs to the collector, and the RSM does
 * not duplicate it (#5295, out of scope).
 *
 * Direction of the error: presence is read generously. A field read "present"
 * by mistake only silences an advisory; a field read "missing" by mistake
 * would blame a correct entry — and, the day a refusal is decided, block a
 * legitimate question.
 *
 * No verdict (`null`), because no question is being posed there:
 * - a closure: `[ASK-USER][CLOS]`, or a declaration line stating that no
 *   question remains open (« plus aucune question ouverte »);
 * - a ring or a cross-post: a second bracket token behind the ASK-USER one
 *   that is neither a question id nor a `[PART n/N]` marker
 *   (`[ASK-USER][DEGRADED-ESCALATION]`), and an entry tagged `ask-user` that
 *   opens on another header (`[REPLY]`, `[DONE]`…);
 * - an append that neither opens on ASK-USER nor carries the `ask-user` tag.
 *
 * An entry its author split (`[PART n/N]`) is checked and reported `split`:
 * a field may live in the other part.
 *
 * Corpus baseline (14/12, the 2 392 appends of the ASK-USER entries since
 * 14/11, split parts glued back, 1 empty body left out = 2 391 read through
 * this module): 2 236 declarations — 1 953 complete, 283 flagged (12.7 %) —
 * and 155 without verdict (125 entries the trigger does not claim plus 30
 * closures; a closure is not a declaration). The rate is the starting point
 * of the week of measure #5295 asks before any refusal.
 *
 * The regexes use explicit character classes only — no \b, \w, \d. Python's
 * regex engine is Unicode where Node's is ASCII: the fleet measured the two
 * disagreeing on `\b` next to an accented letter (see
 * user-question-death-probe.ts), and French labels are full of those.
 *
 * This module is pure: synchronous, no I/O.
 */

export type AskUserMandateField = 'contexte' | 'demande' | 'sans-reponse' | 'reco' | 'echeance';

/** The fields the mandate requires, in its order. The échéance is facultative and stays out. */
export const ASK_USER_REQUIRED_FIELDS: readonly AskUserMandateField[] = ['contexte', 'demande', 'sans-reponse', 'reco'];

/** The field as the mandate words it — what the author is asked to write. */
export const ASK_USER_FIELD_LABELS: Readonly<Record<AskUserMandateField, string>> = {
  contexte: 'ce qui se passe',
  demande: 'ce qui est demandé (oui/non, ou a/b/c)',
  'sans-reponse': 'ce qui arrive sans réponse',
  reco: 'ce que la lane recommande',
  echeance: 'l\'échéance',
};

export interface AskUserMandateCheck {
  /** Required fields the entry does not carry, in mandate order. Empty: the entry is complete. */
  missing: AskUserMandateField[];
  /** The facultative échéance is not written. Never counted in `missing`. */
  deadlineAbsent: boolean;
  /** The author split the entry (`[PART n/N]`): a field may live in the other part. */
  split: boolean;
}

// ─── Classes ────────────────────────────────────────────────────────────────

// A Latin letter, ASCII and accented. With digits and underscore, the explicit
// form of the word side of Python's Unicode `\b`.
const LETTER = 'A-Za-zÀ-ÖØ-öø-ÿ';
const WORD = `${LETTER}0-9_`;
const NOT_WORD_BEFORE = `(?<![${WORD}])`;
const NOT_WORD_AFTER = `(?![${WORD}])`;

// ─── The five fields ────────────────────────────────────────────────────────

// Collector MANDATE_FAMILIES (`demande`, `sans-reponse`, `reco`, `echeance`) and
// FIELD_LABEL_RE (`ce qui se passe`, `sans action`, `recommandé`, `ce que …
// recommande`, `ce qui est attendu`), plus the words the fleet writes for the
// same fields, measured on the 2 392 appends (2 908 entries, 14/12):
// `Attendu :`, `Attendu de toi :`, `Choix :` for the demand, and the closed
// form of a demand
// (`oui/non`, `(a) ou (b)` — the collector's CLOSED_FORM_ASK_RE).
// Two phrases are deliberately NOT a field:
// - « sans réponse depuis N j » tells how long a question has been open
//   (the collector's AGE_APPROX_RE), not what happens if it stays so;
// - « demande » / « recommande » as a bare verb in prose is not a label, but
//   the collector's `demande` family reads it, and the fleet writes « Je
//   recommande … », « Recommande : (a) », « je recommande ce dépôt » — the verb
//   forms of `recommand…` are read, as reading generously is the chosen
//   direction.
const RECOMMAND = 'recommand(?:ations?|é(?:e)?s?|e|es|ez|ent|ons|er|ait|ais|aient)';
const FIELD_PATTERNS: readonly (readonly [AskUserMandateField, RegExp])[] = [
  ['demande', new RegExp(
    `${NOT_WORD_BEFORE}(?:demand(?:é|e)s?|attendu(?:e|s|es)?|choix)${NOT_WORD_AFTER}`
    + `|oui\\s*\\/\\s*non|oui\\s+ou\\s+non|\\([a-c]\\)\\s+ou\\s+\\([a-c]\\)`, 'i')],
  ['sans-reponse', new RegExp(
    `${NOT_WORD_BEFORE}(?:sans\\s+r[ée]ponse(?!\\s+depuis${NOT_WORD_AFTER})|sans\\s+action)${NOT_WORD_AFTER}`, 'i')],
  ['reco', new RegExp(
    `${NOT_WORD_BEFORE}(?:${RECOMMAND}|reco)${NOT_WORD_AFTER}`
    + `|ce que\\s+(?:(?:je|la lane|tu|vous)\\s+)?(?:te\\s+|vous\\s+)?recommande${NOT_WORD_AFTER}`, 'i')],
  ['echeance', /[ée]ch[ée]ance/i],
];

// Field (1) is read last and generously. The fleet states the situation in
// four measured forms: under the label « ce qui se passe », as the title of
// the question (a bold item, a « Q18 — … » line, a numbered item), in a table,
// or in a prose sentence that carries everything (`Q18 — po-2025:vllm.
// L'image SenseNova AWQ est prête pour un premier essai, mais la mémoire libre
// ne suffit pas…`). A sentence counts as such when it is long enough to say
// something (60 characters), names no registry pointer (« source de vérité :
// registre local »), and is not a field line (label + colon, see below).
// What is left flagged are entries
// whose body is only a registry pointer — « 5 questions personnelles
// ouvertes, traitées en session directe ; détail dans le registre local ».
const CONTEXT_LABEL = /(?:ce qui|il) se passe/i;
const QUESTION_TITLE_SIGNALS: readonly RegExp[] = [
  /(?:^|\n)[ \t]*(?:\\?#){1,6}[ \t]+/, // a heading line
  /(?:^|\n)[ \t]*(?:[-*+][ \t]+|[0-9]{1,3}[.)][ \t]+)/, // a list item
  /(?:^|\n)[ \t]*\*{1,2}[^*\s]/, // a line opening on bold
  /(?:^|\n)[ \t]*\|/, // a table row
  /\?/, // a question mark
  /(?:^|[^A-Za-zÀ-ÖØ-öø-ÿ0-9_])Q[0-9]{1,5}(?![A-Za-zÀ-ÖØ-öø-ÿ0-9_])/, // a question id
  /(?:^|[^A-Za-zÀ-ÖØ-öø-ÿ0-9_])#[0-9]{2,}(?![0-9])/, // an issue reference
];
const REGISTRY_POINTER = /registre|source de v[ée]rit[ée]|vue du registre/i;
const CONTEXT_SENTENCE_MIN = 60;
// A line that opens on a field label followed by its colon (`Ce qui se passe :`,
// `**Demandé** :`, `1. Ce qui arrive sans réponse :`) is one of the OTHER
// fields' lines, not a question title. In the numbered-fields and title+fields
// forms of #5104 every line is such a line: without this exclusion, any list
// or bold mark would read field 1 present even when it is not written. The
// colon is required so that prose opening on « Demande de synchronisation
// restée sans suite … » stays part of the situation.
const FIELD_OPENING = /^(?:ce qui|ce que|il se passe|sans\s+(?:r[ée]ponse|action)|recommand|reco|[ée]ch[ée]ance|attendu|demand|choix)/i;

function bareLine(line: string): string {
  return line
    .replace(/^[\s>*#\-+]+/, '')
    .replace(/^[0-9]{1,3}[.)][\s*]*/, '')
    .replace(/^\*+/, '')
    .trimStart();
}

function isFieldLine(line: string): boolean {
  const bare = bareLine(line);
  return FIELD_OPENING.test(bare) && /[:：]/.test(bare.slice(0, 60));
}

function titleLines(rest: string): string {
  return rest.split(/\r?\n/).filter((line) => !isFieldLine(line)).join('\n');
}

function statesSituation(rest: string): boolean {
  return titleLines(rest)
    .split(/(?<=[.!?])\s+|\n+/)
    .map((sentence) => bareLine(sentence))
    .some((sentence) => sentence.length >= CONTEXT_SENTENCE_MIN
      && !REGISTRY_POINTER.test(sentence));
}

// ─── What counts as an ASK-USER declaration ─────────────────────────────────

const ASK_USER_TAG = 'ask-user';
// The tag of the escalation ring itself (`check-degraded-escalations.py --ring`
// posts `ASK-USER` + `DEGRADED-ESCALATION`): a ring is never a lane's
// declaration, whatever part of it is being read.
const RING_TAG = 'degraded-escalation';

// The meta lines the RSM writes in front of a persisted entry (`[msg: …]`,
// `[tags: …]`): not part of what the author wrote.
const META_LINE = /^\[(?:msg|reply-to|ack|tags):[^\]]*\]$/;
// A fragmentation marker of the collector (PART_MARKER_RE), on a line of its own…
const PART_MARKER_LINE = /^\s*\*\*\[PART\s+[0-9]+\s*\/\s*[0-9]+\]\*\*\s*$/;
// … or opening the declaration line itself (`**[PART 1/2]** [ASK-USER]…`): the
// marker is stripped, what follows on the line is the head.
const PART_MARKER_PREFIX = /^\[PART\s+[0-9]+\s*\/\s*[0-9]+\]\*{0,2}\s*/i;
// Collector ASK_USER_HEADER_RE / CLOS_HEADER_RE, on a head stripped of its
// markdown (heading marks, list bullet, bold marks). A persisted body keeps the
// heading marks escaped (`\#\#\#`), the appended content does not: both read.
const HEAD_MARKS = /^(?:>+\s*)?(?:\\?#){1,6}[ \t]+|(?:[-*+][ \t]+)|(?:\*+)/g;
const ASK_USER_HEAD = /^\[?\s*ASK[- ]USER\s*\]?(?![A-Za-zÀ-ÖØ-öø-ÿ0-9_-])/i;
const CLOS_HEAD = /^\[\s*ASK[- ]USER\s*\]\s*\[\s*CLOS(?:E|ED|ES|URES?)?\s*\]/i;
const BRACKET_TOKEN = /^\[\s*([^\]\n]{1,40})\s*\]/;
// Collector QID_PAT: `[Q18]`, `[Q-GOOGLE]`, `[C-30393]` name a question — they
// do not turn a declaration into a ring.
const QID_TOKEN = /Q[A-Za-z0-9_-]*[0-9][A-Za-z0-9_-]*|Q(?:-[A-Za-z][A-Za-z0-9_-]*)+|C-[0-9]+/;
const PART_TOKEN = /^PART(?![A-Za-z0-9_])/i;
// Collector PROSE_CLOSURE_RE: the declaration line itself says that nothing
// remains open. « aucune question d'infra ouverte » names a subset and closes
// nothing — the form is global on purpose.
const PROSE_CLOSURE = new RegExp(
  `${NOT_WORD_BEFORE}(?:plus\\s+aucune|aucune|z[ée]ro|0)\\s+(?:autres?\\s+|de\\s+plus\\s+)?questions?\\s+ouvert(?:e|es)${NOT_WORD_AFTER}`, 'i');
// … unless the same line announces something that IS asked of the user: a
// positive count — never a lone 0 — shortly followed by the noun. Measured
// (2 908 entries, 14/12): « 1 question ouverte (… ; aucune autre question
// ouverte) », « 1 question ouverte (Q90), 0 autre. … son résumé dit “0 question
// ouverte”, ce qui est faux », and 26 entries « 0 question ouverte, 1 geste
// attendu de toi » — a gesture asked of the user, the question in another
// word. A count followed by a closed qualifier (« une question close », « 3
// questions répondues ») or by a negation (« leurs cinq questions ne sont plus
// à lire comme ouvertes ») announces nothing.
const POSITIVE_COUNT = '(?:[1-9][0-9]*|un|une|deux|trois|quatre|cinq|six|sept|huit|neuf|dix|onze|douze)';
const ANY_WORD = '[^\\s,;.:()\\[\\]«»“”|]{1,40}';
const ANNOUNCED_ASK = new RegExp(
  `${NOT_WORD_BEFORE}${POSITIVE_COUNT}\\s+(?:${ANY_WORD}\\s+){0,4}?(?:questions?|actions?|gestes?)`
  + `(?!(?:\\s+(?:clos|r[ée]pond|ferm|trait)[a-zà-ÿ]*|\\s+n(?:e|[’']))${NOT_WORD_AFTER})${NOT_WORD_AFTER}`
  + `|${NOT_WORD_BEFORE}${POSITIVE_COUNT}\\s+${ANY_WORD}\\s+attend`, 'i');
// Collector OTHER_HEADER_RE (a header in capitals: `[URGENT][DISK]`) and
// LEGACY_HEADER_RE (`[done]`, `[Reply]`): behind the `ask-user` tag, a first
// token that is another header makes the entry a cross-post, not the
// declaration of its lane (#5104).
const OTHER_HEADER = /^\s*\[\s*(?!PART(?![A-Za-z0-9_]))(?!Q[A-Za-z0-9_-]*[0-9]|Q-[A-Za-z]|C-[0-9]+)[A-Z][A-Z0-9 _/-]{1,28}\s*\]/;
const LEGACY_HEADER = /^\s*\[\s*(?:REPLY|DONE|INFO|ACK|TASK|WARN|ERROR|ASK|META|PROPOSAL|BLOCKED|CLAIMED|FRICTION|MANDATE|DEGRADED)\s*\]/i;

function carriesTag(tags: readonly string[] | undefined, expected: string): boolean {
  return !!tags?.some((tag) => tag.trim().replace(/^\[+|\]+$/g, '').trim().toLowerCase() === expected);
}

export function carriesAskUserTag(tags: readonly string[] | undefined): boolean {
  return carriesTag(tags, ASK_USER_TAG);
}

function stripHeadMarks(line: string): string {
  // A quote marker (`> [ASK-USER] …`) or task bullet prefixes the whole token,
  // heading or bracket alike.
  return line.replace(/^(?:>\s*)+/, '').replace(HEAD_MARKS, '').trimStart();
}

/**
 * The declaration head of an entry: its first useful line, stripped of the
 * meta lines, of the blank lines and of the `[PART n/N]` markers that open a
 * fragmented entry (a marker belongs to the declaration — but the ring uses
 * it too, and the head behind it decides).
 */
/** Index of the declaration line: the first that is not blank, meta or a lone `[PART n/N]` marker. */
function declarationLineIndex(lines: readonly string[]): number {
  return lines.findIndex((raw) => {
    const line = raw.trim();
    return line !== '' && !META_LINE.test(line) && !PART_MARKER_LINE.test(line);
  });
}

function declarationHead(content: string): string {
  const lines = content.split(/\r?\n/);
  const index = declarationLineIndex(lines);
  return index < 0 ? '' : stripHeadMarks(lines[index]).replace(PART_MARKER_PREFIX, '');
}

/**
 * Does this append pose a question to the user — an ASK-USER declaration?
 *
 * Three paths, as the collector's `question_kind` reads a journal entry:
 * the ASK-USER token at the head, or the `ask-user` tag behind a head that is
 * not another header. Closures and rings are told apart here, so that the
 * fields are never asked of an entry that poses nothing.
 */
export function isAskUserDeclaration(tags: readonly string[] | undefined, content: string): boolean {
  const head = declarationHead(content);
  if (head === '') return false;
  // The declaration line states that nothing remains open — and announces
  // nothing that is asked: a closure.
  if (PROSE_CLOSURE.test(head) && !ANNOUNCED_ASK.test(head)) return false;
  const token = ASK_USER_HEAD.exec(head);
  if (token) {
    if (CLOS_HEAD.test(head)) return false;
    // A second bracket token behind ASK-USER makes the entry a ring or a
    // cross-post (`[ASK-USER][DEGRADED-ESCALATION]`) — unless it names a
    // question or a fragmentation.
    const second = BRACKET_TOKEN.exec(head.slice(token[0].length).trimStart());
    if (second && !QID_TOKEN.test(second[1]) && !PART_TOKEN.test(second[1])) return false;
    return true;
  }
  if (carriesTag(tags, RING_TAG)) return false;
  return carriesAskUserTag(tags) && !OTHER_HEADER.test(head) && !LEGACY_HEADER.test(head);
}

// A separator rule (`---`) is layout, not a line the lane wrote.
const SEPARATOR_LINE = /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/;

/**
 * What the lane wrote around its declaration line. An entry with no body line
 * of its own — everything on the declaration line, followed by blank lines and
 * a separator rule — is read whole: the declaration line IS the entry.
 */
function contextRest(content: string): string {
  const lines = content.split(/\r?\n/);
  const index = declarationLineIndex(lines);
  const hasBody = lines.slice(index + 1).some((raw) => {
    const line = raw.trim();
    return line !== '' && !META_LINE.test(line) && !SEPARATOR_LINE.test(line) && !PART_MARKER_LINE.test(line);
  });
  if (index < 0 || !hasBody) return content;
  return [...lines.slice(0, index), ...lines.slice(index + 1)].join('\n');
}

/**
 * The mandate fields an entry does not carry.
 *
 * Reads the entry as a whole. A consolidated entry is complete when each
 * field is written at least once: whether every question it lists has its own
 * is the collector's read, not this one.
 */
export function missingAskUserMandateFields(content: string): AskUserMandateCheck {
  const absent = new Set<AskUserMandateField>();
  // A one-line entry carries its head and its body on the same line: there is
  // no declaration line to set apart, the line itself is what the lane wrote.
  const rest = contextRest(content);
  if (!CONTEXT_LABEL.test(content)
    && !QUESTION_TITLE_SIGNALS.some((signal) => signal.test(titleLines(rest)))
    && !statesSituation(rest)) {
    absent.add('contexte');
  }
  for (const [field, pattern] of FIELD_PATTERNS) {
    if (!pattern.test(content)) absent.add(field);
  }
  return {
    missing: ASK_USER_REQUIRED_FIELDS.filter((field) => absent.has(field)),
    deadlineAbsent: absent.has('echeance'),
    // A marker on a line of its own, or opening the declaration line
    // (`**[PART 1/2]** [ASK-USER] …`).
    split: content.split(/\r?\n/).some(
      (line) => PART_MARKER_LINE.test(line) || PART_MARKER_PREFIX.test(stripHeadMarks(line))),
  };
}

/**
 * The fields check of an append: `null` when the append is not an ASK-USER
 * declaration (nothing is posed, nothing is asked of it).
 */
export function checkAskUserMandate(tags: readonly string[] | undefined, content: string): AskUserMandateCheck | null {
  if (!isAskUserDeclaration(tags, content)) return null;
  return missingAskUserMandateFields(content);
}

/**
 * The advisory the append answers with — `undefined` when the entry is
 * complete. An entry without an échéance is complete: the field is facultative.
 */
export function formatAskUserMandateAdvisory(check: AskUserMandateCheck): string | undefined {
  if (check.missing.length === 0) return undefined;
  const labels = check.missing.map((field) => `« ${ASK_USER_FIELD_LABELS[field]} »`).join(', ');
  const split = check.split
    ? ' — entrée fractionnée ([PART n/N]) : un champ peut être dans l\'autre partie.'
    : '';
  return `[ASK-USER #5295] l'append est passé, sans blocage. Champs du mandat non détectés dans l'entrée : ${labels}.${split}`;
}
