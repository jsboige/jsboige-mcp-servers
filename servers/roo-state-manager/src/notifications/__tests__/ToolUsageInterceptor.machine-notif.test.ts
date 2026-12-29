/**
 * #5139 — ToolUsageInterceptor machine dashboard footer wiring
 *
 * Mirrors ToolUsageInterceptor.global-notif.test.ts, with one deliberate
 * difference: the REAL filter, footer builder and cursor are used here
 * (state dir routed to a tmpdir), so the tests pin the whole chain
 * tick → cursor → §4 filter → annex, including "the cursor never moves on
 * footer emission, only on the read".
 *
 * Verifies:
 * - an ASK on machine-<local> reaches every lane of that machine on the next
 *   tool response, and no lane of another machine
 * - default-deny (INFO), HANDOVER accepted, self-authored never notifies
 * - global + machine news land in ONE footer block, two [NOTIF] lines
 * - the footer is dropped on the very response of an own-machine read, and
 *   survives any other roosync_dashboard call
 * - checkMachine=false never touches the machine dashboard
 * - a fresh reader bootstraps to NOW on its first tick: the dashboard's
 *   backlog is not replayed as notifications
 */

import { test, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm } from 'fs/promises';
import { tmpdir } from 'os';
import path from 'path';

const { mockScanDiskForNewTasks, mockReadGlobalIntercomMessages, mockReadMachineIntercomMessages, mockReader } = vi.hoisted(() => ({
  mockScanDiskForNewTasks: vi.fn().mockResolvedValue(undefined),
  mockReadGlobalIntercomMessages: vi.fn().mockResolvedValue(null),
  mockReadMachineIntercomMessages: vi.fn().mockResolvedValue(null),
  /** The reader's workspace (getLocalWorkspaceId) — one lane per value. */
  mockReader: { workspace: 'test-workspace' },
}));

vi.mock('../../tools/task/disk-scanner.js', () => ({
  scanDiskForNewTasks: (...args: any[]) => mockScanDiskForNewTasks(...args),
}));

vi.mock('../../utils/message-helpers.js', () => ({
  getLocalWorkspaceId: () => mockReader.workspace,
}));

vi.mock('../../tools/roosync/dashboard.js', () => ({
  readGlobalIntercomMessages: (...args: any[]) => mockReadGlobalIntercomMessages(...args),
  readMachineIntercomMessages: (...args: any[]) => mockReadMachineIntercomMessages(...args),
}));

// The real GlobalNotifState — filter, footers and cursor are under test here.
import { ToolUsageInterceptor } from '../ToolUsageInterceptor.js';
import { NotificationService } from '../NotificationService.js';
import {
  advanceGlobalSeenCursor,
  advanceMachineSeenCursor,
  getMachineSeenCursor,
  resetGlobalNotifQueueForTests
} from '../GlobalNotifState.js';
import type { InterceptorConfig } from '../ToolUsageInterceptor.js';
import type { StoredConversation } from '../../services/unified-store/types.js';

const LOCAL = 'test-machine';
const READER = 'test-workspace';
/** Workspace of the lanes that are NOT the reader. */
const OTHER_LANE = 'other-workspace';

function makeConfig(overrides: Partial<InterceptorConfig> = {}): InterceptorConfig {
  return {
    machineId: LOCAL,
    checkInbox: false,
    checkGlobal: false,
    checkMachine: true,
    refreshCache: false,
    minPriority: 'MEDIUM',
    ...overrides,
  };
}

function makeInterceptor(config: Partial<InterceptorConfig> = {}) {
  return new ToolUsageInterceptor(
    new NotificationService(),
    {
      readInbox: vi.fn().mockResolvedValue([]),
      getMessage: vi.fn().mockResolvedValue(null),
      getUnreadPriorityCounts: vi.fn().mockResolvedValue({ unread: 0, urgent: 0, high: 0 }),
    } as any,
    new Map<string, StoredConversation>(),
    makeConfig(config)
  );
}

/** Drive one background tick directly (deterministic — no fake-timer coupling). */
async function runTick(interceptor: ToolUsageInterceptor): Promise<void> {
  await (interceptor as any).backgroundInboxCheck();
}

function mkMsg(
  id: string,
  machineId: string,
  workspace: string,
  content: string,
  ts = '2026-12-05T12:00:00Z'
) {
  return { id, timestamp: ts, author: { machineId, workspace }, content };
}

/** An ASK from another lane of the local machine — the #5139 use case. */
const askOnMachine = () => [mkMsg('m1', LOCAL, OTHER_LANE, '[ASK] besoin d’une lane')];

const MACHINE_HEADER = '[NOTIF] machine test-machine : ';
const MACHINE_READ_HINT = 'Lire : roosync_dashboard(action:"read", type:"machine", section:"intercom")';

let stateDir: string;
let previousDir: string | undefined;

beforeEach(async () => {
  vi.clearAllMocks();
  // Fake timers: (1) constructor timers never fire on their own, (2) the §4
  // grace period resolves against a deterministic Date.now().
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-05T12:30:00Z'));
  stateDir = await mkdtemp(path.join(tmpdir(), 'machine-notif-'));
  previousDir = process.env.GLOBAL_NOTIF_STATE_DIR;
  process.env.GLOBAL_NOTIF_STATE_DIR = stateDir;
  resetGlobalNotifQueueForTests();
  mockReader.workspace = READER;
  mockReadGlobalIntercomMessages.mockResolvedValue(null);
  mockReadMachineIntercomMessages.mockResolvedValue(null);
  // The machine cursor bootstraps to NOW on a reader's first use (fresh install
  // must not replay the backlog) — seat the default reader at its last machine
  // read so the 12:00 fixtures below are unseen news.
  await advanceMachineSeenCursor(LOCAL, READER, '2026-12-05T10:00:00Z');
});

afterEach(async () => {
  vi.useRealTimers();
  if (previousDir === undefined) delete process.env.GLOBAL_NOTIF_STATE_DIR;
  else process.env.GLOBAL_NOTIF_STATE_DIR = previousDir;
  await rm(stateDir, { recursive: true, force: true });
});

test('ASK on machine-<local> → [NOTIF] machine annexed to the next tool response, one-shot', async () => {
  const interceptor = makeInterceptor();
  mockReadMachineIntercomMessages.mockResolvedValue(askOnMachine());

  await runTick(interceptor);

  const result = await interceptor.interceptToolCall('conversation_browser', {}, async () => 'raw-result');
  expect(result).toContain('raw-result');
  expect(result).toContain(`${MACHINE_HEADER}1 nouveau(x) depuis ta dernière lecture`);
  expect(result).toContain('(1 ASK).');
  expect(result).toContain(MACHINE_READ_HINT);
  expect(result).not.toContain('sur global');
  // The tick asked for the reader's machine by its bare id — never another
  // machine, never an alias key such as `machine-test-machine (1)`.
  expect(mockReadMachineIntercomMessages).toHaveBeenCalledTimes(1);
  expect(mockReadMachineIntercomMessages).toHaveBeenCalledWith(LOCAL);
  // One-shot: the footer is consumed, the next response is clean.
  const next = await interceptor.interceptToolCall('conversation_browser', {}, async () => 'raw-result-2');
  expect(next).toBe('raw-result-2');
  interceptor.dispose();
});

test('an UPPERCASE machine id still reads the lowercase machine dashboard and renders the footer', async () => {
  // buildDashboardKey builds `machine-<id>` from the id verbatim; the store's
  // identity (and the cursor key) is lowercase. An upper-case ROOSYNC_MACHINE_ID
  // must therefore be folded at the read call site, or it reads a key that never
  // exists and the footer disappears with no signal.
  // The mock is key-sensitive, like the real store: only the lowercase file
  // `machine-myia-fixture.md` exists.
  mockReadMachineIntercomMessages.mockImplementation(async (machineId: string) => (
    machineId === 'myia-fixture'
      ? [mkMsg('m1', 'MYIA-FIXTURE', OTHER_LANE, '[ASK] upper-case env id')]
      : null
  ));
  const interceptor = makeInterceptor({ machineId: 'MYIA-FIXTURE' });
  // Same reader key whatever the case (machineReaderKey lowercases).
  await advanceMachineSeenCursor('MYIA-FIXTURE', READER, '2026-12-05T10:00:00Z');

  await runTick(interceptor);

  expect(mockReadMachineIntercomMessages).toHaveBeenCalledTimes(1);
  expect(mockReadMachineIntercomMessages).toHaveBeenCalledWith('myia-fixture');
  const result = await interceptor.interceptToolCall('conversation_browser', {}, async () => 'raw');
  expect(result).toContain('[NOTIF] machine MYIA-FIXTURE : 1 nouveau(x) depuis ta dernière lecture');
  interceptor.dispose();
});

test('a fresh reader bootstraps to NOW: messages older than its first tick are not replayed', async () => {
  // A lane that never read its machine dashboard (no cursor): the first tick
  // bootstraps it to now — the dashboard's backlog is NOT announced (the noise
  // #3226 refuses).
  mockReader.workspace = 'fresh-lane';
  const interceptor = makeInterceptor();
  mockReadMachineIntercomMessages.mockResolvedValue(askOnMachine()); // 12:00, before now (12:30)

  await runTick(interceptor);
  const result = await interceptor.interceptToolCall('conversation_browser', {}, async () => 'raw');
  expect(result).toBe('raw');
  // The bootstrap is the reason — and it is persisted.
  expect(await getMachineSeenCursor(LOCAL, 'fresh-lane')).toBe('2026-12-05T12:30:00.000Z');

  // A message that lands AFTER the bootstrap is news on the next tick.
  mockReadMachineIntercomMessages.mockResolvedValue([
    ...askOnMachine(),
    mkMsg('m2', LOCAL, OTHER_LANE, '[ASK] après le bootstrap', '2026-12-05T12:31:00Z'),
  ]);
  vi.setSystemTime(new Date('2026-12-05T12:32:00Z'));
  await runTick(interceptor);
  const later = await interceptor.interceptToolCall('conversation_browser', {}, async () => 'raw');
  expect(later).toContain(`${MACHINE_HEADER}1 nouveau(x) depuis ta dernière lecture`);
  interceptor.dispose();
});

test('every lane of the machine is told, the authoring lane is not (self-authored never notifies)', async () => {
  mockReadMachineIntercomMessages.mockResolvedValue(askOnMachine());

  for (const lane of ['lane-a', 'lane-b']) {
    mockReader.workspace = lane;
    await advanceMachineSeenCursor(LOCAL, lane, '2026-12-05T10:00:00Z'); // see beforeEach
    const interceptor = makeInterceptor();
    await runTick(interceptor);
    const result = await interceptor.interceptToolCall('conversation_browser', {}, async () => 'raw');
    expect(result, `lane ${lane}`).toContain(MACHINE_HEADER);
    interceptor.dispose();
  }

  // The lane that authored the message (same machine AND same workspace) is the self.
  mockReader.workspace = OTHER_LANE;
  await advanceMachineSeenCursor(LOCAL, OTHER_LANE, '2026-12-05T10:00:00Z');
  const author = makeInterceptor();
  await runTick(author);
  const own = await author.interceptToolCall('conversation_browser', {}, async () => 'raw');
  expect(own).toBe('raw');
  author.dispose();
});

test('no lane of another machine is told, although the news is on this machine’s dashboard', async () => {
  mockReadMachineIntercomMessages.mockImplementation(async (machineId: string) => (
    machineId === LOCAL ? askOnMachine() : [mkMsg('x', 'myia-po-2024', 'ws', '[ASK] pour po-2024')]
  ));
  // Both readers have read before (no bootstrap effect): the scoping alone keeps
  // the po-2025 news away from the po-2024 lane.
  await advanceMachineSeenCursor('myia-po-2024', READER, '2026-12-05T10:00:00Z');

  const foreignLane = makeInterceptor({ machineId: 'myia-po-2024' });
  await runTick(foreignLane);
  expect(mockReadMachineIntercomMessages).toHaveBeenCalledWith('myia-po-2024');
  // Its own dashboard has an ASK, so it IS told — about ITS news, and never
  // about machine-test-machine's.
  const result = await foreignLane.interceptToolCall('conversation_browser', {}, async () => 'raw');
  expect(result).toContain('[NOTIF] machine myia-po-2024 : ');
  expect(result).not.toContain('test-machine');
  foreignLane.dispose();
});

test('a lane on another machine asks for its own dashboard only — this machine’s ASK never reaches it', async () => {
  // The notifiable news exists on machine-test-machine's dashboard only; the
  // store is scoped per key, so a read for any other machine returns nothing.
  mockReadMachineIntercomMessages.mockImplementation(async (machineId: string) => (
    machineId === LOCAL ? askOnMachine() : null
  ));
  await advanceMachineSeenCursor('myia-po-2024', READER, '2026-12-05T10:00:00Z');

  const foreignLane = makeInterceptor({ machineId: 'myia-po-2024' });
  await runTick(foreignLane);

  // Exactly one lookup, for the reader's own machine: the foreign lane never
  // asks for the machine holding the news (no wildcard, no second call).
  expect(mockReadMachineIntercomMessages.mock.calls).toEqual([['myia-po-2024']]);
  expect(mockReadMachineIntercomMessages).not.toHaveBeenCalledWith(LOCAL);
  // Nothing to tell: the tool response is passed through untouched — no footer.
  const result = await foreignLane.interceptToolCall('conversation_browser', {}, async () => 'raw');
  expect(result).toBe('raw');
  foreignLane.dispose();
});

test('INFO never notifies (default-deny), HANDOVER does', async () => {
  const quiet = makeInterceptor();
  mockReadMachineIntercomMessages.mockResolvedValue([
    mkMsg('i1', LOCAL, OTHER_LANE, '[INFO] routine'),
    mkMsg('d1', LOCAL, OTHER_LANE, '[DONE] cycle terminé'),
  ]);
  await runTick(quiet);
  const silent = await quiet.interceptToolCall('conversation_browser', {}, async () => 'raw');
  expect(silent).toBe('raw');
  quiet.dispose();

  const handover = makeInterceptor();
  mockReadMachineIntercomMessages.mockResolvedValue([
    mkMsg('h1', LOCAL, OTHER_LANE, '[HANDOVER] arrêt-pour-passation'),
  ]);
  await runTick(handover);
  const result = await handover.interceptToolCall('conversation_browser', {}, async () => 'raw');
  expect(result).toContain(`${MACHINE_HEADER}1 nouveau(x) depuis ta dernière lecture`);
  expect(result).toContain('(1 HANDOVER).');
  handover.dispose();
});

test('global + machine news → ONE footer block, two [NOTIF] lines, global first', async () => {
  const interceptor = makeInterceptor({ checkGlobal: true });
  mockReadGlobalIntercomMessages.mockResolvedValue([
    mkMsg('g1', 'myia-web1', 'roo-extensions', '[ERROR] embedding down', '2026-12-05T11:30:00Z'),
  ]);
  mockReadMachineIntercomMessages.mockResolvedValue(askOnMachine());
  // The real GLOBAL cursor bootstraps to now on first use (no backlog replay);
  // seat it at the reader's last global read so the 11:30 ERROR is unseen.
  await advanceGlobalSeenCursor(LOCAL, READER, '2026-12-05T10:00:00Z');

  await runTick(interceptor);

  const result = await interceptor.interceptToolCall('conversation_browser', {}, async () => 'raw-result');
  expect(result).toContain('[NOTIF] 1 nouveau(x) sur global depuis ta dernière lecture');
  expect(result).toContain('Lire : roosync_dashboard action:"read" type:"global"');
  expect(result).toContain(MACHINE_HEADER);
  // Exactly two [NOTIF] lines, the machine one right after the global block —
  // a single newline between them, no blank line: one block.
  expect(result.match(/\[NOTIF\]/g)).toHaveLength(2);
  expect(result).toContain('type:"global"\n[NOTIF] machine test-machine :');
  expect(result).not.toMatch(/\n\s*\n/);
  interceptor.dispose();
});

test('the footer is dropped on the very response of an own-machine read (staleness)', async () => {
  // section intercom, section all, and the default section (absent = all).
  for (const args of [
    { action: 'read', type: 'machine', section: 'intercom' },
    { action: 'read', type: 'machine', section: 'all' },
    { action: 'read', type: 'machine' },
    { action: 'read', type: 'machine', machineId: 'TEST-MACHINE', section: 'intercom' },
  ]) {
    mockReader.workspace = READER;
    const interceptor = makeInterceptor();
    mockReadMachineIntercomMessages.mockResolvedValue(askOnMachine());
    await runTick(interceptor);
    const result = await interceptor.interceptToolCall('roosync_dashboard', args, async () => 'machine-content');
    expect(result, JSON.stringify(args)).toBe('machine-content');
    interceptor.dispose();
  }
});

test('the footer survives any other roosync_dashboard call (the push is the feature)', async () => {
  const calls = [
    { action: 'read', type: 'machine', machineId: 'myia-po-2024' }, // another machine's dashboard
    { action: 'read', type: 'global' },
    { action: 'read', type: 'workspace' },
    { action: 'append', type: 'machine' },
    { action: 'read', type: 'machine', machineId: 'test-machine (1)' }, // alias key ≠ own machine id
  ];
  for (const args of calls) {
    const interceptor = makeInterceptor();
    mockReadMachineIntercomMessages.mockResolvedValue(askOnMachine());
    await runTick(interceptor);
    const result = await interceptor.interceptToolCall('roosync_dashboard', args, async () => 'content');
    expect(result, JSON.stringify(args)).toContain(MACHINE_HEADER);
    interceptor.dispose();
  }
});

test('an alias-key dashboard never notifies: only the canonical machine id is ever asked for', async () => {
  // News living on an alias key (a DriveFS twin like `test-machine (1)` or an
  // old alias spelling) is out of reach: the tick asks for the canonical id
  // ONLY, and gets nothing back for it, so no footer is built.
  mockReadMachineIntercomMessages.mockImplementation(async (machineId: string) => (
    machineId === LOCAL ? null : [mkMsg('alias1', LOCAL, OTHER_LANE, '[ASK] sur une clé alias')]
  ));

  const interceptor = makeInterceptor();
  await runTick(interceptor);

  expect(mockReadMachineIntercomMessages.mock.calls).toEqual([[LOCAL]]);
  const result = await interceptor.interceptToolCall('conversation_browser', {}, async () => 'raw');
  expect(result).toBe('raw');
  interceptor.dispose();
});

test('the cursor moves on the read only — never on footer emission', async () => {
  const interceptor = makeInterceptor();
  mockReadMachineIntercomMessages.mockResolvedValue(askOnMachine());

  await runTick(interceptor);
  // Footer emitted (annexed to a response): the cursor has NOT moved.
  const emitted = await interceptor.interceptToolCall('conversation_browser', {}, async () => 'raw');
  expect(emitted).toContain(MACHINE_HEADER);
  expect(await getMachineSeenCursor(LOCAL, READER)).toBe('2026-12-05T10:00:00Z'); // the seed
  // So the news is still there on the next tick, and notified again.
  await runTick(interceptor);
  const again = await interceptor.interceptToolCall('conversation_browser', {}, async () => 'raw');
  expect(again).toContain(MACHINE_HEADER);

  // The effective read of the machine dashboard (handleRead advances the cursor)…
  await advanceMachineSeenCursor(LOCAL, READER, '2026-12-05T12:00:00Z');
  // …and the footer disappears.
  await runTick(interceptor);
  const after = await interceptor.interceptToolCall('conversation_browser', {}, async () => 'raw');
  expect(after).toBe('raw');
  interceptor.dispose();
});

test('ERROR/DONE pairing is unchanged — and a self-authored DONE still closes its ERROR', async () => {
  const resolved = makeInterceptor();
  mockReadMachineIntercomMessages.mockResolvedValue([
    mkMsg('e', LOCAL, OTHER_LANE, '[ERROR] embedding down', '2026-12-05T11:30:00Z'),
    mkMsg('d', LOCAL, OTHER_LANE, '[DONE] embedding back', '2026-12-05T11:31:00Z'),
  ]);
  await runTick(resolved);
  const quiet = await resolved.interceptToolCall('conversation_browser', {}, async () => 'raw');
  expect(quiet).toBe('raw');
  resolved.dispose();

  // Both messages are the reader's own lane: neither notifies, but the DONE
  // must still close the ERROR (pairing sees the whole snapshot).
  const selfResolved = makeInterceptor();
  mockReadMachineIntercomMessages.mockResolvedValue([
    mkMsg('e', LOCAL, READER, '[ERROR] embedding down', '2026-12-05T11:30:00Z'),
    mkMsg('d', LOCAL, READER, '[DONE] embedding back', '2026-12-05T11:31:00Z'),
  ]);
  await runTick(selfResolved);
  const own = await selfResolved.interceptToolCall('conversation_browser', {}, async () => 'raw');
  expect(own).toBe('raw');
  selfResolved.dispose();

  const unmatched = makeInterceptor();
  mockReadMachineIntercomMessages.mockResolvedValue([
    mkMsg('e', LOCAL, OTHER_LANE, '[ERROR] embedding down', '2026-12-05T11:30:00Z'),
  ]);
  await runTick(unmatched);
  const alert = await unmatched.interceptToolCall('conversation_browser', {}, async () => 'raw');
  expect(alert).toContain('1 ERROR non résolu');
  unmatched.dispose();
});

test('checkMachine=false (or absent — the flag is opt-out like the global one) never touches the machine dashboard', async () => {
  for (const checkMachine of [false, undefined]) {
    const interceptor = makeInterceptor({ checkMachine, checkGlobal: true });
    mockReadMachineIntercomMessages.mockResolvedValue(askOnMachine());
    mockReadGlobalIntercomMessages.mockResolvedValue([
      mkMsg('g1', 'myia-web1', 'roo-extensions', '[ASK] global ask'),
    ]);
    await advanceGlobalSeenCursor(LOCAL, READER, '2026-12-05T10:00:00Z'); // see the combined test

    await runTick(interceptor);

    expect(mockReadMachineIntercomMessages, String(checkMachine)).not.toHaveBeenCalled();
    const result = await interceptor.interceptToolCall('conversation_browser', {}, async () => 'raw-result');
    // The global footer is untouched by the machine switch.
    expect(result).toContain('[NOTIF] 1 nouveau(x) sur global');
    expect(result).not.toContain('[NOTIF] machine');
    interceptor.dispose();
  }
});

test('machine dashboard absent (null) → no footer, no crash', async () => {
  const interceptor = makeInterceptor();
  mockReadMachineIntercomMessages.mockResolvedValue(null);

  await runTick(interceptor);

  const result = await interceptor.interceptToolCall('conversation_browser', {}, async () => 'raw-result');
  expect(result).toBe('raw-result');
  interceptor.dispose();
});

test('machine check failure fails soft (footer cleared, next tick retries)', async () => {
  const interceptor = makeInterceptor();
  mockReadMachineIntercomMessages.mockRejectedValue(new Error('GDrive FUSE hiccup'));

  await runTick(interceptor);
  const failed = await interceptor.interceptToolCall('conversation_browser', {}, async () => 'raw-result');
  expect(failed).toBe('raw-result');

  mockReadMachineIntercomMessages.mockResolvedValue(askOnMachine());
  await runTick(interceptor);
  const retried = await interceptor.interceptToolCall('conversation_browser', {}, async () => 'raw-result');
  expect(retried).toContain(MACHINE_HEADER);
  interceptor.dispose();
});
