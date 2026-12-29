/**
 * roo-extensions#5782 — the messageId of an OUTGOING message is an idempotency
 * key. Under PG primary, "PG does not hold it" is a complete answer: the lookup
 * must not read G:, which would make every keyed send depend on a volume the
 * channel no longer writes to. PG silent → the historical file path.
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, promises as fsp } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { SharedStoreInaccessibleError } from '../../utils/shared-state-path.js';

const ME = 'myia-po-2024:roo-extensions';
const PEER = 'myia-ai-01:roo-extensions';
const KEY = 'ai01-key-5782';

const mocks = vi.hoisted(() => ({
  sharedPath: '',
  rows: new Map<string, Record<string, unknown>>(),
  pgDown: false,
  inserted: [] as Array<{ id: string }>,
}));

vi.mock('@vibesync/core/utils/logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

// Transport only: the lookup and the gates under test are the real ones.
vi.mock('../unified-store/roosync-channel-read.js', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    getChannelPgReader: () => ({
      getRooSyncMessageById: async (id: string) => {
        if (mocks.pgDown) throw new Error('syntax error at or near "stub"');
        return mocks.rows.get(id) ?? null;
      },
    }),
  };
});
vi.mock('../unified-store/roosync-channel-write.js', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    insertRooSyncMessagePrimary: async (message: { id: string }) => {
      mocks.inserted.push(message);
      return true;
    },
  };
});

import { MessageManager } from '../MessageManager.js';
import { mapMessageToRow } from '../unified-store/roosync-channel-dual-write.js';
import { resetChannelPgBreakerForTests } from '../unified-store/channel-pg-breaker.js';

const ENV = {
  ROOSYNC_MACHINE_ID: 'myia-po-2024',
  ROOSYNC_WORKSPACE_ID: 'roo-extensions',
  UNIFIED_STORE_CHANNEL_READ_PG: '1',
  UNIFIED_STORE_CHANNEL_PG_PRIMARY: '1',
  UNIFIED_STORE_DUAL_WRITE: '1',
  UNIFIED_STORE_PG_URL: 'postgres://unit-test.invalid:5432/rsm',
};

function message(id: string, from: string): any {
  return {
    id, from, to: 'myia-po-2025:roo-extensions', subject: 's', body: 'b',
    priority: 'MEDIUM', status: 'unread', timestamp: '2026-12-25T12:00:00.000Z', tags: [],
  };
}

/** Paths of the message files read so far. */
const filesRead = (spy: { mock: { calls: unknown[][] } }) =>
  spy.mock.calls.map((args) => String(args[0] ?? '')).filter((p) => p.endsWith(`${KEY}.json`));

let previousEnv: Record<string, string | undefined>;
let manager: MessageManager;

beforeEach(() => {
  previousEnv = Object.fromEntries(Object.keys(ENV).map((k) => [k, process.env[k]]));
  Object.assign(process.env, ENV);
  mocks.sharedPath = mkdtempSync(join(tmpdir(), 'msmkey-'));
  for (const sub of ['inbox', 'sent', 'archive']) mkdirSync(join(mocks.sharedPath, 'messages', sub), { recursive: true });
  mocks.rows.clear();
  mocks.pgDown = false;
  mocks.inserted.length = 0;
  resetChannelPgBreakerForTests();
  manager = new MessageManager(mocks.sharedPath, 50);
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const [k, v] of Object.entries(previousEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(mocks.sharedPath, { recursive: true, force: true });
});

describe('#5782 — outgoing messageId under PG primary', () => {
  test('PG says absent → null, and no G: path is read', async () => {
    const spy = vi.spyOn(fsp, 'readFile');
    expect(await manager.getMessage(KEY, ME, 'read', { outgoingKey: true })).toBeNull();
    expect(filesRead(spy as never)).toEqual([]);
  });

  test('a keyed send succeeds while G: does not answer', async () => {
    vi.spyOn(fsp, 'readFile').mockImplementation((() => new Promise(() => {})) as never);
    const sent = await manager.sendMessage(ME, PEER, 's', 'b', 'MEDIUM', undefined, undefined, undefined, { messageId: KEY });
    expect(sent.id).toBe(KEY);
    expect(mocks.inserted.map((m) => m.id)).toEqual([KEY]);
  });

  test('the sendMessage guard absorbs a duplicate that only PG holds', async () => {
    mocks.rows.set(KEY, mapMessageToRow(message(KEY, ME)) as never);
    const sent = await manager.sendMessage(ME, PEER, 's', 'b', 'MEDIUM', undefined, undefined, undefined, { messageId: KEY });
    expect(sent.timestamp).toBe('2026-12-25T12:00:00.000Z');
    expect(mocks.inserted).toEqual([]);
  });

  test('a key another sender already used → automatic id, the foreign row is not overwritten', async () => {
    mocks.rows.set(KEY, mapMessageToRow(message(KEY, PEER)) as never);
    const existing = await manager.getMessage(KEY, ME, 'read', { outgoingKey: true });
    expect(existing?.from).toBe(PEER);
    const sent = await manager.sendMessage(ME, PEER, 's', 'b', 'MEDIUM', undefined, undefined, undefined, { messageId: KEY });
    expect(sent.id).not.toBe(KEY);
  });

  test('PG silent → the file path answers as before', async () => {
    mocks.pgDown = true;
    writeFileSync(join(mocks.sharedPath, 'messages', 'sent', `${KEY}.json`), JSON.stringify(message(KEY, ME)), 'utf-8');
    expect((await manager.getMessage(KEY, ME, 'read', { outgoingKey: true }))?.id).toBe(KEY);
  });

  test('a message to READ keeps the G: probe on a PG miss', async () => {
    vi.spyOn(fsp, 'readFile').mockImplementation((() => new Promise(() => {})) as never);
    await expect(manager.getMessage(KEY, ME)).rejects.toBeInstanceOf(SharedStoreInaccessibleError);
  });
});
