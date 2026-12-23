/**
 * roo-extensions#5639 — a message sent while PG is down falls back to a file.
 * The daemon's reconcile pass is the only thing that brings it to a recipient
 * reading PG. Under PG_PRIMARY the inbox cache is not built, and the pass used
 * to wait for that cache before opening files whose id carries no date: five
 * messages of 22/12 stayed undelivered while the store was back.
 *
 * The real reconcile runs here; only the store writer is doubled.
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';

const UNDATED_ID = 'ai01-c0400-re-po2025c1';

const store = vi.hoisted(() => ({ rows: new Map<string, unknown>() }));

vi.mock('@vibesync/core/utils/logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

vi.mock('../unified-store/writer-factory.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getUnifiedStoreWriter: () => ({
    listRooSyncMessageIds: async (sinceId: string) => [...store.rows.keys()].filter((id) => id >= sinceId),
    insertRooSyncMessage: async (row: { id: string }) => {
      store.rows.set(row.id, row);
    },
  }),
}));

import { MessageManager } from '../MessageManager.js';

const ENV = {
  ROOSYNC_MACHINE_ID: 'myia-po-2025',
  ROOSYNC_WORKSPACE_ID: 'CoursIA',
  UNIFIED_STORE_CHANNEL_READ_PG: '1',
  UNIFIED_STORE_CHANNEL_PG_PRIMARY: '1',
  UNIFIED_STORE_DUAL_WRITE: '1',
  UNIFIED_STORE_PG_URL: 'postgres://unit-test.invalid:5432/rsm',
};

describe('channel reconcile daemon — undated ids under PG_PRIMARY (roo-extensions#5639)', () => {
  let sharedPath: string;
  let manager: MessageManager;

  beforeEach(() => {
    store.rows.clear();
    sharedPath = mkdtempSync(join(tmpdir(), 'rsm-5639-'));
    for (const dir of ['inbox', 'sent', 'archive', 'locks']) {
      mkdirSync(join(sharedPath, 'messages', dir), { recursive: true });
    }
    for (const [key, value] of Object.entries(ENV)) vi.stubEnv(key, value);
    vi.stubEnv('ROOSYNC_SCAN_LOCK_DIR', join(sharedPath, 'messages', 'locks'));

    const message = {
      id: UNDATED_ID,
      from: 'myia-ai-01:CoursIA',
      to: 'myia-po-2025:CoursIA',
      subject: 'sent during a PG outage',
      body: 'body',
      priority: 'MEDIUM',
      status: 'unread',
      timestamp: '2026-12-22T12:59:21.000Z',
      tags: [],
    };
    for (const dir of ['inbox', 'sent']) {
      writeFileSync(join(sharedPath, 'messages', dir, `${UNDATED_ID}.json`), JSON.stringify(message), 'utf-8');
    }
    manager = new MessageManager(sharedPath);
  });

  afterEach(() => {
    manager.stopChannelReconcileDaemon();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    rmSync(sharedPath, { recursive: true, force: true });
  });

  /** Fires the daemon's first pass (60 s after start) and returns its result. */
  async function firstPass() {
    vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval', 'clearInterval'] });
    manager.startChannelReconcileDaemon(6, 7);
    vi.advanceTimersByTime(60_000);
    manager.stopChannelReconcileDaemon();
    vi.useRealTimers();
    await vi.waitFor(() => expect(manager.getChannelReconcileStatus().lastRun).not.toBeNull());
    const { result, error } = manager.getChannelReconcileStatus().lastRun!;
    expect(error).toBeUndefined();
    return result!;
  }

  test('the first pass delivers a file-only message whose id carries no date', async () => {
    const result = await firstPass();

    expect(result).toMatchObject({ status: 'ok', undatedCandidates: 1, undatedCapped: 0, reconciled: 1 });
    expect(store.rows.get(UNDATED_ID)).toMatchObject({ id: UNDATED_ID });
  });

  test('a seat that builds the file cache still waits for it', async () => {
    vi.stubEnv('UNIFIED_STORE_CHANNEL_PG_PRIMARY', '0');

    const result = await firstPass();

    expect(result).toMatchObject({ status: 'ok', undatedCandidates: 1, undatedCapped: 1, reconciled: 0 });
    expect(store.rows.size).toBe(0);
  });
});
