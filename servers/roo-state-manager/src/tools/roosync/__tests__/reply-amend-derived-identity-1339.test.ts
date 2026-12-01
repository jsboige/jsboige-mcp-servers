/**
 * ms#1339 — résidus 2 et 3 : `reply` et `amend` sans `as` exposent la dérivation
 * process dans leur ack, et chacun a son test (le fichier voisin ne couvre que `send`).
 *
 * Bite-tests : retirer la note de `reply` (send.ts, branche reply) fait échouer les
 * deux premiers cas ; retirer la note d'`amend` fait échouer les deux derniers.
 * L'assertion porte sur une phrase qui n'existe nulle part ailleurs dans l'ack.
 *
 * Harnais : miroir de send-derived-identity-1339.test.ts (env + MessageManager
 * routé sur un ROOSYNC_SHARED_PATH tmpdir, aucun mock de message-helpers).
 *
 * @module tools/roosync/__tests__/reply-amend-derived-identity-1339
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('../../../services/MessageManager.js', async () => {
  const actual = await vi.importActual('../../../services/MessageManager.js') as any;
  return {
    ...actual,
    getMessageManager: () => {
      const sharedPath = process.env.ROOSYNC_SHARED_PATH || os.tmpdir();
      return new actual.MessageManager(sharedPath);
    },
  };
});

import { roosyncSend } from '../send.js';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const NOTE = '⚠️ **Expéditeur résolu du process hôte**';

describe('roosync_send reply/amend — expéditeur dérivé visible dans l\'ack (ms#1339)', () => {
  const testMessagesPath = path.join(os.tmpdir(), '.test-messages-1339-ra');
  let originalEnv: NodeJS.ProcessEnv;

  beforeEach(() => {
    originalEnv = { ...process.env };
    process.env.ROOSYNC_SHARED_PATH = testMessagesPath;
    process.env.ROOSYNC_MACHINE_ID = 'smoke-test-sender';
    process.env.ROOSYNC_WORKSPACE_ID = 'smoke-test-ws';
    process.env.ROO_MENTION_EXTRA_RECIPIENTS = 'test-machine-1339';
    delete process.env.ROOSYNC_TRUSTED_CALLER_IDS;
    for (const dir of ['messages/sent', 'messages/inbox', 'messages/archive']) {
      const d = path.join(testMessagesPath, dir);
      if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
    }
  });

  afterEach(() => {
    process.env = originalEnv;
    if (fs.existsSync(testMessagesPath)) {
      fs.rmSync(testMessagesPath, { recursive: true, force: true });
    }
  });

  function ackText(result: unknown): string {
    return ((result as { content?: Array<{ text?: string }> }).content ?? [])[0]?.text ?? '';
  }

  /** A message to reply to — sent without `as`, so the fixture itself never asserts identity. */
  async function sentMessageId(): Promise<string> {
    const sent = await roosyncSend({
      action: 'send',
      to: 'test-machine-1339',
      subject: 'ms#1339 fixture',
      body: 'fixture'
    });
    const text = ackText(sent);
    const id = text.match(/\*\*ID :\*\* (\S+)/)?.[1];
    if (!id) throw new Error(`fixture send returned no id: ${text.slice(0, 200)}`);
    return id;
  }

  /**
   * A message authored by ANOTHER lane — `reply` targets its sender, so a fixture
   * authored by this process would be an auto-message (`Auto-message interdit`).
   * Amend has the opposite requirement (only the sender may amend), hence two fixtures.
   */
  async function incomingMessageId(): Promise<string> {
    process.env.ROOSYNC_TRUSTED_CALLER_IDS = 'other-lane';
    // The recipient must be a known machine: the fleet list plus this fixture name.
    process.env.ROO_MENTION_EXTRA_RECIPIENTS = 'test-machine-1339,smoke-test-sender';
    const sent = await roosyncSend({
      action: 'send',
      to: 'smoke-test-sender', // reply requires the caller to be the addressee
      subject: 'ms#1339 incoming fixture',
      body: 'fixture',
      as: 'other-lane'
    });
    delete process.env.ROOSYNC_TRUSTED_CALLER_IDS;
    const text = ackText(sent);
    const id = text.match(/\*\*ID :\*\* (\S+)/)?.[1];
    if (!id) throw new Error(`fixture send returned no id: ${text.slice(0, 200)}`);
    return id;
  }

  it("reply sans `as` => l'ack porte la note ⚠️ et son remède", async () => {
    const messageId = await incomingMessageId();
    const result = await roosyncSend({
      action: 'reply',
      message_id: messageId,
      body: 'réponse depuis un siège passerelle qui n\'asserte pas son identité'
    });
    const text = ackText(result);
    expect(text).toContain('Réponse envoyée');
    expect(text).toContain(NOTE);
    expect(text).toContain('`as` absent');
    expect(text).toContain('as: "<machine>:<workspace>"');
  });

  it("reply AVEC `as` asserté (trusted) => note délibérément absente", async () => {
    const messageId = await incomingMessageId();
    process.env.ROOSYNC_TRUSTED_CALLER_IDS = 'smoke-test-sender';
    const result = await roosyncSend({
      action: 'reply',
      message_id: messageId,
      body: 'pas de bruit quand le siège asserte son identité',
      as: 'smoke-test-sender'
    });
    const text = ackText(result);
    expect(text).toContain('Réponse envoyée');
    expect(text).not.toContain('Expéditeur résolu du process hôte');
  });

  it("amend sans `as` => l'ack porte la note ⚠️ et son remède", async () => {
    const messageId = await sentMessageId();
    const result = await roosyncSend({
      action: 'amend',
      message_id: messageId,
      new_content: 'contenu amendé depuis un siège passerelle',
      reason: 'ms#1339 résidu 2'
    });
    const text = ackText(result);
    expect(text).toContain('Message amendé avec succès');
    expect(text).toContain(NOTE);
    expect(text).toContain('`as` absent');
    expect(text).toContain('as: "<machine>:<workspace>"');
  });

  it("amend AVEC `as` asserté (trusted) => note délibérément absente", async () => {
    const messageId = await sentMessageId();
    // The authorisation check compares the resolved id with the message's sender:
    // read it back from the persisted message rather than recomputing the format.
    const sentFile = path.join(testMessagesPath, 'messages', 'sent', `${messageId}.json`);
    const sender = JSON.parse(fs.readFileSync(sentFile, 'utf-8')).from as string;
    process.env.ROOSYNC_TRUSTED_CALLER_IDS = sender;
    const result = await roosyncSend({
      action: 'amend',
      message_id: messageId,
      new_content: 'contenu amendé avec une identité assertée',
      reason: 'ms#1339 résidu 2 — témoin négatif',
      as: sender
    });
    const text = ackText(result);
    expect(text).toContain('Message amendé avec succès');
    expect(text).not.toContain('Expéditeur résolu du process hôte');
  });
});
