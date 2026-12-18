/**
 * roo-extensions #5342 (volet B de #5338) — phase 2a : lecture bornée du
 * dashboard (`roosync_dashboard` action=read).
 *
 * Ce que ces tests prouvent, valeurs à l'appui (le golden json-contract ne fige
 * que la FORME) :
 *   - une lecture par défaut sert les messages entiers les plus récents qui
 *     tiennent dans le budget de caractères (8 000 par défaut) — aucun message
 *     n'est coupé, et un message plus récent qui ne tient pas arrête le
 *     remplissage (page contiguë, pointeur de reprise exact) ;
 *   - `truncation` nomme ce qui a été omis (raison, compteurs, pointeur
 *     `resume`) et se place AVANT `data` dans la réponse ;
 *   - `full:true` sert toute la fenêtre, sans budget ni bloc `truncation` ;
 *   - `maxChars` borne explicitement, y compris avec `intercomLimit` ;
 *   - `intercomLimit` explicite seul reste en mode comptage historique (aucun
 *     budget de caractères) — les consommateurs programme ne changent pas ;
 *   - l'injection de volume (30 messages, ~48 000 caractères) reste bornée par
 *     page et se pagine jusqu'au bout, sans trou ni doublon ;
 *   - `mentionsOnly` filtre la liste candidate AVANT la fenêtre et le budget ;
 *   - le rendu markdown porte la notice en TÊTE de section, avec le pointeur.
 *
 * Magasin réel sur disque (tmpdir) semé par le vrai chemin d'écriture ; seules
 * les coutures PG (vue épinglée) et LLM/activité sont doublées.
 */

import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, rm } from 'fs/promises';
import * as path from 'path';
import * as os from 'os';

const { mockFetchPinnedView, mockPinnedCaps } = vi.hoisted(() => ({
  mockFetchPinnedView: vi.fn(),
  mockPinnedCaps: vi.fn(),
}));

vi.mock('@/services/unified-store/roosync-dashboard-pinned.js', async (importOriginal) => {
  const actual = await importOriginal<any>();
  return {
    ...actual,
    fetchPinnedView: mockFetchPinnedView,
    writePinnedBlock: vi.fn(),
    pinnedCaps: mockPinnedCaps,
  };
});

vi.mock('@/services/openai', () => ({
  getChatOpenAIClient: () => { throw new Error('No chat API key configured'); },
  resetChatOpenAIClient: vi.fn(),
  getLLMModelId: () => 'test-model',
  getFallbackChatOpenAIClient: () => null,
  getFallbackLLMModelId: () => 'test-fallback-model',
}));

vi.mock('../heartbeat-activity.js', () => ({
  recordRooSyncActivityAsync: vi.fn(),
  recordSchedulerRunAsync: vi.fn(),
}));

import { roosyncDashboard, DEFAULT_READ_INTERCOM_BUDGET_CHARS } from '../dashboard.js';
import type { DashboardResult, DashboardReadTruncation } from '../dashboard.js';
import { toPinnedView } from '@/services/unified-store/roosync-dashboard-pinned.js';

const MACHINE = 'test-machine';
const WORKSPACE = 'test-workspace';
const WS = { type: 'workspace', workspace: WORKSPACE } as const;
const AUTHOR = { machineId: MACHINE, workspace: WORKSPACE };
const CAPS = { maxBlockBytes: 4096, maxDashboardBytes: 12800, staleDays: 7 };

const WATCHED_ENV = [
  'ROOSYNC_SHARED_PATH',
  'ROOSYNC_MACHINE_ID',
  'ROOSYNC_WORKSPACE_ID',
  'CONDENSE_DETACHED',
  'DASHBOARD_CONDENSE_STATUS_MODE',
  'UNIFIED_STORE_PG_URL',
  'UNIFIED_STORE_DASHBOARD_READ_PG',
  'UNIFIED_STORE_DASHBOARD_PG_PRIMARY',
  'UNIFIED_STORE_DUAL_WRITE',
] as const;

let savedEnv: Record<string, string | undefined> = {};
let storePath = '';

/** Coût budgétaire d'un message : la formule de `buildSizes` (content + 110). */
const costOf = (content: string): number => content.length + 110;

/** Un contenu de longueur exacte `len`, unique, sans mention ni crochet. */
function padded(label: string, len: number): string {
  const head = `gros message ${label} `;
  return head + 'x'.repeat(len - head.length);
}

async function append(content: string, extra: Record<string, unknown> = {}): Promise<void> {
  await roosyncDashboard({ action: 'append', ...WS, content, author: AUTHOR, ...extra });
}

async function readIntercom(extra: Record<string, unknown> = {}): Promise<DashboardResult> {
  return roosyncDashboard({ action: 'read', ...WS, section: 'intercom', format: 'json', ...extra });
}

function trunc(result: DashboardResult): DashboardReadTruncation {
  expect(result.truncation, 'bloc truncation attendu').toBeDefined();
  return result.truncation as DashboardReadTruncation;
}

function servedContents(result: DashboardResult): string[] {
  return (result.data as any)?.intercom?.messages?.map((m: any) => m.content) ?? [];
}

/** La lecture intégrale de référence : tout le magasin, dans l'ordre du magasin. */
async function fullHistory(): Promise<string[]> {
  return servedContents(await readIntercom({ full: true }));
}

beforeAll(() => {
  expect(DEFAULT_READ_INTERCOM_BUDGET_CHARS).toBe(8000);
});

beforeEach(async () => {
  savedEnv = {};
  for (const k of WATCHED_ENV) savedEnv[k] = process.env[k];
  storePath = await mkdtemp(path.join(os.tmpdir(), 'dashboard-read-budget-'));
  process.env.ROOSYNC_SHARED_PATH = storePath;
  process.env.ROOSYNC_MACHINE_ID = MACHINE;
  process.env.ROOSYNC_WORKSPACE_ID = WORKSPACE;
  process.env.CONDENSE_DETACHED = '0';
  delete process.env.UNIFIED_STORE_PG_URL;
  delete process.env.UNIFIED_STORE_DASHBOARD_READ_PG;
  delete process.env.UNIFIED_STORE_DASHBOARD_PG_PRIMARY;
  delete process.env.UNIFIED_STORE_DUAL_WRITE;
  mockPinnedCaps.mockReset().mockReturnValue(CAPS);
  mockFetchPinnedView.mockReset().mockImplementation(async (_key: string, caps: typeof CAPS) => toPinnedView([], caps));
});

afterEach(async () => {
  await rm(storePath, { recursive: true, force: true });
  for (const k of WATCHED_ENV) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

describe('read borné — budget par défaut (#5342 phase 2a)', { timeout: 30_000 }, () => {
  it('sert les messages entiers les plus récents dans le budget et nomme les omis', async () => {
    const contents = [padded('un', 3000), padded('deux', 3000), padded('trois', 3000)];
    for (const c of contents) await append(c);
    expect(costOf(contents[0]) * 2).toBeLessThan(8000);
    expect(costOf(contents[0]) * 3).toBeGreaterThan(8000);

    const all = await readIntercom({ full: true });
    const allMsgs = (all.data as any).intercom.messages as Array<{ content: string; timestamp: string }>;

    const result = await readIntercom();
    const msgs = (result.data as any).intercom.messages as Array<{ content: string; timestamp: string }>;

    // Les DEUX plus récents, entiers, dans l'ordre chronologique du magasin.
    expect(msgs.map((m) => m.content)).toEqual([contents[1], contents[2]]);
    expect(msgs[0].content.length).toBe(3000);
    expect(msgs[1].content.length).toBe(3000);

    const t = trunc(result);
    expect(t.reason).toBe('budget');
    expect(t.budgetChars).toBe(8000);
    expect(t.servedChars).toBe(costOf(contents[1]) + costOf(contents[2]));
    expect(t.servedChars).toBeLessThanOrEqual(8000);
    expect(t.candidateMessages).toBe(3);
    expect(t.windowMessages).toBe(3);
    expect(t.servedMessages).toBe(2);
    expect(t.messageStart).toBe(0);
    expect(t.messageEnd).toBe(3);
    expect(t.oldestServedTimestamp).toBe(allMsgs[1].timestamp);
    expect(t.omittedBefore).toBe(1);
    expect(t.omittedAfter).toBe(0);
    expect(t.omittedByCount).toBe(0);
    expect(t.resume.messageStart).toBe(0);
    expect(t.resume.messageEnd).toBe(1);
    expect(t.resume.hint).toContain('messageStart=0, messageEnd=1');

    // `messageCount` reste le total du dashboard (historique), pas le servi.
    expect(result.messageCount).toBe(3);
    // `sizes` décrit toujours le dashboard entier.
    expect(result.sizes!.intercomLength).toBe(contents.reduce((s, c) => s + costOf(c), 0));
  });

  it('place `truncation` avant `data` (une sortie coupée garde ses premières clés)', async () => {
    await append(padded('un', 3000));
    await append(padded('deux', 3000));
    await append(padded('trois', 3000));
    const result = await readIntercom();
    const keys = Object.keys(JSON.parse(JSON.stringify(result)));
    const iTrunc = keys.indexOf('truncation');
    const iData = keys.indexOf('data');
    const iSizes = keys.indexOf('sizes');
    expect(iTrunc).toBeGreaterThan(iSizes);
    expect(iData).toBeGreaterThan(iTrunc);
    // Le bloc est sérialisé sur le fil, pas un champ undefined.
    expect(JSON.parse(JSON.stringify(result)).truncation).toBeDefined();
  });

  it('aucun message n\'est coupé ; full:true sert tout sans bloc truncation', async () => {
    const contents = [1, 2, 3, 4].map((n) => padded(`n${n}`, 3000));
    for (const c of contents) await append(c);

    const bounded = await readIntercom();
    expect(servedContents(bounded)).toEqual([contents[2], contents[3]]);
    expect(trunc(bounded).omittedBefore).toBe(2);
    expect(servedContents(bounded).every((c) => c.length === 3000)).toBe(true);

    const full = await readIntercom({ full: true });
    expect(servedContents(full)).toEqual(contents);
    expect(servedContents(full).every((c) => c.length === 3000)).toBe(true);
    expect('truncation' in full).toBe(false);
  });

  it('l\'écho de requête garde sa forme historique (pas de nouveaux champs)', async () => {
    await append(padded('un', 100));
    const result = await readIntercom({ maxChars: 500 });
    expect(Object.keys(result.request)).toEqual(['action', 'type', 'section', 'intercomLimit', 'workspace']);
  });
});

describe('mode comptage explicite — compatibilité consommateurs programme', { timeout: 30_000 }, () => {
  it('intercomLimit explicite serve la tranche entière sans budget de caractères', async () => {
    const contents = [1, 2, 3, 4].map((n) => padded(`n${n}`, 3000));
    for (const c of contents) await append(c);
    // La tranche des 3 plus récents coûte 9 330 > 8 000 : elle est servie quand même.
    expect(costOf(contents[0]) * 3).toBeGreaterThan(8000);

    const result = await readIntercom({ intercomLimit: 3 });
    expect(servedContents(result)).toEqual([contents[1], contents[2], contents[3]]);

    const t = trunc(result);
    expect(t.reason).toBe('window');
    expect(t.budgetChars).toBeNull();
    expect(t.servedChars).toBe(costOf(contents[0]) * 3);
    expect(t.servedMessages).toBe(3);
    expect(t.windowMessages).toBe(4);
    expect(t.omittedBefore).toBe(1);
    expect(t.omittedByCount).toBe(1);
    expect(t.omittedAfter).toBe(0);
    expect(t.resume).toMatchObject({ messageStart: 0, messageEnd: 1 });
  });

  it('intercomLimit + maxChars : le budget borne aussi la tranche comptée', async () => {
    const contents = [1, 2, 3, 4].map((n) => padded(`n${n}`, 3000));
    for (const c of contents) await append(c);

    const result = await readIntercom({ intercomLimit: 3, maxChars: 4000 });
    // Tranche comptée = 3 plus récents ; un seul tient dans 4 000.
    expect(servedContents(result)).toEqual([contents[3]]);
    const t = trunc(result);
    expect(t.reason).toBe('budget');
    expect(t.budgetChars).toBe(4000);
    expect(t.servedChars).toBe(costOf(contents[3]));
    expect(t.servedMessages).toBe(1);
    expect(t.omittedByCount).toBe(1);
    expect(t.omittedBefore).toBe(3);
    expect(t.resume).toMatchObject({ messageStart: 0, messageEnd: 3 });
  });
});

describe('maxChars et fenêtre de pagination', { timeout: 30_000 }, () => {
  it('maxChars seul sert le plus récent qui tient, sans jamais couper', async () => {
    const small = [
      'alpha un petit message',
      'beta deux messages un peu plus long',
      'gamma trois',
    ];
    for (const c of small) await append(c);
    const history = await fullHistory();
    expect(history).toEqual(small);

    // Attendu calculé depuis les coûts réels, du plus récent au plus ancien.
    const budget = 300;
    const expected: string[] = [];
    let sum = 0;
    for (let i = history.length - 1; i >= 0; i--) {
      if (sum + costOf(history[i]) > budget) break;
      sum += costOf(history[i]);
      expected.unshift(history[i]);
    }
    expect(expected.length).toBeGreaterThan(0);
    expect(expected.length).toBeLessThan(history.length);

    const result = await readIntercom({ maxChars: budget });
    expect(servedContents(result)).toEqual(expected);
    const t = trunc(result);
    expect(t.reason).toBe('budget');
    expect(t.budgetChars).toBe(budget);
    expect(t.servedChars).toBe(sum);
    expect(t.omittedBefore).toBe(history.length - expected.length);
    expect(t.resume).toMatchObject({ messageStart: 0, messageEnd: history.length - expected.length });
  });

  it('maxChars trop petit pour le dernier message : page vide, pointeur honnête, pas de boucle', async () => {
    await append('message court un');
    await append('message court deux');
    await append('message court trois');

    const result = await readIntercom({ maxChars: 50 });
    expect(servedContents(result)).toEqual([]);
    const t = trunc(result);
    expect(t.reason).toBe('budget');
    expect(t.budgetChars).toBe(50);
    expect(t.servedMessages).toBe(0);
    expect(t.servedChars).toBe(0);
    expect(t.oldestServedTimestamp).toBeNull();
    expect(t.omittedBefore).toBe(3);
    expect(t.resume.hint).toContain('Aucun message ne tient dans maxChars=50');
    expect(t.resume.hint).toContain('full:true');
    // Le pointeur ne renvoie pas sur la même fenêtre : il n'y a pas de reprise à faire.
    expect(t.resume.messageEnd).toBe(t.messageEnd);
    expect(t.resume.messageStart).toBe(t.messageStart);
  });

  it('une fenêtre messageStart/messageEnd tronque sans budget, et le pointeur ne ment pas', async () => {
    const small = ['un', 'deux', 'trois'];
    for (const c of small) await append(c);

    const result = await readIntercom({ messageStart: 0, messageEnd: 2 });
    expect(servedContents(result)).toEqual(['un', 'deux']);
    const t = trunc(result);
    expect(t.reason).toBe('window');
    expect(t.budgetChars).toBe(8000);
    expect(t.omittedBefore).toBe(0);
    expect(t.omittedAfter).toBe(1);
    expect(t.windowMessages).toBe(2);
    expect(t.servedMessages).toBe(2);
    // Rien de plus ancien : le hint le dit au lieu de renvoyer sur une page vide.
    expect(t.resume.messageStart).toBe(t.resume.messageEnd);
    expect(t.resume.hint).toContain('Aucun message plus ancien dans cette fenêtre');
    expect(t.resume.hint).toContain('1 message(s) plus récent(s) hors fenêtre');
  });

  it('une fenêtre invalide est refusée avec un message actionnable', async () => {
    await append('un');
    await append('deux');
    await append('trois');

    await expect(readIntercom({ messageStart: 2, messageEnd: 1 }))
      .rejects.toThrow(/messageStart \(2\) > messageEnd \(1\)/);
    await expect(readIntercom({ messageStart: 9 }))
      .rejects.toThrow(/au-delà de la liste candidate \(3 messages\)/);
    await expect(readIntercom({ maxChars: 0 })).rejects.toThrow(/Invalid arguments/);
  });
});

describe('injection de volume — la réponse reste bornée et se pagine jusqu\'au bout', { timeout: 60_000 }, () => {
  it('24 messages (~38 600 caractères) : pages ≤ budget, union exacte, ni trou ni doublon', async () => {
    // 24 × 1 610 = 38 640 caractères : au-delà de 4 budgets de lecture, sous le
    // seuil de condensation (~47 Ko) — le semis ne déclenche aucune passe.
    const VOLUME = 24;
    const contents = Array.from({ length: VOLUME }, (_, i) => padded(String(i).padStart(2, '0'), 1500));
    for (const c of contents) await append(c);
    const totalIntercom = contents.reduce((s, c) => s + costOf(c), 0);
    expect(totalIntercom).toBeGreaterThan(35_000);

    const baseline = await fullHistory();
    expect(baseline).toEqual(contents);

    const pages: string[][] = [];
    const first = await readIntercom();
    let page = first;
    let guard = 0;
    let servedTotal = 0;
    for (;;) {
      const served = servedContents(page);
      pages.push(served);
      servedTotal += served.length;
      // Toute page est bornée : budget respecté, chaque message entier.
      expect(served.every((c) => c.length === 1500)).toBe(true);
      const chars = served.reduce((s, c) => s + costOf(c), 0);
      expect(chars).toBeLessThanOrEqual(8000);
      // La forme filaire reste bornée malgré 48 000 caractères au magasin.
      expect(JSON.stringify(page).length).toBeLessThan(12_000);

      if (!page.truncation) break;
      const t = page.truncation;
      if (t.omittedBefore === 0) {
        // Page la plus ancienne atteinte : le pointeur de reprise est vide.
        expect(t.resume.messageStart).toBe(t.resume.messageEnd);
        break;
      }
      expect(t.resume.messageEnd).toBeLessThan(t.messageEnd);
      page = await readIntercom({ messageStart: t.resume.messageStart, messageEnd: t.resume.messageEnd });
      guard++;
      expect(guard).toBeLessThan(40);
    }

    // Pages découvertes du plus récent au plus ancien : on remet dans l'ordre.
    const rebuilt = pages.slice().reverse().flat();
    expect(rebuilt).toEqual(baseline);
    expect(new Set(rebuilt).size).toBe(VOLUME);
    expect(servedTotal).toBe(VOLUME);
    expect(pages.length).toBeGreaterThan(1);
    // Chaque page intermédiaire a bien indiqué la raison du bornage.
    expect(trunc(first).reason).toBe('budget');
  });
});

describe('mentionsOnly filtre AVANT la fenêtre et le budget', { timeout: 30_000 }, () => {
  it('seules les mentions du siège sont candidates, et la pagination vit sur la liste filtrée', async () => {
    // 4 messages qui nous mentionnent (~3 000 car. chacun) + 4 qui ne mentionnent personne.
    const mentions: string[] = [];
    for (let i = 0; i < 4; i++) {
      const m = `@${MACHINE} ` + padded(`mention-${i}`, 3000);
      mentions.push(m);
      await append(m);
      await append(padded(`sans-mention-${i}`, 3000));
    }
    expect(costOf(mentions[0]) * 2).toBeLessThan(8000);
    expect(costOf(mentions[0]) * 3).toBeGreaterThan(8000);

    const allMentioning = servedContents(await readIntercom({ mentionsOnly: true, full: true }));
    expect(allMentioning).toEqual(mentions);

    // Budget 8000 : deux mentions (~3 110 chacune) tiennent, pas trois.
    const page1 = await readIntercom({ mentionsOnly: true });
    expect(servedContents(page1)).toEqual([mentions[2], mentions[3]]);
    const t1 = trunc(page1);
    expect(t1.candidateMessages).toBe(4);
    expect(t1.windowMessages).toBe(4);
    expect(t1.servedMessages).toBe(2);
    expect(t1.omittedBefore).toBe(2);
    expect(t1.resume).toMatchObject({ messageStart: 0, messageEnd: 2 });
    // Le onzième message du magasin, absent de la liste filtrée, n'apparaît jamais.
    expect(servedContents(page1).every((c) => c.startsWith(`@${MACHINE} `))).toBe(true);

    // Page suivante : indices dans la liste FILTRÉE (0..3), pas dans le magasin.
    const page2 = await readIntercom({ mentionsOnly: true, messageStart: t1.resume.messageStart, messageEnd: t1.resume.messageEnd });
    expect(servedContents(page2)).toEqual([mentions[0], mentions[1]]);
    // Plus rien de plus ancien ; les 2 mentions plus récentes restent hors
    // fenêtre (omittedAfter) — la troncature le dit, sans pointer sur une page vide.
    const t2 = trunc(page2);
    expect(t2.reason).toBe('window');
    expect(t2.omittedBefore).toBe(0);
    expect(t2.omittedAfter).toBe(2);
    expect(t2.candidateMessages).toBe(4);
    expect(t2.resume.messageStart).toBe(t2.resume.messageEnd);
    expect(t2.resume.hint).toContain('Aucun message plus ancien dans cette fenêtre');
  });
});

describe('rendu markdown — notice en tête de section', { timeout: 30_000 }, () => {
  it('lecture bornée : la notice précède les messages et porte le pointeur de reprise', async () => {
    await append(padded('un', 3000));
    await append(padded('deux', 3000));
    await append(padded('trois', 3000));

    const result = await roosyncDashboard({ action: 'read', ...WS, section: 'intercom' });
    const md = String(result.markdownContent);
    const noticeAt = md.indexOf('Intercom tronqué (#5342)');
    const firstMsgAt = md.indexOf('### [');
    expect(noticeAt).toBeGreaterThan(-1);
    expect(firstMsgAt).toBeGreaterThan(noticeAt);
    expect(md).toContain('2/3 messages');
    expect(md).toContain('messageStart:0, messageEnd:1');
    expect(md).toContain('full:true');
    // Seuls les messages servis sont listés (le plus ancien est omis).
    expect(md).not.toContain('gros message un ');
    expect(md).toContain('gros message deux ');
    expect(md).toContain('gros message trois ');
  });

  it('full:true et lecture sans omission : aucun avis de troncature', async () => {
    await append('petit un');
    await append('petit deux');

    const whole = await roosyncDashboard({ action: 'read', ...WS, section: 'intercom' });
    expect(String(whole.markdownContent)).not.toContain('#5342');
    expect('truncation' in whole).toBe(false);

    await append(padded('un', 3000));
    await append(padded('deux', 3000));
    await append(padded('trois', 3000));
    const full = await roosyncDashboard({ action: 'read', ...WS, section: 'intercom', full: true });
    expect(String(full.markdownContent)).not.toContain('#5342');
  });

  it('mode comptage explicite : label « page servie », pas « tronqué »', async () => {
    await append('petit un');
    await append('petit deux');
    await append('petit trois');

    const result = await roosyncDashboard({ action: 'read', ...WS, section: 'intercom', intercomLimit: 2 });
    const md = String(result.markdownContent);
    expect(md).toContain('Intercom — page servie (#5342)');
    expect(md).not.toContain('Intercom tronqué');
    expect(md).toContain('messageStart:0, messageEnd:1');
  });

  it('page vide (maxChars trop petit) : le hint remplace le pointeur, pas de boucle', async () => {
    await append('petit un');
    await append('petit deux');
    await append('petit trois');

    const result = await roosyncDashboard({ action: 'read', ...WS, section: 'intercom', maxChars: 50 });
    const md = String(result.markdownContent);
    expect(md).toContain('Intercom tronqué (#5342)');
    expect(md).toContain('Aucun message ne tient dans maxChars=50');
    expect(md).not.toContain('Reprendre la page plus ancienne');
    expect(md).toContain('*Aucun message.*');
  });
});
