/**
 * Tests for the RooSync channel PG-primary read path (#3151 Phase B).
 *
 * Covers the spec acceptance points:
 *   - row → Message mapping restores full fidelity (round-trip with
 *     mapMessageToRow: same fields on the way back)
 *   - readChannelInboxFromPg applies the GDrive inbox semantics
 *     (recipient matching, status filter, per-machine broadcast state
 *     from read_by)
 *   - PG failure → null → MessageManager falls back to GDrive files
 *     (dégradation gracieuse)
 *   - flag off → GDrive path only, zero reader calls
 *   - MessageManager readInbox / getFilteredCount / getMessage are
 *     PG-first when the gate is on
 *   - markAsRead on a broadcast mirrors read_by (not global status)
 *
 * The reader factory is mocked so no Postgres is needed; SQL shape of the
 * concrete PgUnifiedStoreReader is asserted against the captured query text.
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Message, MessageListItem } from '../../MessageManager.js';
import type { RooSyncMessageRow } from '../types.js';
import { join } from 'path';
import { tmpdir } from 'os';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'fs';

// ─── Reader factory mock (controllable double) ──────────────────────

const mockGetRooSyncMailbox = vi.fn().mockResolvedValue([]);
const mockGetRooSyncMessageById = vi.fn().mockResolvedValue(null);
// #4731 lever 3 (b) — the double simulates the SQL WINDOW: given the mailbox
// the test armed, it hands back the slice the paged query would return. A
// readInbox that re-sliced that page in JS would cut it twice — and land
// past its end.
const mockGetRooSyncMailboxPage = vi.fn(
  async (_machineId: string, opts: { limit: number; offset: number }) => {
    const rows = await mockGetRooSyncMailbox(_machineId, { bodyChars: 101 });
    return rows.slice(opts.offset, opts.offset + opts.limit);
  }
);

vi.mock('../reader-factory.js', () => ({
  getUnifiedStoreReader: () => ({
    isNull: () => false,
    getRooSyncMailbox: mockGetRooSyncMailbox,
    getRooSyncMessageById: mockGetRooSyncMessageById,
    getRooSyncMailboxPage: mockGetRooSyncMailboxPage,
  }),
  resetReaderInstance: vi.fn(),
}));

// ─── Writer factory mock (dual-write assertions) ────────────────────
// Module scope: vi.mock factories are hoisted, so referenced consts must
// live here (same pattern as roosync-channel-dual-write.test.ts).

const mockUpdateRooSyncMessage = vi.fn().mockResolvedValue(1);

vi.mock('../writer-factory.js', () => ({
  getUnifiedStoreWriter: () => ({
    insertRooSyncMessage: vi.fn().mockResolvedValue(undefined),
    updateRooSyncMessage: mockUpdateRooSyncMessage,
    insertRooSyncAttachment: vi.fn().mockResolvedValue(undefined),
    deleteRooSyncAttachment: vi.fn().mockResolvedValue(undefined),
  }),
  resetWriterInstance: vi.fn(),
}));

// ─── pg mock (SQL shape assertions on the concrete reader) ──────────

const mockQuery = vi.fn().mockResolvedValue({ rows: [] });
const mockConnect = vi.fn().mockResolvedValue({ query: mockQuery, release: vi.fn() });
const mockPool = { on: vi.fn(), connect: mockConnect, query: mockQuery, end: vi.fn() };

vi.mock('pg', () => ({ default: { Pool: vi.fn(() => mockPool) } }));

// Import AFTER the factory mock is registered.
import {
  getChannelPgReader,
  mapRowToMessage,
  mapRowToListItem,
  readChannelInboxFromPg,
  readChannelMailboxFromPg,
  readWholeChannelFromPg,
  readChannelSweepRowsFromPg,
  countChannelInboxFromPg,
  getChannelMessageFromPg,
} from '../roosync-channel-read.js';
import { mapMessageToRow } from '../roosync-channel-dual-write.js';
import {
  channelPgBreakerState,
  noteChannelPgReadFailure,
  resetChannelPgBreakerForTests,
} from '../channel-pg-breaker.js';
import type { IUnifiedStoreReader } from '../UnifiedStoreReader.js';
import { setBackfillMarkerState } from '@vibesync/core/services/unified-store/pg-backfill-marker';
import { MessageManager } from '../../MessageManager.js';

vi.unmock('fs');
vi.unmock('fs/promises');

// ─── Helpers ─────────────────────────────────────────────────────────

function sampleRow(overrides?: Partial<RooSyncMessageRow>): RooSyncMessageRow {
  return {
    id: 'msg-20260818T100000-aaaaaa',
    thread_id: 'thread-1',
    from_machine: 'myia-po-2023',
    from_workspace: 'roo-extensions',
    to_machine: 'myia-ai-01',
    to_workspace: '',
    subject: '[TASK] test',
    body: 'Contenu de test',
    priority: 'HIGH',
    status: 'unread',
    tags: ['TASK'],
    attachment_refs: [],
    created_at: '2026-08-18T10:00:00.000Z',
    reply_to: 'msg-20260817T000000-bbbbbb',
    read_by: [],
    read_by_workspace: [],
    options: {},
    ...overrides,
  };
}

/**
 * Arms the channel READ gate for a PG-reading (non-primary) seat.
 *
 * #4131: the CHANNEL_PG_PRIMARY gate now DEFAULTS ON wherever a PG URL is
 * configured, so this helper pins it OFF explicitly. These tests exercise the
 * READ_PG contract — the per-call GDrive fallback that a non-primary seat
 * keeps — and the write-primary contract has its own file
 * (MessageManager.b16-pg-primary-no-gdrive-fanout.test.ts).
 */
function withReadGate(fn: () => void | Promise<void>): () => Promise<void> {
  return async () => {
    process.env.UNIFIED_STORE_CHANNEL_READ_PG = '1';
    process.env.UNIFIED_STORE_CHANNEL_PG_PRIMARY = '0';
    process.env.UNIFIED_STORE_PG_URL = 'postgres://t:t@localhost:5432/x';
    try {
      await fn();
    } finally {
      delete process.env.UNIFIED_STORE_CHANNEL_READ_PG;
      delete process.env.UNIFIED_STORE_CHANNEL_PG_PRIMARY;
    }
  };
}

// ─── Mapping parity ─────────────────────────────────────────────────

describe('row → Message mapping (full-fidelity round-trip)', () => {
  test('every Message field survives mapMessageToRow → mapRowToMessage', () => {
    const message: Message = {
      id: 'msg-20260818T100000-aaaaaa',
      from: 'myia-po-2023:roo-extensions',
      to: 'myia-ai-01:roo-extensions',
      subject: '[TASK] test',
      body: 'Contenu de test',
      priority: 'HIGH',
      timestamp: '2026-08-18T10:00:00.000Z',
      status: 'unread',
      tags: ['TASK'],
      thread_id: 'thread-1',
      reply_to: 'msg-20260817T000000-bbbbbb',
      read_by: ['myia-po-2025'],
      read_by_workspace: ['myia-ai-01:roo-extensions'],
      auto_destruct: true,
      destruct_after: '30m',
      destruct_after_read_by: ['myia-ai-01'],
      expires_at: '2026-08-18T10:30:00.000Z',
      acknowledged_at: { 'myia-po-2025': '2026-08-18T10:05:00.000Z' },
      attachments: [{ uuid: 'u1', filename: 'a.txt', sizeBytes: 3 }],
    };
    const restored = mapRowToMessage(mapMessageToRow(message));

    expect(restored).toEqual(message);
  });

  test('bare machine ids round-trip without a workspace suffix', () => {
    const restored = mapRowToMessage(sampleRow({ to_workspace: '' }));
    expect(restored.to).toBe('myia-ai-01');
  });

  test('destroyed / reminder stamps are restored from the update-path columns', () => {
    const restored = mapRowToMessage(
      sampleRow({
        destroyed_at: '2026-08-18T11:00:00.000Z',
        destroyed_reason: 'ttl_expired',
        reminder_sent_at: '2026-08-18T10:45:00.000Z',
      })
    );
    expect(restored.destroyed_at).toBe('2026-08-18T11:00:00.000Z');
    expect(restored.destroyed_reason).toBe('ttl_expired');
    expect(restored.reminder_sent).toBe(true);
  });

  test('list item preview truncates at 100 chars like the GDrive cache build', () => {
    const item = mapRowToListItem(sampleRow({ body: 'x'.repeat(150) }));
    expect(item.preview.length).toBe(103); // 100 + '...'
    expect(item.preview.endsWith('...')).toBe(true);
  });

  test('list item carries the auto-destruct marks like the GDrive projection (#5819)', () => {
    // Un message simple ne porte aucune des deux clés (la liste les rend `null`).
    const plain = mapRowToListItem(sampleRow());
    expect(plain.auto_destruct).toBeUndefined();
    expect(plain.destroyed_at).toBeUndefined();

    // Armé : l'option vit dans `options`, la ligne de liste la remonte.
    const armed = mapRowToListItem(sampleRow({ options: { auto_destruct: true } }));
    expect(armed.auto_destruct).toBe(true);
    expect(armed.destroyed_at).toBeUndefined();

    // Détruit : la colonne de l'update-path remonte sur la ligne de liste.
    const destroyed = mapRowToListItem(sampleRow({ destroyed_at: '2026-08-18T11:00:00.000Z' }));
    expect(destroyed.destroyed_at).toBe('2026-08-18T11:00:00.000Z');
    expect(destroyed.auto_destruct).toBeUndefined();
  });
});

// ─── Env gate ───────────────────────────────────────────────────────

describe('getChannelPgReader (env gate)', () => {
  afterEach(() => {
    delete process.env.UNIFIED_STORE_CHANNEL_READ_PG;
    delete process.env.UNIFIED_STORE_CHANNEL_PG_PRIMARY;
    delete process.env.UNIFIED_STORE_PG_URL;
    // A fresh 'absent' state (never 'unknown') so no gate call in the next
    // test triggers a live marker lookup.
    setBackfillMarkerState('channel', 'absent');
  });

  test('flag off → null (GDrive path, zero PG calls)', () => {
    // #4131: "flag off" is the explicit kill-switch now — the ABSENCE of the
    // flag means "follow the default", i.e. the marker decides.
    process.env.UNIFIED_STORE_CHANNEL_READ_PG = '0';
    process.env.UNIFIED_STORE_CHANNEL_PG_PRIMARY = '0';
    expect(getChannelPgReader()).toBeNull();
  });

  test('flag unset + no PG URL → null (a seat without PG sees no change)', () => {
    delete process.env.UNIFIED_STORE_CHANNEL_READ_PG;
    delete process.env.UNIFIED_STORE_CHANNEL_PG_PRIMARY;
    delete process.env.UNIFIED_STORE_PG_URL;
    expect(getChannelPgReader()).toBeNull();
  });

  test('flag unset + PG URL + NO backfill marker → null (GDrive path, under-show protection)', () => {
    // #4131 + review ms#1540: the default read is gated on DATA. A store
    // that was never imported would answer an EMPTY mailbox — no error, no
    // breaker trip, no GDrive fallback.
    delete process.env.UNIFIED_STORE_CHANNEL_READ_PG;
    delete process.env.UNIFIED_STORE_CHANNEL_PG_PRIMARY;
    process.env.UNIFIED_STORE_PG_URL = 'postgres://t:t@localhost:5432/x';
    setBackfillMarkerState('channel', 'absent');
    expect(getChannelPgReader()).toBeNull();
  });

  test('flag unset + PG URL + backfill marker → reader (default-on, gated on DATA)', () => {
    delete process.env.UNIFIED_STORE_CHANNEL_READ_PG;
    delete process.env.UNIFIED_STORE_CHANNEL_PG_PRIMARY;
    process.env.UNIFIED_STORE_PG_URL = 'postgres://t:t@localhost:5432/x';
    setBackfillMarkerState('channel', 'complete');
    expect(getChannelPgReader()).not.toBeNull();
  });

  test('flag explicitly on + NO marker → reader (the operator forced it)', () => {
    process.env.UNIFIED_STORE_CHANNEL_READ_PG = '1';
    process.env.UNIFIED_STORE_PG_URL = 'postgres://t:t@localhost:5432/x';
    setBackfillMarkerState('channel', 'absent');
    expect(getChannelPgReader()).not.toBeNull();
  });

  test('flag on without PG URL → null', () => {
    process.env.UNIFIED_STORE_CHANNEL_READ_PG = '1';
    delete process.env.UNIFIED_STORE_PG_URL;
    expect(getChannelPgReader()).toBeNull();
  });

  test('flag on + URL + non-null reader → reader', () => {
    process.env.UNIFIED_STORE_CHANNEL_READ_PG = '1';
    process.env.UNIFIED_STORE_PG_URL = 'postgres://t:t@localhost:5432/x';
    expect(getChannelPgReader()).not.toBeNull();
  });
});

// ─── Inbox semantics on PG rows ─────────────────────────────────────

describe('readChannelInboxFromPg (GDrive inbox semantics)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test('filters by recipient (workspace-aware) and orders newest first', async () => {
    mockGetRooSyncMailbox.mockResolvedValue([
      sampleRow({ id: 'newer', created_at: '2026-08-18T12:00:00.000Z' }),
      sampleRow({ id: 'other-machine', to_machine: 'myia-web1' }),
      sampleRow({ id: 'other-workspace', to_workspace: 'CoursIA' }),
      sampleRow({ id: 'older', created_at: '2026-08-18T11:00:00.000Z' }),
      sampleRow({ id: 'ws-targeted', to_workspace: 'roo-extensions', created_at: '2026-08-18T10:30:00.000Z' }),
    ]);

    const items = await readChannelInboxFromPg(
      getReaderDouble(), 'myia-ai-01', undefined, 'roo-extensions'
    );

    expect(items).not.toBeNull();
    expect(items!.map((i) => i.id)).toEqual(['newer', 'older', 'ws-targeted']);
  });

  test('broadcast status is per-machine from read_by (#629, #2307 p4)', async () => {
    mockGetRooSyncMailbox.mockResolvedValue([
      sampleRow({ id: 'bc-read', to_machine: 'all', to_workspace: '', read_by: ['myia-ai-01'] }),
      sampleRow({ id: 'bc-unread', to_machine: 'all', to_workspace: '', read_by: ['myia-po-2025'] }),
    ]);

    const all = await readChannelInboxFromPg(getReaderDouble(), 'myia-ai-01');
    expect(all!.find((i) => i.id === 'bc-read')!.status).toBe('read');
    expect(all!.find((i) => i.id === 'bc-unread')!.status).toBe('unread');

    const unreadOnly = await readChannelInboxFromPg(getReaderDouble(), 'myia-ai-01', 'unread');
    expect(unreadOnly!.map((i) => i.id)).toEqual(['bc-unread']);

    const readOnly = await readChannelInboxFromPg(getReaderDouble(), 'myia-ai-01', 'read');
    expect(readOnly!.map((i) => i.id)).toEqual(['bc-read']);
  });

  test('targeted status filter matches the global row status', async () => {
    mockGetRooSyncMailbox.mockResolvedValue([
      sampleRow({ id: 'u', status: 'unread' }),
      sampleRow({ id: 'r', status: 'read' }),
    ]);
    const unread = await readChannelInboxFromPg(getReaderDouble(), 'myia-ai-01', 'unread');
    expect(unread!.map((i) => i.id)).toEqual(['u']);
  });

  test('archived rows never reach the mailbox (reader contract)', async () => {
    // The SQL filters status <> 'archived'; the double simulates that contract.
    mockGetRooSyncMailbox.mockResolvedValue([sampleRow({ id: 'inbox' })]);
    const items = await readChannelInboxFromPg(getReaderDouble(), 'myia-ai-01');
    expect(items!.map((i) => i.id)).toEqual(['inbox']);
  });

  test('PG failure → null (caller falls back to GDrive)', async () => {
    mockGetRooSyncMailbox.mockRejectedValue(new Error('PG down'));
    const items = await readChannelInboxFromPg(getReaderDouble(), 'myia-ai-01');
    expect(items).toBeNull();
  });


  test('machine-wide read state is per-workspace from read_by_workspace (#3960, migrations/010)', async () => {
    mockGetRooSyncMailbox.mockResolvedValue([
      // Lu par CE workspace -> read, quel que soit le status global (qui reste
      // 'unread' pour ne pas masquer les siblings).
      sampleRow({ id: 'mw-read-here', to_workspace: '', read_by_workspace: ['myia-ai-01:roo-extensions'] }),
      // Lu par un AUTRE workspace uniquement -> unread pour ce lecteur (#3960).
      sampleRow({ id: 'mw-read-elsewhere', to_workspace: '', read_by_workspace: ['myia-ai-01:vllm'] }),
      // Legacy : jamais tracké par workspace, status global read -> lu.
      sampleRow({ id: 'mw-legacy', to_workspace: '', status: 'read' }),
      // Legacy inverse : jamais tracké, status global unread -> NON lu
      // (c'est la population qui ressortait en boucle avant migrations/010).
      sampleRow({ id: 'mw-never-read', to_workspace: '', status: 'unread' }),
    ]);

    const all = await readChannelInboxFromPg(getReaderDouble(), 'myia-ai-01', undefined, 'roo-extensions');
    const byId = Object.fromEntries(all!.map((i) => [i.id, i.status]));
    expect(byId).toEqual({
      'mw-read-here': 'read',
      'mw-read-elsewhere': 'unread',
      'mw-legacy': 'read',
      'mw-never-read': 'unread',
    });

    const unread = await readChannelInboxFromPg(getReaderDouble(), 'myia-ai-01', 'unread', 'roo-extensions');
    expect(unread!.map((i) => i.id)).toEqual(['mw-read-elsewhere', 'mw-never-read']);
  });

  test('unread count honours per-workspace machine-wide state (#3151)', async () => {
    mockGetRooSyncMailbox.mockResolvedValue([
      sampleRow({ id: 'mw-read-here', to_workspace: '', read_by_workspace: ['myia-ai-01:roo-extensions'] }),
      sampleRow({ id: 'mw-read-elsewhere', to_workspace: '', read_by_workspace: ['myia-ai-01:vllm'] }),
      sampleRow({ id: 'u', status: 'unread' }),
    ]);
    const counts = await countChannelInboxFromPg(getReaderDouble(), 'myia-ai-01', 'roo-extensions');
    expect(counts).toEqual({ total: 3, unread: 2, read: 1 });
  });

  test('countChannelInboxFromPg counts per-machine broadcast state', async () => {
    mockGetRooSyncMailbox.mockResolvedValue([
      sampleRow({ id: 'u', status: 'unread' }),
      sampleRow({ id: 'r', status: 'read' }),
      sampleRow({ id: 'bc', to_machine: 'all', to_workspace: '', read_by: ['myia-ai-01'] }),
    ]);
    const counts = await countChannelInboxFromPg(getReaderDouble(), 'myia-ai-01');
    expect(counts).toEqual({ total: 3, unread: 1, read: 2 });
  });

  test('countChannelInboxFromPg → null on PG failure', async () => {
    mockGetRooSyncMailbox.mockRejectedValue(new Error('PG down'));
    expect(await countChannelInboxFromPg(getReaderDouble(), 'myia-ai-01')).toBeNull();
  });

  test('getChannelMessageFromPg returns the full message or null', async () => {
    mockGetRooSyncMessageById.mockResolvedValue(sampleRow({ body: 'hello' }));
    const hit = await getChannelMessageFromPg(getReaderDouble(), 'msg-x');
    expect(hit?.body).toBe('hello');

    mockGetRooSyncMessageById.mockResolvedValue(null);
    expect(await getChannelMessageFromPg(getReaderDouble(), 'msg-unknown')).toBeNull();

    mockGetRooSyncMessageById.mockRejectedValue(new Error('PG down'));
    expect(await getChannelMessageFromPg(getReaderDouble(), 'msg-x')).toBeNull();
  });
});

/** The same double shape the factory mock returns. */
function getReaderDouble() {
  return {
    isNull: () => false,
    getRooSyncMailbox: mockGetRooSyncMailbox,
    getRooSyncMessageById: mockGetRooSyncMessageById,
  } as unknown as Parameters<typeof readChannelInboxFromPg>[0];
}

// ─── MessageManager integration (PG-first, GDrive fallback) ─────────

describe('MessageManager PG-first reads (#3151 Phase B)', () => {
  let messageManager: MessageManager;
  let testPath: string;

  beforeEach(() => {
    vi.clearAllMocks();
    testPath = join(tmpdir(), `rsm-b-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    for (const d of ['messages/inbox', 'messages/sent', 'messages/archive']) {
      mkdirSync(join(testPath, d), { recursive: true });
    }
    messageManager = new MessageManager(testPath);
  });

  afterEach(() => {
    if (existsSync(testPath)) rmSync(testPath, { recursive: true, force: true });
  });

  function writeInboxFile(message: Message): void {
    writeFileSync(join(testPath, 'messages/inbox', `${message.id}.json`), JSON.stringify(message, null, 2));
  }

  test(
    'readInbox serves from PG without touching the GDrive inbox',
    withReadGate(async () => {
      mockGetRooSyncMailbox.mockResolvedValue([
        sampleRow({ id: 'pg-1', subject: 'from PG' }),
      ]);
      // No GDrive file written — a GDrive read would return [].

      const items = await messageManager.readInbox('myia-ai-01', 'all', undefined, 'roo-extensions');
      expect(items.map((i) => i.id)).toEqual(['pg-1']);
      expect(items[0].subject).toBe('from PG');
      expect(mockGetRooSyncMailbox).toHaveBeenCalledWith('myia-ai-01', { bodyChars: 101 });
    })
  );

  test(
    'readInbox PG failure falls back to GDrive files',
    withReadGate(async () => {
      mockGetRooSyncMailbox.mockRejectedValue(new Error('PG down'));
      writeInboxFile({
        id: 'g-1',
        from: 'myia-po-2023:roo-extensions',
        to: 'myia-ai-01:roo-extensions',
        subject: 'from GDrive',
        body: 'b',
        priority: 'MEDIUM',
        timestamp: '2026-08-18T09:00:00.000Z',
        status: 'unread',
      });

      const items = await messageManager.readInbox('myia-ai-01', 'all', undefined, 'roo-extensions');
      expect(items.map((i) => i.id)).toEqual(['g-1']);
    })
  );

  test(
    'readInbox paginates PG results with the #638 semantics',
    withReadGate(async () => {
      mockGetRooSyncMailbox.mockResolvedValue([
        sampleRow({ id: 'a' }),
        sampleRow({ id: 'b' }),
        sampleRow({ id: 'c' }),
      ]);

      const page2 = await messageManager.readInbox('myia-ai-01', 'all', undefined, undefined, 2, 2);
      expect(page2.map((i) => i.id)).toEqual(['c']);
      // #4731 lever 3 (b): the window is asked of the READER (SQL side), and
      // the page it returns is served AS IS. A second JS slice (rows 2..4 of
      // a page that holds one row) would render this page EMPTY.
      expect(mockGetRooSyncMailboxPage).toHaveBeenCalledWith(
        'myia-ai-01',
        expect.objectContaining({ limit: 2, offset: 2, bodyChars: 101 })
      );
    })
  );

  test(
    '#4731 lever 3 (b) — a limit alone is a first page in SQL; a filter keeps the full read',
    withReadGate(async () => {
      mockGetRooSyncMailbox.mockResolvedValue([
        sampleRow({ id: 'a', subject: 'x' }),
        sampleRow({ id: 'b', subject: 'y' }),
      ]);

      // A filter applies BEFORE the pagination (#3351): the SQL window cannot
      // express it, so the full mailbox is read and sliced in JS.
      const filtered = await messageManager.readInbox(
        'myia-ai-01', 'all', 1, undefined, undefined, undefined, undefined, undefined, 'y'
      );
      expect(filtered.map((i) => i.id)).toEqual(['b']);
      expect(mockGetRooSyncMailboxPage).not.toHaveBeenCalled();

      const limited = await messageManager.readInbox('myia-ai-01', 'all', 1);
      expect(limited.map((i) => i.id)).toEqual(['a']);
      expect(mockGetRooSyncMailboxPage).toHaveBeenCalledTimes(1);
      expect(mockGetRooSyncMailboxPage).toHaveBeenCalledWith(
        'myia-ai-01',
        expect.objectContaining({ limit: 1, offset: 0 })
      );
    })
  );

  test(
    '#4731 lever 3 (b) — no window means no SQL page: the whole mailbox is read',
    withReadGate(async () => {
      mockGetRooSyncMailbox.mockResolvedValue([
        sampleRow({ id: 'a' }),
        sampleRow({ id: 'b' }),
      ]);

      const all = await messageManager.readInbox('myia-ai-01', 'all');
      expect(all.map((i) => i.id)).toEqual(['a', 'b']);
      expect(mockGetRooSyncMailboxPage).not.toHaveBeenCalled();
    })
  );

  test(
    'getFilteredCount counts from PG',
    withReadGate(async () => {
      mockGetRooSyncMailbox.mockResolvedValue([
        sampleRow({ id: 'u', status: 'unread' }),
        sampleRow({ id: 'r', status: 'read' }),
      ]);
      const counts = await messageManager.getFilteredCount('myia-ai-01');
      expect(counts).toEqual({ total: 2, unread: 1, read: 1 });
    })
  );

  test(
    'getMessage serves from PG and enforces the #2287 access check',
    withReadGate(async () => {
      mockGetRooSyncMessageById.mockResolvedValue(sampleRow({ body: 'secret' }));

      const asRecipient = await messageManager.getMessage('msg-20260818T100000-aaaaaa', 'myia-ai-01:roo-extensions');
      expect(asRecipient?.body).toBe('secret');

      // po-2024: denied now throws ACCESS_DENIED instead of resolving null —
      // null rendered as "Message introuvable" in every tool.
      await expect(
        messageManager.getMessage('msg-20260818T100000-aaaaaa', 'myia-web1:roo-extensions')
      ).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
    })
  );

  // On GDrive the filesystem *was* the access boundary: a message addressed to
  // another machine simply is not in this machine's inbox/sent/archive, so the
  // `!callerId → allow` branch of the #2287 check could never leak anything.
  // `roosync_messages` holds the whole fleet's mail in one table, so that same
  // branch would hand a foreign message to any caller that omits callerId — and
  // five entry points do (archive_message, mark_message_read, reply_message,
  // send threading, ToolUsageInterceptor), using "found" as "it is in my box".
  // Keep the PG branch reachable without a callerId and THIS test fails.
  test(
    'getMessage without callerId never reaches PG (foreign mail stays file-bounded)',
    withReadGate(async () => {
      mockGetRooSyncMessageById.mockResolvedValue(
        sampleRow({
          from_machine: 'myia-web1',
          to_machine: 'myia-po-2023',
          to_workspace: 'roo-extensions',
          body: 'secret addressed to another machine',
        })
      );

      const msg = await messageManager.getMessage('msg-20260818T100000-aaaaaa');

      expect(msg).toBeNull();
      expect(mockGetRooSyncMessageById).not.toHaveBeenCalled();
    })
  );

  test(
    'getMessage PG miss falls back to the GDrive paths',
    withReadGate(async () => {
      mockGetRooSyncMessageById.mockResolvedValue(null);
      writeInboxFile({
        id: 'g-2',
        from: 'myia-po-2023:roo-extensions',
        to: 'myia-ai-01:roo-extensions',
        subject: 's',
        body: 'gd',
        priority: 'MEDIUM',
        timestamp: '2026-08-18T08:00:00.000Z',
        status: 'unread',
      });

      const msg = await messageManager.getMessage('g-2', 'myia-ai-01:roo-extensions');
      expect(msg?.body).toBe('gd');
    })
  );

  test('flag off → GDrive path only, zero reader calls', async () => {
    // #4131: "flag off" is the explicit kill-switch now — the ABSENCE of the
    // flag means "follow the default", i.e. ON when a PG URL is configured.
    process.env.UNIFIED_STORE_CHANNEL_READ_PG = '0';
    process.env.UNIFIED_STORE_CHANNEL_PG_PRIMARY = '0';
    writeInboxFile({
      id: 'g-3',
      from: 'myia-po-2023:roo-extensions',
      to: 'myia-ai-01:roo-extensions',
      subject: 's',
      body: 'gd',
      priority: 'MEDIUM',
      timestamp: '2026-08-18T07:00:00.000Z',
      status: 'unread',
    });

    const items = await messageManager.readInbox('myia-ai-01', 'all', undefined, 'roo-extensions');
    expect(items.map((i) => i.id)).toEqual(['g-3']);
    expect(mockGetRooSyncMailbox).not.toHaveBeenCalled();
    expect(mockGetRooSyncMessageById).not.toHaveBeenCalled();
  });
});

// ─── Broadcast read mirror (markAsRead) ─────────────────────────────

describe('markAsRead broadcast mirror (#3151 Phase B)', () => {
  let messageManager: MessageManager;
  let testPath: string;

  beforeEach(() => {
    vi.clearAllMocks();
    testPath = join(tmpdir(), `rsm-b2-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    for (const d of ['messages/inbox', 'messages/sent', 'messages/archive']) {
      mkdirSync(join(testPath, d), { recursive: true });
    }
    messageManager = new MessageManager(testPath);
  });

  afterEach(() => {
    if (existsSync(testPath)) rmSync(testPath, { recursive: true, force: true });
  });

  test(
    'broadcast read mirrors read_by, NOT a global status flip',
    withReadGate(async () => {
      writeBroadcast(testPath, 'bc-1', ['myia-po-2025']);
      const ok = await messageManager.markAsRead('bc-1', 'myia-ai-01:roo-extensions');
      expect(ok).toBe(true);

      await vi.waitFor(() => {
        const readByCall = mockUpdateRooSyncMessage.mock.calls.find(
          (c) => (c[1] as Record<string, unknown>).read_by !== undefined
        );
        expect(readByCall).toBeDefined();
        expect(readByCall![0]).toBe('bc-1');
        expect((readByCall![1] as { read_by: string[] }).read_by).toEqual(
          expect.arrayContaining(['myia-po-2025', 'myia-ai-01'])
        );
      });

      // No global status flip for broadcasts — the A.2 invariant holds.
      const statusCall = mockUpdateRooSyncMessage.mock.calls.find(
        (c) => (c[1] as Record<string, unknown>).status === 'read'
      );
      expect(statusCall).toBeUndefined();
    })
  );

  function writeBroadcast(basePath: string, id: string, readBy: string[]): void {
    writeFileSync(join(basePath, 'messages/inbox', `${id}.json`), JSON.stringify({
      id,
      from: 'myia-po-2023:roo-extensions',
      to: 'all',
      subject: 'broadcast',
      body: 'b',
      priority: 'MEDIUM',
      timestamp: '2026-08-18T06:00:00.000Z',
      status: 'unread',
      read_by: readBy,
    }, null, 2));
  }
});

// ─── Lever 4 (#4731): the failure class travels to the breaker ────────
//
// The helpers return null on failure and MessageManager owns the breaker
// note — so the only road for the error's class is a report made in the
// catch, consumed by the note that follows. A host-gone failure also asks
// the reader to drop its idle pooled clients: pg-pool hands them back out
// one per read, and each dead one costs a failed read.

describe('lever 4 (#4731) — a failed read reports its class to the breaker', () => {
  let savedMs: string | undefined;
  let savedHostMs: string | undefined;

  beforeEach(() => {
    resetChannelPgBreakerForTests();
    savedMs = process.env.CHANNEL_PG_BREAKER_MS;
    savedHostMs = process.env.CHANNEL_PG_BREAKER_HOST_MS;
    process.env.CHANNEL_PG_BREAKER_MS = '300000';
    delete process.env.CHANNEL_PG_BREAKER_HOST_MS;
  });

  afterEach(() => {
    resetChannelPgBreakerForTests();
    if (savedMs === undefined) delete process.env.CHANNEL_PG_BREAKER_MS;
    else process.env.CHANNEL_PG_BREAKER_MS = savedMs;
    if (savedHostMs === undefined) delete process.env.CHANNEL_PG_BREAKER_HOST_MS;
    else process.env.CHANNEL_PG_BREAKER_HOST_MS = savedHostMs;
  });

  /** A reader whose every read rejects with `error`, plus a recycle seam. */
  function failingReader(error: Error): { reader: IUnifiedStoreReader; recyclePool: ReturnType<typeof vi.fn> } {
    const reject = vi.fn().mockRejectedValue(error);
    const recyclePool = vi.fn(() => true);
    const reader = {
      isNull: () => false,
      getRooSyncMailbox: reject,
      getRooSyncMessageById: reject,
      getRooSyncChannelMessages: reject,
      recyclePool,
    } as unknown as IUnifiedStoreReader;
    return { reader, recyclePool };
  }

  /** What MessageManager does right after a helper returned null. */
  function noteIt(): string | null {
    noteChannelPgReadFailure();
    return channelPgBreakerState().lastTripKind;
  }

  const hostRefused = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5432'), { code: 'ECONNREFUSED' });
  const statementTimeout = Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });

  test('host gone → reported to the breaker, and the reader pool is recycled', async () => {
    const { reader, recyclePool } = failingReader(hostRefused);

    expect(await readChannelInboxFromPg(reader, 'myia-ai-01')).toBeNull();

    expect(recyclePool).toHaveBeenCalledTimes(1);
    expect(noteIt()).toBe('host-gone');
  });

  test('seat fault → reported as such, the pool is left alone', async () => {
    const { reader, recyclePool } = failingReader(statementTimeout);

    expect(await readChannelInboxFromPg(reader, 'myia-ai-01')).toBeNull();

    expect(recyclePool).not.toHaveBeenCalled();
    expect(noteIt()).toBe('seat-fault');
  });

  test('a reader without the recycle seam is still served (the method is optional)', async () => {
    const reader = { ...getReaderDouble() } as IUnifiedStoreReader; // no recyclePool
    mockGetRooSyncMailbox.mockRejectedValueOnce(hostRefused);

    expect(await readChannelInboxFromPg(reader, 'myia-ai-01')).toBeNull();
    expect(noteIt()).toBe('host-gone');
  });

  test.each([
    ['readChannelInboxFromPg', (reader: IUnifiedStoreReader) => readChannelInboxFromPg(reader, 'myia-ai-01')],
    ['readChannelMailboxFromPg', (reader: IUnifiedStoreReader) => readChannelMailboxFromPg(reader, 'myia-ai-01')],
    ['countChannelInboxFromPg', (reader: IUnifiedStoreReader) => countChannelInboxFromPg(reader, 'myia-ai-01')],
    ['readWholeChannelFromPg', (reader: IUnifiedStoreReader) => readWholeChannelFromPg(reader)],
    ['readChannelSweepRowsFromPg', (reader: IUnifiedStoreReader) => readChannelSweepRowsFromPg(reader, 'myia-ai-01')],
    ['getChannelMessageFromPg', (reader: IUnifiedStoreReader) => getChannelMessageFromPg(reader, 'msg-1')],
  ])('%s — host gone: null returned, class reported, pool recycled once', async (_label, read) => {
    const { reader, recyclePool } = failingReader(hostRefused);

    expect(await read(reader)).toBeNull();

    expect(recyclePool).toHaveBeenCalledTimes(1);
    expect(noteIt()).toBe('host-gone');
  });
});

// ─── PgUnifiedStoreReader SQL shape ─────────────────────────────────

describe('PgUnifiedStoreReader channel SQL shape', () => {
  beforeEach(() => {
    // Re-arm implementations: earlier describes call vi.clearAllMocks(), and
    // the global setup may restore mocks between tests (same defensive
    // pattern as roosync-channel-dual-write.test.ts).
    mockConnect.mockResolvedValue({ query: mockQuery, release: vi.fn() });
    mockQuery.mockResolvedValue({ rows: [] });
  });

  test('mailbox query bounds candidates via ANY(to_machine) + live set, no SELECT * (#4131 B15)', async () => {
    const { PgUnifiedStoreReader } = await import('../PgUnifiedStoreReader.js');
    const reader = new PgUnifiedStoreReader({
      connectionString: 'postgres://t:t@localhost:5432/x',
    });
    await reader.getRooSyncMailbox('myia-ai-01');

    const call = mockQuery.mock.calls.find((c) =>
      String(c[0]).includes('FROM roosync_messages')
    )!;
    const sql = String(call[0]);
    expect(sql).toContain("status <> 'archived'");
    expect(sql).toContain('destroyed_at IS NULL');
    // Array-shaped recipient clause — serves idx_roosync_messages_mailbox_live
    // (migrations/011); the OR form degraded every plan (57 K-row scans).
    expect(sql).toContain('to_machine = ANY($1::text[])');
    expect(sql).not.toContain('to_machine IN (');
    // #4131 B15: explicit column projection, never SELECT * on this path.
    expect(sql).not.toContain('SELECT *');
    expect(sql).toContain('ORDER BY created_at DESC');
    expect(call[1]).toEqual([['myia-ai-01', 'all', 'All']]);
  });

  test('mailbox bodyChars plumbs the body projection (#4131 B15)', async () => {
    const { PgUnifiedStoreReader } = await import('../PgUnifiedStoreReader.js');
    const reader = new PgUnifiedStoreReader({
      connectionString: 'postgres://t:t@localhost:5432/x',
    });

    await reader.getRooSyncMailbox('myia-ai-01', { bodyChars: 101 });
    let sql = String(mockQuery.mock.calls.at(-1)![0]);
    expect(sql).toContain('LEFT(body, $2) AS body');
    expect(mockQuery.mock.calls.at(-1)![1]).toEqual([['myia-ai-01', 'all', 'All'], 101]);

    await reader.getRooSyncMailbox('myia-ai-01', { bodyChars: 0 });
    sql = String(mockQuery.mock.calls.at(-1)![0]);
    expect(sql).toContain("'' AS body");
    // Constant '' — no second parameter.
    expect(mockQuery.mock.calls.at(-1)![1]).toEqual([['myia-ai-01', 'all', 'All']]);
  });

  test('channel sweep bodyChars=0 blanks ONLY the payload — same live set and ordering (#4731)', async () => {
    const { PgUnifiedStoreReader } = await import('../PgUnifiedStoreReader.js');
    const reader = new PgUnifiedStoreReader({
      connectionString: 'postgres://t:t@localhost:5432/x',
    });

    // Full-fidelity read: the reference SQL (whole-pool scans, #4302).
    await reader.getRooSyncChannelMessages();
    const fullSql = String(mockQuery.mock.calls.at(-1)![0]);

    // #4731: the sweeps' projection — constant '' body, everything else equal.
    await reader.getRooSyncChannelMessages({ bodyChars: 0 });
    const bodylessSql = String(mockQuery.mock.calls.at(-1)![0]);

    expect(bodylessSql).toContain("'' AS body");
    // Same row selection: the body projection is the ONLY difference.
    expect(bodylessSql.replace("'' AS body", 'body')).toBe(fullSql);
    expect(bodylessSql).toContain("status <> 'archived'");
    expect(bodylessSql).toContain('destroyed_at IS NULL');
    expect(bodylessSql).toContain('ORDER BY created_at DESC');
    expect(bodylessSql).not.toContain('SELECT *');
    // Constant '' — no bind parameter for the body.
    expect(mockQuery.mock.calls.at(-1)![1]).toEqual([]);
  });

  test('whole-channel read with autoDestructOnly narrows the row set server-side (#4731 lever 6)', async () => {
    const { PgUnifiedStoreReader } = await import('../PgUnifiedStoreReader.js');
    const reader = new PgUnifiedStoreReader({
      connectionString: 'postgres://t:t@localhost:5432/x',
    });

    await reader.getRooSyncChannelMessages({ bodyChars: 0, autoDestructOnly: true });
    const sql = String(mockQuery.mock.calls.at(-1)![0]);

    // The two sweeps only ever act on a row that carries one of these keys
    // (cleanupExpiredIn, expiryReminderMinutesLeft); every other live row is
    // fetched today for nothing.
    for (const key of ['expires_at', 'auto_destruct', 'destruct_after']) {
      expect(sql).toContain(`options ? '${key}'`);
    }
    expect(sql).toContain(' OR ');
    // It is a row filter: inside the WHERE clause, before the ordering.
    const predicateAt = sql.indexOf("options ? 'expires_at'");
    expect(predicateAt).toBeGreaterThan(sql.indexOf('WHERE'));
    expect(predicateAt).toBeLessThan(sql.indexOf('ORDER BY'));
    // No bind parameter is added; the body projection is unchanged.
    expect(mockQuery.mock.calls.at(-1)![1]).toEqual([]);
    expect(sql).toContain("'' AS body");
  });

  test('whole-channel read without autoDestructOnly keeps the full live set (default unchanged)', async () => {
    const { PgUnifiedStoreReader } = await import('../PgUnifiedStoreReader.js');
    const reader = new PgUnifiedStoreReader({
      connectionString: 'postgres://t:t@localhost:5432/x',
    });

    await reader.getRooSyncChannelMessages({ bodyChars: 0 });
    const sql = String(mockQuery.mock.calls.at(-1)![0]);

    expect(sql).not.toContain("options ? '");
  });

  test('whole-channel read with autoDestructOnly + includeArchived also selects the ARCHIVED rows carrying a deadline (#6040 B)', async () => {
    const { PgUnifiedStoreReader } = await import('../PgUnifiedStoreReader.js');
    const reader = new PgUnifiedStoreReader({
      connectionString: 'postgres://t:t@localhost:5432/x',
    });

    // The destroy sweep's read (cleanupExpiredMessages). A read message is
    // archived at 7 days (`autoArchiveOld`, run just before that sweep on an
    // inbox read); with the live set alone, a message archived before its
    // deadline was never destroyed — 97 such messages on the store at the
    // review of ms#2581.
    await reader.getRooSyncChannelMessages({ bodyChars: 0, autoDestructOnly: true, includeArchived: true });
    const sql = String(mockQuery.mock.calls.at(-1)![0]);
    const where = sql.slice(sql.indexOf('WHERE'), sql.indexOf('ORDER BY'));

    // Every non-destroyed row carrying `options.expires_at`, whatever its status.
    expect(where).toContain("options ? 'expires_at'");
    expect(where).toContain('destroyed_at IS NULL');
    expect(where).not.toContain('status');
    // The sweep decides on `expires_at` alone (cleanupExpiredIn): the two
    // other keys of the live filter are not asked for here.
    expect(where).not.toContain("options ? 'auto_destruct'");
    expect(where).not.toContain("options ? 'destruct_after'");
    // Projection and ordering are those of every sweep read.
    expect(sql).toContain("'' AS body");
    expect(sql).toContain('ORDER BY created_at DESC');
    expect(sql).not.toContain('SELECT *');
    expect(mockQuery.mock.calls.at(-1)![1]).toEqual([]);
  });

  test('the live auto-destruct set is unchanged: archived rows stay out of the reminder sweep (#6040 B)', async () => {
    const { PgUnifiedStoreReader } = await import('../PgUnifiedStoreReader.js');
    const reader = new PgUnifiedStoreReader({
      connectionString: 'postgres://t:t@localhost:5432/x',
    });

    // Without `includeArchived` — what sendExpiryReminders asks for — the
    // filter is the one pinned above for #4731 lever 6, archived rows excluded.
    await reader.getRooSyncChannelMessages({ bodyChars: 0, autoDestructOnly: true });
    const sql = String(mockQuery.mock.calls.at(-1)![0]);
    const where = sql.slice(sql.indexOf('WHERE'), sql.indexOf('ORDER BY'));

    expect(where).toContain("status <> 'archived'");
    expect(where).toContain('destroyed_at IS NULL');
    for (const key of ['expires_at', 'auto_destruct', 'destruct_after']) {
      expect(where).toContain(`options ? '${key}'`);
    }
  });

  test('includeArchived without autoDestructOnly widens nothing (#6040 B)', async () => {
    const { PgUnifiedStoreReader } = await import('../PgUnifiedStoreReader.js');
    const reader = new PgUnifiedStoreReader({
      connectionString: 'postgres://t:t@localhost:5432/x',
    });

    // The option is defined for the destroy sweep only. Alone, the read keeps
    // its default: the live set, no row filter.
    await reader.getRooSyncChannelMessages({ bodyChars: 0, includeArchived: true });
    const sql = String(mockQuery.mock.calls.at(-1)![0]);

    expect(sql).toContain("status <> 'archived'");
    expect(sql).toContain('destroyed_at IS NULL');
    expect(sql).not.toContain("options ? '");
  });

  test('by-id lookup is a primary-key select', async () => {
    const { PgUnifiedStoreReader } = await import('../PgUnifiedStoreReader.js');
    const reader = new PgUnifiedStoreReader({
      connectionString: 'postgres://t:t@localhost:5432/x',
    });
    await reader.getRooSyncMessageById('msg-1');

    const call = mockQuery.mock.calls.find((c) =>
      String(c[0]).includes('WHERE id = $1')
    )!;
    expect(String(call[0])).toContain('SELECT * FROM roosync_messages');
    expect(call[1]).toEqual(['msg-1']);
  });

  test('rows are mapped with the full-fidelity columns', async () => {
    // First Once = init()'s SELECT 1 probe (same mockQuery via the client).
    mockQuery.mockResolvedValueOnce({ rows: [] });
    mockQuery.mockResolvedValueOnce({
      rows: [{
        id: 'm1',
        thread_id: null,
        from_machine: 'a',
        from_workspace: '',
        to_machine: 'all',
        to_workspace: '',
        subject: 's',
        body: 'b',
        priority: 'LOW',
        status: 'unread',
        tags: [],
        attachment_refs: [],
        created_at: new Date('2026-08-18T10:00:00Z'),
        reply_to: null,
        read_by: ['x'],
        options: { auto_destruct: true },
        destroyed_at: null,
        destroyed_reason: null,
        reminder_sent_at: null,
      }],
    });
    const { PgUnifiedStoreReader } = await import('../PgUnifiedStoreReader.js');
    const reader = new PgUnifiedStoreReader({
      connectionString: 'postgres://t:t@localhost:5432/x',
    });
    const row = await reader.getRooSyncMessageById('m1');
    expect(row).toMatchObject({
      id: 'm1',
      created_at: '2026-08-18T10:00:00.000Z',
      read_by: ['x'],
      options: { auto_destruct: true },
    });
  });
});
