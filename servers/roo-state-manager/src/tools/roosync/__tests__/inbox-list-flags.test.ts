/**
 * roo-extensions #5819 — les indicateurs d'autodestruction dans une liste d'inbox.
 *
 * Lu dans le code avant correctif : `MessageListItem` ne portait ni
 * `auto_destruct` ni `destroyed_at` ; le rendu de liste de `read.ts` les lisait
 * sur la ligne par `(msg as any)` → toujours `null` en JSON, jamais de préfixe
 * `💀`/`⏳` dans la table. Ce fichier mesure les deux sorties d'une même inbox :
 *   - JSON (`format: 'json'`) : les clés disent la vérité (armé → `true`,
 *     détruit → l'horodatage, simple → `null`) ;
 *   - markdown : la table préfixe le sujet (`💀` détruit, `⏳` armé, rien sinon) ;
 *   - et le chemin de cache incrémental (`destroyMessage` → `updateInCache`) :
 *     un message détruit pendant la vie du cache perd ⏳ et gagne 💀.
 *
 * Magasin réel sur disque (tmpdir), semé fichier par fichier dans
 * `messages/inbox/` — même harnais que `messaging-json-contract.test.ts` :
 * seules les coutures processus sont doublées.
 *
 * @module tools/roosync/__tests__/inbox-list-flags
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, rm, writeFile, mkdir } from 'fs/promises';
import * as path from 'path';
import * as os from 'os';

const { MACHINE, WORKSPACE, holder } = vi.hoisted(() => ({
  MACHINE: 'test-machine',
  WORKSPACE: 'test-workspace',
  holder: {} as { storePath?: string; manager?: unknown },
}));

vi.mock('../../../utils/message-helpers.js', async () => {
  const actual = await vi.importActual<any>('../../../utils/message-helpers.js');
  const getLocalMachineId = vi.fn(() => MACHINE);
  const getLocalFullId = vi.fn(() => MACHINE);
  const getLocalWorkspaceId = vi.fn(() => WORKSPACE);
  return {
    ...actual,
    getLocalMachineId,
    getLocalFullId,
    getLocalWorkspaceId,
    resolveCallerIdentity: (as?: string) => {
      if (!as) {
        return { machineId: MACHINE, workspaceId: WORKSPACE, fullId: `${MACHINE}:${WORKSPACE}` };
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

// Le vrai `getMessageManager` est un singleton construit par `require()`, qui
// échoue sous vitest ESM : une instance neuve par cas, sur le magasin du cas.
vi.mock('../../../services/MessageManager.js', async () => {
  const actual = await vi.importActual<any>('../../../services/MessageManager.js');
  return {
    ...actual,
    getMessageManager: () => holder.manager,
  };
});

vi.mock('../../../services/lazy-roosync.js', async (importOriginal) => {
  const actual = await importOriginal<any>();
  return {
    ...actual,
    getRooSyncService: async () => ({
      getHeartbeatService: () => ({ registerHeartbeat: async () => undefined }),
    }),
  };
});

vi.mock('../heartbeat-activity.js', () => ({
  recordRooSyncActivityAsync: vi.fn(),
  recordSchedulerRunAsync: vi.fn(),
}));

import { roosyncMessages } from '../messages.js';
import { MessageManager } from '../../../services/MessageManager.js';

// ─── Fixtures ─────────────────────────────────────────────────────────────

const WATCHED_ENV = [
  'ROOSYNC_SHARED_PATH',
  'ROOSYNC_DOTENV_FALLBACK',
  'ROOSYNC_MACHINE_ID',
  'ROOSYNC_WORKSPACE_ID',
  'UNIFIED_STORE_PG_URL',
  'UNIFIED_STORE_DASHBOARD_READ_PG',
  'UNIFIED_STORE_DASHBOARD_PG_PRIMARY',
  'UNIFIED_STORE_DUAL_WRITE',
] as const;
let savedEnv: Record<string, string | undefined> = {};

const DESTROYED_AT = '2026-12-26T08:00:00.000Z';
/**
 * Échéance d'un message à durée de vie (#6040 B) : demain, pour que le
 * balayage pré-liste (`cleanupExpiredMessages`) ne le détruise pas.
 */
const LIFETIME_DEADLINE = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();

/**
 * Quatre messages : simple, armé (`auto_destruct`), à durée de vie (#6040 B :
 * une échéance SANS `auto_destruct` — la forme d'une livraison de pièce de
 * clé), déjà détruit (corps vidé et `destroyed_at` posé — la forme que
 * `destroyMessage` laisse dans l'inbox).
 * Horodatages relatifs à « maintenant » : le nettoyage pré-liste
 * (`autoArchiveOld(7, true)`) ne doit jamais archiver le semis.
 */
const SEED = [
  { id: 'msg-plain', subject: 'Plain subject', status: 'unread' },
  { id: 'msg-armed', subject: 'Armed subject', status: 'unread', auto_destruct: true },
  { id: 'msg-lifetime', subject: 'Lifetime subject', status: 'unread', destruct_after: '7d', expires_at: LIFETIME_DEADLINE },
  { id: 'msg-destroyed', subject: 'Destroyed subject', status: 'unread', destroyed_at: DESTROYED_AT, destroyed_reason: 'read_by_recipient' },
] as const;

async function seedInbox(): Promise<void> {
  const dir = path.join(holder.storePath!, 'messages', 'inbox');
  await mkdir(dir, { recursive: true });
  const base = Date.now();
  let i = 0;
  for (const m of SEED) {
    const message: Record<string, unknown> = {
      id: m.id,
      from: 'sender-alpha',
      to: MACHINE,
      subject: m.subject,
      body: m.id === 'msg-destroyed'
        ? '[DESTROYED]'
        : 'A body long enough to be cut by the preview rule of the list, which keeps the first hundred characters and nothing more than that.',
      priority: 'NORMAL',
      timestamp: new Date(base - (SEED.length - i) * 60_000).toISOString(),
      status: m.status,
    };
    if ('auto_destruct' in m) message.auto_destruct = m.auto_destruct;
    if ('expires_at' in m) {
      message.destruct_after = m.destruct_after;
      message.expires_at = m.expires_at;
    }
    if ('destroyed_at' in m) {
      message.destroyed_at = m.destroyed_at;
      message.destroyed_reason = m.destroyed_reason;
    }
    await writeFile(path.join(dir, `${m.id}.json`), JSON.stringify(message, null, 2), 'utf8');
    i++;
  }
}

type ToolResult = { content: Array<{ type: string; text: string }> };

async function inboxJson(): Promise<{ messages: Array<Record<string, unknown>> }> {
  const result = await roosyncMessages({ action: 'inbox', format: 'json' } as never) as ToolResult;
  return JSON.parse(result.content[0].text) as { messages: Array<Record<string, unknown>> };
}

async function inboxMarkdown(): Promise<string> {
  const result = await roosyncMessages({ action: 'inbox' } as never) as ToolResult;
  return result.content.map((c) => c.text).join('\n');
}

function rowOf(markdown: string, id: string): string {
  return markdown.split('\n').find((l) => l.startsWith(`| ${id} |`)) ?? '';
}

// ─── Suite ────────────────────────────────────────────────────────────────

describe('roosync_messages inbox — marques d\'autodestruction dans une liste (#5819)', { timeout: 60_000 }, () => {
  beforeEach(async () => {
    savedEnv = {};
    for (const envKey of WATCHED_ENV) savedEnv[envKey] = process.env[envKey];
    holder.storePath = await mkdtemp(path.join(os.tmpdir(), 'inbox-list-flags-'));
    process.env.ROOSYNC_SHARED_PATH = holder.storePath;
    // Jamais le `.env` du siège : il nomme le magasin VIVANT.
    process.env.ROOSYNC_DOTENV_FALLBACK = '0';
    process.env.ROOSYNC_MACHINE_ID = MACHINE;
    process.env.ROOSYNC_WORKSPACE_ID = WORKSPACE;
    // Pas de moitié PG : la lecture est celle du magasin fichier.
    delete process.env.UNIFIED_STORE_PG_URL;
    delete process.env.UNIFIED_STORE_DASHBOARD_READ_PG;
    delete process.env.UNIFIED_STORE_DASHBOARD_PG_PRIMARY;
    delete process.env.UNIFIED_STORE_DUAL_WRITE;
    holder.manager = new MessageManager(holder.storePath);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    holder.manager = undefined;
    await rm(holder.storePath!, { recursive: true, force: true });
    for (const envKey of WATCHED_ENV) {
      if (savedEnv[envKey] === undefined) delete process.env[envKey];
      else process.env[envKey] = savedEnv[envKey];
    }
  });

  it('JSON : armé → auto_destruct: true ; détruit → destroyed_at ; simple → les deux null', async () => {
    await seedInbox();
    const { messages } = await inboxJson();
    const byId = new Map(messages.map((m) => [m.id as string, m]));
    expect([...byId.keys()].sort()).toEqual(['msg-armed', 'msg-destroyed', 'msg-lifetime', 'msg-plain']);

    expect(byId.get('msg-armed')).toMatchObject({ auto_destruct: true, destroyed_at: null });
    expect(byId.get('msg-destroyed')).toMatchObject({ auto_destruct: null, destroyed_at: DESTROYED_AT });
    expect(byId.get('msg-plain')).toMatchObject({ auto_destruct: null, destroyed_at: null });
    // #6040 B — la forme d'une ligne JSON reste celle gelée par #5342 : un
    // message à durée de vie n'y ajoute aucune clé. Son échéance se lit dans
    // le détail du message (`action: "message"`).
    expect(byId.get('msg-lifetime')).toMatchObject({ auto_destruct: null, destroyed_at: null });
    for (const m of messages) {
      expect(Object.keys(m)).toEqual([
        'id', 'from', 'subject', 'priority', 'status', 'timestamp', 'preview', 'destroyed_at', 'auto_destruct',
      ]);
    }
  });

  it('markdown : la table préfixe le sujet — 💀 détruit, ⏳ armé ou à durée de vie, rien sur un message simple', async () => {
    await seedInbox();
    const markdown = await inboxMarkdown();

    expect(rowOf(markdown, 'msg-destroyed')).toContain('| 💀 Destroyed subject |');
    expect(rowOf(markdown, 'msg-armed')).toContain('| ⏳ Armed subject |');
    // #6040 B — une échéance sans `auto_destruct` (pièce de clé) porte la même
    // marque : avant ce correctif, la ligne ne se distinguait pas d'un message
    // simple et l'échéance était invisible sur la liste.
    expect(rowOf(markdown, 'msg-lifetime')).toContain('| ⏳ Lifetime subject |');
    expect(rowOf(markdown, 'msg-plain')).toContain('| Plain subject |');
    // Sous-chaînes, pas une classe `[...]` : sans `/u` celle-ci éclate les
    // paires de substitution et mordrait sur « 📝 » (D83D partagé avec 💀).
    expect(rowOf(markdown, 'msg-plain')).not.toContain('💀');
    expect(rowOf(markdown, 'msg-plain')).not.toContain('⏳');
  });

  it('cache incrémental : détruire un message armé remplace ⏳ par 💀 dans la liste servie ensuite', async () => {
    await seedInbox();
    // Premier passage : remplit le cache (msg-armed y entre avec auto_destruct).
    const first = await inboxMarkdown();
    expect(rowOf(first, 'msg-armed')).toContain('| ⏳ Armed subject |');

    const destroyed = await (holder.manager as MessageManager).destroyMessage('msg-armed', 'read_by_recipient');
    expect(destroyed).toBe(true);

    // Second passage : servi depuis le cache mis à jour par destroyMessage (`updateInCache`).
    const second = await inboxMarkdown();
    expect(rowOf(second, 'msg-armed')).toContain('| 💀 Armed subject |');
    expect(rowOf(second, 'msg-armed')).not.toContain('⏳');

    const json = await inboxJson();
    const armed = json.messages.find((m) => m.id === 'msg-armed');
    expect(typeof armed?.destroyed_at).toBe('string');
    expect(armed?.auto_destruct).toBe(true);
  });
});
