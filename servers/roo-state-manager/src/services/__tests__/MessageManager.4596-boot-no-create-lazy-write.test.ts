/**
 * #4596 (option a — ai-01 decision, 01/12) — the BOOT case, unstubbed.
 *
 * The first witness (`MessageManager.4596-ensure-dirs-pg-primary.test.ts`)
 * forces the gate open with `UNIFIED_STORE_CHANNEL_PG_PRIMARY=1` and stubs the
 * PG insert. It proves the guard stops the creation when the gate says yes. It
 * does not prove the gate says yes at boot — and on a seat that depends on the
 * backfill marker it does not: the marker cache starts at `unknown`, the lookup
 * answers in the background, and `getMessageManager()` runs first
 * (`src/index.ts`: auto-archive daemon, then `initializeBackfillMarkers`).
 * Measured on web1, 01/12 12:1xZ: the four directories at every host boot.
 *
 * What this file pins — with NO mock of the gate, the marker, the writer or
 * the insert:
 *   1. boot, marker-dependent seat → nothing is created, whatever the marker
 *      reads (`unknown`, `complete` or `absent`);
 *   2. the first send goes to the files → `inbox/` and `sent/` are born at that
 *      write, and the write succeeds;
 *   3. same through the real fallback: gate open, the PG insert attempted for
 *      real and refused by the connection. That path was dead before this
 *      change: the writer's void insert resolves when every attempt is refused
 *      (`withRetry` discards the outcome), so the send read "sent" with no row
 *      and no file. The checked insert surfaces the refusal;
 *   4. outage end to end under the open gate: the send falls back to the
 *      files, archiving it lands on the files too;
 *   5. archiving a message that arrived by the file path: `archive/` is born at
 *      its own first write (the send path creates only `inbox/` and `sent/`);
 *   6. a gate closed EXPLICITLY (primary flag off, or dual write cut off) →
 *      the boot still creates the four directories;
 *   7. kill switch `UNIFIED_STORE_ENSURE_DIRS_GUARD=0` → the boot creates them.
 *
 * "Fresh process" is a fresh module registry (`vi.resetModules()` + dynamic
 * import): the marker cache and the writer singleton both live in module
 * scope, which is all a new host process starts from. The two seams the
 * production modules export for that (`resetBackfillMarkerCache`,
 * `resetWriterInstance`) are called as functions — neither fakes a result: the
 * marker reads `unknown` because nothing has read it yet.
 *
 * PG is REALLY unreachable: the URL points at a loopback port nobody listens
 * on. No stub decides the outcome of a send — the refused connection does, and
 * the writer's own metrics prove the attempts happened.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'fs';
import { createServer, type AddressInfo } from 'net';
import { join } from 'path';
import { tmpdir } from 'os';

type FreshBoot = {
  MessageManager: typeof import('../MessageManager.js').MessageManager;
  marker: typeof import('@vibesync/core/services/unified-store/pg-backfill-marker');
  writerFactory: typeof import('../unified-store/writer-factory.js');
  gate: typeof import('../unified-store/roosync-channel-write.js');
  PgUnifiedStoreWriter: typeof import('../unified-store/PgUnifiedStoreWriter.js').PgUnifiedStoreWriter;
};

const ENV_KEYS = [
  'ROOSYNC_MACHINE_ID',
  'ROOSYNC_WORKSPACE_ID',
  'UNIFIED_STORE_CHANNEL_PG_PRIMARY',
  'UNIFIED_STORE_DUAL_WRITE',
  'UNIFIED_STORE_PG_URL',
  'UNIFIED_STORE_ENSURE_DIRS_GUARD',
  'UNIFIED_STORE_CONNECT_TIMEOUT_MS',
] as const;

const FOUR_DIRS = [
  'messages',
  join('messages', 'inbox'),
  join('messages', 'sent'),
  join('messages', 'archive'),
];

let pgUrl: string;
let previousEnv: Record<string, string | undefined>;
let sharedPath: string;
let boot: FreshBoot | null = null;

/** A loopback port nobody listens on: bind, read the number, release. */
function freeLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => resolve(port));
    });
  });
}

/**
 * A fresh module registry — the state a new host process starts from: marker
 * cache at `unknown`, no writer built yet.
 */
async function freshBoot(): Promise<FreshBoot> {
  vi.resetModules();
  const marker = await import('@vibesync/core/services/unified-store/pg-backfill-marker');
  const writerFactory = await import('../unified-store/writer-factory.js');
  marker.resetBackfillMarkerCache();
  writerFactory.resetWriterInstance();
  const { MessageManager } = await import('../MessageManager.js');
  const gate = await import('../unified-store/roosync-channel-write.js');
  const { PgUnifiedStoreWriter } = await import('../unified-store/PgUnifiedStoreWriter.js');
  boot = { MessageManager, marker, writerFactory, gate, PgUnifiedStoreWriter };
  return boot;
}

function createdDirs(): string[] {
  return FOUR_DIRS.filter((rel) => existsSync(join(sharedPath, rel)));
}

function channelFile(dir: 'inbox' | 'sent' | 'archive', id: string): string {
  return join(sharedPath, 'messages', dir, `${id}.json`);
}

async function sendOne(manager: InstanceType<FreshBoot['MessageManager']>, subject: string) {
  const message = await manager.sendMessage('myia-web1', 'myia-ai-01', subject, 'written on the file path');
  for (const dir of ['inbox', 'sent'] as const) {
    const file = channelFile(dir, message.id);
    expect(existsSync(file), `${dir}/ file of ${message.id}`).toBe(true);
    expect(JSON.parse(readFileSync(file, 'utf-8')).id).toBe(message.id);
  }
  return message;
}

describe('#4596 option a — no channel directory at boot on a PG seat, born at the first write', () => {
  beforeAll(async () => {
    pgUrl = `postgres://unit:unit@127.0.0.1:${await freeLoopbackPort()}/rsm`;
  });

  beforeEach(() => {
    sharedPath = mkdtempSync(join(tmpdir(), 'rsm-4596-boot-'));
    previousEnv = {};
    for (const key of ENV_KEYS) previousEnv[key] = process.env[key];
    process.env.ROOSYNC_MACHINE_ID = 'myia-web1';
    process.env.ROOSYNC_WORKSPACE_ID = 'roo-extensions';
    // The seat of the measure: PG configured (URL set, dual write not cut
    // off — it defaults ON with a URL), no explicit primary flag.
    process.env.UNIFIED_STORE_PG_URL = pgUrl;
    process.env.UNIFIED_STORE_CHANNEL_PG_PRIMARY = '';
    process.env.UNIFIED_STORE_DUAL_WRITE = '';
    delete process.env.UNIFIED_STORE_ENSURE_DIRS_GUARD;
    process.env.UNIFIED_STORE_CONNECT_TIMEOUT_MS = '1000';
  });

  afterEach(async () => {
    // End what the test opened — a real pool, really ended. Best-effort: a
    // teardown failure must not mask the assertion that matters.
    if (boot) {
      try {
        await boot.writerFactory.getUnifiedStoreWriter().close();
      } catch {
        /* already closed, or never connected */
      }
    }
    boot = null;
    for (const key of ENV_KEYS) {
      const value = previousEnv[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(sharedPath, { recursive: true, force: true });
  });

  afterAll(() => {
    vi.resetModules();
  });

  test.each(['unknown', 'complete', 'absent'] as const)(
    'boot: PG seat, no explicit flag, marker %s → the constructor creates nothing',
    async (markerState) => {
      const { MessageManager, marker, gate } = await freshBoot();
      expect(gate.isChannelPgWritable()).toBe(true); // PG is configured on this seat
      if (markerState !== 'unknown') marker.setBackfillMarkerState('channel', markerState);
      expect(marker.getBackfillMarkerState('channel')).toBe(markerState); // the premise, read not assumed
      if (markerState === 'unknown') {
        // Why the first witness could not see the defect: at boot the boolean
        // gate says "closed" — it waits for the marker. The guard was right,
        // the question it asked was the wrong one at boot.
        expect(gate.isChannelPgPrimary()).toBe(false);
      }

      const manager = new MessageManager(sharedPath);

      expect(manager.bootstrapStatus).toBe('ensured');
      expect(createdDirs()).toEqual([]);
    },
  );

  test('first send on that seat: inbox/ and sent/ are born at the write, and the write succeeds', async () => {
    const { MessageManager } = await freshBoot();
    const manager = new MessageManager(sharedPath);
    expect(createdDirs()).toEqual([]); // the precondition: nothing at boot

    const message = await sendOne(manager, 'boot, first send');

    expect(existsSync(join(sharedPath, 'messages', 'archive'))).toBe(false);
    expect(createdDirs()).toEqual(['messages', join('messages', 'inbox'), join('messages', 'sent')]);
    expect(message.id).toBeTruthy();
  });

  test('real fallback: gate open, PG refused → the write lands on the files and creates its directories', async () => {
    process.env.UNIFIED_STORE_CHANNEL_PG_PRIMARY = '1';
    const { MessageManager, gate, writerFactory, PgUnifiedStoreWriter } = await freshBoot();
    expect(gate.isChannelPgPrimary()).toBe(true); // the gate says yes: the insert WILL be attempted
    const manager = new MessageManager(sharedPath);
    expect(createdDirs()).toEqual([]);

    // With the gate open, the file writes are reached only when the insert
    // reports that it did not commit — and the writer is the real PG one, so
    // a Null no-op cannot "succeed" in its place.
    const writer = writerFactory.getUnifiedStoreWriter();
    expect(writer).toBeInstanceOf(PgUnifiedStoreWriter);

    const message = await sendOne(manager, 'gate open, PG refused');

    // The refusal happened for real: attempts were made, none reached PG.
    const metrics = (writer as InstanceType<typeof PgUnifiedStoreWriter>).getMetrics();
    expect(metrics.upsertsFailed).toBeGreaterThan(0);
    expect(metrics.upsertsSuccess).toBe(0);
    expect(existsSync(join(sharedPath, 'messages', 'archive'))).toBe(false);
    expect(createdDirs()).toEqual(['messages', join('messages', 'inbox'), join('messages', 'sent')]);
    expect(message.id).toBeTruthy();
  });

  test('outage end to end, gate open: the send falls back to the files, archiving it lands on the files too', async () => {
    process.env.UNIFIED_STORE_CHANNEL_PG_PRIMARY = '1';
    const { MessageManager, gate } = await freshBoot();
    expect(gate.isChannelPgPrimary()).toBe(true);
    const manager = new MessageManager(sharedPath);
    const message = await sendOne(manager, 'gate open, PG refused, then archived');
    expect(existsSync(join(sharedPath, 'messages', 'archive'))).toBe(false);

    // The archive transition asks PG first (gate open): that lookup is
    // refused for real too, the row is unknown, the file path takes over —
    // and `archive/` is born at that write.
    await expect(manager.archiveMessage(message.id)).resolves.toBe(true);

    expect(JSON.parse(readFileSync(channelFile('archive', message.id), 'utf-8')).id).toBe(message.id);
    expect(existsSync(channelFile('inbox', message.id))).toBe(false);
  });

  test('archive after a send on the file path: archive/ is born at that write', async () => {
    const { MessageManager } = await freshBoot();
    const manager = new MessageManager(sharedPath);
    const message = await sendOne(manager, 'to archive');
    expect(existsSync(join(sharedPath, 'messages', 'archive'))).toBe(false); // the send created no archive/

    await expect(manager.archiveMessage(message.id)).resolves.toBe(true);

    expect(JSON.parse(readFileSync(channelFile('archive', message.id), 'utf-8')).id).toBe(message.id);
    expect(existsSync(channelFile('inbox', message.id))).toBe(false);
  });

  test.each([
    ['the primary flag explicitly off', 'UNIFIED_STORE_CHANNEL_PG_PRIMARY', '0'],
    ['dual write cut off', 'UNIFIED_STORE_DUAL_WRITE', '0'],
  ])('gate closed explicitly (%s): the boot still creates the four directories', async (_label, key, value) => {
    process.env[key] = value;
    const { MessageManager } = await freshBoot();

    const manager = new MessageManager(sharedPath);

    expect(manager.bootstrapStatus).toBe('ensured');
    expect(createdDirs()).toEqual(FOUR_DIRS);
  });

  test('kill switch UNIFIED_STORE_ENSURE_DIRS_GUARD=0: the boot creates them on a PG seat', async () => {
    process.env.UNIFIED_STORE_ENSURE_DIRS_GUARD = '0';
    const { MessageManager, marker } = await freshBoot();
    expect(marker.getBackfillMarkerState('channel')).toBe('unknown');

    const manager = new MessageManager(sharedPath);

    expect(manager.bootstrapStatus).toBe('ensured');
    expect(createdDirs()).toEqual(FOUR_DIRS);
  });
});
