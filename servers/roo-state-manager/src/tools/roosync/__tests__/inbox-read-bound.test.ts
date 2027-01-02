/**
 * roo-extensions #5342 (volet B de #5338) — la lecture `inbox` est bornée
 * (case 2 de la famille messagerie).
 *
 * Mesuré avant ce changement (25/12) : la lecture par défaut servait jusqu'à
 * ~98 Ko de JSON sur un pool de 356 messages, `deep:true` en servait 356
 * (151 Ko, 424 Ko sur 1 000) — sans pointeur de troncature.
 *
 * Ce que ces tests tiennent (GO ai-01 du 25/12 18:02Z, points 1-6) :
 *  - `maxChars` : même paramètre, même sens que la famille dashboard (markdown
 *    défaut 8000, JSON sans défaut, `0` = pas de limite) ;
 *  - la coupe ne tombe JAMAIS dans une rangée : rangées entières, JSON
 *    toujours parsable, la première rangée d'une fenêtre non vide est servie ;
 *  - une lecture coupée porte un bloc `truncation` (avant `messages` en JSON,
 *    une notice avant le tableau en markdown) : rangées servies, rangées de la
 *    sélection, non-lus NON montrés, et l'appel exact (`page` / `per_page`) de
 *    la tranche suivante ;
 *  - `deep:true` = « scanner tout le pool », pas « imprimer tout le pool » :
 *    sans `limit` ni `page`, il sert le même défaut de 100 rangées que la
 *    lecture simple, avec le pointeur ; `limit` / `per_page` explicites sont
 *    honorés ;
 *  - le sujet n'est PAS plafonné en JSON (le markdown garde ses 120) ;
 *  - suivre le pointeur jusqu'au bout rend chaque rangée exactement une fois ;
 *  - une fenêtre VIDE sur une sélection non vide est une lecture coupée, pas une
 *    boîte vide (revue ms#2473) : `status:"unread"`, une tranche servie puis
 *    marquée lue, le pointeur suivi — le bloc dit ce qui reste et ramène à la
 *    page 1 ; la notice prévient que marquer lu décale la sélection `unread`.
 *
 * Magasin réel sur disque (tmpdir), semé fichier par fichier dans
 * `messages/inbox/` ; seules les coutures processus sont doublées (identité,
 * singleton du gestionnaire, heartbeat, trace d'activité). Pas de PG.
 *
 * @module tools/roosync/__tests__/inbox-read-bound
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, rm, writeFile, mkdir } from 'fs/promises';
import * as path from 'path';
import * as os from 'os';

const { MACHINE, WORKSPACE, holder } = vi.hoisted(() => ({
  MACHINE: 'test-machine',
  WORKSPACE: 'test-workspace',
  holder: {} as { storePath?: string; manager?: any },
}));

vi.mock('../../../utils/message-helpers.js', async () => {
  const actual = await vi.importActual<any>('../../../utils/message-helpers.js');
  return {
    ...actual,
    getLocalMachineId: vi.fn(() => MACHINE),
    getLocalFullId: vi.fn(() => MACHINE),
    getLocalWorkspaceId: vi.fn(() => WORKSPACE),
    resolveCallerIdentity: (as?: string) => {
      if (!as) return { machineId: MACHINE, workspaceId: WORKSPACE, fullId: `${MACHINE}:${WORKSPACE}` };
      const parsed = actual.parseMachineWorkspace(actual.canonicalizeFullId(as));
      return {
        machineId: parsed.machineId,
        workspaceId: parsed.workspaceId,
        fullId: parsed.workspaceId ? `${parsed.machineId}:${parsed.workspaceId}` : parsed.machineId,
      };
    },
  };
});

vi.mock('../../../services/MessageManager.js', async () => {
  const actual = await vi.importActual<any>('../../../services/MessageManager.js');
  return { ...actual, getMessageManager: () => holder.manager };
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
import { DEFAULT_INBOX_READ_ROWS, DEFAULT_READ_INBOX_CHARS } from '../read.js';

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

/** Pool au-dessus du budget et du défaut de rangées (100). */
const POOL = 150;

/**
 * Jour des messages semés : hier (UTC), jamais une date écrite en dur. Le
 * premier inbox d'un processus archive les messages lus de plus de 7 jours : une
 * date fixe (26/12) a fait perdre au pool ses messages lus le 02/01 à 10:00Z.
 */
const SEED_DAY = new Date(Date.now() - 24 * 3600 * 1000).toISOString().slice(0, 10).replaceAll('-', '');

/** Horodatage lu dans l'identifiant (`msg-AAAAMMJJTHHMMSS-…`), comme dans le golden. */
function seedTimestamp(id: string): string {
  const iso = `${id.slice(4, 8)}-${id.slice(8, 10)}-${id.slice(10, 12)}T${id.slice(13, 15)}:${id.slice(15, 17)}:${id.slice(17, 19)}.000Z`;
  if (Number.isNaN(Date.parse(iso))) throw new Error(`seed ${id}: invalid timestamp ${iso}`);
  return iso;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/**
 * Sème `count` messages dans `messages/inbox/` : un toutes les secondes à
 * partir de 10:00:00Z, sujets d'environ 90 caractères, un message sur quatre
 * déjà lu (les autres non lus) — des non-lus non montrés, il y en a.
 * `allUnread` : aucun déjà lu (le scénario « non-lus marqués lus » a besoin
 * d'une sélection `unread` qui couvre tout le pool).
 */
async function seedPool(count: number, opts: { allUnread?: boolean } = {}): Promise<void> {
  const dir = path.join(holder.storePath!, 'messages', 'inbox');
  await mkdir(dir, { recursive: true });
  for (let i = 0; i < count; i++) {
    const t = 10 * 3600 + i;
    const hh = Math.floor(t / 3600);
    const mm = Math.floor((t % 3600) / 60);
    const ss = t % 60;
    const id = `msg-${SEED_DAY}T${pad2(hh)}${pad2(mm)}${pad2(ss)}-b${String(i + 1).padStart(3, '0')}`;
    const message = {
      id,
      from: 'sender-alpha',
      to: MACHINE,
      subject: `Sujet ${i + 1} ${'s'.repeat(80)}`,
      body: 'Un corps de message assez long pour que la projection de liste garde cent caracteres de preview et pas un de plus que cela.',
      priority: 'MEDIUM',
      timestamp: seedTimestamp(id),
      status: opts.allUnread ? 'unread' : ((i + 1) % 4 === 0 ? 'read' : 'unread'),
    };
    await writeFile(path.join(dir, `${id}.json`), JSON.stringify(message, null, 2), 'utf8');
  }
}

type Row = { id: string; subject: string; status: string };

/** La sélection entière, dans l'ordre servi (oracle : le gestionnaire lui-même). */
async function oracle(machine = MACHINE): Promise<Row[]> {
  return await holder.manager.readInbox(machine, 'all', undefined, WORKSPACE, undefined, undefined, true);
}

/** Ce que le filtre `status:"unread"` couvre, dans l'ordre servi (oracle). */
async function unreadOracle(): Promise<Row[]> {
  return await holder.manager.readInbox(MACHINE, 'unread', undefined, WORKSPACE, undefined, undefined, true);
}

/** Ligne de tableau markdown → identifiant. */
function markdownIds(text: string): string[] {
  return text.split('\n').filter((l) => l.startsWith('| msg-')).map((l) => l.split('|')[1].trim());
}

function markdownRows(text: string): string[] {
  return text.split('\n').filter((l) => l.startsWith('| msg-'));
}

interface Notice {
  served: number;
  rows: number;
  chars: number;
  budget: number | null;
  unreadNotShown: number;
}

function markdownNotice(text: string): Notice {
  const m = /\*\*(\d+) message\(s\) servi\(s\) sur (\d+)\*\* \((\d+) caractères(?:, plafond (\d+))?\)\. (\d+) non-lu\(s\) non montré\(s\)\./.exec(text);
  if (!m) throw new Error(`truncation notice not found in:\n${text.slice(0, 600)}`);
  return {
    served: Number(m[1]),
    rows: Number(m[2]),
    chars: Number(m[3]),
    budget: m[4] === undefined ? null : Number(m[4]),
    unreadNotShown: Number(m[5]),
  };
}

function markdownResume(text: string): { page: number; per_page: number } | null {
  const m = /même appel avec `page:(\d+), per_page:(\d+)`/.exec(text);
  return m ? { page: Number(m[1]), per_page: Number(m[2]) } : null;
}

/** Projection JSON d'une rangée, telle que `inboxJsonItem` l'écrit (ordre des clés compris). */
function jsonItem(m: any) {
  return {
    id: m.id,
    from: m.from,
    subject: m.subject,
    priority: m.priority,
    status: m.status,
    timestamp: m.timestamp,
    preview: m.preview,
    destroyed_at: m.destroyed_at || null,
    auto_destruct: m.auto_destruct || null,
  };
}

async function inboxJson(args: Record<string, unknown>): Promise<any> {
  const r = await roosyncMessages({ action: 'inbox', format: 'json', ...args } as never) as { content: Array<{ text: string }> };
  return JSON.parse(r.content[0].text);
}

async function inboxMarkdown(args: Record<string, unknown>): Promise<string> {
  const r = await roosyncMessages({ action: 'inbox', ...args } as never) as { content: Array<{ text: string }> };
  return r.content[0].text;
}

// ─── Suite ────────────────────────────────────────────────────────────────

beforeEach(async () => {
  savedEnv = {};
  for (const k of WATCHED_ENV) savedEnv[k] = process.env[k];
  holder.storePath = await mkdtemp(path.join(os.tmpdir(), 'inbox-read-bound-'));
  process.env.ROOSYNC_SHARED_PATH = holder.storePath;
  process.env.ROOSYNC_DOTENV_FALLBACK = '0';
  process.env.ROOSYNC_MACHINE_ID = MACHINE;
  process.env.ROOSYNC_WORKSPACE_ID = WORKSPACE;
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
  for (const k of WATCHED_ENV) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

describe('roosync_messages inbox — lecture bornée (#5342 case 2)', { timeout: 120_000 }, () => {
  it('markdown : budget par défaut, coupe par rangées entières, non-lus non montrés comptés', async () => {
    await seedPool(POOL);
    const all = await oracle();
    expect(all).toHaveLength(POOL);
    const unreadInSelection = all.filter((m) => m.status === 'unread').length;
    expect(unreadInSelection).toBeGreaterThan(0);
    expect(DEFAULT_READ_INBOX_CHARS).toBe(8000);
    expect(DEFAULT_INBOX_READ_ROWS).toBe(100);

    const text = await inboxMarkdown({ deep: true });
    const notice = markdownNotice(text);
    const ids = markdownIds(text);
    const rows = markdownRows(text);

    // La coupe : moins que la sélection, moins que le défaut de rangées (le budget parle d'abord).
    expect(notice.rows).toBe(POOL);
    expect(notice.served).toBe(ids.length);
    expect(notice.served).toBeGreaterThan(1);
    expect(notice.served).toBeLessThan(DEFAULT_INBOX_READ_ROWS);
    expect(notice.budget).toBe(DEFAULT_READ_INBOX_CHARS);
    // Rangées entières : chaque ligne servie est une ligne complète du tableau, et
    // `served_chars` est exactement la somme de ces lignes.
    for (const line of rows) expect(line.endsWith(' |')).toBe(true);
    expect(notice.chars).toBe(rows.reduce((n, l) => n + l.length + 1, 0));
    expect(notice.chars).toBeLessThanOrEqual(DEFAULT_READ_INBOX_CHARS);
    // Le préfixe est maximal : la rangée suivante ne tenait plus dans le budget
    // (son sujet, tronqué à 120 au plus, plus son identifiant en sont une borne basse).
    const next = all[notice.served];
    const nextCostLowerBound = Math.min(next.subject.length, 120) + next.id.length;
    expect(notice.chars + nextCostLowerBound).toBeGreaterThan(DEFAULT_READ_INBOX_CHARS);

    // Les rangées servies sont le début de la sélection, dans l'ordre.
    expect(ids).toEqual(all.slice(0, notice.served).map((m) => m.id));

    // Non-lus non montrés : les non-lus de la sélection que cette lecture n'a pas montrés.
    const shown = new Set(ids);
    const unreadShown = all.filter((m) => shown.has(m.id) && m.status === 'unread').length;
    expect(notice.unreadNotShown).toBe(unreadInSelection - unreadShown);
    expect(notice.unreadNotShown).toBeGreaterThan(0);

    // Pointeur : l'appel exact de la tranche suivante.
    expect(markdownResume(text)).toEqual({ page: 2, per_page: notice.served });
  });

  it('markdown : suivre le pointeur jusqu\'au bout rend chaque rangée une fois, sans trou', async () => {
    await seedPool(POOL);
    const all = await oracle();
    const expected = all.map((m) => m.id);

    const walked: string[] = [];
    let args: Record<string, unknown> = { deep: true };
    let calls = 0;
    for (;;) {
      const text = await inboxMarkdown(args);
      const ids = markdownIds(text);
      expect(ids.length, `appel ${calls + 1}: tranche vide`).toBeGreaterThan(0);
      walked.push(...ids);
      const resume = markdownResume(text);
      calls++;
      if (!resume) {
        // Dernière tranche : plus rien après elle.
        expect(walked).toHaveLength(POOL);
        break;
      }
      // La tranche servie est toujours un préfixe continu de ce qui reste.
      expect(walked).toEqual(expected.slice(0, walked.length));
      expect(calls).toBeLessThan(POOL + 5);
      args = { deep: true, ...resume };
    }

    expect(walked).toEqual(expected); // chaque rangée exactement une fois, dans l'ordre
    expect(new Set(walked).size).toBe(POOL);
    expect(calls).toBeGreaterThan(2);
  });

  it('json : maxChars explicite coupe par rangées entières ; truncation est AVANT messages', async () => {
    await seedPool(POOL);
    const all = await oracle();
    const unreadInSelection = all.filter((m) => m.status === 'unread').length;

    const j = await inboxJson({ deep: true, maxChars: 4000 });
    expect(j.total).toBe(POOL); // les comptes décrivent toute la sélection, en premier
    expect(j.unread).toBe(unreadInSelection);
    expect(j.truncation).toBeDefined();
    const t = j.truncation;
    expect(t.rows_in_selection).toBe(POOL);
    expect(t.budget_chars).toBe(4000);
    expect(t.served_rows).toBe(j.messages.length);
    expect(t.served_rows).toBeGreaterThan(1);
    expect(t.served_rows).toBeLessThan(DEFAULT_INBOX_READ_ROWS);
    expect(t.served_chars).toBe(j.messages.reduce((n: number, m: any) => n + JSON.stringify(m).length, 0));
    expect(t.served_chars).toBeLessThanOrEqual(4000);
    // Coupe maximale : la rangée suivante ne tenait pas dans le budget.
    expect(t.served_chars + JSON.stringify(jsonItem(all[t.served_rows])).length).toBeGreaterThan(4000);

    expect(j.messages.map((m: any) => m.id)).toEqual(all.slice(0, t.served_rows).map((m) => m.id));
    const shown = new Set(j.messages.map((m: any) => m.id));
    const unreadShown = all.filter((m) => shown.has(m.id) && m.status === 'unread').length;
    expect(t.unread_not_shown).toBe(unreadInSelection - unreadShown);
    expect(t.unread_not_shown).toBeGreaterThan(0);
    expect(t.resume).toEqual({ page: 2, per_page: t.served_rows });

    // JSON toujours parsable (déjà parsé) et ordre des clés : truncation avant messages.
    const keys = Object.keys(j);
    expect(keys.indexOf('truncation')).toBeGreaterThan(keys.indexOf('per_page'));
    expect(keys.indexOf('truncation')).toBeLessThan(keys.indexOf('messages'));
  });

  it('json : suivre `truncation.resume` jusqu\'au bout rend chaque rangée une fois', async () => {
    await seedPool(POOL);
    const all = await oracle();
    const expected = all.map((m) => m.id);

    const walked: string[] = [];
    let args: Record<string, unknown> = { deep: true, maxChars: 4000 };
    let calls = 0;
    for (;;) {
      const j = await inboxJson(args);
      expect(j.messages.length, `appel ${calls + 1}: tranche vide`).toBeGreaterThan(0);
      walked.push(...j.messages.map((m: any) => m.id));
      calls++;
      const resume = j.truncation?.resume ?? null;
      if (!resume) break;
      expect(walked).toEqual(expected.slice(0, walked.length));
      expect(calls).toBeLessThan(POOL + 5);
      args = { deep: true, maxChars: 4000, ...resume };
    }
    expect(walked).toEqual(expected);
    expect(new Set(walked).size).toBe(POOL);
    expect(calls).toBeGreaterThan(2);
  });

  it('json sans maxChars : aucun budget par défaut, mais la fenêtre de 100 rangées et son pointeur (deep compris)', async () => {
    await seedPool(POOL);
    const all = await oracle();

    // `deep:true` = scanner tout le pool, pas l'imprimer : 100 rangées, pointeur.
    const first = await inboxJson({ deep: true });
    expect(first.messages).toHaveLength(DEFAULT_INBOX_READ_ROWS);
    expect(first.truncation).toMatchObject({
      served_rows: DEFAULT_INBOX_READ_ROWS,
      rows_in_selection: POOL,
      budget_chars: null,
      resume: { page: 2, per_page: DEFAULT_INBOX_READ_ROWS },
    });
    expect(first.messages.map((m: any) => m.id)).toEqual(all.slice(0, DEFAULT_INBOX_READ_ROWS).map((m) => m.id));

    // Le pointeur rend le reste.
    const rest = await inboxJson({ deep: true, page: 2, per_page: DEFAULT_INBOX_READ_ROWS });
    expect(rest.messages.map((m: any) => m.id)).toEqual(all.slice(DEFAULT_INBOX_READ_ROWS).map((m) => m.id));
    expect(rest.truncation).toMatchObject({ served_rows: POOL - DEFAULT_INBOX_READ_ROWS, resume: null });
  });

  it('deep:true honore un limit explicite ; maxChars:0 lève le budget', async () => {
    await seedPool(POOL);
    const all = await oracle();

    // limit explicite : honoré, au-delà du défaut comme en-dessous.
    const whole = await inboxJson({ deep: true, limit: POOL });
    expect(whole.messages).toHaveLength(POOL);
    expect(whole).not.toHaveProperty('truncation');
    const five = await inboxJson({ deep: true, limit: 5 });
    expect(five.messages).toHaveLength(5);
    expect(five.truncation).toMatchObject({ served_rows: 5, rows_in_selection: POOL, resume: { page: 2, per_page: 5 } });

    // maxChars:0 : plus de plafond de caractères — la fenêtre par défaut (100 rangées) parle seule.
    const lifted = await inboxJson({ deep: true, maxChars: 0 });
    expect(lifted.truncation).toMatchObject({ budget_chars: null, served_rows: DEFAULT_INBOX_READ_ROWS });
    const md = await inboxMarkdown({ deep: true, maxChars: 0 });
    expect(markdownNotice(md).budget).toBeNull();
    expect(md).not.toContain('plafond');
    // limit explicite + maxChars:0 : tout, sans bloc de troncature.
    const mdAll = await inboxMarkdown({ deep: true, maxChars: 0, limit: POOL });
    expect(markdownIds(mdAll)).toHaveLength(POOL);
    expect(mdAll).not.toContain('message(s) servi(s) sur');
    expect(all).toHaveLength(POOL);
  });

  it('markdown garde son plafond de sujet à 120 ; le JSON ne plafonne pas le sujet', async () => {
    const dir = path.join(holder.storePath!, 'messages', 'inbox');
    await mkdir(dir, { recursive: true });
    const subject = `Long ${'x'.repeat(250)}`;
    const id = `msg-${SEED_DAY}T100000-long`;
    await writeFile(path.join(dir, `${id}.json`), JSON.stringify({
      id, from: 'sender-alpha', to: MACHINE, subject, body: 'B', priority: 'MEDIUM',
      timestamp: seedTimestamp(id), status: 'unread',
    }, null, 2), 'utf8');

    const j = await inboxJson({});
    expect(j).not.toHaveProperty('truncation');
    expect(j.messages[0].subject).toBe(subject); // exact, non plafonné
    const md = await inboxMarkdown({});
    const row = markdownRows(md)[0];
    expect(row).toContain(`${subject.slice(0, 120)}...`);
    expect(row).not.toContain(subject.slice(0, 121));
  });

  // ─── Revue ms#2473 : la sélection `unread` se décale quand on marque lu ───

  /** La phrase de la notice (markdown) sur les sélections `unread` coupées. */
  const SHIFT_SENTENCE = 'Avec `status:"unread"`, marquer des messages lus décale la liste : dans ce cas, refaire le même appel au lieu de suivre le pointeur.';

  /** Le geste de la lane : la tranche servie est marquée lue par son propre lecteur. */
  async function markRead(ids: string[]): Promise<void> {
    for (const id of ids) {
      expect(await holder.manager.markAsRead(id, `${MACHINE}:${WORKSPACE}`), `mark_read ${id}`).toBe(true);
    }
  }

  it('status:"unread" : une fenêtre vide sur une sélection non vide dit ce qui reste (non-lus marqués lus entre deux tranches)', async () => {
    // 60 non-lus, une première tranche de 40 servie puis marquée lue : il en
    // reste 20, et le pointeur `page:2, per_page:40` vise maintenant au-delà.
    await seedPool(60, { allUnread: true });

    const first = await inboxMarkdown({ status: 'unread', maxChars: 0, page: 1, per_page: 40 });
    const servedIds = markdownIds(first);
    expect(servedIds).toHaveLength(40);
    expect(markdownResume(first)).toEqual({ page: 2, per_page: 40 });
    // Dès la première tranche : la sélection « unread » se décale.
    expect(first).toContain(SHIFT_SENTENCE);
    // L'en-tête de page, dans son cas ordinaire, ne change pas.
    expect(first).toContain('**Page :** 1/2 (40/page)');

    await markRead(servedIds);
    const left = (await unreadOracle()).map((m) => m.id);
    expect(left).toHaveLength(20);

    // Le pointeur suivi : la réponse dit qu'il en reste, jamais « plus rien pour moi ».
    const empty = await inboxMarkdown({ status: 'unread', maxChars: 0, page: 2, per_page: 40 });
    expect(markdownIds(empty)).toEqual([]);
    expect(empty).not.toContain('Aucun message pour le filtre');
    expect(empty).toContain('Cette page est vide, mais 20 message(s) restent dans la sélection.');
    expect(markdownNotice(empty)).toEqual({ served: 0, rows: 20, chars: 0, budget: null, unreadNotShown: 20 });
    expect(markdownResume(empty)).toEqual({ page: 1, per_page: 40 });
    expect(empty).toContain(SHIFT_SENTENCE);
    // La page demandée est au-delà de la sélection : l'en-tête le dit, au lieu
    // d'imprimer « 2/1 » au-dessus des 20 qui restent.
    expect(empty).toContain('**Page :** 2 — au-delà de la sélection (1 page(s), 40/page)');
    expect(empty).not.toContain('**Page :** 2/1');

    // La reprise rend le reste, entier et sans doublon.
    const rest = await inboxMarkdown({ status: 'unread', maxChars: 0, page: 1, per_page: 40 });
    expect(markdownIds(rest)).toEqual(left);
  });

  it('json : une fenêtre vide sur une sélection non vide porte le bloc truncation (0 servi, non-lus non montrés, reprise page 1), avant messages', async () => {
    await seedPool(60, { allUnread: true });

    // Sans maxChars : JSON n'a pas de budget par défaut — la page de 40 est entière.
    const first = await inboxJson({ status: 'unread', page: 1, per_page: 40 });
    expect(first.messages).toHaveLength(40);
    expect(first.truncation.resume).toEqual({ page: 2, per_page: 40 });
    // Le bloc JSON porte la mise en garde, pas seulement la notice markdown.
    expect(first.truncation.resume_stable).toBe(false);

    await markRead(first.messages.map((m: any) => m.id));
    const left = (await unreadOracle()).map((m) => m.id);
    expect(left).toHaveLength(20);

    const empty = await inboxJson({ status: 'unread', page: 2, per_page: 40 });
    expect(empty.messages).toEqual([]);
    expect(empty.unread).toBe(20); // les comptes décrivent la sélection actuelle
    expect(empty.truncation).toEqual({
      served_rows: 0,
      rows_in_selection: 20,
      served_chars: 0,
      budget_chars: null,
      unread_not_shown: 20,
      resume: { page: 1, per_page: 40 },
      resume_stable: false,
    });
    const keys = Object.keys(empty);
    expect(keys.indexOf('truncation')).toBeLessThan(keys.indexOf('messages'));

    // La reprise rend le reste, entier et sans doublon.
    const rest = await inboxJson({ status: 'unread', page: 1, per_page: 40 });
    expect(rest.messages.map((m: any) => m.id)).toEqual(left);
  });

  it('une page au-delà d\'une sélection stable dit aussi ce qui reste ; une sélection vide, non', async () => {
    // Même réponse que le cas précédent, à raison : ces 20 rangées sont dans la
    // sélection et cet appel ne les a pas servies — un seul appel ne peut pas
    // distinguer « la sélection a rétréci sous le pointeur » d'une page hors
    // sélection, et les deux doivent se lire « il en reste », jamais « plus rien ».
    await seedPool(20, { allUnread: true });
    const md = await inboxMarkdown({ status: 'unread', page: 2, per_page: 40 });
    expect(markdownIds(md)).toEqual([]);
    expect(markdownNotice(md)).toEqual({ served: 0, rows: 20, chars: 0, budget: DEFAULT_READ_INBOX_CHARS, unreadNotShown: 20 });
    expect(markdownResume(md)).toEqual({ page: 1, per_page: 40 });
    expect(md).not.toContain('Aucun message pour le filtre');
    const j = await inboxJson({ status: 'unread', page: 2, per_page: 40 });
    expect(j.truncation).toMatchObject({ served_rows: 0, rows_in_selection: 20, unread_not_shown: 20, resume: { page: 1, per_page: 40 }, resume_stable: false });
    expect(md).toContain('**Page :** 2 — au-delà de la sélection (1 page(s), 40/page)');

    // Sélection VIDE (aucun non-lu parmi 20 messages lus) : rien n'est laissé de côté.
    await markRead((await unreadOracle()).map((m) => m.id));
    const emptySelection = await inboxMarkdown({ status: 'unread', page: 1, per_page: 40 });
    expect(emptySelection).not.toContain('message(s) servi(s) sur');
    expect(emptySelection).toContain('Aucun message pour le filtre "unread" sur cette page.');
    expect(await inboxJson({ status: 'unread', page: 1, per_page: 40 })).not.toHaveProperty('truncation');
  });

  it('la mention « marquer lu décale la liste » ne figure que sur une sélection unread coupée', async () => {
    await seedPool(POOL);

    // Sélection « all » coupée par le budget : la notice, sans la mention.
    const all = await inboxMarkdown({ deep: true });
    expect(markdownNotice(all).served).toBeLessThan(POOL);
    expect(all).not.toContain('décale la liste');

    // Sélection « unread » coupée par `limit` : la mention est là.
    const unread = await inboxMarkdown({ deep: true, status: 'unread', limit: 5 });
    expect(markdownIds(unread)).toHaveLength(5);
    expect(unread).toContain(SHIFT_SENTENCE);

    // Même règle pour le champ du bloc JSON, dans les deux sens.
    expect((await inboxJson({ deep: true })).truncation.resume_stable).toBe(true);
    expect((await inboxJson({ deep: true, status: 'unread', limit: 5 })).truncation.resume_stable).toBe(false);
  });
});
