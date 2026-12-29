/**
 * Tests unitaires pour roosync_read
 *
 * Couvre tous les modes de l'outil consolidé :
 * - mode: 'inbox' : Lire la boîte de réception
 * - mode: 'message' : Obtenir les détails d'un message
 *
 * Framework: Vitest
 * Coverage cible: >80%
 *
 * @module roosync/read.test
 * @version 1.0.0 (CONS-1)
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

// Unmock fs to use real filesystem for message fixtures
vi.unmock('fs');
vi.unmock('fs/promises');

// Unmock MessageManager and its dependencies to use real implementation
vi.unmock('../../../services/MessageManager.js');
vi.unmock('@vibesync/core/utils/logger');
vi.unmock('../../../types/errors.js');

import { existsSync, rmSync, mkdirSync } from 'fs';
import { join } from 'path';

// Mock getLocalMachineId and getLocalWorkspaceId pour contrôler l'émetteur dans les tests
vi.mock('../../../utils/message-helpers.js', async () => {
  const actual = await vi.importActual('../../../utils/message-helpers.js');
  const getLocalMachineId = vi.fn(() => 'test-machine');
  const getLocalWorkspaceId = vi.fn(() => undefined);
  const getLocalFullId = vi.fn(() => 'test-machine');
  return {
    ...actual,
    getLocalMachineId,
    getLocalWorkspaceId,
    getLocalFullId,
    // #3591: the real resolveCallerIdentity binds to the real module
    // internals and bypasses the mocks above — reimplement it against them.
    resolveCallerIdentity: (as?: string) => {
      if (!as) {
        return { machineId: getLocalMachineId(), workspaceId: getLocalWorkspaceId(), fullId: getLocalFullId() };
      }
      const parsed = actual.parseMachineWorkspace(actual.canonicalizeFullId(as));
      return {
        machineId: parsed.machineId,
        workspaceId: parsed.workspaceId,
        fullId: parsed.workspaceId ? `${parsed.machineId}:${parsed.workspaceId}` : parsed.machineId,
      };
    },
  };
});

// Mock getSharedStatePath pour utiliser un chemin de test
const testSharedStatePath = join(__dirname, '../../../__test-data__/shared-state-read');
vi.mock('../../../utils/server-helpers.js', () => ({
  getSharedStatePath: () => testSharedStatePath
}));

// Mock getMessageManager to use test path (real getMessageManager uses require() which fails in vitest ESM)
vi.mock('../../../services/MessageManager.js', async () => {
  const actual = await vi.importActual('../../../services/MessageManager.js') as any;
  return {
    ...actual,
    getMessageManager: () => new actual.MessageManager(testSharedStatePath),
  };
});

// Import après les mocks
import { roosyncRead } from '../read.js';
import { MessageManager } from '../../../services/MessageManager.js';

// Sequential execution required because tests share the same testSharedStatePath
// and cleanup in afterEach can interfere with parallel tests
describe.sequential('roosyncRead', () => {
  let messageManager: MessageManager;

  beforeEach(async () => {
    // Setup : créer répertoire temporaire pour tests isolés
    const dirs = [
      testSharedStatePath,
      join(testSharedStatePath, 'messages'),
      join(testSharedStatePath, 'messages/inbox'),
      join(testSharedStatePath, 'messages/sent'),
      join(testSharedStatePath, 'messages/archive')
    ];

    for (const dir of dirs) {
      if (!existsSync(dir)) {
        mkdirSync(dir, { recursive: true });
      }
    }

    messageManager = new MessageManager(testSharedStatePath);
  });

  afterEach(async () => {
    // Cleanup : supprimer répertoire test pour isolation
    if (existsSync(testSharedStatePath)) {
      rmSync(testSharedStatePath, { recursive: true, force: true });
    }
  });

  // ============================================================
  // Tests pour mode manquant / invalide
  // ============================================================

  describe('mode validation', () => {
    test('should return error when mode is missing', async () => {
      const result = await roosyncRead({} as any);

      expect(result.content).toHaveLength(1);
      expect((result.content[0] as any).text).toContain('Erreur');
      expect((result.content[0] as any).text).toContain('mode');
    });

    test('should return error when mode is invalid', async () => {
      const result = await roosyncRead({ mode: 'invalid' as any });

      expect(result.content).toHaveLength(1);
      expect((result.content[0] as any).text).toContain('Erreur');
      expect((result.content[0] as any).text).toContain('invalid');
    });
  });

  // ============================================================
  // Tests pour mode: 'inbox'
  // ============================================================

  describe('mode: inbox', () => {
    test('should return empty inbox message when no messages', async () => {
      const result = await roosyncRead({
        mode: 'inbox'
      });

      expect(result.content).toHaveLength(1);
      expect((result.content[0] as any).text).toContain('Aucun message');
    });

    // #3488: a zero served from a cold-start PARTIAL cache is not a measurement.
    // Pool > COLD_START_SLICE_SIZE (100) with every message addressed to another
    // machine: the recent slice holds nothing for the local identity, total=0,
    // partial=true — the exact shape measured 2026-09-06 (0/0 output next to
    // 421 real unreads). The output must say what it did NOT scan.
    test('partial-cache zero names its scope instead of reading as empty (#3488)', async () => {
      for (let i = 0; i < 101; i++) {
        await messageManager.sendMessage('sender-x', 'other-machine', `Pool ${i}`, 'B', 'LOW');
      }

      const result = await roosyncRead({ mode: 'inbox', status: 'unread' });
      const text = (result.content[0] as any).text as string;

      expect(text).toContain('tranche récente');
      expect(text).toContain('deep: true');
      // Not the bare "empty inbox" verdict — the pool was never fully scanned.
      expect(text).not.toContain('Votre inbox est vide');
    });

    // #3488: non-zero counts on a partial cache carry the scope suffix too —
    // "Total: 1" next to an unscanned pool reads as the whole mailbox.
    test('partial-cache counts carry their scope suffix (#3488)', async () => {
      for (let i = 0; i < 100; i++) {
        await messageManager.sendMessage('sender-x', 'other-machine', `Pool ${i}`, 'B', 'LOW');
      }
      // The recent slice keeps the 100 highest FILE NAMES, and an auto id has only
      // second resolution (`msg-YYYYMMDDTHHmmss-<random>`): when all 101 sends land in
      // the same second, the random suffix decides whether "Mine" makes the slice
      // (red on node 20, green on node 22, same head). An explicit id pins it newest.
      await messageManager.sendMessage('sender-1', 'test-machine', 'Mine', 'B', 'MEDIUM',
        undefined, undefined, undefined, { messageId: 'msg-99991231T235959-mine' });

      const result = await roosyncRead({ mode: 'inbox' });
      const text = (result.content[0] as any).text as string;

      expect(text).toContain('1 message');
      expect(text).toContain('tranche récente — pool complet non scanné');
      expect(text).toContain('Mine');
    });

    test('should list messages in inbox', async () => {
      // Créer des messages pour test
      await messageManager.sendMessage(
        'sender-1',
        'test-machine',
        'Subject 1',
        'Body 1',
        'MEDIUM'
      );
      await messageManager.sendMessage(
        'sender-2',
        'test-machine',
        'Subject 2',
        'Body 2',
        'HIGH'
      );

      const result = await roosyncRead({
        mode: 'inbox'
      });

      expect((result.content[0] as any).text).toContain('Boîte de Réception');
      expect((result.content[0] as any).text).toContain('test-machine');
      expect((result.content[0] as any).text).toContain('2 message');
    });

    // #3174: the list must distinguish what is addressed to me from what only
    // passes through — without a recipient column, that costs one
    // action:"message" call per row. The 25-char subject cap gutted anything
    // behind a constant prefix ("Worker Report - " is 16 chars of the budget).
    test('inbox table shows who each message is addressed to (#3174)', async () => {
      await messageManager.sendMessage('sender-1', 'test-machine', 'Direct hit', 'B1', 'LOW');
      await messageManager.sendMessage('sender-2', 'all', 'Broadcast wave', 'B2', 'LOW');
      const longSubject = 'Worker Report - po-2027 checkpoint deploy finished';
      await messageManager.sendMessage('sender-3', 'test-machine', longSubject, 'B3', 'HIGH');

      const result = await roosyncRead({ mode: 'inbox' });
      const text = (result.content[0] as any).text as string;

      expect(text).toContain('| ID | De | À | Sujet | Priorité | Status | Date |');

      const rows = text.split('\n');
      const directRow = rows.find(l => l.includes('Direct hit'));
      expect(directRow).toBeDefined();
      expect(directRow).toContain('test-machine');
      const broadcastRow = rows.find(l => l.includes('Broadcast wave'));
      expect(broadcastRow).toBeDefined();
      expect(broadcastRow).toContain('all');
      // The table row itself carries the discriminating tail — the preview
      // block would show it even with the row truncated.
      const longRow = rows.find(l => l.startsWith('|') && l.includes('Worker Report'));
      expect(longRow).toBeDefined();
      expect(longRow).toContain('checkpoint deploy finished');
    });

    test('should filter by status unread', async () => {
      // Créer un message et le marquer comme lu
      const msg = await messageManager.sendMessage(
        'sender',
        'test-machine',
        'Read Message',
        'Body',
        'LOW'
      );
      await messageManager.markAsRead(msg.id);

      // Créer un message non lu
      await messageManager.sendMessage(
        'sender-2',
        'test-machine',
        'Unread Message',
        'Body 2',
        'MEDIUM'
      );

      const result = await roosyncRead({
        mode: 'inbox',
        status: 'unread'
      });

      expect((result.content[0] as any).text).toContain('Boîte de Réception');
      // Should show the unread message
      expect((result.content[0] as any).text).toContain('sender-2');
    });

    test('should respect limit parameter', async () => {
      // Créer 3 messages
      await messageManager.sendMessage('s1', 'test-machine', 'Msg1', 'B1', 'LOW');
      await messageManager.sendMessage('s2', 'test-machine', 'Msg2', 'B2', 'MEDIUM');
      await messageManager.sendMessage('s3', 'test-machine', 'Msg3', 'B3', 'HIGH');

      const result = await roosyncRead({
        mode: 'inbox',
        limit: 2
      });

      expect((result.content[0] as any).text).toContain('Boîte de Réception');
      // Counts show total messages (3), but only 2 are displayed in the table (limit=2)
      expect((result.content[0] as any).text).toContain('3 message');
    });

    test('should show preview of most recent message', async () => {
      await messageManager.sendMessage(
        'sender',
        'test-machine',
        'Latest Subject',
        'This is the body of the latest message',
        'HIGH'
      );

      const result = await roosyncRead({
        mode: 'inbox'
      });

      expect((result.content[0] as any).text).toContain('Aperçu du message le plus récent');
      expect((result.content[0] as any).text).toContain('Latest Subject');
    });

    test('should show actions available', async () => {
      await messageManager.sendMessage(
        'sender',
        'test-machine',
        'Test',
        'Body',
        'MEDIUM'
      );

      const result = await roosyncRead({
        mode: 'inbox'
      });

      const text = (result.content[0] as any).text as string;

      expect(text).toContain('Actions disponibles');
      // #3139: pointer vers l'outil VIVANT, avec sa syntaxe.
      expect(text).toContain('roosync_messages');
      expect(text).toContain('action: "message"');
      expect(text).toContain('action: "inbox"');
      // #3139: et jamais vers un outil retire (cf. garde detaillee en mode: message).
      for (const dead of ['roosync_read', 'roosync_send', 'roosync_manage']) {
        expect(text).not.toMatch(new RegExp(`\\b${dead}\\b`));
      }
    });
  });

  // ============================================================
  // Tests pour mode: 'inbox' — sender/subject filters (#3351)
  // ============================================================

  describe('mode: inbox — sender/subject filters (#3351)', () => {
    test('filters by sender (from) and echoes the active filter', async () => {
      await messageManager.sendMessage('sender-1', 'test-machine', 'Rapport hebdo', 'B1', 'MEDIUM');
      await messageManager.sendMessage('sender-2', 'test-machine', 'Alerte prod', 'B2', 'HIGH');

      const result = await roosyncRead({ mode: 'inbox', from: 'sender-1' });
      const text = (result.content[0] as any).text as string;

      expect(text).toContain('Boîte de Réception');
      expect(text).toContain('🔎 **Filtre :**');
      expect(text).toContain('from: sender-1');
      expect(text).toContain('sender-1');
      expect(text).toContain('Rapport hebdo');
      expect(text).not.toContain('sender-2');
      // Counts décrivent le SET FILTRÉ, pas l'inbox entière (sinon le filtre
      // no-op de #3351 se lit comme un filtre actif).
      expect(text).toContain('1 message');
    });

    test('from filter is case-insensitive (mirrors bulkOperation semantics)', async () => {
      await messageManager.sendMessage('myia-ai-01', 'test-machine', 'Sujet', 'B', 'LOW');

      const result = await roosyncRead({ mode: 'inbox', from: 'MYIA-AI-01' });
      const text = (result.content[0] as any).text as string;

      expect(text).toContain('myia-ai-01');
      expect(text).toContain('1 message');
    });

    test('filters by subject_contains (substring, case-insensitive)', async () => {
      await messageManager.sendMessage('sender-1', 'test-machine', 'Rapport hebdo', 'B1', 'LOW');
      await messageManager.sendMessage('sender-2', 'test-machine', 'Alerte prod', 'B2', 'HIGH');

      const result = await roosyncRead({ mode: 'inbox', subject_contains: 'RAPPORT' });
      const text = (result.content[0] as any).text as string;

      expect(text).toContain('Rapport hebdo');
      expect(text).not.toContain('Alerte prod');
      expect(text).toContain('1 message');
    });

    test('from + subject_contains combine with AND logic', async () => {
      await messageManager.sendMessage('sender-1', 'test-machine', 'Rapport A', 'B', 'LOW');
      await messageManager.sendMessage('sender-1', 'test-machine', 'Alerte B', 'B', 'LOW');
      await messageManager.sendMessage('sender-2', 'test-machine', 'Rapport C', 'B', 'LOW');

      const result = await roosyncRead({ mode: 'inbox', from: 'sender-1', subject_contains: 'Rapport' });
      const text = (result.content[0] as any).text as string;

      expect(text).toContain('Rapport A');
      expect(text).not.toContain('Alerte B');
      expect(text).not.toContain('sender-2');
      expect(text).toContain('1 message');
    });

    test('zero match returns explicit filtered-empty response naming the filter', async () => {
      await messageManager.sendMessage('sender-1', 'test-machine', 'Sujet', 'B', 'LOW');

      const result = await roosyncRead({ mode: 'inbox', from: 'ghost-machine' });
      const text = (result.content[0] as any).text as string;

      expect(text).toContain('Aucun message ne correspond au filtre');
      expect(text).toContain('from: ghost-machine');
    });

    test('limit slices the FILTERED set — counts describe the filtered total', async () => {
      await messageManager.sendMessage('sender-1', 'test-machine', 'Msg1', 'B', 'LOW');
      await messageManager.sendMessage('sender-1', 'test-machine', 'Msg2', 'B', 'LOW');
      await messageManager.sendMessage('sender-1', 'test-machine', 'Msg3', 'B', 'LOW');
      await messageManager.sendMessage('sender-2', 'test-machine', 'Autre', 'B', 'LOW');

      const result = await roosyncRead({ mode: 'inbox', from: 'sender-1', limit: 2 });
      const text = (result.content[0] as any).text as string;

      // 3 messages match sender-1 : total filtré = 3 (pas 4 = inbox entière),
      // table limitée à 2. Si le filtre était droppé (#3351 originel), le
      // total rendu serait 4.
      expect(text).toContain('3 message');
      expect(text).not.toContain('sender-2');
    });

    test('page/per_page slice the FILTERED set', async () => {
      await messageManager.sendMessage('sender-1', 'test-machine', 'Msg1', 'B', 'LOW');
      await messageManager.sendMessage('sender-1', 'test-machine', 'Msg2', 'B', 'LOW');
      await messageManager.sendMessage('sender-1', 'test-machine', 'Msg3', 'B', 'LOW');
      await messageManager.sendMessage('sender-2', 'test-machine', 'Autre', 'B', 'LOW');

      // 3 matchs filtrés, per_page 3 → page 2 = slice vide. Si la pagination
      // s'appliquait au pool NON filtré, la page 2 montrerait sender-2.
      // #5342 : une fenêtre vide sur une sélection NON vide dit ce qui reste
      // (bloc de troncature) — elle ne se lit plus « Aucun message pour le filtre ».
      const result = await roosyncRead({
        mode: 'inbox', from: 'sender-1', page: 2, per_page: 3
      });
      const text = (result.content[0] as any).text as string;

      expect(text).toContain('0 message(s) servi(s) sur 3');
      expect(text).toContain('Cette page est vide, mais 3 message(s) restent dans la sélection.');
      expect(text).not.toContain('sender-2');
      expect(text).toContain('3 message');
    });

    test('json format echoes filters_applied', async () => {
      await messageManager.sendMessage('sender-1', 'test-machine', 'Rapport', 'B', 'LOW');

      const result = await roosyncRead({
        mode: 'inbox', from: 'sender-1', subject_contains: 'rapport', format: 'json'
      });
      const text = (result.content[0] as any).text as string;

      expect(text).toContain('"filters_applied"');
      expect(text).toContain('"from": "sender-1"');
      expect(text).toContain('"subject_contains": "rapport"');
    });

    // #3351 suite 07/09 : priority est un filtre inbox (égalité exacte,
    // miroir de bulkOperation). Avant : rejeté bulk-only → retry-loops
    // 06-07/09 (LOW réel = intention, MEDIUM = défaut matérialisé).
    test('priority filters the inbox by exact equality — counts describe the filtered set', async () => {
      await messageManager.sendMessage('sender-1', 'test-machine', 'Msg1', 'B', 'LOW');
      await messageManager.sendMessage('sender-1', 'test-machine', 'Msg2', 'B', 'HIGH');
      await messageManager.sendMessage('sender-1', 'test-machine', 'Msg3', 'B', 'LOW');

      const result = await roosyncRead({ mode: 'inbox', priority: 'LOW' });
      const text = (result.content[0] as any).text as string;

      expect(text).toContain('2 message');
      expect(text).not.toContain('Msg2');
    });

    test('priority zero-match names the filter explicitly (not "inbox vide")', async () => {
      await messageManager.sendMessage('sender-1', 'test-machine', 'Msg1', 'B', 'LOW');

      const result = await roosyncRead({ mode: 'inbox', priority: 'URGENT' });
      const text = (result.content[0] as any).text as string;

      expect(text).toContain('Aucun message ne correspond au filtre');
      expect(text).toContain('priority: URGENT');
    });

    test('json format echoes priority in filters_applied', async () => {
      await messageManager.sendMessage('sender-1', 'test-machine', 'Rapport', 'B', 'HIGH');

      const result = await roosyncRead({ mode: 'inbox', priority: 'HIGH', format: 'json' });
      const text = (result.content[0] as any).text as string;

      expect(text).toContain('"filters_applied"');
      expect(text).toContain('"priority": "HIGH"');
    });
  });

  // ============================================================
  // roo-extensions#5710 — `per_page` without `page`
  // ============================================================

  describe('mode: inbox — per_page without page (roo-extensions#5710)', () => {
    const rows = (text: string) => text.split('\n').filter(l => l.startsWith('| msg-'));
    const call = async (args: Record<string, unknown>) =>
      ((await roosyncRead({ mode: 'inbox', ...args } as any)).content[0] as any).text as string;

    beforeEach(async () => {
      for (let i = 1; i <= 7; i++) {
        await messageManager.sendMessage('sender-1', 'test-machine', `Msg${i}`, 'B', 'LOW');
      }
      await messageManager.sendMessage('sender-2', 'test-machine', 'Autre', 'B', 'LOW');
    });

    test('without a filter, per_page alone returns the first page', async () => {
      const text = await call({ per_page: 5 });
      expect(rows(text)).toHaveLength(5);
      expect(rows(text)).toEqual(rows(await call({ page: 1, per_page: 5 })));
      // the total describes the mailbox, not the page
      expect(text).toContain('**Total :** 8 messages');
      expect(text).toContain('**Page :** 1/2 (5/page)');
    });

    test('with a filter, per_page alone returns the first page of the filtered set', async () => {
      const text = await call({ from: 'sender-1', per_page: 5 });
      expect(rows(text)).toHaveLength(5);
      expect(text).toContain('**Total :** 7 messages');
      expect(text).toContain('**Page :** 1/2 (5/page)');
      const json = JSON.parse(await call({ from: 'sender-1', per_page: 5, format: 'json' }));
      expect(json).toMatchObject({ total: 7, page: 1, per_page: 5 });
      expect(json.messages).toHaveLength(5);
    });

    test('the page count follows the status asked for', async () => {
      const [first] = await messageManager.readInbox('test-machine', 'all');
      await messageManager.markAsRead(first.id);
      const text = await call({ status: 'read', per_page: 5 });
      expect(rows(text)).toHaveLength(1);
      expect(text).toContain('**Page :** 1/1 (5/page)');
    });

    test.each([
      ['page and per_page', { page: 2, per_page: 3 }, 3],
      ['limit alone', { limit: 3 }, 3],
      ['page alone', { page: 2 }, 8],
      ['none of them', {}, 8],
    ])('%s: unchanged', async (_name, args, expected) => {
      expect(rows(await call(args))).toHaveLength(expected);
    });
  });

  // ============================================================
  // Tests pour mode: 'inbox' — workspace & to_machine overrides (#1498)
  // ============================================================

  describe('mode: inbox — workspace override (#1498)', () => {
    test('filters inbox by explicit workspace param (scheduler multi-workspace)', async () => {
      // Send one message to each workspace on test-machine
      await messageManager.sendMessage(
        'sender-a', 'test-machine:workspace-a', 'For A', 'Body A', 'MEDIUM'
      );
      await messageManager.sendMessage(
        'sender-b', 'test-machine:workspace-b', 'For B', 'Body B', 'MEDIUM'
      );

      // Read only workspace-a
      const resA = await roosyncRead({ mode: 'inbox', workspace: 'workspace-a' });
      const textA = (resA.content[0] as any).text;
      expect(textA).toContain('workspace-a');
      expect(textA).toContain('For A');
      expect(textA).not.toContain('For B');

      // Read only workspace-b
      const resB = await roosyncRead({ mode: 'inbox', workspace: 'workspace-b' });
      const textB = (resB.content[0] as any).text;
      expect(textB).toContain('workspace-b');
      expect(textB).toContain('For B');
      expect(textB).not.toContain('For A');
    });

    test('returns empty for workspace that has no messages', async () => {
      await messageManager.sendMessage(
        'sender', 'test-machine:workspace-a', 'Only A', 'Body', 'LOW'
      );

      const res = await roosyncRead({ mode: 'inbox', workspace: 'workspace-nonexistent' });
      const text = (res.content[0] as any).text;
      expect(text).toContain('Aucun message');
      expect(text).toContain('workspace-nonexistent');
    });

    // ============================================================
    // #3177 — workspace "machine:workspace" = substitution, pas concaténation
    // ============================================================
    test('#3177 workspace "machine:workspace" renders the requested pair, never a franken-identity', async () => {
      await messageManager.sendMessage(
        'sender', 'myia-po-2023:roo-extensions', 'Remote msg', 'Body', 'MEDIUM'
      );

      const res = await roosyncRead({ mode: 'inbox', workspace: 'myia-po-2023:roo-extensions' });
      const text = (res.content[0] as any).text;
      // Header must show the requested identity exactly once — NOT
      // "test-machine:myia-po-2023:roo-extensions" (concatenated local + override)
      expect(text).toContain('myia-po-2023:roo-extensions');
      expect(text).not.toContain('test-machine:myia-po-2023');
      // And the message addressed to that pair must be found (empty-inbox trap)
      expect(text).toContain('Remote msg');
    });

    test('#3177 explicit to_machine takes precedence over the machine part of workspace', async () => {
      await messageManager.sendMessage(
        'sender', 'myia-po-2023:roo-extensions', 'Po2023 msg', 'Body', 'MEDIUM'
      );

      const res = await roosyncRead({
        mode: 'inbox',
        to_machine: 'myia-po-2023',
        workspace: 'myia-po-2023:roo-extensions'
      });
      const text = (res.content[0] as any).text;
      expect(text).toContain('myia-po-2023:roo-extensions');
      expect(text).toContain('Po2023 msg');
    });

    // #3177 follow-up: deux identités de machine DIFFÉRENTES = erreur explicite,
    // jamais to_machine-wins silencieux (identifiant fourni puis ignoré).
    test('#3177 follow-up conflicting to_machine vs workspace machine prefix fails loudly', async () => {
      await messageManager.sendMessage(
        'sender', 'myia-po-2023:roo-extensions', 'Should not leak', 'Body', 'MEDIUM'
      );

      const res = await roosyncRead({
        mode: 'inbox',
        to_machine: 'myia-po-2023',
        workspace: 'myia-po-2026:roo-extensions'
      });
      const text = (res.content[0] as any).text;
      expect(text).toContain('Erreur');
      expect(text).toContain('Conflit');
      expect(text).toContain('myia-po-2026');
      // Aucune inbox rendue — pas de repli silencieux vers une des deux identités
      expect(text).not.toContain('Boîte de Réception');
    });

    test('#3177 plain workspace (no colon) unchanged — no regression on #1498 scheduler use-case', async () => {
      await messageManager.sendMessage(
        'sender', 'test-machine:workspace-a', 'Plain ws', 'Body', 'MEDIUM'
      );

      const res = await roosyncRead({ mode: 'inbox', workspace: 'workspace-a' });
      const text = (res.content[0] as any).text;
      expect(text).toContain('test-machine:workspace-a');
      expect(text).toContain('Plain ws');
    });
  });

  // ============================================================
  // Tests pour mode: 'message'
  // ============================================================

  describe('mode: message', () => {
    let testMessageId: string;

    beforeEach(async () => {
      // Créer un message pour les tests
      const msg = await messageManager.sendMessage(
        'sender-machine',
        'test-machine',
        'Test Subject',
        'Test body content with **markdown**',
        'HIGH',
        ['tag1', 'tag2'],
        'thread-123'
      );
      testMessageId = msg.id;
    });

    test('should return error when message_id is missing', async () => {
      const result = await roosyncRead({
        mode: 'message'
      });

      expect((result.content[0] as any).text).toContain('Erreur');
      expect((result.content[0] as any).text).toContain('message_id');
    });

    test('should return error when message not found', async () => {
      const result = await roosyncRead({
        mode: 'message',
        message_id: 'msg-nonexistent'
      });

      expect((result.content[0] as any).text).toContain('introuvable');
    });

    test('should display full message details', async () => {
      const result = await roosyncRead({
        mode: 'message',
        message_id: testMessageId
      });

      expect((result.content[0] as any).text).toContain('Test Subject');
      expect((result.content[0] as any).text).toContain('sender-machine');
      expect((result.content[0] as any).text).toContain('test-machine');
      expect((result.content[0] as any).text).toContain('HIGH');
      expect((result.content[0] as any).text).toContain('Test body content');
    });

    test('should display tags', async () => {
      const result = await roosyncRead({
        mode: 'message',
        message_id: testMessageId
      });

      expect((result.content[0] as any).text).toContain('tag1');
      expect((result.content[0] as any).text).toContain('tag2');
    });

    test('should display thread_id', async () => {
      const result = await roosyncRead({
        mode: 'message',
        message_id: testMessageId
      });

      expect((result.content[0] as any).text).toContain('thread-123');
    });

    test('should mark message as read when mark_as_read is true', async () => {
      const result = await roosyncRead({
        mode: 'message',
        message_id: testMessageId,
        mark_as_read: true
      });

      expect((result.content[0] as any).text).toContain('READ');

      // Verify the message is actually marked as read
      const msg = await messageManager.getMessage(testMessageId);
      expect(msg?.status).toBe('read');
    });

    // #1017-bis : si markAsRead retourne false, la lecture doit réussir ET
    // embarquer un avertissement inline explicite. Le spy est court (test
    // scope) et restauré en finally pour ne pas polluer les autres tests du
    // fichier (cf. leçon c.218 : vi.spyOn(prototype) global leak). NOTE :
    // spy sur prototype et non sur instance car `roosyncRead` reconstruit
    // `getMessageManager()` à chaque appel (= nouvelle instance du test).
    test('should embed warning when markAsRead returns false (#1017-bis)', async () => {
      const { MessageManager } = await import('../../../services/MessageManager.js');
      const markAsReadSpy = vi.spyOn(MessageManager.prototype, 'markAsRead').mockResolvedValue(false);

      try {
        const result = await roosyncRead({
          mode: 'message',
          message_id: testMessageId,
          mark_as_read: true
        });

        const text = (result.content[0] as any).text as string;
        // Lecture OK : contenu du message présent.
        expect(text).toContain(testMessageId);
        // Avertissement #1017-bis inline.
        expect(text).toContain('non persisté');
        expect(text).toContain('#2287');
        // Spy appelé avec le bon argument.
        expect(markAsReadSpy).toHaveBeenCalledWith(testMessageId, expect.any(String));
      } finally {
        markAsReadSpy.mockRestore();
      }
    });

    test('should not mark message as read by default', async () => {
      await roosyncRead({
        mode: 'message',
        message_id: testMessageId
      });

      // Verify the message is still unread
      const msg = await messageManager.getMessage(testMessageId);
      expect(msg?.status).toBe('unread');
    });

    test('should show available actions', async () => {
      const result = await roosyncRead({
        mode: 'message',
        message_id: testMessageId
      });

      const text = (result.content[0] as any).text as string;

      expect(text).toContain('Actions disponibles');
      // #3139: les actions doivent pointer vers l'outil VIVANT, avec sa syntaxe.
      expect(text).toContain('roosync_messages');
      expect(text).toContain('action: "mark_read"');
      expect(text).toContain('action: "archive"');
      expect(text).toContain('action: "reply"');
    });

    // #3139: garde de non-regression. Ces trois outils ont ete fusionnes dans
    // roosync_messages (CONS-1841) et n'existent plus. Les nommer dans une sortie
    // destinee a un agent le fait echouer sur un outil inexistant.
    // Cette assertion doit ROUGIR si un nom mort revient dans le texte emis.
    test('should never name a removed tool in agent-facing output', async () => {
      const result = await roosyncRead({
        mode: 'message',
        message_id: testMessageId
      });

      const text = (result.content[0] as any).text as string;

      for (const dead of ['roosync_read', 'roosync_send', 'roosync_manage']) {
        // \b evite que roosync_messages ou roosync_read_inbox declenchent a tort.
        expect(text).not.toMatch(new RegExp(`\\b${dead}\\b`));
      }
    });
  });

  // ============================================================
  // Tests d'intégration
  // ============================================================

  describe('integration', () => {
    test('should handle inbox then message detail workflow', async () => {
      // Créer un message
      const msg = await messageManager.sendMessage(
        'sender',
        'test-machine',
        'Workflow Test',
        'Workflow body',
        'MEDIUM'
      );

      // Step 1: List inbox
      const inboxResult = await roosyncRead({ mode: 'inbox' });
      expect(inboxResult.content[0].text).toContain('Boîte de Réception');
      expect(inboxResult.content[0].text).toContain('Workflow Test');

      // Step 2: Read message detail
      const detailResult = await roosyncRead({
        mode: 'message',
        message_id: msg.id,
        mark_as_read: true
      });
      expect(detailResult.content[0].text).toContain('Workflow body');
      expect(detailResult.content[0].text).toContain('READ');
    });

    test('should handle multiple messages with different statuses', async () => {
      // Create 2 messages
      const msg1 = await messageManager.sendMessage('s1', 'test-machine', 'Msg1', 'B1', 'LOW');
      const msg2 = await messageManager.sendMessage('s2', 'test-machine', 'Msg2', 'B2', 'HIGH');

      // Read msg1 to mark it as read
      await roosyncRead({
        mode: 'message',
        message_id: msg1.id,
        mark_as_read: true
      });

      // List all messages
      const allResult = await roosyncRead({ mode: 'inbox', status: 'all' });
      expect(allResult.content[0].text).toContain('2 message');

      // List only unread
      const unreadResult = await roosyncRead({ mode: 'inbox', status: 'unread' });
      expect(unreadResult.content[0].text).toContain('non-lu');
    });
  });
});
