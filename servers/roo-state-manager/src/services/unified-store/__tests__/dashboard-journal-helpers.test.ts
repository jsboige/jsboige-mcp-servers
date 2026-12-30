/**
 * #4131 grain G-C — unit tests for the listener PG helpers' pure logic
 * (scripts/lib/dashboard-journal.mjs). The CLIs stay thin; everything
 * testable lives in the lib (G-R precedent: backfill-read-state.test.ts).
 *
 * The invariants that matter downstream:
 *  - row → listener-shape mapping keeps the exact field names
 *    `Invoke-ProcessWorkspace` and the WAKE routing consume;
 *  - the read surface refuses unknown flags — it carries no write path and
 *    no `--type`;
 *  - the escalation surface refuses [ERROR] content (no --type flag exists
 *    at all — asserted against the CLI source as a drift-guard);
 *  - SQL mirrors the reader's journal query (order + archived filter).
 */
import { describe, it, expect } from 'vitest';
import {
  SQL_INTERCOM_SINCE,
  SQL_DISCOVER_WORKSPACES,
  SQL_MAX_CREATED,
  SQL_RECENT_KEYS,
  rowToListenerMessage,
  validateEscalationContent,
  buildListenerEscalationMessage,
  nextDashboardState,
  parseIntercomArgs,
  validateTaggedContent,
  parseAppendArgs,
  buildAppendMessage,
  shouldDeduplicate,
  fileOnlyMessages,
  withFileOnlyMessages,
  withFileStatus,
} from '../../../../scripts/lib/dashboard-journal.mjs';
import { readFileSync } from 'fs';
import path from 'path';

describe('G-C row mapping (rowToListenerMessage)', () => {
  it('maps a full journal row to the listener shape', () => {
    const msg = rowToListenerMessage({
      message_id: 'x',
      author_machine: 'myia-ai-01',
      author_workspace: 'roo-extensions',
      content: '[WAKE-CLAUDE] myia-po-2023:roo-extensions',
      created_at: new Date('2026-10-13T19:46:32.123Z'),
    });
    expect(msg).toEqual({
      timestamp: '2026-10-13T19:46:32.123Z',
      content: '[WAKE-CLAUDE] myia-po-2023:roo-extensions',
      author: { machineId: 'myia-ai-01', workspace: 'roo-extensions' },
    });
  });

  it('passes a string created_at through and survives null author fields (legacy rows)', () => {
    const msg = rowToListenerMessage({ author_machine: null, author_workspace: undefined, content: null, created_at: '2026-10-13T00:00:00Z' });
    expect(msg.timestamp).toBe('2026-10-13T00:00:00Z');
    expect(msg.content).toBe('');
    expect(msg.author).toEqual({ machineId: '', workspace: '' });
  });

  it('refuses a non-object row', () => {
    expect(() => rowToListenerMessage(null)).toThrow();
    expect(() => rowToListenerMessage('row')).toThrow();
  });
});

describe('G-C escalation content guard (validateEscalationContent)', () => {
  it('accepts a [WARN]-prefixed escalation and reports the tag', () => {
    expect(validateEscalationContent('[WARN][LISTENER][#3761] Réveil non délivrable.')).toEqual({ ok: true, tag: 'WARN' });
  });

  it('accepts other non-ERROR tags (ASK, INFO…)', () => {
    expect(validateEscalationContent('[ASK] question').ok).toBe(true);
    expect(validateEscalationContent('[INFO][LISTENER] note').ok).toBe(true);
  });

  it('refuses [ERROR] whatever the case (case-insensitive tag classification)', () => {
    const v = validateEscalationContent('[error] boom');
    expect(v.ok).toBe(false);
    if (!v.ok) expect(v.error).toContain('#3761');
  });

  it('refuses empty content and untagged prose', () => {
    expect(validateEscalationContent('   ').ok).toBe(false);
    expect(validateEscalationContent('pas de tag ici').ok).toBe(false);
  });
});

describe('G-C escalation message builder (buildListenerEscalationMessage)', () => {
  it('builds the id/author/timestamp at parity with the PS conventions', () => {
    const m = buildListenerEscalationMessage({
      machineId: 'myia-po-2023',
      content: '[WARN] x',
      nowIso: '2026-10-14T01:23:45.678Z',
      rand: 'ab12',
    });
    expect(m.id).toBe('myia-po-2023:listener:ic-20261014T012345-ab12');
    expect(m.timestamp).toBe('2026-10-14T01:23:45.678Z');
    expect(m.author).toEqual({ machineId: 'myia-po-2023', workspace: 'listener' });
    expect(m.content).toBe('[WARN] x');
  });

  it('refuses a bad machineId or a bad nowIso', () => {
    expect(() => buildListenerEscalationMessage({ machineId: '', content: 'x', nowIso: '2026-10-14T00:00:00Z', rand: 'r' })).toThrow();
    expect(() => buildListenerEscalationMessage({ machineId: 'm', content: 'x', nowIso: 'not-a-date', rand: 'r' })).toThrow();
  });

  // #5713 — the leading [TAG] was kept in the text only: no tag on the message.
  it('#5713 — tags handed to the builder are persisted normalized; omitted when none is handed', () => {
    const tagged = buildListenerEscalationMessage({
      machineId: 'myia-po-2023',
      content: '[WARN][LISTENER] x',
      nowIso: '2026-10-14T01:23:45.678Z',
      rand: 'ab12',
      tags: ['warn'],
    });
    expect(tagged.tags).toEqual(['WARN']);
    expect(tagged.content).toBe('[WARN][LISTENER] x');
    const untagged = buildListenerEscalationMessage({
      machineId: 'myia-po-2023',
      content: '[WARN] x',
      nowIso: '2026-10-14T01:23:45.678Z',
      rand: 'ab12',
    });
    expect('tags' in untagged).toBe(false);
    const empty = buildListenerEscalationMessage({
      machineId: 'myia-po-2023',
      content: '[WARN] x',
      nowIso: '2026-10-14T01:23:45.678Z',
      rand: 'ab12',
      tags: ['  '],
    });
    expect('tags' in empty).toBe(false);
  });
});

describe('G-C dashboard state fold (nextDashboardState)', () => {
  const base = {
    key: 'machine-m',
    lastModified: '2026-10-01T00:00:00Z',
    lastModifiedBy: { machineId: 'old', workspace: 'w' },
    intercom: { messages: [{ id: 'a' }], totalMessages: 1 },
  };
  const msg = buildListenerEscalationMessage({ machineId: 'm', content: '[WARN] y', nowIso: '2026-10-14T02:00:00Z', rand: 'zz9' });

  it('appends, bumps counters, stamps lastModified/By — without mutating the input', () => {
    const next = nextDashboardState(base, msg);
    expect(next.intercom.messages).toHaveLength(2);
    expect(next.intercom.messages[1]).toBe(msg);
    expect(next.intercom.totalMessages).toBe(2);
    expect(next.lastModified).toBe('2026-10-14T02:00:00.000Z'); // normalized ISO (ms added)
    expect(next.lastModifiedBy).toEqual({ machineId: 'm', workspace: 'listener' });
    expect(base.intercom.messages).toHaveLength(1);
    expect(base.lastModified).toBe('2026-10-01T00:00:00Z');
  });

  it('derives the counter from the message list when totalMessages is absent', () => {
    const noCounter = { ...base, intercom: { messages: [{ id: 'a' }, { id: 'b' }] } };
    expect(nextDashboardState(noCounter, msg).intercom.totalMessages).toBe(3);
  });

  it('refuses malformed inputs', () => {
    expect(() => nextDashboardState({}, msg)).toThrow();
    expect(() => nextDashboardState(base, null)).toThrow();
  });
});

describe('G-C read-surface grammar (parseIntercomArgs)', () => {
  it('parses the three modes', () => {
    expect(parseIntercomArgs(['--workspace', 'roo-extensions', '--since', '2026-10-13T00:00:00.000Z']))
      .toEqual({ mode: 'messages', workspace: 'roo-extensions', since: '2026-10-13T00:00:00.000Z' });
    expect(parseIntercomArgs(['--workspace', 'roo-extensions'])).toEqual({ mode: 'messages', workspace: 'roo-extensions', since: null });
    expect(parseIntercomArgs(['--discover'])).toEqual({ mode: 'discover' });
    expect(parseIntercomArgs(['--max-created', 'a, b ,c'])).toEqual({ mode: 'max-created', keys: ['a', 'b', 'c'] });
  });

  it('refuses unknown flags — the surface has no --type and no write path', () => {
    expect(parseIntercomArgs(['--type', 'global']).error).toContain('option inconnue');
    expect(parseIntercomArgs(['--write', 'x']).error).toContain('option inconnue');
  });

  it('refuses zero or multiple modes, bad cursors, empty workspaces', () => {
    expect(parseIntercomArgs([]).error).toContain('un mode');
    expect(parseIntercomArgs(['--workspace', 'a', '--discover']).error).toContain('un mode');
    expect(parseIntercomArgs(['--workspace', 'a', '--since', '13/10/2026']).error).toContain('ISO-8601');
    expect(parseIntercomArgs(['--workspace', '  ']).error).toContain('non vide');
    expect(parseIntercomArgs(['--max-created', ', ,']).error).toContain('≥1 workspace');
  });
});

describe('#4131 G-DASH activity modifier (--recent-keys)', () => {
  it('rides on --workspace and is absent by default (callers keep their exact shape)', () => {
    // Absent by default: the pre-existing equality assertions above stay true.
    expect(parseIntercomArgs(['--workspace', 'ws'])).not.toHaveProperty('recentHours');
    expect(parseIntercomArgs(['--workspace', 'ws', '--recent-keys', '24'])).toEqual({
      mode: 'messages',
      workspace: 'ws',
      since: null,
      recentHours: 24,
    });
    expect(parseIntercomArgs(['--workspace', 'ws', '--since', '2026-10-13T00:00:00.000Z', '--recent-keys', '1']))
      .toEqual({ mode: 'messages', workspace: 'ws', since: '2026-10-13T00:00:00.000Z', recentHours: 1 });
  });

  it('is a modifier, not a fourth mode: it refuses to ride on the other modes', () => {
    expect(parseIntercomArgs(['--discover', '--recent-keys', '24']).error).toContain('accompagne --workspace');
    expect(parseIntercomArgs(['--max-created', 'a', '--recent-keys', '24']).error).toContain('accompagne --workspace');
    expect(parseIntercomArgs(['--recent-keys', '24']).error).toContain('un mode');
  });

  it('refuses a missing, non-integer or out-of-range window', () => {
    expect(parseIntercomArgs(['--workspace', 'ws', '--recent-keys']).error).toContain('exige un nombre');
    expect(parseIntercomArgs(['--workspace', 'ws', '--recent-keys', 'x']).error).toContain('entier');
    expect(parseIntercomArgs(['--workspace', 'ws', '--recent-keys', '0']).error).toContain('entier');
    expect(parseIntercomArgs(['--workspace', 'ws', '--recent-keys', '8761']).error).toContain('entier');
  });
});

describe('G-C SQL parity with the reader (drift-guard)', () => {
  it('intercom query filters archived rows and orders like getRooSyncDashboard', () => {
    expect(SQL_INTERCOM_SINCE).toContain('archived_at IS NULL');
    expect(SQL_INTERCOM_SINCE).toContain('ORDER BY created_at ASC, id ASC');
  });
  it('discovery only returns workspace keys; poll query is grouped', () => {
    expect(SQL_DISCOVER_WORKSPACES).toContain("LIKE 'workspace-%'");
    expect(SQL_MAX_CREATED).toContain('GROUP BY dashboard_key');
    expect(SQL_MAX_CREATED).toContain('archived_at IS NULL');
  });
  it('#4131 G-DASH activity query: live rows only, grouped per dashboard, windowed', () => {
    expect(SQL_RECENT_KEYS).toContain('archived_at IS NULL');
    expect(SQL_RECENT_KEYS).toContain('GROUP BY dashboard_key');
    expect(SQL_RECENT_KEYS).toContain("interval '1 hour'");
    // The window is a bound parameter, never interpolated client-side.
    expect(SQL_RECENT_KEYS).toContain('$1::int');
  });
});

// Review ms#1919 (ai-01, 25/11): `readDashboardFile` answers from PG as soon
// as the key has a readable row (dashboard.ts), so the file half is read
// directly — and the two halves have to be compared. Identity across them is a
// persisted id OR the content key, never the id alone: `parseDashboardMarkdown`
// synthesizes a FRESH id at every parse for a block that carries no `[msg: ]`.
describe('ms#1919 — file-only messages across the two halves', () => {
  const msg = (id: string | undefined, content: string, timestamp = '2026-11-24T12:00:00.000Z') => ({
    id,
    timestamp,
    author: { machineId: 'myia-po-2024', workspace: 'listener' },
    content,
  });
  const state = (...messages: ReturnType<typeof msg>[]) => ({
    intercom: { messages, totalMessages: messages.length },
  });

  it('returns the file messages the state does not hold, in file order', () => {
    const witness = msg('w-1', 'witness');
    const ours = msg('o-1', 'ours');
    const a = msg('a-1', 'file only A');
    const b = msg('b-1', 'file only B');
    expect(fileOnlyMessages(state(witness, ours), state(witness, a, ours, b))).toEqual([a, b]);
  });

  it('an id-less block is NOT file-only: the re-synthesized id differs, the content does not', () => {
    // Exactly what two parses of the same block produce (dashboard-markdown.ts
    // generates a new id when no `[msg: …]` is persisted).
    const idlessFirst = msg('idless-7-po-2023-listener', 'same text');
    const idlessSecond = msg('idless-9-po-2023-listener', ' same text ');
    expect(fileOnlyMessages(state(idlessFirst), state(idlessSecond))).toEqual([]);
  });

  it('the content key normalises CRLF and the block edges (the file round-trip)', () => {
    const fromPg = msg('pg-1', 'line one\nline two');
    const fromFile = { ...msg(undefined, 'line one\r\nline two\n'), id: 'idless-2-x-y' };
    expect(fileOnlyMessages(state(fromPg), state(fromFile))).toEqual([]);
  });

  it('a missing or empty file state holds nothing more', () => {
    expect(fileOnlyMessages(state(msg('a', 'x')), null)).toEqual([]);
    expect(fileOnlyMessages(null, state(msg('a', 'x')))).toEqual([msg('a', 'x')]);
    expect(fileOnlyMessages(state(), state())).toEqual([]);
  });

  it('withFileOnlyMessages folds base order then file order, and the counter never goes down', () => {
    const witness = msg('w-1', 'witness');
    const ours = msg('o-1', 'ours');
    const extra = msg('e-1', 'file only');
    const base = state(witness, ours);
    const file = { intercom: { messages: [witness, extra], totalMessages: 5 } };

    const folded = withFileOnlyMessages(base, file);
    expect(folded.intercom.messages).toEqual([witness, ours, extra]);
    expect(folded.intercom.totalMessages).toBe(5);
    // The input is never mutated.
    expect(base.intercom.messages).toEqual([witness, ours]);
    expect(base.intercom.totalMessages).toBe(2);
  });

  it('withFileOnlyMessages returns the SAME object when there is nothing to fold', () => {
    const base = state(msg('w-1', 'witness'));
    expect(withFileOnlyMessages(base, state(msg('w-1', 'witness')))).toBe(base);
    expect(withFileOnlyMessages(base, null)).toBe(base);
  });
});

describe('ms#1919 follow-up — withFileStatus (the status carry)', () => {
  const state = (status: unknown, lastModified: string | null = '2026-11-24T12:00:00.000Z') => ({
    key: 'machine-myia-po-2023',
    status,
    lastModified,
    intercom: { messages: [], totalMessages: 0 },
  });

  it('replaces the status with the file’s and keeps the payload’s own date', () => {
    const base = state({ markdown: 'old', updatedAt: '2026-11-20T00:00:00.000Z' });
    const carried = withFileStatus(base, { status: { markdown: 'new' } });

    expect(carried.status).toEqual({ markdown: 'new', updatedAt: '2026-11-20T00:00:00.000Z' });
    // Deliberate: the date stays the one the PG write of THIS append carries —
    // the carry is not a new event, it is the file's status inside our payload.
    expect(carried.lastModified).toBe(base.lastModified);
    // The input is never mutated.
    expect(base.status).toEqual({ markdown: 'old', updatedAt: '2026-11-20T00:00:00.000Z' });
    expect(carried.intercom).toBe(base.intercom);
  });

  it('a file half without a usable status leaves the state UNCHANGED (same object)', () => {
    const base = state({ markdown: 'old' });
    expect(withFileStatus(base, null)).toBe(base);
    expect(withFileStatus(base, {})).toBe(base);
    expect(withFileStatus(base, { status: {} })).toBe(base);
    expect(withFileStatus(base, { status: { markdown: 42 } })).toBe(base);
  });

  it('a state without a status object still gets the file’s', () => {
    const base = state(undefined);
    expect(withFileStatus(base, { status: { markdown: 'new' } }).status).toEqual({ markdown: 'new' });
    expect(withFileStatus(null, { status: { markdown: 'new' } }).status).toEqual({ markdown: 'new' });
  });
});

describe('G-C escalation CLI surface (drift-guard on the CLI source)', () => {
  // #3761 condition 1 by construction: no --type option may ever appear in
  // the append CLI's grammar (only the refusal of one).
  const cli = readFileSync(
    path.join(__dirname, '../../../../scripts/rsm-dashboard-append.mjs'),
    'utf-8'
  );
  it('contains the --type refusal and no --type option in the accepted set', () => {
    expect(cli).toContain("args.includes('--type')");
    expect(cli).toContain('#3761');
    // The accepted-flag set must not grow a type flag:
    const knownSet = cli.match(/const known = new Set\(\[([^\]]*)\]\)/)?.[1] ?? '';
    expect(knownSet).not.toContain('--type');
  });
  it('refuses [ERROR] content via the shared guard', () => {
    expect(cli).toContain('validateEscalationContent');
  });

  // ms#1425 CHANGES_REQUESTED (14/10): the three review items are part of the
  // CLI contract and must not drift. Negative assertions run on the CODE ONLY
  // (comments stripped) — the docstring legitimately NAMES the removed APIs
  // when narrating what the first head did wrong.
  const cliCode = cli
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:'"`])\/\/[^\n]*/g, '$1');
  it('serializes the read→fold→write under the append lock, fail-open (review item 1)', () => {
    expect(cli).toContain('acquireAppendLock');
    expect(cli).toContain('releaseAppendLock');
    expect(cliCode).not.toContain('withAppendLockRequired'); // fail-closed sibling — destructive ops only, NEVER escalations
    expect(cli).toContain('unserialized');           // output field when the lock was not acquired
    // Bounded write (07/10 class): the fs write carries an abort signal
    expect(cli).toContain('AbortSignal.timeout');
    expect(cli).toContain('UNIFIED_STORE_DASHBOARD_GDRIVE_WRITE_TIMEOUT_MS');
    // ORDER (re-review 11:04Z): the lock is acquired BEFORE the base read —
    // presence alone let a pre-lock snapshot through (stale fold overwrite).
    const lockCall = cliCode.indexOf('acquireAppendLock(key, holder)');
    const readCall = cliCode.indexOf('readDashboardFile(key)');
    expect(lockCall).toBeGreaterThan(-1);
    expect(readCall).toBeGreaterThan(-1);
    expect(lockCall).toBeLessThan(readCall);
    // G-C step 2 (APPROVE ms#1425 follow-up): the read sits INSIDE the
    // try/finally — a throwing read releases the lock via the finally instead
    // of leaking it to its TTL. The first `try {` after the lock is the
    // enclosing one (nothing throws between the two).
    const tryCall = cliCode.indexOf('try {', lockCall);
    expect(tryCall).toBeGreaterThan(-1);
    expect(readCall).toBeGreaterThan(tryCall);
  });
  it('reads the base via readDashboardFile, never readDashboardFromPg (review item 2, #3782)', () => {
    expect(cli).toContain('readDashboardFile');
    expect(cliCode).not.toContain('readDashboardFromPg');
  });
  it('decides pgSynced via dualWriteDashboardSyncChecked (review item 3)', () => {
    expect(cli).toContain('dualWriteDashboardSyncChecked');
    // The void variant swallows its errors — a boolean derived from it is a lie.
    expect(cliCode).not.toMatch(/\bdualWriteDashboardSync\b(?!Checked)/);
  });
});

// #4090 — the approved remedy (user RX107, 19/10) says the watchdogs must post
// through this helper with a STABLE messageId. The escalation surface alone
// cannot express it: machine-only key, [ERROR] refused, generated id. These
// tests pin the additive general surface the remedy needs, without weakening
// the escalation contract above (which stays the default mode).
describe('#4090 fleet append surface (general targets + stable id)', () => {
  const cli4090 = readFileSync(
    path.join(__dirname, '../../../../scripts/rsm-dashboard-append.mjs'),
    'utf-8'
  );
  const cliCode4090 = cli4090
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:'"`])\/\/[^\n]*/g, '$1');

  it('validateTaggedContent allows [ERROR] on fleet surfaces but still requires a [TAG]', () => {
    expect(validateTaggedContent('[ERROR][WATCHDOG] Backend embeddings DOWN')).toEqual({ ok: true, tag: 'ERROR' });
    expect(validateTaggedContent('[WARN][WATCHDOG] restored').ok).toBe(true);
    expect(validateTaggedContent('   ').ok).toBe(false);
    expect(validateTaggedContent('pas de tag').ok).toBe(false);
  });

  it('parseAppendArgs keeps the machine escalation as the default mode', () => {
    const a = parseAppendArgs(['--machine', 'myia-ai-01', '--content-file', 'msg.txt']);
    expect(a.mode).toBe('escalation');
    expect(a.machineId).toBe('myia-ai-01');
    expect(a.contentFile).toBe('msg.txt');
    expect(a.authorWorkspace).toBe('listener');
    expect(a.messageId).toBeNull();
    expect(a.dashboard).toBeNull();
  });

  it('parses a global dashboard append with a stable message id', () => {
    const a = parseAppendArgs([
      '--machine', 'myia-ai-01', '--content', '[ERROR][WATCHDOG] down',
      '--dashboard', 'global', '--message-id', 'myia-ai-01:qdrant-watchdog:ic-20261021T0900',
      '--author-workspace', 'qdrant-watchdog',
    ]);
    expect(a.mode).toBe('dashboard');
    expect(a.dashboard).toEqual({ type: 'global', workspace: null });
    expect(a.messageId).toBe('myia-ai-01:qdrant-watchdog:ic-20261021T0900');
    expect(a.authorWorkspace).toBe('qdrant-watchdog');
  });

  it('parses a workspace dashboard append', () => {
    const a = parseAppendArgs(['--machine', 'myia-ai-01', '--content', '[WARN] x', '--dashboard', 'workspace:qdrant', '--message-id', 'm-1']);
    expect(a.mode).toBe('dashboard');
    expect(a.dashboard).toEqual({ type: 'workspace', workspace: 'qdrant' });
  });

  it('refuses a dashboard append without a stable message id (non-idempotent writes are the #4090 bug)', () => {
    const a = parseAppendArgs(['--machine', 'myia-ai-01', '--content', '[WARN] x', '--dashboard', 'global']);
    expect(a.error).toContain('--message-id');
  });

  it('refuses a message id or author workspace on the escalation mode, unknown targets and unknown flags', () => {
    expect(parseAppendArgs(['--machine', 'm', '--content', 'x', '--message-id', 'm-1']).error).toContain('--dashboard');
    expect(parseAppendArgs(['--machine', 'm', '--content', 'x', '--author-workspace', 'w']).error).toContain('--dashboard');
    expect(parseAppendArgs(['--machine', 'm', '--content', 'x', '--dashboard', 'machine:foo', '--message-id', 'm-1']).error).toContain('global');
    expect(parseAppendArgs(['--machine', 'm', '--content', 'x', '--dashboard', 'workspace:', '--message-id', 'm-1']).error).toContain('workspace');
    expect(parseAppendArgs(['--machine', 'm', '--content', 'x', '--frobnicate']).error).toContain('option inconnue');
    expect(parseAppendArgs(['--machine', 'm', '--content', 'x', '--content-file', 'y']).error).toContain('exactement une source');
  });

  it('buildAppendMessage uses the provided stable id verbatim (idempotence key)', () => {
    const m = buildAppendMessage({
      machineId: 'myia-ai-01',
      workspace: 'qdrant-watchdog',
      content: '[ERROR][WATCHDOG] down',
      messageId: 'myia-ai-01:qdrant-watchdog:ic-20261021T0900',
      nowIso: '2026-10-21T09:00:02.123Z',
      rand: 'ab12',
    });
    expect(m.id).toBe('myia-ai-01:qdrant-watchdog:ic-20261021T0900');
    expect(m.author).toEqual({ machineId: 'myia-ai-01', workspace: 'qdrant-watchdog' });
    expect(m.timestamp).toBe('2026-10-21T09:00:02.123Z');
  });

  it('buildAppendMessage generates the id when none is supplied (escalation parity)', () => {
    const m = buildAppendMessage({ machineId: 'myia-po-2023', workspace: 'listener', content: '[WARN] x', nowIso: '2026-10-14T01:23:45.678Z', rand: 'ab12' });
    expect(m.id).toBe('myia-po-2023:listener:ic-20261014T012345-ab12');
  });

  // #5713 — the sender notice goes through buildAppendMessage; it carries the tag too.
  it('#5713 — buildAppendMessage persists the tags it is handed and keeps the historical shape without them', () => {
    const tagged = buildAppendMessage({
      machineId: 'myia-web1',
      workspace: 'listener',
      content: '[WARN][LISTENER] @a:b : …',
      messageId: 'listener:undelivered-x',
      nowIso: '2026-10-21T09:00:02.123Z',
      rand: 'ab12',
      tags: ['WARN'],
    });
    expect(tagged.tags).toEqual(['WARN']);
    expect(tagged.content).toBe('[WARN][LISTENER] @a:b : …');
    const plain = buildAppendMessage({
      machineId: 'myia-ai-01',
      workspace: 'qdrant-watchdog',
      content: '[ERROR][WATCHDOG] down',
      messageId: 'myia-ai-01:qdrant-watchdog:ic-20261021T0900',
      nowIso: '2026-10-21T09:00:02.123Z',
      rand: 'ab12',
    });
    expect('tags' in plain).toBe(false);
  });

  it('shouldDeduplicate matches on the message id only', () => {
    const dash = { intercom: { messages: [{ id: 'a' }, { id: 'b' }] } };
    expect(shouldDeduplicate(dash, 'b')).toBe(true);
    expect(shouldDeduplicate(dash, 'zz')).toBe(false);
    expect(shouldDeduplicate({}, 'a')).toBe(false);
  });

  it('CLI source wires the general surface: --dashboard/--message-id, dedup before fold', () => {
    expect(cli4090).toContain('--dashboard');
    expect(cli4090).toContain('--message-id');
    expect(cli4090).toContain('shouldDeduplicate');
    const dedupCall = cliCode4090.indexOf('shouldDeduplicate(');
    const foldCall = cliCode4090.indexOf('nextDashboardState(');
    expect(dedupCall).toBeGreaterThan(-1);
    expect(foldCall).toBeGreaterThan(-1);
    expect(dedupCall).toBeLessThan(foldCall);
  });

  // #5713 — the CLI checked the [TAG] prefix and dropped the tag itself.
  it('#5713 — the CLI hands the validated tag to both builders (escalation and fleet append)', () => {
    expect(cliCode4090).toContain('tags: [verdict.tag]');
    const tagArgs = cliCode4090.split('tags: [verdict.tag]').length - 1;
    expect(tagArgs).toBe(2);
    const verdictAt = cliCode4090.indexOf('validateEscalationContent(content)');
    expect(verdictAt).toBeGreaterThan(-1);
    expect(cliCode4090.indexOf('tags: [verdict.tag]')).toBeGreaterThan(verdictAt);
  });
});
