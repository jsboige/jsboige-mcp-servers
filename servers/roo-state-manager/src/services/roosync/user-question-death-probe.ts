/**
 * Typed death probes for ASK-USER questions (#5295, tranche 1).
 *
 * A question inside an ASK-USER entry may carry an optional probe line: one
 * line of the question that RSM evaluates without an agent. When the death
 * condition of the probe is TRUE the question is CADUQUE (dead); when it is
 * FALSE the question is VIVANTE (alive); when the probe is absent,
 * unreadable, or its source cannot be read, the question is INDÉTERMINÉE —
 * never presented as alive.
 *
 * Grammar (one probe line per question; the probe opens the line, behind no
 * or several markdown bullet "- "/"* " or quote "> " markers — a probe nested
 * under its question reads the same):
 *
 *   pr:<owner>/<name>#<number> merged|closed
 *   issue:<owner>/<name>#<number> closed
 *   file:<owner>/<name>:<path> exists|absent
 *   msg:<id> replied
 *   label:<owner>/<name>#<number> <label>
 *
 * - <owner> and <name> use [A-Za-z0-9_.-] (explicit class, no \w).
 * - <path> may contain spaces and colons: the repository is everything before
 *   the FIRST colon, the path is everything after it, and the condition
 *   (exists|absent) is the LAST space-separated token of the line.
 * - <label> is free text up to the end of the line (GitHub labels may contain
 *   spaces); the comparison with the issue's actual labels is
 *   case-insensitive.
 * - "closed" on a pull request is satisfied by a closed OR merged PR (GitHub
 *   reports a merged PR as closed).
 * - The first line of the question that opens with a probe prefix decides:
 *   parsable → parsed, unparsable → malformed. A prefix in the middle of a
 *   line ("regarde pr:foo#1 merged") is not a probe.
 *
 * The regexes use explicit character classes only — no \b, \w, \d: Python's
 * regex engine is Unicode while Node's is ASCII, and the fleet already
 * measured that divergence on a closure-label regex. A grammar that avoids
 * the shorthand classes is portable by construction.
 *
 * This module is pure: parse is synchronous, evaluation only talks to an
 * injected ProbeSource. The RSM has no internal GitHub access (measured
 * 2026-12-12: no api.github.com call, no token in src/), so a source without
 * the matching reader yields INDÉTERMINÉE — exactly what the issue
 * prescribes for an unreadable source.
 */

export type ProbeVerdict = 'VIVANTE' | 'CADUQUE' | 'INDÉTERMINÉE';

export type DeathProbe =
  | { kind: 'pr'; repo: string; number: number; death: 'merged' | 'closed'; raw: string }
  | { kind: 'issue'; repo: string; number: number; raw: string }
  | { kind: 'file'; repo: string; path: string; death: 'exists' | 'absent'; raw: string }
  | { kind: 'msg'; messageId: string; raw: string }
  | { kind: 'label'; repo: string; number: number; label: string; raw: string };

export type ProbeParseResult =
  | { status: 'absent' }
  | { status: 'parsed'; probe: DeathProbe }
  | { status: 'malformed'; fragment: string; reason: string };

/** What a source can report about a pull request. */
export interface PullRequestRead {
  state: 'open' | 'closed' | 'merged';
  /**
   * Optional. A native GitHub read reports a merged PR as `state: 'closed'`;
   * `merged` then says whether it was merged. Without it a `'closed'` read
   * cannot decide a `merged` probe — and yields INDÉTERMINÉE, never VIVANTE.
   */
  merged?: boolean;
}

/** What a source can report about an issue (label probes read it too). */
export interface IssueRead {
  closed: boolean;
  labels: string[];
}

/** What a source can report about a file. */
export interface FileRead {
  exists: boolean;
}

/**
 * What a source can report about an intercom entry.
 *
 * `replied` is true when a reply to that entry exists — for a dashboard
 * entry, a reply is a later intercom message of the same lane whose
 * `reply_to` names the entry (the dashboard `append` sets it when its
 * `mentions` carry that `messageId`; a message that only cites the id in its
 * body is not a reply — tightened in roo-extensions #5509 volet 2). The RSM's `msg:`
 * probe therefore reads the DASHBOARD JOURNAL, not the RooSync message
 * store: the ids the question corpus cites (`ask-user-<lane>-<stamp>`) are
 * dashboard entry ids, not RooSync message ids — measured on 12/12, both
 * corpus ids return "message introuvable" in the RooSync store.
 */
export interface MessageRead {
  replied: boolean;
}

/**
 * Injected read side of the probes. Every reader is optional: an absent
 * reader (the GitHub case today) or an `undefined` return (unreadable
 * object) yields INDÉTERMINÉE, never VIVANTE. A reader that throws also
 * yields INDÉTERMINÉE. So does a return of the wrong shape: every read is
 * validated before any verdict rests on it — a missing or unknown field is
 * never read as "the condition is not met".
 */
export interface ProbeSource {
  pullRequest?(repo: string, number: number): Promise<PullRequestRead | undefined>;
  issue?(repo: string, number: number): Promise<IssueRead | undefined>;
  file?(repo: string, path: string): Promise<FileRead | undefined>;
  /** Reads the dashboard journal, not the RooSync message store (see MessageRead). */
  entry?(entryId: string): Promise<MessageRead | undefined>;
}

/**
 * Why an evaluation holds its state — a discriminator a caller branches on.
 * `reason` is a sentence for humans; nobody parses it.
 *
 * | state        | cause                                                       |
 * |--------------|-------------------------------------------------------------|
 * | CADUQUE      | condition-met                                               |
 * | VIVANTE      | condition-not-met                                           |
 * | INDÉTERMINÉE | probe-absent · probe-malformed · reader-absent ·          |
 * |              | source-unreadable · read-malformed · read-ambiguous ·      |
 * |              | source-error · probe-not-exposed                            |
 */
export type ProbeCause =
  /** The question carries no probe line. */
  | 'probe-absent'
  /** The probe line does not fit the grammar. */
  | 'probe-malformed'
  /** The source has no reader for this probe kind. */
  | 'reader-absent'
  /** The reader returned nothing for the object. */
  | 'source-unreadable'
  /** The reader returned something whose shape does not hold. */
  | 'read-malformed'
  /** The read is well-formed but cannot decide this probe. */
  | 'read-ambiguous'
  /** The reader threw. */
  | 'source-error'
  /** The view the caller holds does not carry the probe line. */
  | 'probe-not-exposed'
  /** The death condition is TRUE. */
  | 'condition-met'
  /** The death condition is FALSE. */
  | 'condition-not-met';

export interface ProbeEvaluation {
  state: ProbeVerdict;
  cause: ProbeCause;
  reason: string;
}

const OWNER_OR_NAME = '[A-Za-z0-9_.-]+';
const REPO = OWNER_OR_NAME + '/' + OWNER_OR_NAME;
const NUMBER = '[0-9]+';
const WS = '[ \\t]+';

const PR_TAIL_RE = new RegExp('^(' + REPO + ')#(' + NUMBER + ')' + WS + '(merged|closed)$');
const ISSUE_TAIL_RE = new RegExp('^(' + REPO + ')#(' + NUMBER + ')' + WS + 'closed$');
const FILE_TAIL_RE = new RegExp('^([^: \\t]+):(.+)' + WS + '(exists|absent)$');
const MSG_TAIL_RE = new RegExp('^([A-Za-z0-9._:-]+)' + WS + 'replied$');
const LABEL_TAIL_RE = new RegExp('^(' + REPO + ')#(' + NUMBER + ')' + WS + '(.+)$');

const PROBE_PREFIXES: ReadonlyArray<readonly [string, DeathProbe['kind']]> = [
  ['pr:', 'pr'],
  ['issue:', 'issue'],
  ['file:', 'file'],
  ['msg:', 'msg'],
  ['label:', 'label'],
];

function malformed(fragment: string, reason: string): ProbeParseResult {
  return { status: 'malformed', fragment, reason };
}

function parseProbeLine(kind: DeathProbe['kind'], tail: string, raw: string): ProbeParseResult {
  switch (kind) {
    case 'pr': {
      const match = PR_TAIL_RE.exec(tail);
      if (!match) return malformed(tail, 'attendu : pr:<owner>/<name>#<num> merged|closed');
      const death = match[3] as 'merged' | 'closed';
      return { status: 'parsed', probe: { kind: 'pr', repo: match[1], number: Number(match[2]), death, raw } };
    }
    case 'issue': {
      const match = ISSUE_TAIL_RE.exec(tail);
      if (!match) return malformed(tail, 'attendu : issue:<owner>/<name>#<num> closed');
      return { status: 'parsed', probe: { kind: 'issue', repo: match[1], number: Number(match[2]), raw } };
    }
    case 'file': {
      const match = FILE_TAIL_RE.exec(tail);
      if (!match) return malformed(tail, 'attendu : file:<owner>/<name>:<chemin> exists|absent');
      const death = match[3] as 'exists' | 'absent';
      return { status: 'parsed', probe: { kind: 'file', repo: match[1], path: match[2], death, raw } };
    }
    case 'msg': {
      const match = MSG_TAIL_RE.exec(tail);
      if (!match) return malformed(tail, 'attendu : msg:<id> replied');
      return { status: 'parsed', probe: { kind: 'msg', messageId: match[1], raw } };
    }
    case 'label': {
      const match = LABEL_TAIL_RE.exec(tail);
      if (!match) return malformed(tail, 'attendu : label:<owner>/<name>#<num> <label>');
      return { status: 'parsed', probe: { kind: 'label', repo: match[1], number: Number(match[2]), label: match[3].trim(), raw } };
    }
  }
}

/**
 * Extract the probe line of a question and parse it.
 *
 * @param questionText full text of one question (may span several lines)
 * @returns absent | parsed | malformed — never throws
 */
export function parseDeathProbe(questionText: string): ProbeParseResult {
  for (const rawLine of questionText.split('\n')) {
    let line = rawLine.trim();
    if (line === '') continue;
    // Tolerate the markdown quote or bullet markers in front of the probe —
    // as many as written: a probe nested under its question was measured
    // (13/12, seam with the collector) to come back `- - pr:…`, and a probe
    // read as absent is a silent miss.
    while (line.startsWith('> ') || line.startsWith('- ') || line.startsWith('* ')) {
      line = line.slice(2).trim();
    }
    for (const [prefix, kind] of PROBE_PREFIXES) {
      if (line.startsWith(prefix)) {
        return parseProbeLine(kind, line.slice(prefix.length), line);
      }
    }
  }
  return { status: 'absent' };
}

function indeterminate(reason: string, cause: ProbeCause): ProbeEvaluation {
  return { state: 'INDÉTERMINÉE', cause, reason };
}

function alive(reason: string): ProbeEvaluation {
  return { state: 'VIVANTE', cause: 'condition-not-met', reason };
}

function dead(reason: string): ProbeEvaluation {
  return { state: 'CADUQUE', cause: 'condition-met', reason };
}

/**
 * INDÉTERMINÉE for a question whose probe line the caller could not read:
 * the view it holds does not carry the probe line.
 */
export function probeNotExposed(reason: string): ProbeEvaluation {
  return indeterminate(reason, 'probe-not-exposed');
}

/** Which reader of a ProbeSource decides each probe kind. */
const READER_OF: Readonly<Record<DeathProbe['kind'], 'pullRequest' | 'issue' | 'file' | 'entry'>> = {
  pr: 'pullRequest',
  issue: 'issue',
  file: 'file',
  msg: 'entry',
  label: 'issue',
};

/**
 * `probe-absent` or `probe-malformed`: the probe line decides alone, no
 * reader is consulted.
 */
function unreadableProbe(
  parsed: ProbeParseResult & { status: 'absent' | 'malformed' },
): ProbeEvaluation {
  return parsed.status === 'absent'
    ? indeterminate('sonde absente : aucune ligne de sonde dans la question', 'probe-absent')
    : indeterminate(`sonde illisible : « ${parsed.fragment} » (${parsed.reason})`, 'probe-malformed');
}

function readerMissing(probe: DeathProbe): ProbeEvaluation {
  return indeterminate(`source absente : aucun lecteur ${probe.kind} (sonde ${probe.raw})`, 'reader-absent');
}

/**
 * What a probe says before any reader is consulted.
 *
 * Returns the definite evaluation of a probe that is absent, malformed, or
 * whose kind has no reader in `source`; returns `null` when a reader must be
 * read — `evaluateDeathProbe` then finishes the job. Synchronous and never
 * throws, so a synchronous view states the same INDÉTERMINÉE causes, with the
 * same sentences, as the asynchronous evaluation. Without a source no reader
 * exists: the result is then always definite.
 */
export function peekDeathProbe(parsed: ProbeParseResult): ProbeEvaluation;
export function peekDeathProbe(parsed: ProbeParseResult, source: ProbeSource | undefined): ProbeEvaluation | null;
export function peekDeathProbe(parsed: ProbeParseResult, source?: ProbeSource | undefined): ProbeEvaluation | null {
  if (parsed.status !== 'parsed') return unreadableProbe(parsed);
  return source?.[READER_OF[parsed.probe.kind]] ? null : readerMissing(parsed.probe);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function labelMatches(labels: string[], wanted: string): boolean {
  const needle = wanted.toLowerCase();
  return labels.some((label) => label.toLowerCase() === needle);
}

// --- Shape validation: no verdict rests on a field that is missing or unknown.

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isIssueRead(read: unknown): read is IssueRead {
  return isRecord(read)
    && typeof read.closed === 'boolean'
    && Array.isArray(read.labels)
    && read.labels.every((label) => typeof label === 'string');
}

function isFileRead(read: unknown): read is FileRead {
  return isRecord(read) && typeof read.exists === 'boolean';
}

function isMessageRead(read: unknown): read is MessageRead {
  return isRecord(read) && typeof read.replied === 'boolean';
}

/** What the read carried instead of the expected shape (for the reason). */
function carried(read: unknown): string {
  if (!isRecord(read)) return `type ${typeof read}`;
  const fields = Object.keys(read).sort();
  return fields.length === 0 ? 'objet vide' : `champs ${fields.join(', ')}`;
}

function malformedRead(what: string, read: unknown): ProbeEvaluation {
  return indeterminate(`lecture mal formée : ${what} (${carried(read)})`, 'read-malformed');
}

const PR_STATES: ReadonlyArray<string> = ['open', 'closed', 'merged'];

type PullRequestStatus = { state: 'open' | 'closed' | 'merged'; merged: boolean };

/**
 * Normalize a PR read. `'malformed'` when its shape does not hold;
 * `'ambiguous'` when a `'closed'` PR comes without `merged` — a native
 * GitHub read reports a merged PR as closed, so closed alone says nothing.
 */
function pullRequestStatus(read: unknown): PullRequestStatus | 'malformed' | 'ambiguous' {
  if (!isRecord(read) || typeof read.state !== 'string' || !PR_STATES.includes(read.state)) {
    return 'malformed';
  }
  if (read.merged !== undefined && typeof read.merged !== 'boolean') return 'malformed';
  if (read.state === 'merged') return { state: 'merged', merged: true };
  if (read.state === 'open') return { state: 'open', merged: false };
  if (typeof read.merged === 'boolean') {
    return read.merged ? { state: 'merged', merged: true } : { state: 'closed', merged: false };
  }
  return 'ambiguous';
}

/**
 * Evaluate a parsed probe against an injected source. Never throws: a
 * missing reader, an undefined read, a read of the wrong shape, or a
 * throwing reader all yield INDÉTERMINÉE.
 */
export async function evaluateDeathProbe(
  parsed: ProbeParseResult,
  source: ProbeSource | undefined,
): Promise<ProbeEvaluation> {
  if (parsed.status !== 'parsed') return unreadableProbe(parsed);
  const probe = parsed.probe;
  try {
    switch (probe.kind) {
      case 'pr': {
        const reader = source?.pullRequest;
        if (!reader) return readerMissing(probe);
        const read = await reader(probe.repo, probe.number);
        if (!read) return indeterminate(`source muette : PR ${probe.repo}#${probe.number} illisible`, 'source-unreadable');
        const status = pullRequestStatus(read);
        if (status === 'malformed') return malformedRead(`PR ${probe.repo}#${probe.number}`, read);
        if (probe.death === 'merged') {
          if (status === 'ambiguous') {
            return indeterminate(
              `lecture ambiguë : PR ${probe.repo}#${probe.number} closed, sans dire si elle est merged (sonde merged)`,
              'read-ambiguous',
            );
          }
          return status.merged
            ? dead(`PR ${probe.repo}#${probe.number} merged`)
            : alive(`PR ${probe.repo}#${probe.number} ${status.state}, sonde merged`);
        }
        // 'closed': a merged PR is also closed — an ambiguous read decides it too.
        if (status === 'ambiguous') return dead(`PR ${probe.repo}#${probe.number} closed`);
        if (status.state !== 'open') return dead(`PR ${probe.repo}#${probe.number} ${status.state}`);
        return alive(`PR ${probe.repo}#${probe.number} open`);
      }
      case 'issue': {
        const reader = source?.issue;
        if (!reader) return readerMissing(probe);
        const read = await reader(probe.repo, probe.number);
        if (!read) return indeterminate(`source muette : issue ${probe.repo}#${probe.number} illisible`, 'source-unreadable');
        if (!isIssueRead(read)) return malformedRead(`issue ${probe.repo}#${probe.number}`, read);
        return read.closed
          ? dead(`issue ${probe.repo}#${probe.number} closed`)
          : alive(`issue ${probe.repo}#${probe.number} open`);
      }
      case 'file': {
        const reader = source?.file;
        if (!reader) return readerMissing(probe);
        const read = await reader(probe.repo, probe.path);
        if (!read) return indeterminate(`source muette : fichier ${probe.repo}:${probe.path} illisible`, 'source-unreadable');
        if (!isFileRead(read)) return malformedRead(`fichier ${probe.repo}:${probe.path}`, read);
        const matches = read.exists === (probe.death === 'exists');
        return matches
          ? dead(`fichier ${probe.repo}:${probe.path} ${probe.death}`)
          : alive(`fichier ${probe.repo}:${probe.path} ${read.exists ? 'exists' : 'absent'}, sonde ${probe.death}`);
      }
      case 'msg': {
        const reader = source?.entry;
        if (!reader) return readerMissing(probe);
        const read = await reader(probe.messageId);
        if (!read) return indeterminate(`source muette : entrée ${probe.messageId} illisible`, 'source-unreadable');
        if (!isMessageRead(read)) return malformedRead(`entrée ${probe.messageId}`, read);
        return read.replied
          ? dead(`entrée ${probe.messageId} replied`)
          : alive(`entrée ${probe.messageId} sans réponse`);
      }
      case 'label': {
        const reader = source?.issue;
        if (!reader) return readerMissing(probe);
        const read = await reader(probe.repo, probe.number);
        if (!read) return indeterminate(`source muette : issue ${probe.repo}#${probe.number} illisible`, 'source-unreadable');
        if (!isIssueRead(read)) return malformedRead(`issue ${probe.repo}#${probe.number}`, read);
        return labelMatches(read.labels, probe.label)
          ? dead(`issue ${probe.repo}#${probe.number} porte le label « ${probe.label} »`)
          : alive(`issue ${probe.repo}#${probe.number} sans le label « ${probe.label} »`);
      }
    }
  } catch (error) {
    return indeterminate(`source en erreur : ${errorMessage(error)}`, 'source-error');
  }
}
