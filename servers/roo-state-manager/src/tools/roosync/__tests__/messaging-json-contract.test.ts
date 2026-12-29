/**
 * roo-extensions #5342 (volet B de #5338) — contrat de sortie JSON de la
 * famille MESSAGERIE (`roosync_messages`), phase 1 : les golden tests.
 *
 * Même patron, mêmes règles que `dashboard-json-contract.test.ts` (pilote de
 * la famille dashboard). Ce qui change est le périmètre, et il se mesure :
 *
 *   - sur les 14 actions, DEUX rendent du JSON — `inbox` et `stats`, et
 *     seulement sur `format: 'json'` ; les 12 autres (send, reply, amend,
 *     message, mark_read, archive, bulk_mark_read, bulk_archive, cleanup,
 *     attachments_list, attachments_get, attachments_delete) rendent du texte
 *     markdown, sans JSON à figer. Leurs refus de schéma, eux, partent en
 *     `Error: …` + `isError` par le registre : ils sont couverts ici.
 *   - `inbox` n'a pas UN type déclaré : c'est un littéral `JSON.stringify`
 *     écrit à la main, avec quatre formes distinctes selon l'état (boîte
 *     vide, filtre sans correspondance, liste, et la variante « vue
 *     partielle » des deux premières). Ce fichier fige les cinq, et
 *     `stats`.
 *
 * Ce qui est figé — la FORME, telle qu'elle part sur le fil :
 *   - les clés, leur type JSON, et leur ORDRE (celui de `JSON.stringify`) ;
 *   - la valeur littérale des deux jetons de protocole d'un message
 *     (`priority`, `status`) ;
 *   - une forme par forme DISTINCTE d'élément du tableau `messages`.
 *
 * Ce qui n'est PAS figé — les valeurs : horodatages, identifiants, sujets,
 * aperçus, comptes.
 *
 * Le magasin est réel et sur disque (tmpdir), semé fichier par fichier dans
 * `messages/inbox/` — la forme même que l'écriture laisse. Seules les
 * coutures processus sont doublées : l'identité de l'appelant, le
 * singleton du gestionnaire (une instance neuve par cas), le service de
 * battement et la trace d'activité. Aucune base : les variables PG sont
 * retirées, la lecture est celle du magasin fichier.
 *
 * La « vue partielle » (#3292) dépend d'un démarrage à froid ; elle est
 * provoquée ici par un espion posé sur `isInboxCachePartial`, pour figer la
 * forme de ses deux clés (`partial`, `note`) sans dépendre d'un timing.
 *
 * Faire évoluer le contrat : `UPDATE_GOLDEN=1` + ce fichier réécrit le
 * golden — dans la PR qui change la présentation DÉLIBÉRÉMENT, et le diff
 * du golden se relit comme le changement de contrat.
 *
 * @module tools/roosync/__tests__/messaging-json-contract
 */

import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import { fileURLToPath } from 'url';

const { MACHINE, WORKSPACE, holder } = vi.hoisted(() => ({
  MACHINE: 'test-machine',
  WORKSPACE: 'test-workspace',
  /** Muté par `beforeEach` : chemin du magasin et instance du gestionnaire du cas courant. */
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
    // #3591: the real resolveCallerIdentity binds to the real module
    // internals and bypasses the mocks above — reimplement it against them.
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

// ─── Golden file ──────────────────────────────────────────────────────────

const HERE = path.dirname(fileURLToPath(import.meta.url));
const GOLDEN_PATH = path.join(HERE, 'messaging-json-contract.golden.json');
const UPDATE_GOLDEN = process.env.UPDATE_GOLDEN === '1';

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Shape = string | Shape[] | { [key: string]: Shape };

/**
 * Jetons de protocole d'un message du tableau `messages` : figés en littéral.
 * Profondeur 3 = une clé d'un élément de `messages` (racine 1, tableau 2,
 * élément 3). Ailleurs, une chaîne rend `string` — un sujet, un aperçu, un
 * identifiant ne sont pas du contrat.
 */
const MESSAGE_TOKEN_KEYS = new Set(['priority', 'status']);
const MESSAGE_ITEM_DEPTH = 3;

function shapeOf(value: Json, key?: string, depth = 0): Shape {
  if (value === null) return 'null';
  if (Array.isArray(value)) {
    // Une forme par forme DISTINCTE d'élément, ordre de première apparition.
    const out: Shape[] = [];
    for (const item of value) {
      const itemShape = shapeOf(item, undefined, depth + 1);
      if (!out.some((seen) => JSON.stringify(seen) === JSON.stringify(itemShape))) out.push(itemShape);
    }
    return out;
  }
  if (typeof value === 'object') {
    const out: { [key: string]: Shape } = {};
    for (const k of Object.keys(value)) out[k] = shapeOf(value[k], k, depth + 1);
    return out;
  }
  if (typeof value === 'string' && key !== undefined && depth === MESSAGE_ITEM_DEPTH && MESSAGE_TOKEN_KEYS.has(key)) {
    return `'${value}'`;
  }
  return typeof value;
}

/** La forme de la charge utile TELLE QU'ELLE PART SUR LE FIL. */
function wireShape(text: string): Shape {
  return shapeOf(JSON.parse(text) as Json);
}

/** Rendu lisible d'une forme : en ligne quand ça tient, une clé par ligne sinon. */
function render(shape: Shape, indent = ''): string {
  const inline = JSON.stringify(shape);
  if (inline.length <= 100) return inline;
  const pad = indent + ' ';
  const body = Array.isArray(shape)
    ? (shape as Shape[]).map((s) => pad + render(s, pad)).join(',\n')
    : Object.entries(shape).map(([k, v]) => `${pad}${JSON.stringify(k)}: ${render(v as Shape, pad)}`).join(',\n');
  return `${Array.isArray(shape) ? '[' : '{'}\n${body}\n${indent}${Array.isArray(shape) ? ']' : '}'}`;
}

/** Le fichier golden : un cas par entrée, dans l'ordre déclaré. */
function renderGolden(entries: Record<string, Json>): string {
  const lines = Object.entries(entries)
    .map(([name, shape]) => ` ${JSON.stringify(name)}: ${render(shape as Shape, ' ')}`);
  return `{\n${lines.join(',\n')}\n}\n`;
}

let golden: Record<string, Json> = {};
const seen: Record<string, Json> = {};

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

/**
 * Trois messages, trois priorités, deux états, deux expéditeurs. L'un est marqué
 * `auto_destruct` (booléen, la forme stockée) : depuis #5819 la ligne de liste
 * le porte (`toInboxListItem`), le golden le fige donc à `boolean` sur le semé
 * marqué et à `null` sur les deux autres. Aucun n'est détruit : `destroyed_at`
 * reste `null` partout.
 */
const SEED = [
  { id: 'msg-20261225T100000-contract-a', from: 'sender-alpha', priority: 'HIGH', status: 'unread' },
  { id: 'msg-20261225T110000-contract-b', from: 'sender-beta', priority: 'LOW', status: 'read', auto_destruct: true },
  { id: 'msg-20261225T120000-contract-c', from: 'sender-alpha', priority: 'MEDIUM', status: 'unread' },
] as const;

/**
 * L'horodatage d'un message semé, lu dans son identifiant (`msg-AAAAMMJJTHHMMSS-…`).
 * Une date invalide ferait dépendre l'ordre de la liste — donc les jetons figés par
 * `limit` et `page` — du sort d'un tri sur NaN : le semis la refuse.
 */
function seedTimestamp(id: string): string {
  const iso = `${id.slice(4, 8)}-${id.slice(8, 10)}-${id.slice(10, 12)}T${id.slice(13, 15)}:${id.slice(15, 17)}:${id.slice(17, 19)}.000Z`;
  if (Number.isNaN(Date.parse(iso))) throw new Error(`seed ${id}: invalid timestamp ${iso}`);
  return iso;
}

async function seedInbox(messages: readonly typeof SEED[number][] = SEED): Promise<void> {
  const dir = path.join(holder.storePath!, 'messages', 'inbox');
  await mkdir(dir, { recursive: true });
  for (const m of messages) {
    const message: Record<string, unknown> = {
      id: m.id,
      from: m.from,
      to: MACHINE,
      subject: `Contract ${m.id}`,
      body: 'A body long enough to be cut by the preview rule of the list, which keeps the first hundred characters and nothing more than that.',
      priority: m.priority,
      timestamp: seedTimestamp(m.id),
      status: m.status,
    };
    if ('auto_destruct' in m) message.auto_destruct = m.auto_destruct;
    await writeFile(path.join(dir, `${m.id}.json`), JSON.stringify(message, null, 2), 'utf8');
  }
}

interface ContractCase {
  name: string;
  /** `json` : une charge utile JSON, `throws` : le handler rejette (le registre rend `Error: …` + `isError`). */
  expect: 'json' | 'throws';
  /** Semis ou réglage des doublures avant l'appel. */
  setup?: () => void | Promise<void>;
  args: Record<string, unknown>;
}

const partialView = () => vi.spyOn(holder.manager as MessageManager, 'isInboxCachePartial').mockReturnValue(true);

const CASES: ContractCase[] = [
  // ─── inbox : les quatre formes du littéral ───
  { name: 'inbox.empty.json', expect: 'json',
    args: { action: 'inbox', format: 'json' } },
  { name: 'inbox.list.json', expect: 'json', setup: () => seedInbox(),
    args: { action: 'inbox', format: 'json' } },
  // `limit` borne la liste sans faire apparaître `page` / `per_page`.
  { name: 'inbox.limit.json', expect: 'json', setup: () => seedInbox(),
    args: { action: 'inbox', format: 'json', limit: 1 } },
  { name: 'inbox.paged.json', expect: 'json', setup: () => seedInbox(),
    args: { action: 'inbox', format: 'json', page: 2, per_page: 1 } },
  { name: 'inbox.status.unread.json', expect: 'json', setup: () => seedInbox(),
    args: { action: 'inbox', format: 'json', status: 'unread' } },
  // Un filtre actif fait passer les comptes au jeu filtré et écho du filtre.
  { name: 'inbox.filter.match.json', expect: 'json', setup: () => seedInbox(),
    args: { action: 'inbox', format: 'json', from: 'sender-alpha' } },
  // #3351 : un filtre sans correspondance n'est pas une boîte vide.
  { name: 'inbox.filter.nomatch.json', expect: 'json', setup: () => seedInbox(),
    args: { action: 'inbox', format: 'json', from: 'nobody' } },
  // #3292 : la vue partielle ajoute `partial` et `note`, à deux endroits selon l'état.
  { name: 'inbox.list.partial.json', expect: 'json', setup: async () => { await seedInbox(); partialView(); },
    args: { action: 'inbox', format: 'json' } },
  { name: 'inbox.filter.nomatch.partial.json', expect: 'json', setup: async () => { await seedInbox(); partialView(); },
    args: { action: 'inbox', format: 'json', from: 'nobody' } },

  // ─── stats ───
  { name: 'stats.json', expect: 'json', setup: () => seedInbox(),
    args: { action: 'stats', format: 'json' } },

  // ─── refus de schéma : `Error: …` + isError au registre ───
  // #3173/#3177 : un identifiant plausible mais absent du schéma est nommé, jamais ignoré.
  { name: 'inbox.unknownParam.throws', expect: 'throws',
    args: { action: 'inbox', machineId: 'myia-po-2024' } },
  // #3351 : `tag` et `before_date` sont des filtres bulk, refusés sur inbox.
  { name: 'inbox.bulkOnlyParam.throws', expect: 'throws',
    args: { action: 'inbox', tag: 'REPLY' } },
  // `from` est un filtre inbox/bulk, pas un expéditeur : refusé sur la famille send.
  { name: 'send.fromIsNotSender.throws', expect: 'throws',
    args: { action: 'send', to: 'myia-po-2027:roo-extensions', subject: 's', body: 'b', from: 'someone' } },
];

// ─── Suite ────────────────────────────────────────────────────────────────

beforeAll(async () => {
  if (!UPDATE_GOLDEN) golden = JSON.parse(await readFile(GOLDEN_PATH, 'utf8')) as Record<string, Json>;
});

beforeEach(async () => {
  savedEnv = {};
  for (const envKey of WATCHED_ENV) savedEnv[envKey] = process.env[envKey];
  holder.storePath = await mkdtemp(path.join(os.tmpdir(), 'messaging-json-contract-'));
  process.env.ROOSYNC_SHARED_PATH = holder.storePath;
  // Jamais le `.env` du siège : il nomme le magasin VIVANT.
  process.env.ROOSYNC_DOTENV_FALLBACK = '0';
  process.env.ROOSYNC_MACHINE_ID = MACHINE;
  process.env.ROOSYNC_WORKSPACE_ID = WORKSPACE;
  // Pas de moitié PG : le contrat périmètre ici est celui du magasin fichier.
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

afterAll(async () => {
  if (!UPDATE_GOLDEN) return;
  const ordered: Record<string, Json> = {};
  for (const c of CASES) ordered[c.name] = seen[c.name];
  await writeFile(GOLDEN_PATH, renderGolden(ordered), 'utf8');
});

describe('roosync_messages — contrat de sortie JSON, famille messagerie (roo-extensions #5342)', { timeout: 60_000 }, () => {
  it.each(CASES)('$name', async (c) => {
    if (c.setup) await c.setup();

    let shape: Json;
    if (c.expect === 'throws') {
      let rejected = false;
      try {
        await roosyncMessages(c.args as never);
      } catch {
        rejected = true;
      }
      expect(rejected, 'le handler doit rejeter (le registre rend `Error: …` + isError)').toBe(true);
      shape = 'throws';
    } else {
      const result = await roosyncMessages(c.args as never) as { content: Array<{ type: string; text: string }> };
      // Un seul bloc, de type texte : la charge utile JSON est ce texte.
      expect(result.content).toHaveLength(1);
      expect(result.content[0].type).toBe('text');
      shape = wireShape(result.content[0].text);
    }

    seen[c.name] = shape;
    if (UPDATE_GOLDEN) return;
    expect(golden, `cas « ${c.name} » absent du golden`).toHaveProperty(c.name);
    // L'ordre des clés est du contrat : la comparaison est textuelle.
    expect(render(shape as Shape)).toBe(render(golden[c.name] as Shape));
  });

  it('le golden couvre exactement les cas déclarés — ni cas sans contrat, ni contrat sans cas', () => {
    if (UPDATE_GOLDEN) return;
    const declared = CASES.map((c) => c.name).sort();
    expect(Object.keys(golden).sort()).toEqual(declared);
  });

  it('aucun nom de cas en double (un doublon écraserait un contrat)', () => {
    const names = CASES.map((c) => c.name);
    expect(new Set(names).size).toBe(names.length);
  });

  it('ce que fige le golden est bien ce que rend l\'outil : deux actions rendent du JSON, et pas une de plus', async () => {
    await seedInbox();
    const jsonActions = ['inbox', 'stats'];
    const textActions = [
      'message', 'mark_read', 'archive', 'cleanup',
    ];
    for (const action of jsonActions) {
      const result = await roosyncMessages({ action, format: 'json' } as never) as { content: Array<{ text: string }> };
      expect(() => JSON.parse(result.content[0].text), `${action} doit rendre du JSON`).not.toThrow();
    }
    // Les actions à sortie texte ignorent `format` : aucune ne rend du JSON.
    for (const action of textActions) {
      const result = await roosyncMessages({ action, format: 'json', message_id: 'absent' } as never) as { content: Array<{ text: string }> };
      expect(() => JSON.parse(result.content[0].text), `${action} rend du texte`).toThrow();
    }
  });
});
