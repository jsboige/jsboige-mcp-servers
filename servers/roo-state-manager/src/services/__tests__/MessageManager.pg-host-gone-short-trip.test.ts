/**
 * #4731 lever 4 — a PG host restart must not leave 300 s of closed mode.
 *
 * The criterion of the lever, played end to end on the interactive inbox
 * read under `CHANNEL_PG_PRIMARY`: « une coupure simulée de l'hôte ne laisse
 * pas 300 s de mode fermé ».
 *
 * Only the transport is doubled here. The read helpers are the REAL
 * roosync-channel-read functions — so the error's class travels from their
 * catch to the breaker exactly as in production — and the gates and the
 * breaker are the real modules (same contract as the B16 file next door).
 *
 * The contract pinned here:
 *   1. host gone (connection refused) → 15 s trip, the reader pool recycled;
 *      the read at +16 s probes PG again and closes the breaker;
 *   2. inside those 15 s the B16 contract holds: no PG probe, stale served,
 *      zero G: read;
 *   3. control — the SAME cut answered by a seat fault (statement timeout)
 *      keeps the 300 s trip: the read at +16 s is not a probe.
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, promises as fsp } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';

const MACHINE = 'myia-po-2024';
const WORKSPACE = 'roo-extensions';
const FIXTURE = 'msg-20261030T181500-lever4';
/** 2026-10-30T18:15:00Z — the incident's restart window. */
const T0 = Date.UTC(2026, 9, 30, 18, 15, 0);

const mocks = vi.hoisted(() => ({
  pgActive: false,
  mailboxCalls: 0,
  mailboxError: null as unknown,
  recycled: 0,
  sharedPath: '',
}));

vi.mock('@vibesync/core/utils/logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

/** The transport double: whatever the mailbox read should answer, plus the recycle seam. */
const readerDouble = () => ({
  isNull: () => false,
  getRooSyncMailbox: async () => {
    mocks.mailboxCalls++;
    if (mocks.mailboxError) throw mocks.mailboxError;
    return [];
  },
  recyclePool: () => {
    mocks.recycled++;
    return true;
  },
});

// Only the gated-reader lookup is replaced. Every read helper stays real.
vi.mock('../unified-store/roosync-channel-read.js', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    getChannelPgReader: () => (mocks.pgActive ? readerDouble() : null),
  };
});

import { MessageManager } from '../MessageManager.js';
import {
  channelPgBreakerState,
  resetChannelPgBreakerForTests,
} from '../unified-store/channel-pg-breaker.js';

let previousEnv: Record<string, string | undefined>;
let manager: MessageManager;
let now: { mockReturnValue: (value: number) => unknown };

const ENV_KEYS = [
  'ROOSYNC_MACHINE_ID',
  'ROOSYNC_WORKSPACE_ID',
  'UNIFIED_STORE_CHANNEL_READ_PG',
  'UNIFIED_STORE_CHANNEL_PG_PRIMARY',
  'UNIFIED_STORE_DUAL_WRITE',
  'UNIFIED_STORE_PG_URL',
  'CHANNEL_PG_BREAKER_MS',
  'CHANNEL_PG_BREAKER_HOST_MS',
] as const;

/** Count the filesystem calls that targeted the G: inbox directory. */
function inboxFsCalls(spies: { readdir: { mock: { calls: unknown[][] } }; readFile: { mock: { calls: unknown[][] } } }): number {
  const inboxPath = join(mocks.sharedPath, 'messages', 'inbox');
  const touches = (calls: unknown[][]) =>
    calls.filter((args) => String(args[0] ?? '').includes(inboxPath)).length;
  return touches(spies.readdir.mock.calls) + touches(spies.readFile.mock.calls);
}

function writeInboxFile(id: string): void {
  const message = {
    id,
    from: 'myia-ai-01:roo-extensions',
    to: MACHINE, // machine-wide: visible from every workspace
    subject: `lever 4 fixture ${id}`,
    body: 'body',
    priority: 'MEDIUM',
    status: 'unread',
    timestamp: new Date('2026-10-30T18:10:00.000Z').toISOString(),
    tags: [],
  };
  writeFileSync(join(mocks.sharedPath, 'messages', 'inbox', `${id}.json`), JSON.stringify(message, null, 2), 'utf-8');
}

function setPgPrimaryEnv(): void {
  process.env.UNIFIED_STORE_CHANNEL_READ_PG = '1';
  process.env.UNIFIED_STORE_CHANNEL_PG_PRIMARY = '1';
  process.env.UNIFIED_STORE_DUAL_WRITE = '1';
  process.env.UNIFIED_STORE_PG_URL = 'postgres://unit-test.invalid:5432/rsm';
  // Pinned: a seat .env must not resize the trip this file measures.
  process.env.CHANNEL_PG_BREAKER_MS = '300000';
  delete process.env.CHANNEL_PG_BREAKER_HOST_MS;
}

/** A `pg` error as the driver raises it: SQLSTATE or errno in `code`. */
function pgError(message: string, code: string): Error {
  return Object.assign(new Error(message), { code });
}

/** Warm the cache over G:, then switch the seat to PG primary with `error` as the PG answer. */
async function warmThenCut(error: Error): Promise<void> {
  mocks.pgActive = false;
  const warm = await manager.readInbox(MACHINE, 'all', undefined, WORKSPACE);
  expect(warm.map((i) => i.id)).toContain(FIXTURE);

  mocks.pgActive = true;
  setPgPrimaryEnv();
  mocks.mailboxError = error;
}

describe('#4731 lever 4 — a host cut does not leave 300 s of closed mode', () => {
  beforeEach(() => {
    mocks.pgActive = false;
    mocks.mailboxCalls = 0;
    mocks.mailboxError = null;
    mocks.recycled = 0;
    mocks.sharedPath = mkdtempSync(join(tmpdir(), 'rsm-lever4-'));
    for (const dir of ['inbox', 'sent', 'archive']) {
      mkdirSync(join(mocks.sharedPath, 'messages', dir), { recursive: true });
    }
    writeInboxFile(FIXTURE);

    previousEnv = {};
    for (const key of ENV_KEYS) previousEnv[key] = process.env[key];
    process.env.ROOSYNC_MACHINE_ID = MACHINE;
    process.env.ROOSYNC_WORKSPACE_ID = WORKSPACE;
    for (const key of ENV_KEYS.slice(2)) delete process.env[key];
    resetChannelPgBreakerForTests();

    manager = new MessageManager(mocks.sharedPath);
    now = vi.spyOn(Date, 'now').mockReturnValue(T0);
  });

  afterEach(() => {
    vi.restoreAllMocks(); // Date.now included
    resetChannelPgBreakerForTests();
    for (const key of ENV_KEYS) {
      const value = previousEnv[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(mocks.sharedPath, { recursive: true, force: true });
  });

  test('host gone → 15 s trip; the read at +16 s probes PG again and recovers', async () => {
    await warmThenCut(pgError('connect ECONNREFUSED 10.0.0.1:5432', 'ECONNREFUSED'));

    await manager.readInbox(MACHINE, 'all', undefined, WORKSPACE); // the host is gone

    // One failure, one recycle: the dead idle clients are dropped at once
    // instead of one failed read each.
    expect(mocks.mailboxCalls).toBe(1);
    expect(mocks.recycled).toBe(1);
    const cut = channelPgBreakerState(T0);
    expect(cut.open).toBe(true);
    expect(cut.openUntilMs - T0).toBe(15_000);
    expect(cut.lastTripKind).toBe('host-gone');

    // +16 s, host back: this read is a probe, and a served probe closes the breaker.
    now.mockReturnValue(T0 + 16_000);
    mocks.mailboxError = null;
    const items = await manager.readInbox(MACHINE, 'all', undefined, WORKSPACE);

    expect(mocks.mailboxCalls).toBe(2);
    expect(items).toEqual([]); // the live PG answer (empty inbox), not the stale G: copy
    expect(channelPgBreakerState(T0 + 16_000).open).toBe(false);
  });

  test('inside the short trip the B16 contract holds: no PG probe, stale served, zero G: read', async () => {
    await warmThenCut(pgError('connect ECONNREFUSED 10.0.0.1:5432', 'ECONNREFUSED'));
    await manager.readInbox(MACHINE, 'all', undefined, WORKSPACE); // the host is gone

    now.mockReturnValue(T0 + 5_000);
    mocks.mailboxError = null; // PG would answer now
    const readdirSpy = vi.spyOn(fsp, 'readdir');
    const readFileSpy = vi.spyOn(fsp, 'readFile');

    const stale = await manager.readInbox(MACHINE, 'all', undefined, WORKSPACE);

    expect(mocks.mailboxCalls).toBe(1); // not probed
    expect(stale.map((i) => i.id)).toContain(FIXTURE);
    expect(inboxFsCalls({ readdir: readdirSpy as never, readFile: readFileSpy as never })).toBe(0);
  });

  test('control — the same cut answered by a seat fault keeps the 300 s trip', async () => {
    await warmThenCut(pgError('canceling statement due to statement timeout', '57014'));

    await manager.readInbox(MACHINE, 'all', undefined, WORKSPACE);

    // The host answers: nothing to recycle, and the historic trip stands.
    expect(mocks.recycled).toBe(0);
    const cut = channelPgBreakerState(T0);
    expect(cut.openUntilMs - T0).toBe(300_000);
    expect(cut.lastTripKind).toBe('seat-fault');

    // +16 s — this read is NOT a probe.
    now.mockReturnValue(T0 + 16_000);
    mocks.mailboxError = null;
    const stale = await manager.readInbox(MACHINE, 'all', undefined, WORKSPACE);

    expect(mocks.mailboxCalls).toBe(1);
    expect(stale.map((i) => i.id)).toContain(FIXTURE);
    expect(channelPgBreakerState(T0 + 16_000).open).toBe(true);
  });
});
