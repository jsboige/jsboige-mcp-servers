/**
 * #5139 — machine dashboard notification: cursor, §4 + HANDOVER filter, footer,
 * and the read predicates that decide when the cursor may move.
 *
 * The GLOBAL behaviour is pinned by GlobalNotifState.test.ts (untouched): this
 * file covers only what #5139 adds, including the assertions that keep the
 * machine path from swallowing a message meant for another reader.
 */

import { mkdtemp, readFile, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  advanceGlobalSeenCursor,
  advanceMachineSeenCursor,
  buildGlobalFooter,
  buildMachineFooter,
  filterNotifiableGlobalMessages,
  filterNotifiableMachineMessages,
  getGlobalSeenCursor,
  getMachineSeenCursor,
  isEffectiveMachineRead,
  isOwnMachineDashboardRead,
  resetGlobalNotifQueueForTests
} from '../GlobalNotifState.js';
import type { IntercomMessage } from '../../tools/roosync/dashboard-schemas.js';

const NOW_MS = Date.parse('2026-12-05T12:30:00Z');
const CURSOR = '2026-12-05T10:00:00Z';
const LOCAL = 'myia-po-2025';
const READER_WORKSPACE = 'roo-extensions';

function mkMsg(
  id: string,
  ts: string,
  machineId: string,
  workspace: string,
  content: string
): IntercomMessage {
  return {
    id,
    timestamp: ts,
    author: { machineId, workspace },
    content
  };
}

/** Reader = (LOCAL, READER_WORKSPACE) unless the test overrides it. */
function filterMachine(
  messages: IntercomMessage[],
  options: { selfMachineId?: string; selfWorkspace?: string; errorDelayMin?: number } = {}
) {
  return filterNotifiableMachineMessages(messages, CURSOR, NOW_MS, {
    selfMachineId: LOCAL,
    selfWorkspace: READER_WORKSPACE,
    ...options
  });
}

describe('filterNotifiableMachineMessages — §4 allow list (+ HANDOVER) #5139', () => {
  it('never notifies on INFO, ACK, TASK, DONE, CLAIMED, REPLY, WARN (default-deny)', () => {
    const messages = [
      mkMsg('m1', '2026-12-05T11:00:00Z', LOCAL, 'other-workspace', '[INFO] routine'),
      mkMsg('m2', '2026-12-05T11:05:00Z', LOCAL, 'other-workspace', '[ACK] received'),
      mkMsg('m3', '2026-12-05T11:10:00Z', LOCAL, 'other-workspace', '[TASK] working'),
      mkMsg('m4', '2026-12-05T11:15:00Z', LOCAL, 'other-workspace', '[DONE] finished'),
      mkMsg('m5', '2026-12-05T11:20:00Z', LOCAL, 'other-workspace', '[CLAIMED] claimed'),
      mkMsg('m6', '2026-12-05T11:25:00Z', LOCAL, 'other-workspace', '[REPLY] reply'),
      mkMsg('m7', '2026-12-05T11:30:00Z', LOCAL, 'other-workspace', '[WARN] warn')
    ];
    expect(filterMachine(messages)).toEqual({
      count: 0,
      errors: 0,
      clusterHealthTours: [],
      asks: 0,
      proposals: 0,
      blocked: 0,
      wakes: [],
      handovers: 0
    });
  });

  it('notifies on ASK, PROPOSAL, BLOCKED, WAKE-* from another workspace of the machine', () => {
    const messages = [
      mkMsg('a', '2026-12-05T11:00:00Z', LOCAL, 'other-workspace', '[ASK] besoin d une lane'),
      mkMsg('p', '2026-12-05T11:01:00Z', LOCAL, 'third-workspace', '[PROPOSAL] proposition'),
      mkMsg('b', '2026-12-05T11:02:00Z', LOCAL, 'other-workspace', '[BLOCKED] bloqué'),
      mkMsg('w', '2026-12-05T11:03:00Z', LOCAL, 'other-workspace', '[WAKE-CLAUDE] myia-po-2025')
    ];
    const s = filterMachine(messages);
    expect(s.count).toBe(4);
    expect(s.asks).toBe(1);
    expect(s.proposals).toBe(1);
    expect(s.blocked).toBe(1);
    expect(s.wakes).toEqual(['WAKE-CLAUDE']);
  });

  it('notifies on HANDOVER — machine dashboard only, the global list stays unchanged', () => {
    const messages = [
      mkMsg('h', '2026-12-05T11:00:00Z', LOCAL, 'other-workspace', '[HANDOVER] arrêt-pour-passation')
    ];
    const machine = filterMachine(messages);
    expect(machine.count).toBe(1);
    expect(machine.handovers).toBe(1);
    // Same snapshot through the global filter: HANDOVER is NOT in the global list.
    expect(filterNotifiableGlobalMessages(messages, CURSOR, NOW_MS).count).toBe(0);
  });

  it('counts one notification per message, even with several notifiable tags', () => {
    const messages = [
      mkMsg('a', '2026-12-05T11:00:00Z', LOCAL, 'other-workspace', '[ASK] [HANDOVER] both'),
      mkMsg('h', '2026-12-05T11:01:00Z', LOCAL, 'other-workspace', '[HANDOVER] [DONE] passé')
    ];
    const s = filterMachine(messages);
    expect(s.count).toBe(2);
    expect(s.asks).toBe(1);
    expect(s.handovers).toBe(1);
  });
});

describe('filterNotifiableMachineMessages — reader boundaries #5139', () => {
  it('never notifies the reader about its own lane (same machine AND same workspace)', () => {
    const messages = [
      mkMsg('mine', '2026-12-05T11:00:00Z', LOCAL, READER_WORKSPACE, '[ASK] my own ask'),
      mkMsg('mine2', '2026-12-05T11:01:00Z', LOCAL, READER_WORKSPACE, '[HANDOVER] my own handover')
    ];
    expect(filterMachine(messages).count).toBe(0);
  });

  it('notifies about ANOTHER workspace of the same machine and about another machine', () => {
    const messages = [
      mkMsg('other-ws', '2026-12-05T11:00:00Z', LOCAL, 'Argumentum', '[ASK] autre lane'),
      mkMsg('other-machine', '2026-12-05T11:01:00Z', 'myia-ai-01', READER_WORKSPACE, '[ASK] mobilisation')
    ];
    expect(filterMachine(messages).count).toBe(2);
  });

  it('compares the machine id case-insensitively (the store lowercases ids)', () => {
    const messages = [mkMsg('mine', '2026-12-05T11:00:00Z', 'MYIA-PO-2025', READER_WORKSPACE, '[ASK] mine')];
    expect(filterMachine(messages, { selfMachineId: 'myia-po-2025' }).count).toBe(0);
  });

  it('excludes messages at or before the cursor (already read)', () => {
    const messages = [
      mkMsg('at', CURSOR, LOCAL, 'other-workspace', '[ASK] at cursor — seen'),
      mkMsg('before', '2026-12-05T09:00:00Z', LOCAL, 'other-workspace', '[ASK] before cursor — seen'),
      mkMsg('after', '2026-12-05T11:00:00Z', LOCAL, 'other-workspace', '[ASK] after cursor — new')
    ];
    expect(filterMachine(messages).asks).toBe(1);
  });

  it('ERROR/DONE pairing sees self-authored messages: a self DONE closes a self ERROR', () => {
    // The reader's own lane reports an ERROR then its DONE. Self messages never
    // notify, but dropping them BEFORE pairing would leave the ERROR unmatched
    // (1 false alert) — the snapshot handed to pairing must stay complete.
    const messages = [
      mkMsg('e', '2026-12-05T10:30:00Z', LOCAL, READER_WORKSPACE, '[ERROR] embedding down'),
      mkMsg('d', '2026-12-05T10:33:00Z', LOCAL, READER_WORKSPACE, '[DONE] embedding back')
    ];
    const s = filterMachine(messages);
    expect(s.errors).toBe(0);
    expect(s.count).toBe(0);
  });

  it('ERROR/DONE pairing and the grace period are the §4 ones', () => {
    const unmatched = [
      mkMsg('e', '2026-12-05T10:30:00Z', LOCAL, 'other-workspace', '[ERROR] down')
    ];
    expect(filterMachine(unmatched).errors).toBe(1);

    const matched = [
      mkMsg('e', '2026-12-05T10:30:00Z', LOCAL, 'other-workspace', '[ERROR] down'),
      mkMsg('d', '2026-12-05T10:31:00Z', LOCAL, 'other-workspace', '[DONE] back up')
    ];
    expect(filterMachine(matched).errors).toBe(0);

    const fresh = [mkMsg('e', '2026-12-05T12:25:00Z', LOCAL, 'other-workspace', '[ERROR] just opened')];
    expect(filterMachine(fresh).errors).toBe(0);
    expect(filterMachine(fresh, { errorDelayMin: 1 }).errors).toBe(1);
  });
});

describe('buildMachineFooter — #5139 shape', () => {
  it('returns null when nothing is notifiable (zero-token calm)', () => {
    expect(buildMachineFooter({
      count: 0, errors: 0, clusterHealthTours: [], asks: 0, proposals: 0, blocked: 0, wakes: [], handovers: 0
    }, LOCAL)).toBeNull();
  });

  it('names the machine, the count, the details and how to read it', () => {
    const footer = buildMachineFooter({
      count: 2, errors: 0, clusterHealthTours: [], asks: 1, proposals: 0, blocked: 0, wakes: [], handovers: 1
    }, LOCAL);
    expect(footer).toBe(
      '\n[NOTIF] machine myia-po-2025 : 2 nouveau(x) depuis ta dernière lecture' +
      '\n        (1 ASK, 1 HANDOVER).' +
      '\n        Lire : roosync_dashboard(action:"read", type:"machine", section:"intercom")'
    );
  });

  it('keeps the global footer free of HANDOVER (machine-only tag)', () => {
    const footer = buildGlobalFooter({
      count: 1, errors: 0, clusterHealthTours: [], asks: 0, proposals: 0, blocked: 0, wakes: [], handovers: 3
    } as any);
    expect(footer).toContain('1 nouveau(x) sur global');
    expect(footer).not.toContain('HANDOVER');
  });

  it('pluralises HANDOVER and lists every §4 detail', () => {
    const footer = buildMachineFooter({
      count: 4, errors: 1, clusterHealthTours: [], asks: 0, proposals: 1, blocked: 0, wakes: [], handovers: 2
    }, LOCAL);
    expect(footer).toContain('1 ERROR non résolu');
    expect(footer).toContain('1 PROPOSAL');
    expect(footer).toContain('2 HANDOVER');
  });
});

describe('machine read predicates — #5139', () => {
  it('accepts a read of the own machine (machineId absent, equal, or equal in another case)', () => {
    expect(isOwnMachineDashboardRead({ action: 'read', type: 'machine' }, LOCAL)).toBe(true);
    expect(isOwnMachineDashboardRead({ action: 'read', type: 'machine', machineId: LOCAL }, LOCAL)).toBe(true);
    expect(isOwnMachineDashboardRead({ action: 'read', type: 'machine', machineId: 'MYIA-PO-2025' }, LOCAL)).toBe(true);
  });

  it('rejects another machine, an alias-shaped id, another action or another dashboard type', () => {
    expect(isOwnMachineDashboardRead({ action: 'read', type: 'machine', machineId: 'myia-po-2024' }, LOCAL)).toBe(false);
    // DriveFS alias twins are keys, never machine ids — and never the reader's own.
    expect(isOwnMachineDashboardRead({ action: 'read', type: 'machine', machineId: 'myia-po-2025 (1)' }, LOCAL)).toBe(false);
    expect(isOwnMachineDashboardRead({ action: 'read', type: 'global' }, LOCAL)).toBe(false);
    expect(isOwnMachineDashboardRead({ action: 'append', type: 'machine' }, LOCAL)).toBe(false);
  });

  it('advances the cursor only on intercom|all (absent section = all); status-only does not', () => {
    expect(isEffectiveMachineRead({ action: 'read', type: 'machine' }, LOCAL)).toBe(true);
    expect(isEffectiveMachineRead({ action: 'read', type: 'machine', section: 'all' }, LOCAL)).toBe(true);
    expect(isEffectiveMachineRead({ action: 'read', type: 'machine', section: 'intercom' }, LOCAL)).toBe(true);
    // A status-only read IS an own-machine read (footer staleness) but not an effective one.
    const statusOnly = { action: 'read', type: 'machine', section: 'status' };
    expect(isOwnMachineDashboardRead(statusOnly, LOCAL)).toBe(true);
    expect(isEffectiveMachineRead(statusOnly, LOCAL)).toBe(false);
    expect(isEffectiveMachineRead({ action: 'read', type: 'machine', section: 'all', machineId: 'myia-po-2024' }, LOCAL)).toBe(false);
  });
});

describe('machine cursor persistence — #5139', () => {
  let stateDir: string;
  let previousDir: string | undefined;

  beforeEach(async () => {
    stateDir = await mkdtemp(path.join(tmpdir(), 'machine-notif-'));
    previousDir = process.env.GLOBAL_NOTIF_STATE_DIR;
    process.env.GLOBAL_NOTIF_STATE_DIR = stateDir;
    resetGlobalNotifQueueForTests();
  });

  afterEach(async () => {
    if (previousDir === undefined) delete process.env.GLOBAL_NOTIF_STATE_DIR;
    else process.env.GLOBAL_NOTIF_STATE_DIR = previousDir;
    await rm(stateDir, { recursive: true, force: true });
  });

  const cursorFile = () => path.join(stateDir, 'global-notif-cursor.json');

  it('bootstraps to ~now on first read (no backlog replay) and persists it', async () => {
    const before = Date.now();
    const cursor = await getMachineSeenCursor(LOCAL, READER_WORKSPACE);
    const after = Date.now();
    expect(Date.parse(cursor)).toBeGreaterThanOrEqual(before);
    expect(Date.parse(cursor)).toBeLessThanOrEqual(after);

    // Second read returns the persisted value, not a fresh now.
    expect(await getMachineSeenCursor(LOCAL, READER_WORKSPACE)).toBe(cursor);

    const raw = JSON.parse(await readFile(cursorFile(), 'utf8'));
    expect(raw.lastMachineSeenAt[`${LOCAL}|${READER_WORKSPACE}`]).toBe(cursor);
    expect(raw.lastGlobalSeenAt).toEqual({}); // the other cursor is untouched
  });

  it('advances on the read path and is monotonic (a stale advance never rewinds)', async () => {
    await advanceMachineSeenCursor(LOCAL, READER_WORKSPACE, '2026-12-05T11:00:00Z');
    expect(await getMachineSeenCursor(LOCAL, READER_WORKSPACE)).toBe('2026-12-05T11:00:00Z');
    await advanceMachineSeenCursor(LOCAL, READER_WORKSPACE, '2026-12-05T09:00:00Z');
    expect(await getMachineSeenCursor(LOCAL, READER_WORKSPACE)).toBe('2026-12-05T11:00:00Z');
  });

  it('keeps readers isolated per (machineId, workspace), machine id folded to lowercase', async () => {
    await advanceMachineSeenCursor('MYIA-PO-2025', READER_WORKSPACE, '2999-01-01T00:00:00Z');
    // One reader whatever the case of the machine id.
    expect(await getMachineSeenCursor(LOCAL, READER_WORKSPACE)).toBe('2999-01-01T00:00:00Z');

    // Another workspace of the same machine, another machine: separate readers,
    // each bootstrapping on its own — never inheriting the value above.
    const otherWorkspace = await getMachineSeenCursor(LOCAL, 'Argumentum');
    const otherMachine = await getMachineSeenCursor('myia-po-2024', READER_WORKSPACE);
    expect(otherWorkspace).not.toBe('2999-01-01T00:00:00Z');
    expect(otherMachine).not.toBe('2999-01-01T00:00:00Z');
    expect(Date.parse(otherWorkspace)).not.toBeNaN();
    expect(Date.parse(otherMachine)).not.toBeNaN();
    expect(await getMachineSeenCursor(LOCAL, READER_WORKSPACE)).toBe('2999-01-01T00:00:00Z');
  });

  it('loads a file written before #5139 (no lastMachineSeenAt field)', async () => {
    await writeFile(
      cursorFile(),
      JSON.stringify({ lastGlobalSeenAt: { [`${LOCAL}|${READER_WORKSPACE}`]: '2026-12-05T09:00:00Z' } }),
      'utf8'
    );
    // The old global cursor stays valid…
    expect(await getGlobalSeenCursor(LOCAL, READER_WORKSPACE)).toBe('2026-12-05T09:00:00Z');
    // …and the missing machine cursor bootstraps like the global one: to now,
    // not to the backlog of a dashboard nobody has read yet.
    const before = Date.now();
    const machine = await getMachineSeenCursor(LOCAL, READER_WORKSPACE);
    expect(Date.parse(machine)).toBeGreaterThanOrEqual(before);
    // …without clobbering the global cursor it shares the file with.
    expect(await getGlobalSeenCursor(LOCAL, READER_WORKSPACE)).toBe('2026-12-05T09:00:00Z');
  });

  it('writing one cursor preserves the other (no clobbering between the two fields)', async () => {
    await advanceGlobalSeenCursor(LOCAL, READER_WORKSPACE, '2026-12-05T09:00:00Z');
    await advanceMachineSeenCursor(LOCAL, READER_WORKSPACE, '2026-12-05T11:00:00Z');

    let raw = JSON.parse(await readFile(cursorFile(), 'utf8'));
    expect(raw.lastGlobalSeenAt[`${LOCAL}|${READER_WORKSPACE}`]).toBe('2026-12-05T09:00:00Z');
    expect(raw.lastMachineSeenAt[`${LOCAL}|${READER_WORKSPACE}`]).toBe('2026-12-05T11:00:00Z');

    await advanceGlobalSeenCursor(LOCAL, READER_WORKSPACE, '2026-12-05T10:00:00Z');
    raw = JSON.parse(await readFile(cursorFile(), 'utf8'));
    expect(raw.lastGlobalSeenAt[`${LOCAL}|${READER_WORKSPACE}`]).toBe('2026-12-05T10:00:00Z');
    expect(raw.lastMachineSeenAt[`${LOCAL}|${READER_WORKSPACE}`]).toBe('2026-12-05T11:00:00Z');
    expect(await getMachineSeenCursor(LOCAL, READER_WORKSPACE)).toBe('2026-12-05T11:00:00Z');
  });

  it('the global bootstrap on an old-format file keeps both fields loadable', async () => {
    await writeFile(cursorFile(), JSON.stringify({ lastGlobalSeenAt: {} }), 'utf8');
    const bootstrapped = await getGlobalSeenCursor(LOCAL, 'Argumentum');
    expect(Date.parse(bootstrapped)).not.toBeNaN();
    const raw = JSON.parse(await readFile(cursorFile(), 'utf8'));
    expect(raw.lastMachineSeenAt).toEqual({});
    // The machine cursor bootstraps on its own first use, on the same file.
    expect(Date.parse(await getMachineSeenCursor(LOCAL, 'Argumentum'))).not.toBeNaN();
    expect(Date.parse(await getGlobalSeenCursor(LOCAL, 'Argumentum'))).toBe(Date.parse(bootstrapped));
  });
});
