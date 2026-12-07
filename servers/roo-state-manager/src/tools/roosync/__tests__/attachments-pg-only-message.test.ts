/**
 * #5186 — un message persisté côté PG SEUL n'était pas resoluble par
 * (message_id, filename).
 *
 * Constat de l'issue (#5186, 07/12, siège PG-primaire) : `attachments_get` par
 * (message_id, filename) refusait « Message introuvable » deux fois, alors que
 * `attachments_list` (scan PG) rendait l'UUID en 1,4 s. Cause : les refs sont
 * résolues par `getMessage(messageId)` SANS callerId — la surface attachments
 * n'en résout pas (`as` y est refusé, messages.ts) — donc bornée aux fichiers ;
 * sur un siège PG-primaire, un message n'a plus de fichier.
 *
 * Ce fichier épingle, store PRÉSENT (`assertSharedStoreAccessible` passe) :
 *   1. (message_id, filename) rend l'UUID et sert la pièce depuis PG — copie
 *      `targetPath` ET mode inline ;
 *   2. `attachments_list` retrouve son chemin ciblé O(k) (le scan n'est
 *      jamais appelé pour un message connu) ;
 *   3. message PG sans ref → vide définitif, jamais « introuvable » ;
 *   4. filename absent des refs PG → liste ce qui EST disponible ;
 *   5. inconnu des deux moitiés, ou PG en échec → « Message introuvable »
 *      inchangé (le contrat null de getChannelMessageFromPg, jamais une levée) ;
 *   6. siège classique (aucune config PG) → PG jamais consulté, inchangé ;
 *   7. message encore fichier → servi par le fichier, PG jamais consulté.
 *
 * `MessageManager`, `roosync-attachment-pg`, `getChannelMessageFromPg` et
 * `AttachmentManager` restent RÉELS ; seules les fabriques de lecteur/écrivain
 * sont doublées (même seam que roosync-attachment-pg.test.ts) — aucun Postgres
 * requis, et le mapping des lignes PG est exercé pour de vrai.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as path from 'path';
import * as os from 'os';
import { mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from 'fs';

const { mockGetUnifiedStoreReader, mockGetUnifiedStoreWriter, managerRef } = vi.hoisted(() => ({
  mockGetUnifiedStoreReader: vi.fn(),
  mockGetUnifiedStoreWriter: vi.fn(),
  managerRef: { current: null as unknown },
}));

// Seam des fabriques (roosync-attachment-pg.test.ts) : le module PG réel
// tourne, `getAttachmentPgReader()` rend le lecteur doublé quand sa porte est
// ouverte. Les deux moitiés (canal et attachments) partagent ce lecteur.
vi.mock('../../../services/unified-store/reader-factory.js', () => ({
  getUnifiedStoreReader: () => mockGetUnifiedStoreReader(),
  resetReaderInstance: vi.fn(),
}));

vi.mock('../../../services/unified-store/writer-factory.js', () => ({
  getUnifiedStoreWriter: () => mockGetUnifiedStoreWriter(),
  resetWriterInstance: vi.fn(),
}));

vi.mock('../../../services/MessageManager.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../services/MessageManager.js')>();
  return { ...actual, getMessageManager: () => managerRef.current };
});

import {
  roosyncAttachments,
  roosyncGetAttachment,
  roosyncListAttachments,
} from '../roosync-attachments.tool.js';
import { MessageManager, type Message } from '../../../services/MessageManager.js';
import type {
  RooSyncAttachmentMetadataRow,
  RooSyncMessageRow,
} from '../../../services/unified-store/types.js';

const storePath = path.join(os.tmpdir(), `rsm-5186-attachments-${process.pid}`);
const outDir = path.join(os.tmpdir(), `rsm-5186-out-${process.pid}`);
const MESSAGE_ID = 'msg-5186-pg-only';
const ATTACHMENT_UUID = 'att-5186-pg-only';
const FILENAME = 'rapport-5186.txt';
const PAYLOAD = Buffer.from('contenu servi par PG, store present');
const WATCHED_ENV = [
  'ROOSYNC_SHARED_PATH',
  'ROOSYNC_MACHINE_ID',
  'ROOSYNC_WORKSPACE_ID',
  'UNIFIED_STORE_CHANNEL_READ_PG',
  'UNIFIED_STORE_CHANNEL_PG_PRIMARY',
  'UNIFIED_STORE_PG_URL',
] as const;
let savedEnv: Record<string, string | undefined> = {};

function messageRow(overrides: Partial<RooSyncMessageRow> = {}): RooSyncMessageRow {
  return {
    id: MESSAGE_ID,
    thread_id: null,
    from_machine: 'myia-po-2027',
    from_workspace: 'claudish',
    to_machine: 'myia-ai-01',
    to_workspace: 'roo-extensions',
    subject: '[TASK] pièce jointe servie par PG seul',
    body: 'corps du message',
    priority: 'MEDIUM',
    status: 'unread',
    tags: [],
    attachment_refs: [{ uuid: ATTACHMENT_UUID, filename: FILENAME, sizeBytes: PAYLOAD.length }],
    created_at: '2026-12-07T05:40:00.000Z',
    reply_to: null,
    read_by: [],
    read_by_workspace: [],
    options: {},
    ...overrides,
  };
}

function attachmentMetaRow(
  overrides: Partial<RooSyncAttachmentMetadataRow> = {},
): RooSyncAttachmentMetadataRow {
  return {
    id: ATTACHMENT_UUID,
    filename: FILENAME,
    mime: 'text/plain',
    size: PAYLOAD.length,
    sha256: null,
    uploaderMachine: 'myia-po-2027',
    uploaderWorkspace: null,
    messageId: MESSAGE_ID,
    uploadedAt: '2026-12-07T05:40:00.000Z',
    ...overrides,
  };
}

/**
 * Lecteur PG doublé, fidèle aux contrats du vrai reader : une requête par id
 * inconnu rend null, une requête de métadonnées ne rend que les UUID demandés.
 */
function fakeReader(overrides: Record<string, unknown> = {}) {
  return {
    isNull: () => false,
    getRooSyncMailbox: vi.fn().mockResolvedValue([]),
    getRooSyncMessageById: vi.fn().mockResolvedValue(messageRow()),
    getRooSyncChannelMessages: vi.fn().mockResolvedValue([]),
    getRooSyncAttachmentById: vi.fn(async (id: string) =>
      id === ATTACHMENT_UUID ? { ...attachmentMetaRow(), payload: PAYLOAD } : null),
    listRooSyncAttachmentMetadata: vi.fn(async (uuids: string[]) =>
      uuids.includes(ATTACHMENT_UUID) ? [attachmentMetaRow()] : []),
    scanRooSyncAttachments: vi.fn().mockResolvedValue([attachmentMetaRow()]),
    ...overrides,
  };
}

/** Message encore sur la moitié fichier — le store PRÉSENT en porte l'inbox. */
function writeMessageFile(attachments: Message['attachments']): void {
  const inbox = path.join(storePath, 'messages', 'inbox');
  mkdirSync(inbox, { recursive: true });
  const message: Message = {
    id: MESSAGE_ID,
    from: 'myia-po-2027:claudish',
    to: 'myia-ai-01:roo-extensions',
    subject: 'message encore fichier',
    body: 'corps',
    priority: 'MEDIUM',
    timestamp: '2026-12-07T05:40:00.000Z',
    status: 'unread',
    attachments,
  };
  writeFileSync(path.join(inbox, `${MESSAGE_ID}.json`), JSON.stringify(message), 'utf-8');
}

const textOf = (result: { content: Array<{ type: string; text: string }> }) => result.content[0]!.text;

beforeEach(() => {
  savedEnv = {};
  for (const key of WATCHED_ENV) savedEnv[key] = process.env[key];
  process.env.ROOSYNC_SHARED_PATH = storePath;
  process.env.ROOSYNC_MACHINE_ID = 'myia-ai-01';
  process.env.ROOSYNC_WORKSPACE_ID = 'roo-extensions';
  delete process.env.UNIFIED_STORE_CHANNEL_READ_PG;
  // Siège PG-primaire : les messages ne sont plus écrits en fichiers.
  process.env.UNIFIED_STORE_CHANNEL_PG_PRIMARY = '1';
  process.env.UNIFIED_STORE_PG_URL = 'postgres://test@localhost:5432/test';
  rmSync(storePath, { recursive: true, force: true });
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(storePath, { recursive: true }); // store PRÉSENT : le cœur du cas
  mkdirSync(outDir, { recursive: true });
  managerRef.current = new MessageManager(storePath);
  // Défaut : lecteur nul — un chemin qui atteindrait la fabrique sans que le
  // test l'ait armé reste inerte (et « PG jamais consulté » le détecte).
  mockGetUnifiedStoreReader.mockReset().mockReturnValue({ isNull: () => true });
  mockGetUnifiedStoreWriter.mockReset().mockReturnValue({
    insertRooSyncAttachment: vi.fn().mockResolvedValue(undefined),
    deleteRooSyncAttachment: vi.fn().mockResolvedValue(1),
  });
});

afterEach(() => {
  rmSync(storePath, { recursive: true, force: true });
  rmSync(outDir, { recursive: true, force: true });
  for (const key of WATCHED_ENV) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

describe('#5186 — prémisse : sans callerId, getMessage reste borné aux fichiers', () => {
  it('le message PG-seul est introuvable par la moitié fichier, store présent', async () => {
    const reader = fakeReader();
    // PG répondrait à cet id ; seul le refus de PG sans callerId explique le miss.
    mockGetUnifiedStoreReader.mockReturnValue(reader);

    const manager = managerRef.current as MessageManager;
    await expect(manager.getMessage(MESSAGE_ID)).resolves.toBeNull();
    expect(reader.getRooSyncMessageById).not.toHaveBeenCalled();
  });
});

describe('#5186 — attachments_get par (message_id, filename), message PG-seul', () => {
  it('rend l’UUID et sert la pièce depuis PG (copie targetPath)', async () => {
    const reader = fakeReader();
    mockGetUnifiedStoreReader.mockReturnValue(reader);
    const outFile = path.join(outDir, FILENAME);

    const text = textOf(await roosyncGetAttachment({
      message_id: MESSAGE_ID,
      filename: FILENAME,
      targetPath: outFile,
    }));

    expect(text).toContain('✅');
    expect(text).toContain(ATTACHMENT_UUID);
    expect(text).not.toContain('Message introuvable');
    expect(reader.getRooSyncAttachmentById).toHaveBeenCalledWith(ATTACHMENT_UUID);
    expect(readFileSync(outFile)).toEqual(PAYLOAD);
  });

  it('mode inline (sans targetPath) : le contenu PG voyage dans le résultat', async () => {
    mockGetUnifiedStoreReader.mockReturnValue(fakeReader());

    const text = textOf(await roosyncGetAttachment({ message_id: MESSAGE_ID, filename: FILENAME }));

    expect(text).toContain('inline');
    expect(text).toContain(PAYLOAD.toString('base64'));
  });

  it('l’outil consolidé (action=get) suit le même chemin', async () => {
    mockGetUnifiedStoreReader.mockReturnValue(fakeReader());

    const text = textOf(await roosyncAttachments({
      action: 'get',
      message_id: MESSAGE_ID,
      filename: FILENAME,
    }));

    expect(text).toContain(ATTACHMENT_UUID);
    expect(text).toContain(PAYLOAD.toString('base64'));
  });

  it('filename absent des refs PG : liste ce qui EST disponible, ne lit rien', async () => {
    const reader = fakeReader();
    mockGetUnifiedStoreReader.mockReturnValue(reader);

    const text = textOf(await roosyncGetAttachment({
      message_id: MESSAGE_ID,
      filename: 'ghost.key',
      targetPath: path.join(outDir, 'ghost.key'),
    }));

    expect(text).toContain('Aucune pièce jointe nommée');
    expect(text).toContain(FILENAME);
    expect(reader.getRooSyncAttachmentById).not.toHaveBeenCalled();
  });

  it('message PG sans ref : « n’a aucune pièce jointe », pas « introuvable »', async () => {
    mockGetUnifiedStoreReader.mockReturnValue(
      fakeReader({ getRooSyncMessageById: vi.fn().mockResolvedValue(messageRow({ attachment_refs: [] })) }),
    );

    const text = textOf(await roosyncGetAttachment({ message_id: MESSAGE_ID, filename: FILENAME }));

    expect(text).toContain("n'a aucune pièce jointe");
    expect(text).not.toContain('Message introuvable');
  });

  it('inconnu des deux moitiés : « Message introuvable » inchangé', async () => {
    mockGetUnifiedStoreReader.mockReturnValue(
      fakeReader({ getRooSyncMessageById: vi.fn().mockResolvedValue(null) }),
    );

    const text = textOf(await roosyncGetAttachment({ message_id: MESSAGE_ID, filename: FILENAME }));

    expect(text).toContain('Message introuvable');
  });

  it('PG en échec : « Message introuvable » (contrat null), le tool ne lève pas', async () => {
    const reader = fakeReader({
      getRooSyncMessageById: vi.fn().mockRejectedValue(new Error('pg down')),
    });
    mockGetUnifiedStoreReader.mockReturnValue(reader);

    const text = textOf(await roosyncGetAttachment({ message_id: MESSAGE_ID, filename: FILENAME }));

    expect(text).toContain('Message introuvable');
    expect(reader.getRooSyncAttachmentById).not.toHaveBeenCalled();
  });

  it('siège classique (aucune config PG) : PG jamais consulté, message introuvable', async () => {
    // Aucune porte PG ouverte : ce siège n'a pas de moitié PG à interroger.
    delete process.env.UNIFIED_STORE_PG_URL;
    delete process.env.UNIFIED_STORE_CHANNEL_PG_PRIMARY;
    const outFile = path.join(outDir, FILENAME);

    const text = textOf(await roosyncGetAttachment({
      message_id: MESSAGE_ID,
      filename: FILENAME,
      targetPath: outFile,
    }));

    expect(text).toContain('Message introuvable');
    expect(mockGetUnifiedStoreReader).not.toHaveBeenCalled();
    expect(existsSync(outFile)).toBe(false);
  });

  it('message encore fichier : servi par le fichier, PG jamais consulté', async () => {
    // PG porte un AUTRE uuid : il ne doit pas gagner contre le fichier.
    const reader = fakeReader({
      getRooSyncAttachmentById: vi.fn(async (id: string) =>
        id === 'att-file' ? { ...attachmentMetaRow({ id: 'att-file' }), payload: PAYLOAD } : null),
    });
    mockGetUnifiedStoreReader.mockReturnValue(reader);
    writeMessageFile([{ uuid: 'att-file', filename: FILENAME, sizeBytes: PAYLOAD.length }]);
    const outFile = path.join(outDir, FILENAME);

    const text = textOf(await roosyncGetAttachment({
      message_id: MESSAGE_ID,
      filename: FILENAME,
      targetPath: outFile,
    }));

    expect(text).toContain('att-file');
    expect(text).not.toContain(ATTACHMENT_UUID);
    expect(reader.getRooSyncMessageById).not.toHaveBeenCalled();
    expect(readFileSync(outFile)).toEqual(PAYLOAD);
  });
});

describe('#5186 — attachments_list, message PG-seul', () => {
  it('retrouve le chemin ciblé O(k) : refs PG → listAttachmentsByRefs, scan jamais appelé', async () => {
    const reader = fakeReader();
    mockGetUnifiedStoreReader.mockReturnValue(reader);

    const text = textOf(await roosyncListAttachments({ message_id: MESSAGE_ID }));

    expect(text).toContain(ATTACHMENT_UUID);
    expect(text).toContain('**Total :** 1');
    expect(reader.listRooSyncAttachmentMetadata).toHaveBeenCalledWith([ATTACHMENT_UUID]);
    expect(reader.scanRooSyncAttachments).not.toHaveBeenCalled();
  });

  it('message PG sans ref : vide probant, scan jamais appelé', async () => {
    const reader = fakeReader({
      getRooSyncMessageById: vi.fn().mockResolvedValue(messageRow({ attachment_refs: [] })),
    });
    mockGetUnifiedStoreReader.mockReturnValue(reader);

    const text = textOf(await roosyncListAttachments({ message_id: MESSAGE_ID }));

    expect(text).toContain('Aucune pièce jointe trouvée');
    expect(reader.scanRooSyncAttachments).not.toHaveBeenCalled();
  });

  it('inconnu des deux moitiés : retombe sur le scan historique filtré (#3256)', async () => {
    const reader = fakeReader({ getRooSyncMessageById: vi.fn().mockResolvedValue(null) });
    mockGetUnifiedStoreReader.mockReturnValue(reader);

    const text = textOf(await roosyncListAttachments({ message_id: MESSAGE_ID }));

    // Siège PG-primaire : le scan lit PG (indexé), il ne touche pas GDrive.
    expect(text).toContain(ATTACHMENT_UUID);
    expect(reader.scanRooSyncAttachments).toHaveBeenCalledWith(MESSAGE_ID);
  });
});
