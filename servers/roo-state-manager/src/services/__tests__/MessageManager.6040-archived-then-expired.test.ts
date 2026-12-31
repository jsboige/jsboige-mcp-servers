/**
 * #6040 B (roo-extensions) — « archivé puis échu » : un message à durée de vie
 * archivé AVANT son échéance est détruit à l'échéance.
 *
 * Trou mesuré par la revue de ms#2581 (myia-ai-01, 31/12) : le balayage de
 * destruction ne lisait que `status <> 'archived'`. Or un message lu est
 * archivé à 7 jours (`autoArchiveOld`, lancé juste AVANT ce balayage sur une
 * lecture d'inbox) et la durée de vie par défaut d'une pièce de clé est de
 * 7 jours aussi : la rangée quittait le jeu lu au moment même où elle
 * devenait échéable. 97 messages archivés à échéance passée n'avaient jamais
 * été détruits, dont 13 avec une pièce de clé.
 *
 * Ce que cette suite épingle, sur le chemin PG (PostgreSQL primaire) :
 *   1. archivé puis échu → le balayage de destruction le trouve : pièce
 *      purgée, corps vidé, rangée estampillée, une fois ;
 *   2. un message vivant échu est détruit comme avant (même balayage) ;
 *   3. archivé → aucun rappel d'échéance : un message archivé ne rappelle
 *      rien, le balayage des rappels garde le jeu vivant.
 *
 * Le texte SQL lui-même est épinglé ailleurs (`roosync-channel-read.test.ts`,
 * « #6040 B ») : le double de `readWholeChannelFromPg` ci-dessous applique la
 * MÊME sélection que la requête, pour que ces tests décident sur les rangées
 * que PG servirait vraiment.
 *
 * Seuls les TRANSPORTS sont doublés — la lecture PG et l'écrivain PG. Les
 * fonctions de magasin `updateRooSyncMessagePrimary` et
 * `destroyRooSyncMessageInStore` sont réelles : c'est elles qui purgent la
 * pièce puis estampillent la rangée, et l'état final lu par ces tests est
 * celui qu'elles ont écrit, pas celui d'un double.
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import type { AttachmentManager } from '../roosync/AttachmentManager.js';
import type { Message } from '../MessageManager.js';

const MACHINE = 'myia-po-2024';
const WORKSPACE = 'roo-extensions';

const KEY_PIECE_UUID = 'uuid-key-piece-6040';

/** Envoi du message ; l'horloge du test part d'ici. */
const T0 = Date.UTC(2027, 0, 1, 12, 0, 0);
/** `destruct_after: '7d'` — la durée de vie par défaut d'une pièce de clé. */
const DEADLINE = T0 + 7 * 24 * 60 * 60 * 1000;

const mocks = vi.hoisted(() => ({
  /** Whether the PG channel reader exists (the READ_PG gate). */
  pgActive: true,
  /** The rows the doubled PG surface holds. */
  rows: [] as Array<Record<string, unknown>>,
  /** Options of every whole-channel read, in call order. */
  wholeOpts: [] as unknown[],
  /** Every `UPDATE … WHERE id = $1` the store functions asked the writer for. */
  writerUpdates: [] as Array<{ id: string; fields: Record<string, unknown> }>,
  /** PG attachment payloads (`roosync_attachments`) the writer was asked to delete. */
  attachmentDeletes: [] as string[],
  /** GDrive attachment blobs the destruction asked the attachment store to delete. */
  deletes: [] as string[],
  sharedPath: '',
}));

vi.mock('@vibesync/core/utils/logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

type SweepOptions = {
  bodyChars?: number;
  autoDestructOnly?: boolean;
  includeArchived?: boolean;
};

// PG channel read surface. `mapRowToMessage` stays real; only the reader gate
// and the transport are doubled.
vi.mock('../unified-store/roosync-channel-read.js', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  const toMessage = (row: Record<string, unknown>) =>
    (actual.mapRowToMessage as (r: Record<string, unknown>) => unknown)(row) as Message;
  return {
    ...actual,
    getChannelPgReader: () => (mocks.pgActive ? { stub: true } : null),
    getChannelMessageFromPg: async (_reader: unknown, id: string) => {
      const row = mocks.rows.find((r) => r.id === id);
      return row ? toMessage(row) : null;
    },
    readWholeChannelFromPg: async (_reader: unknown, opts?: SweepOptions) => {
      mocks.wholeOpts.push(opts);
      // Same selection as PgUnifiedStoreReader.getRooSyncChannelMessages.
      return mocks.rows
        .filter((row) => {
          if (row.destroyed_at !== null) return false;
          const options = (row.options ?? {}) as Record<string, unknown>;
          if (opts?.autoDestructOnly !== true) return row.status !== 'archived';
          if (opts.includeArchived === true) return 'expires_at' in options;
          return row.status !== 'archived'
            && ('expires_at' in options || 'auto_destruct' in options || 'destruct_after' in options);
        })
        .map(toMessage);
    },
  };
});

// The PG writer, one level below the store functions: an in-memory table
// whose `UPDATE … WHERE id = $1` has no condition on `status`, as the real
// statement — an archived row is found, purged and stamped.
vi.mock('../unified-store/writer-factory.js', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    getUnifiedStoreWriter: () => ({
      insertRooSyncMessageChecked: async () => ({ ok: true, reason: 'written' }),
      updateRooSyncMessage: async (id: string, fields: Record<string, unknown>) => {
        mocks.writerUpdates.push({ id, fields });
        const row = mocks.rows.find((r) => r.id === id);
        if (!row) return 0;
        Object.assign(row, fields);
        return 1;
      },
      deleteRooSyncAttachment: async (uuid: string) => {
        mocks.attachmentDeletes.push(uuid);
      },
    }),
  };
});

// No real writer behind the fire-and-forget mirrors.
vi.mock('../unified-store/roosync-channel-dual-write.js', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    dualWriteRooSyncMessageReminderSent: async () => true,
    dualWriteRooSyncMessageArchived: async () => true,
    dualWriteRooSyncMessageDestroyed: async () => true,
    dualWriteRooSyncMessageRead: async () => true,
  };
});

import { MessageManager } from '../MessageManager.js';

/** One PG row with the columns `mapRowToMessage` reads. */
function row(overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    id: 'msg-6040',
    from_machine: 'myia-ai-01',
    from_workspace: 'roo-extensions',
    to_machine: MACHINE,
    to_workspace: WORKSPACE,
    subject: '#6040 fixture',
    body: 'La pièce jointe porte la valeur.',
    priority: 'MEDIUM',
    status: 'unread',
    created_at: new Date(T0).toISOString(),
    thread_id: null,
    reply_to: null,
    read_by: [],
    read_by_workspace: [],
    tags: [],
    attachment_refs: [],
    options: {},
    reminder_sent_at: null,
    destroyed_at: null,
    destroyed_reason: null,
    ...overrides,
  };
}

/** A delivery carrying a key piece, with the default lifetime and no `auto_destruct`. */
function keyPieceRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return row({
    id: 'msg-key-piece',
    attachment_refs: [{ uuid: KEY_PIECE_UUID, filename: 'openai_api_key.txt', sizeBytes: 21 }],
    options: { destruct_after: '7d', expires_at: new Date(DEADLINE).toISOString() },
    ...overrides,
  });
}

let previousEnv: Record<string, string | undefined>;
let manager: MessageManager;
let sendMessage: ReturnType<typeof vi.spyOn>;

describe('#6040 B — archived before its deadline, destroyed at its deadline', () => {
  beforeEach(() => {
    mocks.pgActive = true;
    mocks.rows = [];
    mocks.wholeOpts = [];
    mocks.writerUpdates = [];
    mocks.attachmentDeletes = [];
    mocks.deletes = [];
    mocks.sharedPath = mkdtempSync(join(tmpdir(), 'rsm-6040-'));
    for (const dir of ['inbox', 'sent', 'archive']) {
      mkdirSync(join(mocks.sharedPath, 'messages', dir), { recursive: true });
    }

    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(T0);

    previousEnv = {
      ROOSYNC_MACHINE_ID: process.env.ROOSYNC_MACHINE_ID,
      ROOSYNC_WORKSPACE_ID: process.env.ROOSYNC_WORKSPACE_ID,
      UNIFIED_STORE_CHANNEL_READ_PG: process.env.UNIFIED_STORE_CHANNEL_READ_PG,
      UNIFIED_STORE_CHANNEL_PG_PRIMARY: process.env.UNIFIED_STORE_CHANNEL_PG_PRIMARY,
      UNIFIED_STORE_DUAL_WRITE: process.env.UNIFIED_STORE_DUAL_WRITE,
      UNIFIED_STORE_PG_URL: process.env.UNIFIED_STORE_PG_URL,
    };
    process.env.ROOSYNC_MACHINE_ID = MACHINE;
    process.env.ROOSYNC_WORKSPACE_ID = WORKSPACE;
    process.env.UNIFIED_STORE_CHANNEL_READ_PG = '1';
    // PostgreSQL is the primary surface of the channel: the row is the message.
    process.env.UNIFIED_STORE_CHANNEL_PG_PRIMARY = '1';
    process.env.UNIFIED_STORE_DUAL_WRITE = '1';
    process.env.UNIFIED_STORE_PG_URL = 'postgres://unit-test.invalid:5432/rsm';

    manager = new MessageManager(mocks.sharedPath);
    // The attachment store is a double: destruction is observed, nothing is read.
    manager.setAttachmentManager({
      getAttachmentMetadata: async (uuid: string) => ({ uuid, originalName: 'openai_api_key.txt' }),
      deleteAttachment: async (uuid: string) => {
        mocks.deletes.push(uuid);
      },
    } as unknown as AttachmentManager);
    sendMessage = vi.spyOn(manager, 'sendMessage').mockResolvedValue({} as Message);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(mocks.sharedPath, { recursive: true, force: true });
  });

  test('archivé puis échu : pièce purgée, corps vidé, rangée estampillée', async () => {
    mocks.rows = [keyPieceRow()];

    // Day 0: the recipient archives the message — long before its deadline.
    expect(await manager.archiveMessage('msg-key-piece')).toBe(true);
    expect(mocks.rows[0].status).toBe('archived');

    // Before the deadline: nothing to destroy, the message is kept whole.
    expect(await manager.cleanupExpiredMessages()).toBe(0);
    expect(mocks.rows[0].body).not.toBe('[DESTROYED]');
    expect(mocks.deletes).toEqual([]);

    // The deadline passes.
    vi.setSystemTime(DEADLINE + 60_000);
    const destroyed = await manager.cleanupExpiredMessages();

    expect(destroyed).toBe(1);
    // The sweep asked for the archived rows — without `includeArchived`, the
    // archived row is not in what PG serves and this test reads 0.
    expect(mocks.wholeOpts.at(-1)).toEqual({ bodyChars: 0, autoDestructOnly: true, includeArchived: true });
    // The piece is purged BEFORE the row is stamped — the GDrive blob, then
    // the PG payload, then the stamp: that order is the real store function's.
    expect(mocks.deletes).toEqual([KEY_PIECE_UUID]);
    expect(mocks.attachmentDeletes).toEqual([KEY_PIECE_UUID]);
    const stamp = mocks.writerUpdates.at(-1);
    expect(stamp?.id).toBe('msg-key-piece');
    expect(Object.keys(stamp?.fields ?? {}).sort()).toEqual(['body', 'destroyed_at', 'destroyed_reason']);
    expect(stamp?.fields.destroyed_reason).toBe('ttl_expired');

    // The row as the store left it.
    const stored = mocks.rows[0];
    expect(stored.status).toBe('archived'); // the archive itself is not undone
    expect(stored.body).toBe('[DESTROYED]');
    expect(stored.destroyed_at).toBe(new Date(DEADLINE + 60_000).toISOString());
    expect(stored.destroyed_reason).toBe('ttl_expired');

    // A second sweep finds nothing left: the destruction happened once.
    vi.setSystemTime(DEADLINE + 24 * 60 * 60 * 1000);
    expect(await manager.cleanupExpiredMessages()).toBe(0);
    expect(mocks.writerUpdates.filter((u) => u.fields.body === '[DESTROYED]')).toHaveLength(1);
    expect(mocks.deletes).toEqual([KEY_PIECE_UUID]);
    expect(mocks.attachmentDeletes).toEqual([KEY_PIECE_UUID]);
  });

  test('même balayage : le message vivant échu est détruit comme avant', async () => {
    mocks.rows = [
      keyPieceRow(),
      keyPieceRow({
        id: 'msg-archived',
        status: 'archived',
        attachment_refs: [],
        options: { destruct_after: '7d', expires_at: new Date(DEADLINE).toISOString() },
      }),
      // Archived, no deadline: the sweep has nothing to decide on it.
      row({ id: 'msg-plain-archived', status: 'archived' }),
    ];

    vi.setSystemTime(DEADLINE + 1);
    const destroyed = await manager.cleanupExpiredMessages();

    expect(destroyed).toBe(2);
    // The rows the store stamped.
    expect(mocks.rows.filter((r) => r.destroyed_at !== null).map((r) => r.id).sort())
      .toEqual(['msg-archived', 'msg-key-piece']);
    const untouched = mocks.rows.find((r) => r.id === 'msg-plain-archived');
    expect(untouched?.body).not.toBe('[DESTROYED]');
    expect(untouched?.destroyed_at).toBeNull();
  });

  test('archivé : aucun rappel d\'échéance — le balayage des rappels garde le jeu vivant', async () => {
    mocks.rows = [keyPieceRow()];
    // Three minutes before the deadline: inside the reminder window
    // (max(5 min, TTL × 10 %)).
    vi.setSystemTime(DEADLINE - 3 * 60 * 1000);

    // Live: the carrier is warned.
    expect(await manager.sendExpiryReminders()).toBe(1);
    expect(sendMessage).toHaveBeenCalledTimes(1);

    // Archived, never reminded (by hand here; `autoArchiveOld` does the same
    // on an inbox read).
    mocks.rows[0].status = 'archived';
    mocks.rows[0].reminder_sent_at = null;
    expect(await manager.sendExpiryReminders()).toBe(0);
    expect(sendMessage).toHaveBeenCalledTimes(1);
    // The reminder sweep did not ask for the archived rows.
    expect(mocks.wholeOpts.at(-1)).toEqual({ bodyChars: 0, autoDestructOnly: true });
  });
});
