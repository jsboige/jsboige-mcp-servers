/**
 * Tests for the RooSync channel PG-primary WRITE path (#3151 Phase D).
 *
 * Covers the Phase D-1 contract:
 *   - gate: UNIFIED_STORE_CHANNEL_PG_PRIMARY implies the read gate
 *     (a machine that stops writing GDrive must not keep reading it primary)
 *   - sendMessage: PG insert success → NO GDrive files; PG failure →
 *     GDrive fallback (the send is never lost)
 *   - markAsRead / archiveMessage / amendMessage / destroyMessage: mutation
 *     against a PG-loaded row, same guards as the file path; PG miss →
 *     legacy file path; PG failure → file path
 *   - retention purge: opt-in window, transactional writer SQL shape
 *
 * Factories are mocked so no Postgres is needed; the concrete writer's SQL
 * is asserted against captured query text (same pattern as
 * unified-store-writer.test.ts).
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Message } from '../../MessageManager.js';
import type { RooSyncMessageRow } from '../types.js';
import type { UnifiedStoreWriteOutcome } from '../UnifiedStoreWriter.js';
import { join } from 'path';
import { tmpdir } from 'os';
import { existsSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'fs';

// ─── Writer factory mock (module scope: vi.mock factories are hoisted) ──

// #4596 option a: the PG-primary send reads the CHECKED insert. The legacy
// void method resolves on retry exhaustion (it never throws — withRetry
// discards the outcome), so a rejection was a failure shape production never
// produces: these tests pin the shapes the real writer returns.
const WRITTEN: UnifiedStoreWriteOutcome = { ok: true, reason: 'written' };
const EXHAUSTED: UnifiedStoreWriteOutcome = { ok: false, reason: 'exhausted', detail: 'connect ECONNREFUSED' };
const mockInsertRooSyncMessageChecked = vi.fn().mockResolvedValue(WRITTEN);
// #4131 B9: returns rowCount (Promise<number>) — 0 means the UPDATE matched no row.
const mockUpdateRooSyncMessage = vi.fn().mockResolvedValue(1);
const mockDeleteRooSyncAttachment = vi.fn().mockResolvedValue(undefined);
const mockPurgeArchivedRooSyncMessages = vi.fn().mockResolvedValue(0);

vi.mock('../writer-factory.js', () => ({
  getUnifiedStoreWriter: () => ({
    insertRooSyncMessageChecked: mockInsertRooSyncMessageChecked,
    updateRooSyncMessage: mockUpdateRooSyncMessage,
    deleteRooSyncAttachment: mockDeleteRooSyncAttachment,
    purgeArchivedRooSyncMessages: mockPurgeArchivedRooSyncMessages,
  }),
  resetWriterInstance: vi.fn(),
}));

// ─── Reader factory mock ────────────────────────────────────────────

const mockGetRooSyncMessageById = vi.fn().mockResolvedValue(null);

vi.mock('../reader-factory.js', () => ({
  getUnifiedStoreReader: () => ({
    isNull: () => false,
    getRooSyncMessageById: mockGetRooSyncMessageById,
    getRooSyncMailbox: vi.fn().mockResolvedValue([]),
  }),
  resetReaderInstance: vi.fn(),
}));

// ─── pg mock (SQL shape assertions on the concrete writer) ──────────

const mockQuery = vi.fn().mockResolvedValue({ rows: [] });
const mockConnect = vi.fn().mockResolvedValue({ query: mockQuery, release: vi.fn() });
const mockPool = { on: vi.fn(), connect: mockConnect, query: mockQuery, end: vi.fn() };

vi.mock('pg', () => ({ default: { Pool: vi.fn(() => mockPool) } }));

// Import AFTER the factory mocks are registered.
import {
  isChannelPgPrimary,
  isChannelPgPrimaryConfigured,
  insertRooSyncMessagePrimary,
  updateRooSyncMessagePrimary,
  destroyRooSyncMessageInStore,
  purgeArchivedChannelMessages,
} from '../roosync-channel-write.js';
import { getChannelPgReader } from '../roosync-channel-read.js';
import {
  resetBackfillMarkerCache,
  getBackfillMarkerState,
  setBackfillMarkerState,
} from '@vibesync/core/services/unified-store/pg-backfill-marker';
import { PgUnifiedStoreWriter } from '../PgUnifiedStoreWriter.js';
import { MessageManager } from '../../MessageManager.js';

vi.unmock('fs');
vi.unmock('fs/promises');

// ─── Helpers ─────────────────────────────────────────────────────────

function sampleRow(overrides?: Partial<RooSyncMessageRow>): RooSyncMessageRow {
  return {
    id: 'msg-20260823T100000-aaaaaa',
    thread_id: null,
    from_machine: 'myia-po-2023',
    from_workspace: 'roo-extensions',
    to_machine: 'myia-ai-01',
    to_workspace: '',
    subject: '[TASK] test',
    body: 'Contenu de test',
    priority: 'HIGH',
    status: 'unread',
    tags: [],
    attachment_refs: [],
    created_at: '2026-08-23T10:00:00.000Z',
    reply_to: null,
    read_by: [],
    read_by_workspace: [],
    options: {},
    ...overrides,
  };
}

function withPrimaryGate(fn: () => void | Promise<void>): () => Promise<void> {
  return async () => {
    process.env.UNIFIED_STORE_CHANNEL_PG_PRIMARY = '1';
    process.env.UNIFIED_STORE_PG_URL = 'postgres://t:t@localhost:5432/x';
    // Factory condition for a real PgUnifiedStoreWriter — the gate requires it
    // (Null-writer guard, review #1030).
    process.env.UNIFIED_STORE_DUAL_WRITE = '1';
    try {
      await fn();
    } finally {
      delete process.env.UNIFIED_STORE_CHANNEL_PG_PRIMARY;
      delete process.env.UNIFIED_STORE_PG_URL;
      delete process.env.UNIFIED_STORE_DUAL_WRITE;
      delete process.env.UNIFIED_STORE_CHANNEL_READ_PG;
    }
  };
}

// ─── Gate ────────────────────────────────────────────────────────────

describe('isChannelPgPrimary (env gate)', () => {
  afterEach(() => {
    delete process.env.UNIFIED_STORE_CHANNEL_PG_PRIMARY;
    delete process.env.UNIFIED_STORE_PG_URL;
    delete process.env.UNIFIED_STORE_DUAL_WRITE;
    // A fresh 'absent' state (never 'unknown') so no gate call in the next
    // test triggers a live marker lookup.
    setBackfillMarkerState('channel', 'absent');
  });

  test('flag off → false', () => {
    // #4131: "flag off" is the explicit kill-switch now — the ABSENCE of the
    // flag means "follow the default", i.e. ON when a PG URL is configured.
    process.env.UNIFIED_STORE_CHANNEL_PG_PRIMARY = '0';
    process.env.UNIFIED_STORE_DUAL_WRITE = '0';
    expect(isChannelPgPrimary()).toBe(false);
  });

  test('flag unset + no PG URL → false (a seat without PG sees no change)', () => {
    delete process.env.UNIFIED_STORE_CHANNEL_PG_PRIMARY;
    delete process.env.UNIFIED_STORE_PG_URL;
    delete process.env.UNIFIED_STORE_DUAL_WRITE;
    expect(isChannelPgPrimary()).toBe(false);
  });

  test('flag unset + PG URL + NO backfill marker → false (GDrive path, under-show protection)', () => {
    // #4131 + review ms#1540: PG may only become the primary surface once the
    // backfill wrote its completeness marker — otherwise a PG-primary seat
    // stops writing GDrive while its history is still only in GDrive, and
    // those messages become invisible to every reader.
    delete process.env.UNIFIED_STORE_CHANNEL_PG_PRIMARY;
    process.env.UNIFIED_STORE_PG_URL = 'postgres://t:t@localhost:5432/x';
    delete process.env.UNIFIED_STORE_DUAL_WRITE;
    setBackfillMarkerState('channel', 'absent');
    expect(isChannelPgPrimary()).toBe(false);
  });

  test('flag unset + PG URL + backfill marker → true (default-on, gated on DATA)', () => {
    delete process.env.UNIFIED_STORE_CHANNEL_PG_PRIMARY;
    process.env.UNIFIED_STORE_PG_URL = 'postgres://t:t@localhost:5432/x';
    delete process.env.UNIFIED_STORE_DUAL_WRITE;
    setBackfillMarkerState('channel', 'complete');
    expect(isChannelPgPrimary()).toBe(true);
  });

  test('flag on without PG URL → false', () => {
    process.env.UNIFIED_STORE_CHANNEL_PG_PRIMARY = '1';
    delete process.env.UNIFIED_STORE_PG_URL;
    expect(isChannelPgPrimary()).toBe(false);
  });

  test('flag on + URL + DUAL_WRITE (real writer config) → true', () => {
    process.env.UNIFIED_STORE_CHANNEL_PG_PRIMARY = '1';
    process.env.UNIFIED_STORE_PG_URL = 'postgres://t:t@localhost:5432/x';
    process.env.UNIFIED_STORE_DUAL_WRITE = '1';
    expect(isChannelPgPrimary()).toBe(true);
  });

  // Review #1030 blocker — regression: PG_PRIMARY + PG_URL WITHOUT
  // DUAL_WRITE hands back the Null writer, whose writes are silent no-ops.
  // That config must NOT activate the PG-primary path (it would skip GDrive
  // and lose the message with zero signal).
  // #4131: DUAL_WRITE now DEFAULTS ON wherever a PG URL is configured, so
  // the Null-writer config is expressed by the explicit kill-switch '0'.
  test('flag on + URL but DUAL_WRITE killed (Null writer) → false', () => {
    process.env.UNIFIED_STORE_CHANNEL_PG_PRIMARY = '1';
    process.env.UNIFIED_STORE_PG_URL = 'postgres://t:t@localhost:5432/x';
    process.env.UNIFIED_STORE_DUAL_WRITE = '0';
    expect(isChannelPgPrimary()).toBe(false);
  });

  test(
    'write-primary gate implies the READ gate (getChannelPgReader non-null)',
    withPrimaryGate(() => {
      // UNIFIED_STORE_CHANNEL_READ_PG deliberately NOT set
      delete process.env.UNIFIED_STORE_CHANNEL_READ_PG;
      expect(getChannelPgReader()).not.toBeNull();
    })
  );
});

// ─── Boot guard predicate (#4596 option a) ────────────────────────────

describe('isChannelPgPrimaryConfigured (the question the BOOT asks — #4596 option a)', () => {
  afterEach(() => {
    delete process.env.UNIFIED_STORE_CHANNEL_PG_PRIMARY;
    delete process.env.UNIFIED_STORE_PG_URL;
    delete process.env.UNIFIED_STORE_DUAL_WRITE;
    setBackfillMarkerState('channel', 'absent');
  });

  // The defect in one assertion: on a marker-dependent seat the boolean gate
  // reads FALSE at boot (marker cache `unknown`, lookup answers in the
  // background), so a guard phrased on it created the four directories at
  // every host start. The config predicate reads TRUE there.
  test('boot on a marker-dependent PG seat: the call-time gate is closed, the config predicate is not', () => {
    delete process.env.UNIFIED_STORE_CHANNEL_PG_PRIMARY;
    process.env.UNIFIED_STORE_PG_URL = 'postgres://t:t@localhost:5432/x';
    delete process.env.UNIFIED_STORE_DUAL_WRITE;
    resetBackfillMarkerCache();

    expect(getBackfillMarkerState('channel')).toBe('unknown');
    expect(isChannelPgPrimary()).toBe(false);
    expect(isChannelPgPrimaryConfigured()).toBe(true);
  });

  test.each(['complete', 'absent'] as const)('marker %s: PG configured → true (the marker does not decide the boot)', (markerState) => {
    delete process.env.UNIFIED_STORE_CHANNEL_PG_PRIMARY;
    process.env.UNIFIED_STORE_PG_URL = 'postgres://t:t@localhost:5432/x';
    delete process.env.UNIFIED_STORE_DUAL_WRITE;
    setBackfillMarkerState('channel', markerState);
    expect(isChannelPgPrimaryConfigured()).toBe(true);
  });

  test('primary flag explicitly on → true', () => {
    process.env.UNIFIED_STORE_CHANNEL_PG_PRIMARY = '1';
    process.env.UNIFIED_STORE_PG_URL = 'postgres://t:t@localhost:5432/x';
    process.env.UNIFIED_STORE_DUAL_WRITE = '1';
    expect(isChannelPgPrimaryConfigured()).toBe(true);
  });

  // A gate closed EXPLICITLY is a seat whose files ARE the persistence path:
  // the boot keeps creating the four directories there.
  test.each(['0', 'false', 'off', 'disabled'])(
    'primary flag explicitly off (%s) → false: the files are the persistence path',
    (value) => {
      process.env.UNIFIED_STORE_CHANNEL_PG_PRIMARY = value;
      process.env.UNIFIED_STORE_PG_URL = 'postgres://t:t@localhost:5432/x';
      delete process.env.UNIFIED_STORE_DUAL_WRITE;
      expect(isChannelPgPrimaryConfigured()).toBe(false);
    }
  );

  test('dual write cut off (Null writer) → false', () => {
    delete process.env.UNIFIED_STORE_CHANNEL_PG_PRIMARY;
    process.env.UNIFIED_STORE_PG_URL = 'postgres://t:t@localhost:5432/x';
    process.env.UNIFIED_STORE_DUAL_WRITE = '0';
    expect(isChannelPgPrimaryConfigured()).toBe(false);
  });

  test('no PG URL → false (a seat without PG sees no change)', () => {
    delete process.env.UNIFIED_STORE_CHANNEL_PG_PRIMARY;
    delete process.env.UNIFIED_STORE_PG_URL;
    delete process.env.UNIFIED_STORE_DUAL_WRITE;
    expect(isChannelPgPrimaryConfigured()).toBe(false);
  });
});

// ─── MessageManager PG-primary behaviors ─────────────────────────────

describe('MessageManager PG-primary write path', () => {
  let testPath: string;
  let messageManager: MessageManager;

  beforeEach(() => {
    vi.clearAllMocks();
    mockInsertRooSyncMessageChecked.mockResolvedValue(WRITTEN);
    mockUpdateRooSyncMessage.mockResolvedValue(undefined);
    mockGetRooSyncMessageById.mockResolvedValue(null);
    testPath = join(tmpdir(), `rsm-pg-primary-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    // #3459: the store root must pre-exist — the constructor no longer
    // auto-creates it (fail-closed bootstrap).
    mkdirSync(testPath, { recursive: true });
    messageManager = new MessageManager(testPath);
  });

  afterEach(() => {
    if (existsSync(testPath)) rmSync(testPath, { recursive: true, force: true });
  });

  function writeInboxFile(message: Message): void {
    mkdirSync(join(testPath, 'messages/inbox'), { recursive: true });
    writeFileSync(join(testPath, 'messages/inbox', `${message.id}.json`), JSON.stringify(message, null, 2));
  }

  // ── sendMessage ──

  test(
    'send: PG insert success → no GDrive files, message returned',
    withPrimaryGate(async () => {
      const sent = await messageManager.sendMessage(
        'myia-po-2023:roo-extensions', 'myia-ai-01', '[TASK]', 'body'
      );
      expect(sent.id).toMatch(/^msg-/);
      expect(mockInsertRooSyncMessageChecked).toHaveBeenCalledTimes(1);
      expect(existsSync(join(testPath, 'messages/inbox', `${sent.id}.json`))).toBe(false);
      expect(existsSync(join(testPath, 'messages/sent', `${sent.id}.json`))).toBe(false);
    })
  );

  test(
    'send: PG insert not committed (retries exhausted — the real writer never throws) → GDrive fallback, files written',
    withPrimaryGate(async () => {
      mockInsertRooSyncMessageChecked.mockResolvedValue(EXHAUSTED);
      const sent = await messageManager.sendMessage(
        'myia-po-2023:roo-extensions', 'myia-ai-01', '[TASK]', 'body'
      );
      expect(existsSync(join(testPath, 'messages/inbox', `${sent.id}.json`))).toBe(true);
      expect(existsSync(join(testPath, 'messages/sent', `${sent.id}.json`))).toBe(true);
    })
  );

  test('send: gate off → GDrive files written (Phase A behavior)', async () => {
    const sent = await messageManager.sendMessage(
      'myia-po-2023:roo-extensions', 'myia-ai-01', '[TASK]', 'body'
    );
    expect(existsSync(join(testPath, 'messages/inbox', `${sent.id}.json`))).toBe(true);
  });

  // ── markAsRead ──

  test(
    'markAsRead: PG row → targeted status flip + options persisted, no file',
    withPrimaryGate(async () => {
      mockGetRooSyncMessageById.mockResolvedValue(sampleRow());
      const ok = await messageManager.markAsRead('msg-20260823T100000-aaaaaa', 'myia-ai-01');
      expect(ok).toBe(true);
      expect(mockUpdateRooSyncMessage).toHaveBeenCalledWith(
        'msg-20260823T100000-aaaaaa',
        expect.objectContaining({ status: 'read' })
      );
      const fields = mockUpdateRooSyncMessage.mock.calls[0][1];
      expect(fields.read_at).toBeDefined();
      expect(fields.options).toBeDefined();
      expect(fields.options.acknowledged_at).toHaveProperty('myia-ai-01');
      expect(existsSync(join(testPath, 'messages/inbox', 'msg-20260823T100000-aaaaaa.json'))).toBe(false);
    })
  );

  test(
    'markAsRead: broadcast → read_by mirrored, global status untouched',
    withPrimaryGate(async () => {
      mockGetRooSyncMessageById.mockResolvedValue(
        sampleRow({ to_machine: 'all', to_workspace: '' })
      );
      const ok = await messageManager.markAsRead('msg-20260823T100000-aaaaaa', 'myia-ai-01');
      expect(ok).toBe(true);
      const fields = mockUpdateRooSyncMessage.mock.calls[0][1];
      expect(fields.read_by).toEqual(['myia-ai-01']);
      expect(fields.status).toBeUndefined();
    })
  );

  test(
    'markAsRead: machine-wide row + workspace reader → read_by_workspace, global status untouched',
    withPrimaryGate(async () => {
      // The write half of the #3151 divergence: on a machine-wide row a
      // workspace reader must NOT flip the global status — that hides the row
      // from every sibling workspace on the next PG read (#3960). The test
      // above covers the workspace-less reader, which keeps the global flip.
      mockGetRooSyncMessageById.mockResolvedValue(sampleRow());
      const ok = await messageManager.markAsRead(
        'msg-20260823T100000-aaaaaa',
        'myia-ai-01:roo-extensions'
      );
      expect(ok).toBe(true);
      const fields = mockUpdateRooSyncMessage.mock.calls[0][1];
      expect(fields.read_by_workspace).toEqual(['myia-ai-01:roo-extensions']);
      expect(fields.status).toBeUndefined();
    })
  );

  test(
    'markAsRead: denied (reader not recipient) → false, no update',
    withPrimaryGate(async () => {
      mockGetRooSyncMessageById.mockResolvedValue(sampleRow());
      const ok = await messageManager.markAsRead('msg-20260823T100000-aaaaaa', 'myia-web1');
      expect(ok).toBe(false);
      expect(mockUpdateRooSyncMessage).not.toHaveBeenCalled();
    })
  );

  test(
    'markAsRead: PG update failure → GDrive file fallback',
    withPrimaryGate(async () => {
      mockGetRooSyncMessageById.mockResolvedValue(sampleRow());
      mockUpdateRooSyncMessage.mockRejectedValue(new Error('PG down'));
      writeInboxFile({
        id: 'msg-20260823T100000-aaaaaa',
        from: 'myia-po-2023:roo-extensions',
        to: 'myia-ai-01',
        subject: 's', body: 'b', priority: 'MEDIUM',
        timestamp: '2026-08-23T10:00:00.000Z', status: 'unread',
      });
      const ok = await messageManager.markAsRead('msg-20260823T100000-aaaaaa', 'myia-ai-01');
      expect(ok).toBe(true);
      const onDisk = JSON.parse(
        readFileSync(join(testPath, 'messages/inbox', 'msg-20260823T100000-aaaaaa.json'), 'utf-8')
      );
      expect(onDisk.status).toBe('read');
    })
  );

  // ── archiveMessage ──

  test(
    'archive: PG row → status+archived_at update, idempotent on archived row',
    withPrimaryGate(async () => {
      mockGetRooSyncMessageById.mockResolvedValue(sampleRow());
      const ok = await messageManager.archiveMessage('msg-20260823T100000-aaaaaa');
      expect(ok).toBe(true);
      expect(mockUpdateRooSyncMessage).toHaveBeenCalledWith(
        'msg-20260823T100000-aaaaaa',
        expect.objectContaining({ status: 'archived' })
      );

      mockUpdateRooSyncMessage.mockClear();
      mockGetRooSyncMessageById.mockResolvedValue(sampleRow({ status: 'archived' }));
      const again = await messageManager.archiveMessage('msg-20260823T100000-aaaaaa');
      expect(again).toBe(true);
      expect(mockUpdateRooSyncMessage).not.toHaveBeenCalled();
    })
  );

  test(
    'archive: PG row unknown → legacy file path',
    withPrimaryGate(async () => {
      mockGetRooSyncMessageById.mockResolvedValue(null);
      writeInboxFile({
        id: 'msg-legacy',
        from: 'myia-po-2023:roo-extensions',
        to: 'myia-ai-01',
        subject: 's', body: 'b', priority: 'MEDIUM',
        timestamp: '2026-08-23T10:00:00.000Z', status: 'read',
      });
      const ok = await messageManager.archiveMessage('msg-legacy');
      expect(ok).toBe(true);
      expect(existsSync(join(testPath, 'messages/archive', 'msg-legacy.json'))).toBe(true);
      expect(existsSync(join(testPath, 'messages/inbox', 'msg-legacy.json'))).toBe(false);
    })
  );

  // ── amendMessage ──

  test(
    'amend: PG row → body + options persisted',
    withPrimaryGate(async () => {
      mockGetRooSyncMessageById.mockResolvedValue(sampleRow());
      const result = await messageManager.amendMessage(
        'msg-20260823T100000-aaaaaa',
        'myia-po-2023:roo-extensions',
        'nouveau corps',
        'typo'
      );
      expect(result.success).toBe(true);
      expect(mockUpdateRooSyncMessage).toHaveBeenCalledWith(
        'msg-20260823T100000-aaaaaa',
        expect.objectContaining({ body: 'nouveau corps' })
      );
      const fields = mockUpdateRooSyncMessage.mock.calls[0][1];
      expect(fields.options.metadata).toMatchObject({
        amended: true,
        amendment_reason: 'typo',
        original_content: 'Contenu de test',
      });
    })
  );

  test(
    'amend: PG row already read → same error as the file path',
    withPrimaryGate(async () => {
      mockGetRooSyncMessageById.mockResolvedValue(sampleRow({ status: 'read' }));
      await expect(
        messageManager.amendMessage('msg-20260823T100000-aaaaaa', 'myia-po-2023:roo-extensions', 'x')
      ).rejects.toThrow(/déjà lu ou archivé/);
      expect(mockUpdateRooSyncMessage).not.toHaveBeenCalled();
    })
  );

  test(
    'amend: PG row, sender mismatch → permission error',
    withPrimaryGate(async () => {
      mockGetRooSyncMessageById.mockResolvedValue(sampleRow());
      await expect(
        messageManager.amendMessage('msg-20260823T100000-aaaaaa', 'myia-web1', 'x')
      ).rejects.toThrow(/Permission refusée/);
      expect(mockUpdateRooSyncMessage).not.toHaveBeenCalled();
    })
  );

  // ── updateMessageAttachments (#3270) ──

  test(
    'updateMessageAttachments: PG update failure, no GDrive file → false (refs lost)',
    withPrimaryGate(async () => {
      // PG-primary send → no files; the PG row is the only place the refs
      // can live. Its update failing means they are persisted NOWHERE.
      const sent = await messageManager.sendMessage(
        'myia-po-2023:roo-extensions', 'myia-ai-01', '[TASK]', 'body'
      );
      mockUpdateRooSyncMessage.mockRejectedValue(new Error('PG down'));
      const persisted = await messageManager.updateMessageAttachments(sent.id, [
        { uuid: 'u1', filename: 'secret.env', sizeBytes: 12 },
      ]);
      expect(persisted).toBe(false);
      expect(mockUpdateRooSyncMessage).toHaveBeenCalledWith(sent.id, {
        attachment_refs: [{ uuid: 'u1', filename: 'secret.env', sizeBytes: 12 }],
      });
    })
  );

  test(
    'updateMessageAttachments: PG update success → true',
    withPrimaryGate(async () => {
      const sent = await messageManager.sendMessage(
        'myia-po-2023:roo-extensions', 'myia-ai-01', '[TASK]', 'body'
      );
      const persisted = await messageManager.updateMessageAttachments(sent.id, [
        { uuid: 'u1', filename: 'a.txt', sizeBytes: 3 },
      ]);
      expect(persisted).toBe(true);
    })
  );

  test(
    'updateMessageAttachments: PG failure but GDrive fallback files carry the refs → true (degraded, not lost)',
    withPrimaryGate(async () => {
      // Send-time PG failure → GDrive fallback files exist. The refs update
      // failing on PG again is a mirror miss, not a loss: the files carry them.
      mockInsertRooSyncMessageChecked.mockResolvedValue(EXHAUSTED);
      mockUpdateRooSyncMessage.mockRejectedValue(new Error('PG down'));
      const sent = await messageManager.sendMessage(
        'myia-po-2023:roo-extensions', 'myia-ai-01', '[TASK]', 'body'
      );
      const persisted = await messageManager.updateMessageAttachments(sent.id, [
        { uuid: 'u1', filename: 'a.txt', sizeBytes: 3 },
      ]);
      expect(persisted).toBe(true);
      const onDisk = JSON.parse(
        readFileSync(join(testPath, 'messages/inbox', `${sent.id}.json`), 'utf-8')
      );
      expect(onDisk.attachments).toEqual([{ uuid: 'u1', filename: 'a.txt', sizeBytes: 3 }]);
    })
  );

  // ── destroyMessage ──

  test(
    'destroy: PG row with attachments → payloads purged then destroyed stamp',
    withPrimaryGate(async () => {
      mockGetRooSyncMessageById.mockResolvedValue(
        sampleRow({
          attachment_refs: [
            { uuid: 'u1', filename: 'a.txt', sizeBytes: 3 },
            { uuid: 'u2', filename: 'b.txt', sizeBytes: 4 },
          ],
        })
      );
      const ok = await messageManager.destroyMessage('msg-20260823T100000-aaaaaa', 'ttl_expired');
      expect(ok).toBe(true);
      expect(mockDeleteRooSyncAttachment).toHaveBeenCalledTimes(2);
      const updateCall = mockUpdateRooSyncMessage.mock.calls.find(
        (c) => c[1].destroyed_at !== undefined
      );
      expect(updateCall).toBeDefined();
      expect(updateCall![1].body).toBe('[DESTROYED]');
      expect(updateCall![1].destroyed_reason).toBe('ttl_expired');
    })
  );

  test(
    'destroy: already destroyed PG row → idempotent true, no writes',
    withPrimaryGate(async () => {
      mockGetRooSyncMessageById.mockResolvedValue(
        sampleRow({ destroyed_at: '2026-08-23T11:00:00.000Z' })
      );
      const ok = await messageManager.destroyMessage('msg-20260823T100000-aaaaaa', 'ttl_expired');
      expect(ok).toBe(true);
      expect(mockUpdateRooSyncMessage).not.toHaveBeenCalled();
      expect(mockDeleteRooSyncAttachment).not.toHaveBeenCalled();
    })
  );

  // ── retention ──

  test(
    'purgeArchivedFromStore: delegates the retention window to the writer',
    withPrimaryGate(async () => {
      mockPurgeArchivedRooSyncMessages.mockResolvedValue(7);
      const purged = await messageManager.purgeArchivedFromStore(90);
      expect(purged).toBe(7);
      expect(mockPurgeArchivedRooSyncMessages).toHaveBeenCalledWith(90);
    })
  );
});

// ─── Module-level helpers ────────────────────────────────────────────

describe('roosync-channel-write helpers (failure contract)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.UNIFIED_STORE_CHANNEL_PG_PRIMARY = '1';
    process.env.UNIFIED_STORE_PG_URL = 'postgres://t:t@localhost:5432/x';
  });
  afterEach(() => {
    delete process.env.UNIFIED_STORE_CHANNEL_PG_PRIMARY;
    delete process.env.UNIFIED_STORE_PG_URL;
  });

  test('insertRooSyncMessagePrimary resolves true when the row is written', async () => {
    mockInsertRooSyncMessageChecked.mockResolvedValue(WRITTEN);
    const message: Message = {
      id: 'msg-1', from: 'myia-po-2023', to: 'myia-ai-01',
      subject: 's', body: 'b', priority: 'MEDIUM',
      timestamp: '2026-08-23T10:00:00.000Z', status: 'unread',
    };
    await expect(insertRooSyncMessagePrimary(message)).resolves.toBe(true);
  });

  // #4596 option a — the measured defect: the legacy void insert RESOLVES
  // when PG refuses every attempt (withRetry discards the outcome), so a
  // "did not throw" read reported "sent" with no row and no file. Every
  // non-written terminal state is a failure: the caller falls back to GDrive.
  test.each<{
    label: string;
    outcome: UnifiedStoreWriteOutcome;
  }>([
    { label: 'retries exhausted', outcome: { ok: false, reason: 'exhausted', detail: 'connect ECONNREFUSED' } },
    { label: 'circuit breaker open (write never attempted)', outcome: { ok: false, reason: 'breaker-skip', detail: 'circuit breaker OPEN' } },
    { label: 'deterministic data error (#3342)', outcome: { ok: false, reason: 'deterministic', detail: 'invalid byte sequence' } },
    { label: 'Null writer (no PG half)', outcome: { ok: false, reason: 'disabled' } },
    { label: 'a designed no-op that is not a commit', outcome: { ok: true, reason: 'retired-skip' } },
  ])('insertRooSyncMessagePrimary resolves false when the insert did not commit: $label', async ({ outcome }) => {
    mockInsertRooSyncMessageChecked.mockResolvedValue(outcome);
    const message: Message = {
      id: 'msg-pg-down', from: 'myia-po-2023:roo-extensions', to: 'myia-ai-01',
      subject: 's', body: 'b', priority: 'MEDIUM',
      timestamp: '2026-08-23T10:00:00.000Z', status: 'unread',
    };
    await expect(insertRooSyncMessagePrimary(message)).resolves.toBe(false);
    expect(mockInsertRooSyncMessageChecked).toHaveBeenCalledTimes(1);
  });

  test('insertRooSyncMessagePrimary resolves false (never throws) when the writer itself throws', async () => {
    mockInsertRooSyncMessageChecked.mockRejectedValue(new Error('PG down'));
    const message: Message = {
      id: 'msg-pg-down', from: 'myia-po-2023:roo-extensions', to: 'myia-ai-01',
      subject: 's', body: 'b', priority: 'MEDIUM',
      timestamp: '2026-08-23T10:00:00.000Z', status: 'unread',
    };
    // #2996 cousin: the row mapping runs BEFORE the writer call — with a
    // well-formed message, the rejection that fires IS the mocked 'PG down'.
    await expect(insertRooSyncMessagePrimary(message)).resolves.toBe(false);
    expect(mockInsertRooSyncMessageChecked).toHaveBeenCalledTimes(1);
  });

  test('insertRooSyncMessagePrimary resolves false on a malformed message (mapping throws pre-writer)', async () => {
    // Deliberate: `{} as Message` — parseMachineWorkspace(undefined.from) throws
    // a TypeError inside the try, the failure contract absorbs it. Documents
    // that a malformed message degrades to the GDrive fallback, never crashes
    // the send (#2996 indexOf cousin, root-caused 2026-08-24).
    await expect(insertRooSyncMessagePrimary({} as Message)).resolves.toBe(false);
    expect(mockInsertRooSyncMessageChecked).not.toHaveBeenCalled();
  });

  test('updateRooSyncMessagePrimary resolves false on PG failure', async () => {
    mockUpdateRooSyncMessage.mockRejectedValue(new Error('PG down'));
    await expect(updateRooSyncMessagePrimary('id', { body: 'x' })).resolves.toBe(false);
  });

  // #4131 B9 — the silent no-op UPDATE. Before the fix, an UPDATE whose WHERE id
  // matched no row returned rowCount=0 with no error, and updateRooSyncMessagePrimary
  // resolved true: markAsRead reported success while the PG mirror was never written.
  // This is the drift that gates CHANNEL_READ_PG=1.
  test('updateRooSyncMessagePrimary resolves false when the UPDATE matched 0 rows (#4131 B9)', async () => {
    mockUpdateRooSyncMessage.mockResolvedValue(0);
    await expect(updateRooSyncMessagePrimary('msg-missing', { status: 'read' })).resolves.toBe(false);
  });

  test('updateRooSyncMessagePrimary resolves true when the UPDATE matched ≥1 rows', async () => {
    mockUpdateRooSyncMessage.mockResolvedValue(1);
    await expect(updateRooSyncMessagePrimary('msg-1', { status: 'read' })).resolves.toBe(true);
  });

  // #4131 B9 follow-up (NanoClaw reserve, adopted by ai-01 c.6150740971): the
  // destroy path had the same hole — the `destroyed_*` stamp UPDATE ran through
  // writer.updateRooSyncMessage, whose rowCount was ignored. An UPDATE matching
  // 0 rows (row absent from PG) resolved with no error, so destroy reported
  // success while nothing was stamped. Same contract as the B9 fix above:
  // false → the MessageManager caller falls back to the GDrive destroy path.
  test('destroyRooSyncMessageInStore resolves false when the stamp UPDATE matched 0 rows (#4131 B9 destroy)', async () => {
    mockDeleteRooSyncAttachment.mockResolvedValue(undefined);
    mockUpdateRooSyncMessage.mockResolvedValue(0);
    await expect(destroyRooSyncMessageInStore('msg-missing', 'test-reason', ['uuid-1'])).resolves.toBe(false);
    expect(mockDeleteRooSyncAttachment).toHaveBeenCalledWith('uuid-1');
  });

  test('destroyRooSyncMessageInStore resolves true when the stamp UPDATE matched ≥1 rows', async () => {
    mockDeleteRooSyncAttachment.mockResolvedValue(undefined);
    mockUpdateRooSyncMessage.mockResolvedValue(1);
    await expect(destroyRooSyncMessageInStore('msg-1', 'test-reason', [])).resolves.toBe(true);
  });

  test('purgeArchivedChannelMessages: non-positive window → no writer call', async () => {
    await purgeArchivedChannelMessages(0);
    expect(mockPurgeArchivedRooSyncMessages).not.toHaveBeenCalled();
  });

  test('purgeArchivedChannelMessages: writer failure → 0, never throws', async () => {
    mockPurgeArchivedRooSyncMessages.mockRejectedValue(new Error('PG down'));
    await expect(purgeArchivedChannelMessages(30)).resolves.toBe(0);
  });
});

// ─── Concrete writer SQL shape ───────────────────────────────────────

describe('PgUnifiedStoreWriter — Phase D additions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // clearAllMocks drops the module-scope implementations — re-establish
    // them (same pattern as unified-store-writer.test.ts)
    mockConnect.mockResolvedValue({ query: mockQuery, release: vi.fn() });
    mockQuery.mockResolvedValue({ rows: [] });
  });

  function createWriter(): PgUnifiedStoreWriter {
    return new PgUnifiedStoreWriter({
      connectionString: 'postgres://test:test@localhost:5432/unified_store',
      maxRetries: 0,
    });
  }

  test('updateRooSyncMessage serializes options as jsonb', async () => {
    const writer = createWriter();
    await writer.updateRooSyncMessage('msg-1', {
      status: 'read',
      options: { acknowledged_at: { 'myia-ai-01': '2026-08-23T10:05:00.000Z' } },
    });
    const call = mockQuery.mock.calls.find((c) => String(c[0]).includes('UPDATE roosync_messages'));
    expect(call).toBeDefined();
    const sql = String(call![0]);
    expect(sql).toContain('options = $');
    const params = call![1] as unknown[];
    const optionsParam = params.find(
      (p) => typeof p === 'string' && p.includes('acknowledged_at')
    );
    expect(optionsParam).toBeDefined();
    expect(JSON.parse(optionsParam as string)).toEqual({
      acknowledged_at: { 'myia-ai-01': '2026-08-23T10:05:00.000Z' },
    });
  });

  test('purgeArchivedRooSyncMessages: attachment deletes + row deletes in one transaction', async () => {
    mockQuery.mockImplementation((sql: string) => {
      if (String(sql).includes('SELECT id, attachment_refs')) {
        return Promise.resolve({
          rows: [
            { id: 'msg-a', attachment_refs: [{ uuid: 'u1' }, { uuid: 'u2' }] },
            { id: 'msg-b', attachment_refs: [] },
          ],
        });
      }
      return Promise.resolve({ rows: [] });
    });
    const writer = createWriter();
    const purged = await writer.purgeArchivedRooSyncMessages(90);
    expect(purged).toBe(2);
    expect(mockQuery).toHaveBeenCalledWith('BEGIN');
    expect(mockQuery).toHaveBeenCalledWith('COMMIT');
    const attDeletes = mockQuery.mock.calls.filter(
      (c) => String(c[0]) === 'DELETE FROM roosync_attachments WHERE id = $1'
    );
    expect(attDeletes).toHaveLength(2);
    const rowDelete = mockQuery.mock.calls.find((c) =>
      String(c[0]).includes('DELETE FROM roosync_messages WHERE id = ANY')
    );
    expect(rowDelete).toBeDefined();
    expect(rowDelete![1]).toEqual([['msg-a', 'msg-b']]);
  });

  test('purgeArchivedRooSyncMessages: mid-transaction failure → ROLLBACK, count 0, never throws', async () => {
    mockQuery.mockImplementation((sql: string) => {
      if (String(sql).includes('DELETE FROM roosync_messages WHERE id = ANY')) {
        return Promise.reject(new Error('mid-transaction failure'));
      }
      if (String(sql).includes('SELECT id, attachment_refs')) {
        return Promise.resolve({ rows: [{ id: 'msg-a', attachment_refs: [] }] });
      }
      return Promise.resolve({ rows: [] });
    });
    const writer = createWriter();
    // withRetry never throws (best-effort contract) — a rolled-back purge
    // must surface as 0, never as the candidate row count
    await expect(writer.purgeArchivedRooSyncMessages(90)).resolves.toBe(0);
    expect(mockQuery).toHaveBeenCalledWith('ROLLBACK');
    expect(mockQuery).not.toHaveBeenCalledWith('COMMIT');
  });

  test('purgeArchivedRooSyncMessages: non-positive window → 0, no query', async () => {
    const writer = createWriter();
    await expect(writer.purgeArchivedRooSyncMessages(0)).resolves.toBe(0);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  // ── #4596 option a — the checked insert ──
  // The legacy void insert RESOLVES when PG refuses every attempt: withRetry
  // discards the outcome. Measured 01/12 with PG really unreachable: resolved
  // in 1520 ms, upsertsFailed 2, no throw — so the PG-primary send, which
  // read "did not throw" as "row written", skipped the GDrive files and
  // reported a send that existed nowhere.

  test('insertRooSyncMessageChecked: committed → written', async () => {
    const writer = createWriter();
    await expect(writer.insertRooSyncMessageChecked(sampleRow())).resolves.toEqual({
      ok: true,
      reason: 'written',
    });
    expect(mockQuery.mock.calls.some((c) => String(c[0]).includes('INSERT INTO roosync_messages'))).toBe(true);
  });

  test('insertRooSyncMessageChecked: every attempt refused → exhausted, never throws', async () => {
    mockConnect.mockRejectedValue(new Error('connect ECONNREFUSED 127.0.0.1:5432'));
    const writer = createWriter(); // maxRetries: 0 → exactly one attempt
    const outcome = await writer.insertRooSyncMessageChecked(sampleRow());
    expect(outcome).toEqual({ ok: false, reason: 'exhausted', detail: 'connect ECONNREFUSED 127.0.0.1:5432' });
    expect(mockConnect).toHaveBeenCalledTimes(1);
  });

  test('insertRooSyncMessageChecked: breaker open → breaker-skip, the write is never attempted', async () => {
    mockConnect.mockRejectedValue(new Error('connect ECONNREFUSED 127.0.0.1:5432'));
    const writer = createWriter();
    // Default breaker threshold: 3 exhausted operations open it.
    for (let i = 0; i < 3; i++) {
      await writer.insertRooSyncMessageChecked(sampleRow({ id: `msg-refused-${i}` }));
    }
    expect(writer.getBreakerState()).toBe('OPEN');
    const attemptsBefore = mockConnect.mock.calls.length;

    const outcome = await writer.insertRooSyncMessageChecked(sampleRow({ id: 'msg-breaker-skip' }));

    expect(outcome).toMatchObject({ ok: false, reason: 'breaker-skip' });
    expect(mockConnect.mock.calls.length).toBe(attemptsBefore);
  });

  test('insertRooSyncMessage (legacy void): still resolves undefined when refused — the dual-write contract is unchanged', async () => {
    mockConnect.mockRejectedValue(new Error('connect ECONNREFUSED 127.0.0.1:5432'));
    const writer = createWriter();
    // Fire-and-forget dual-write callers (mirror, reconcile, backfill CLI)
    // await this method and read nothing: no behaviour change for them.
    await expect(writer.insertRooSyncMessage(sampleRow())).resolves.toBeUndefined();
  });
});
