/**
 * roo-extensions #5342 (volet B de #5338) — contrat de sortie JSON de
 * `roosync_dashboard`, phase 1 : les golden tests.
 *
 * Le type déclaré `DashboardResult` est UNE interface pour les 13 actions :
 * quatre clés obligatoires et une quarantaine d'optionnelles, « délibérément
 * absentes » hors de leur état. Il ne dit donc pas quelle action rend quelles
 * clés — seul le fait le dit. Ce fichier le fige : un cas par action et par
 * état remarquable, la forme de la réponse comparée à
 * `dashboard-json-contract.golden.json`.
 *
 * Ce qui est figé — la FORME, telle qu'elle part sur le fil :
 *   - les clés, leur type JSON, et leur ORDRE (celui de `JSON.stringify`, lu
 *     par le registre) : l'ordre est du contrat, une sortie coupée garde ses
 *     premières clés (#5042) ;
 *   - la valeur littérale des seuls jetons de protocole de premier niveau
 *     (`action`, `type`, `pgCensusWindow`…) ;
 *   - la forme calculée sur la forme filaire (`JSON.parse(JSON.stringify(…))`) :
 *     une clé à `undefined` n'existe pas pour le consommateur, un `NaN` part
 *     en `null` — le contrat est celui que le client voit.
 *
 * Ce qui n'est PAS figé — les valeurs : horodatages, durées, tailles, chemins,
 * contenu des messages, identifiants. Un `success` vaut `true` ou `false`
 * selon la catégorie du cas (`ok` | `refused` | `throws`), annoncé dans le cas.
 *
 * Trois enveloppes coexistent aujourd'hui, et le golden les distingue :
 *   A. `success` en tête (read, write, append, update, scrub, delete, list…) ;
 *   B. `success` APRÈS l'écho de requête (user_questions, merge servi) ;
 *   C. refus sans écho : `{action, key, type, success, message}` (gardes du
 *      merge) ;
 *   D. exception : refus de schéma, `type` absent, section legacy, délégué du
 *      `refresh` en échec — le registre la rend en `Error: …` + `isError`.
 *
 * Le magasin est réel et sur disque (tmpdir), semé par le vrai chemin
 * d'écriture ; seules les coutures PG et processus sont doublées (census,
 * blocs épinglés, collecteur des questions user, délégué du refresh).
 *
 * Faire évoluer le contrat : `UPDATE_GOLDEN=1 npx vitest run <ce fichier>`
 * réécrit le golden — dans la PR qui change la présentation DÉLIBÉRÉMENT, et
 * le diff du golden se relit comme le changement de contrat. Un golden qui
 * bouge sans qu'on l'ait voulu est la régression que ce fichier existe pour
 * attraper.
 *
 * @module tools/roosync/__tests__/dashboard-json-contract
 */

import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import { fileURLToPath } from 'url';

const {
  mockFetchPinnedView,
  mockWritePinnedBlock,
  mockPinnedCaps,
  mockFetchCensus,
  mockFetchCounts,
  mockCollectUserQuestions,
  mockRefresh,
} = vi.hoisted(() => ({
  mockFetchPinnedView: vi.fn(),
  mockWritePinnedBlock: vi.fn(),
  mockPinnedCaps: vi.fn(),
  mockFetchCensus: vi.fn(),
  mockFetchCounts: vi.fn(),
  mockCollectUserQuestions: vi.fn(),
  mockRefresh: vi.fn(),
}));

vi.mock('@/services/unified-store/roosync-dashboard-pinned.js', async (importOriginal) => {
  const actual = await importOriginal<any>();
  return {
    ...actual,
    fetchPinnedView: mockFetchPinnedView,
    writePinnedBlock: mockWritePinnedBlock,
    pinnedCaps: mockPinnedCaps,
  };
});

vi.mock('../../../services/unified-store/roosync-dashboard-store.js', async (importOriginal) => {
  const actual = await importOriginal<any>();
  return {
    ...actual,
    fetchTaggedDashboardMessages: mockFetchCensus,
    fetchTaggedDashboardCounts: mockFetchCounts,
  };
});

vi.mock('../user-questions.js', async (importOriginal) => {
  const actual = await importOriginal<any>();
  return { ...actual, collectUserQuestions: mockCollectUserQuestions };
});

vi.mock('../refresh-dashboard.js', () => ({
  roosyncRefreshDashboard: (...args: unknown[]) => mockRefresh(...args),
  RefreshDashboardArgsSchema: {},
  RefreshDashboardResultSchema: {},
}));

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

import { roosyncDashboard, buildArchiveMessagesMarkdown } from '../dashboard.js';
import { toPinnedView } from '@/services/unified-store/roosync-dashboard-pinned.js';

// ─── Golden file ──────────────────────────────────────────────────────────

const HERE = path.dirname(fileURLToPath(import.meta.url));
const GOLDEN_PATH = path.join(HERE, 'dashboard-json-contract.golden.json');
const UPDATE_GOLDEN = process.env.UPDATE_GOLDEN === '1';

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Shape = string | Shape[] | { [key: string]: Shape };

/**
 * Clés de premier niveau dont la valeur est un jeton de protocole : figées en
 * littéral. Tout autre chaîne rend `string` — une date, un chemin, un
 * identifiant ne sont pas du contrat.
 */
const TOKEN_KEYS = new Set([
  'action', 'type', 'pgCensusWindow', 'pgArchiveWindow', 'pinnedWindow', 'condensationStalled',
  // #5960 — l'étape perdue d'un census et le prédicat servi : deux jetons, pas des chaînes libres
  'pgCensusStep', 'pgCensusPredicate',
]);

/** Les deux jetons qui nomment l'appel, aussi dans l'écho de requête (profondeur 2). */
const ECHO_TOKEN_KEYS = new Set(['action', 'type']);

function shapeOf(value: Json, key?: string, depth = 0): Shape {
  if (value === null) return 'null';
  if (Array.isArray(value)) {
    // Une forme par forme DISTINCTE d'élément, ordre de première apparition :
    // `[S1, S2]` dit « ce tableau a des éléments de deux formes » (message
    // avec et sans `tags`), `[]` dit « vide » — sans rien supposer du type
    // des éléments absents.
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
  if (typeof value === 'string' && key !== undefined
    && ((depth === 1 && TOKEN_KEYS.has(key)) || (depth === 2 && ECHO_TOKEN_KEYS.has(key)))) {
    return `'${value}'`;
  }
  return typeof value;
}

/** La forme de la réponse TELLE QU'ELLE PART SUR LE FIL. */
function wireShape(result: unknown): Shape {
  return shapeOf(JSON.parse(JSON.stringify(result)) as Json);
}

/**
 * Rendu lisible d'une forme : en ligne quand ça tient, une clé par ligne
 * sinon. Seul le FICHIER et le diff d'échec le lisent — la comparaison porte
 * sur `JSON.stringify` (ordre des clés compris).
 */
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

const MACHINE = 'test-machine';
const WORKSPACE = 'test-workspace';
const KEY = `workspace-${WORKSPACE}`;
const FORK_WORKSPACE = `${WORKSPACE} (1)`;
const FORK_KEY = `workspace-${FORK_WORKSPACE}`;
const ARCHIVE_FILE = `${KEY}-2026-11-24T06-05-25.md`;
const BLOCK = `## Ma lane (${MACHINE})\n\n- point A\n- point B\n`;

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

/** Blocs épinglés en mémoire : même contrat que le store, aucune base. */
let lanes: Map<string, { machine: string; workspace: string; content: string; createdAt: string }>;

function heads() {
  return [...lanes.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([lane, block], index) => ({
      id: index + 1,
      message_id: `${lane}:pinned-contract`,
      author_machine: block.machine,
      author_workspace: block.workspace,
      content: block.content,
      tags: ['PINNED'],
      created_at: block.createdAt,
    }));
}

function totalBytes(): number {
  return [...lanes.values()].reduce((sum, block) => sum + Buffer.byteLength(block.content, 'utf8'), 0);
}

interface Ctx {
  /** Statut + 3 messages (avec et sans tags) sur la clé workspace, un statut global et machine. */
  seed(): Promise<void>;
  /** Une copie-conflit ` (1)` de la clé workspace, porteuse d'un message absent du canonique. */
  seedFork(): Promise<void>;
  /** Une archive de 2 messages (avec et sans tags) pour la clé workspace. */
  seedArchive(): Promise<void>;
}

interface ContractCase {
  name: string;
  /** `ok` : success true · `refused` : success false, sans exception · `throws` : le handler rejette. */
  expect: 'ok' | 'refused' | 'throws';
  /** Semis ou réglage des doublures avant l'appel ; le lanceur l'attend toujours. */
  setup?: (ctx: Ctx) => void | Promise<void>;
  args: Record<string, unknown>;
}

const WS = { type: 'workspace', workspace: WORKSPACE } as const;
const AUTHOR = { machineId: MACHINE, workspace: WORKSPACE };

const CASES: ContractCase[] = [
  // ─── read ───
  { name: 'read.default', expect: 'ok', setup: (c) => c.seed(),
    args: { action: 'read', ...WS } },
  { name: 'read.all.json', expect: 'ok', setup: (c) => c.seed(),
    args: { action: 'read', ...WS, section: 'all', format: 'json' } },
  { name: 'read.status.json', expect: 'ok', setup: (c) => c.seed(),
    args: { action: 'read', ...WS, section: 'status', format: 'json' } },
  { name: 'read.intercom.limited.json', expect: 'ok', setup: (c) => c.seed(),
    args: { action: 'read', ...WS, section: 'intercom', intercomLimit: 2, format: 'json' } },
  // #5342 — bounded read: `truncation` appears when something is left out, only then.
  { name: 'read.intercom.maxChars.json', expect: 'ok', setup: (c) => c.seed(),
    args: { action: 'read', ...WS, section: 'intercom', maxChars: 1, format: 'json' } },
  { name: 'read.intercom.oldestPage.json', expect: 'ok', setup: (c) => c.seed(),
    args: { action: 'read', ...WS, section: 'intercom', messageEnd: 1, format: 'json' } },
  { name: 'read.pinned.json', expect: 'ok',
    setup: async (c) => {
      await c.seed();
      await roosyncDashboard({ action: 'update', ...WS, section: 'pinned', content: BLOCK });
    },
    args: { action: 'read', ...WS, section: 'pinned', format: 'json' } },
  // `read` ne crée jamais, `createIfNotExists` ne le concerne pas : une clé
  // absente est un refus, la consigne de création porte sur write/append.
  { name: 'read.absent', expect: 'refused',
    args: { action: 'read', type: 'machine', machineId: 'absent-machine', format: 'json' } },

  // ─── list · read_overview · read_archive ───
  { name: 'list', expect: 'ok',
    setup: async (c) => { await c.seed(); await c.seedFork(); },
    args: { action: 'list' } },
  { name: 'list.empty', expect: 'ok', args: { action: 'list' } },
  { name: 'read_overview.json', expect: 'ok', setup: (c) => c.seed(),
    args: { action: 'read_overview', format: 'json' } },
  { name: 'read_overview.markdown', expect: 'ok', setup: (c) => c.seed(),
    args: { action: 'read_overview' } },
  { name: 'read_archive.list', expect: 'ok',
    setup: async (c) => { await c.seed(); await c.seedArchive(); },
    args: { action: 'read_archive', ...WS } },
  // #5342 — a cut list: `truncation` precedes the names.
  { name: 'read_archive.list.cut', expect: 'ok',
    setup: async (c) => {
      await c.seed();
      await c.seedArchive();
      await writeFile(path.join(storePath, 'dashboards', 'archive', `${KEY}-2026-11-23T06-05-25.md`), '---\n', 'utf-8');
    },
    args: { action: 'read_archive', ...WS, maxChars: 1 } },
  { name: 'read_archive.file', expect: 'ok',
    setup: async (c) => { await c.seed(); await c.seedArchive(); },
    args: { action: 'read_archive', ...WS, archiveFile: ARCHIVE_FILE } },
  { name: 'read_archive.absent', expect: 'refused', setup: (c) => c.seed(),
    args: { action: 'read_archive', ...WS, archiveFile: `${KEY}-20261114T0000.md` } },

  // ─── census ───
  { name: 'census.served', expect: 'ok',
    setup: () => {
      mockFetchCensus.mockResolvedValue({ messages: CENSUS_ROWS, gap: null });
    },
    args: { action: 'census', tags: ['degraded'] } },
  // #5342 — a cut census: `truncation` takes the place of `leadingTokens`.
  { name: 'census.cut', expect: 'ok',
    setup: () => {
      mockFetchCensus.mockResolvedValue({ messages: CENSUS_ROWS, gap: null });
    },
    args: { action: 'census', tags: ['degraded'], maxChars: 1 } },
  { name: 'census.aggregate', expect: 'ok',
    setup: () => {
      mockFetchCounts.mockResolvedValue({
        counts: {
          total: 2, firstAt: '2026-11-25T08:08:50.465Z', lastAt: '2026-11-25T09:08:50.465Z',
          byTag: { degraded: 1 }, byDay: {}, byDayTag: {}, byAuthor: {},
          byDashboard: { global: 1, 'machine-myia-po-2027:roo-extensions': 1 },
        },
        gap: null,
      });
    },
    args: { action: 'census', tags: ['degraded'], aggregate: true } },
  { name: 'census.unserved', expect: 'refused',
    setup: () => { mockFetchCensus.mockResolvedValue({ messages: null, gap: 'timeout' }); },
    args: { action: 'census', tags: ['degraded'] } },
  // #5960 — la fenêtre perdue dit l'étape et le prédicat ; ils suivent la fenêtre
  { name: 'census.unserved.step', expect: 'refused',
    setup: () => {
      mockFetchCensus.mockResolvedValue({ messages: null, gap: 'timeout', step: 'statement', predicate: 'before' });
    },
    args: { action: 'census', tags: ['degraded'] } },
  { name: 'census.badSince', expect: 'refused', args: { action: 'census', tags: ['degraded'], since: 'hier' } },

  // ─── user_questions ───
  { name: 'user_questions.served', expect: 'ok',
    setup: () => { mockCollectUserQuestions.mockResolvedValue({ kind: 'served', view: QUESTIONS_VIEW }); },
    args: { action: 'user_questions' } },
  // #5342 — bounded read: `truncation` appears when something is left out, only
  // then, and before the view (a cut output keeps its first keys, #5042).
  { name: 'user_questions.cut', expect: 'ok',
    setup: () => { mockCollectUserQuestions.mockResolvedValue({ kind: 'served', view: QUESTIONS_CUT_VIEW }); },
    args: { action: 'user_questions', maxChars: 1, lanesFrom: 'machine-b|workspace' } },
  { name: 'user_questions.degraded', expect: 'refused',
    setup: () => {
      mockCollectUserQuestions.mockResolvedValue({
        kind: 'degraded',
        degraded: {
          cause: 'timeout',
          detail: 'le collecteur a dépassé le délai',
          invocation: {
            python: 'python', pythonSource: 'default', collector: null,
            collectorLookedFor: 'x', collectorSource: 'derived', timeoutMs: 600_000,
          },
          elapsedMs: 3,
        },
      });
    },
    args: { action: 'user_questions' } },

  // ─── refresh ───
  { name: 'refresh.ok', expect: 'ok', args: { action: 'refresh' } },

  // ─── write ───
  { name: 'write.create', expect: 'ok',
    args: { action: 'write', ...WS, content: '# Statut de contrat\n\n- borne : oui', author: AUTHOR } },
  { name: 'write.replace', expect: 'ok', setup: (c) => c.seed(),
    args: { action: 'write', ...WS, section: 'status', content: '# Statut v2', author: AUTHOR } },
  { name: 'write.absent.refused', expect: 'refused',
    args: { action: 'write', ...WS, content: '# Statut', author: AUTHOR, createIfNotExists: false } },

  // ─── append ───
  { name: 'append.plain', expect: 'ok', setup: (c) => c.seed(),
    args: { action: 'append', ...WS, content: '[DONE] message de contrat', author: AUTHOR } },
  { name: 'append.noAuthor', expect: 'ok', setup: (c) => c.seed(),
    args: { action: 'append', ...WS, content: '[DONE] message sans auteur' } },
  { name: 'append.tags', expect: 'ok', setup: (c) => c.seed(),
    args: { action: 'append', ...WS, content: '[DONE] message étiqueté', author: AUTHOR, tags: ['done', 'claude-interactive'] } },
  { name: 'append.crossPost', expect: 'ok', setup: (c) => c.seed(),
    args: { action: 'append', ...WS, content: '[DONE] message recopié', author: AUTHOR, crossPost: [{ type: 'machine' }] } },
  { name: 'append.deduplicated', expect: 'ok',
    setup: async (c) => {
      await c.seed();
      await roosyncDashboard({ action: 'append', ...WS, content: '[DONE] déjà posé', author: AUTHOR, messageId: 'contract-id-1' });
    },
    args: { action: 'append', ...WS, content: '[DONE] déjà posé', author: AUTHOR, messageId: 'contract-id-1' } },

  // ─── update ───
  { name: 'update.status', expect: 'ok', setup: (c) => c.seed(),
    args: { action: 'update', ...WS, section: 'status', content: '# Statut v2', author: AUTHOR } },
  { name: 'update.pinned', expect: 'ok', setup: (c) => c.seed(),
    args: { action: 'update', ...WS, section: 'pinned', content: BLOCK } },
  { name: 'update.pinned.refused', expect: 'refused', setup: (c) => c.seed(),
    args: { action: 'update', ...WS, section: 'pinned', content: `## Trop gros\n\n${'x'.repeat(5000)}` } },

  // ─── scrub · delete ───
  { name: 'scrub', expect: 'ok', setup: (c) => c.seed(),
    args: { action: 'scrub', ...WS } },
  { name: 'delete.existing', expect: 'ok', setup: (c) => c.seed(),
    args: { action: 'delete', type: 'machine' } },
  { name: 'delete.absent', expect: 'refused', setup: (c) => c.seed(),
    args: { action: 'delete', type: 'machine', machineId: 'absent-machine' } },

  // ─── merge ───
  { name: 'merge.ok', expect: 'ok',
    setup: async (c) => { await c.seed(); await c.seedFork(); },
    args: { action: 'merge', ...WS, sourceKey: FORK_KEY } },
  { name: 'merge.keepSource', expect: 'ok',
    setup: async (c) => { await c.seed(); await c.seedFork(); },
    args: { action: 'merge', ...WS, sourceKey: FORK_KEY, deleteSource: false } },
  { name: 'merge.refused.noSourceKey', expect: 'refused', setup: (c) => c.seed(),
    args: { action: 'merge', ...WS } },
  { name: 'merge.refused.sameKey', expect: 'refused', setup: (c) => c.seed(),
    args: { action: 'merge', ...WS, sourceKey: KEY } },

  // ─── exceptions (le registre rend `Error: …` + isError) ───
  { name: 'throws.schema.censusWithoutTags', expect: 'throws', args: { action: 'census' } },
  { name: 'throws.typeRequired', expect: 'throws', args: { action: 'read' } },
  { name: 'throws.update.legacySection', expect: 'throws', setup: (c) => c.seed(),
    args: { action: 'update', ...WS, section: 'decisions', content: 'x' } },
  { name: 'throws.refresh.delegateFailure', expect: 'throws',
    setup: () => { mockRefresh.mockRejectedValue(new Error('PowerShell not found')); },
    args: { action: 'refresh' } },
];

const CENSUS_ROWS = [
  {
    id: 'census-1', timestamp: '2026-11-25T08:08:50.465Z',
    author: { machineId: 'myia-po-2027', workspace: 'roo-extensions' },
    content: '[DEGRADED] mcp muet', tags: ['DEGRADED', 'WARN'],
  },
  {
    id: 'census-2', timestamp: '2026-11-25T09:08:50.465Z',
    author: { machineId: 'myia-po-2027', workspace: 'roo-extensions' },
    content: '[REPAIRED] mcp revenu',
  },
];

const QUESTIONS_VIEW = {
  generated_at: '2026-12-14T00:00:00Z',
  provenance: {
    source: 'store PG', degraded: false, label: null,
    journal: { read: true, served: true, reason: null, count: 1, elapsed_s: 0.1, pages: 1, unserved: [] },
    lane_sources: { live: 1, journal: 0 },
  },
  totals: {
    lanes: 0, questions_listed: 0, open: 0, closed: 0, vivante: 0, caduque: 0,
    indeterminee: 0, off_global: 0, unparsed_lanes: 0, superseded_entries: 0,
  },
  lanes: [], off_global: [], warnings: [], elapsed_ms: 5,
};

/** #5342 — three lanes : la page coupée en sert une du milieu, une avant, une après. */
const QUESTIONS_CUT_VIEW = {
  generated_at: '2026-12-31T12:00:00Z',
  provenance: QUESTIONS_VIEW.provenance,
  totals: { ...QUESTIONS_VIEW.totals, lanes: 3, questions_listed: 3, open: 3, indeterminee: 3 },
  lanes: ['a', 'b', 'c'].map((id) => ({
    lane: `machine-${id}|workspace`,
    entry: { dashboard: 'global', ts: '2026-12-30T10:00:00Z', age_days: 1, source: 'live' },
    locator: `global · machine-${id}|workspace · 2026-12-30T10:00:00Z`,
    status: 'open', open: 1, closed: 0, unparsed_format: false,
    questions: [{
      qid: `Q-${id.toUpperCase()}`, age_days: 1, state: 'open', excerpt: `Question ${id.toUpperCase()}`,
      probe: { verdict: 'INDÉTERMINÉE', cause: 'reader-absent', reason: 'aucun lecteur pour cette sonde' },
    }],
  })),
  off_global: [], warnings: [], elapsed_ms: 5,
};

const ctx: Ctx = {
  async seed() {
    await roosyncDashboard({ action: 'write', ...WS, content: '# Statut de contrat\n\n- borne : oui', author: AUTHOR });
    await roosyncDashboard({ action: 'append', ...WS, content: '[DONE] message un, sans tags', author: AUTHOR });
    await roosyncDashboard({ action: 'append', ...WS, content: '[INFO] message deux, avec tags', author: AUTHOR, tags: ['done', 'claude-interactive'] });
    await roosyncDashboard({ action: 'append', ...WS, content: '[REPLY] message trois', author: AUTHOR, tags: ['REPLY'] });
    await roosyncDashboard({ action: 'write', type: 'global', content: '# Statut global de contrat', author: AUTHOR });
    await roosyncDashboard({ action: 'write', type: 'machine', content: '# Statut machine de contrat', author: AUTHOR });
  },
  async seedFork() {
    const fork = { type: 'workspace', workspace: FORK_WORKSPACE };
    await roosyncDashboard({ action: 'write', ...fork, content: '# Statut du fork', author: AUTHOR });
    await roosyncDashboard({ action: 'append', ...fork, content: '[DONE] message un, sans tags', author: AUTHOR, messageId: 'seed-msg-1' });
    await roosyncDashboard({ action: 'append', ...fork, content: '[WARN] message propre au fork', author: AUTHOR, tags: ['WARN'] });
  },
  async seedArchive() {
    const author = { machineId: 'myia-po-2023', workspace: 'roo-extensions' };
    const body = buildArchiveMessagesMarkdown([
      { id: 'archive-msg-1', timestamp: '2026-11-24T06:00:00.000Z', author, content: '[DONE] archive un', tags: ['DONE'] },
      { id: 'archive-msg-2', timestamp: '2026-11-24T06:01:00.000Z', author, content: '[INFO] archive deux' },
    ]);
    const dir = path.join(storePath, 'dashboards', 'archive');
    await mkdir(dir, { recursive: true });
    await writeFile(
      path.join(dir, ARCHIVE_FILE),
      [
        '---', 'type: archive', `originalKey: ${KEY}`, 'archivedAt: 2026-11-24T06:05:25.000Z',
        'messageCount: 2', 'llmGenerated: false', '---', '', body, '',
      ].join('\n'),
      'utf8'
    );
  },
};

// ─── Suite ────────────────────────────────────────────────────────────────

beforeAll(async () => {
  if (!UPDATE_GOLDEN) golden = JSON.parse(await readFile(GOLDEN_PATH, 'utf8')) as Record<string, Json>;
});

beforeEach(async () => {
  savedEnv = {};
  for (const envKey of WATCHED_ENV) savedEnv[envKey] = process.env[envKey];
  storePath = await mkdtemp(path.join(os.tmpdir(), 'dashboard-json-contract-'));
  process.env.ROOSYNC_SHARED_PATH = storePath;
  process.env.ROOSYNC_MACHINE_ID = MACHINE;
  process.env.ROOSYNC_WORKSPACE_ID = WORKSPACE;
  process.env.CONDENSE_DETACHED = '0';
  // Pas de moitié PG : le contrat périmètre ici est celui du magasin fichier.
  delete process.env.UNIFIED_STORE_PG_URL;
  delete process.env.UNIFIED_STORE_DASHBOARD_READ_PG;
  delete process.env.UNIFIED_STORE_DASHBOARD_PG_PRIMARY;
  delete process.env.UNIFIED_STORE_DUAL_WRITE;

  lanes = new Map();
  mockPinnedCaps.mockReset().mockReturnValue(CAPS);
  mockFetchPinnedView.mockReset().mockImplementation(async (_key: string, caps: typeof CAPS) =>
    toPinnedView(heads(), caps));
  mockWritePinnedBlock.mockReset().mockImplementation(async (a: any) => {
    const lane = `${a.machine}:${a.workspace}`;
    const bytes = Buffer.byteLength(a.content, 'utf8');
    const prev = lanes.get(lane);
    if (prev && prev.content === a.content) {
      return { ok: true, reason: 'unchanged', blockBytes: bytes, dashboardBytes: totalBytes(), heads: heads() };
    }
    if (bytes > a.caps.maxBlockBytes) {
      return {
        ok: false, reason: 'cap-block', detail: `bloc ${bytes} octets > limite ${a.caps.maxBlockBytes}`,
        blockBytes: bytes, dashboardBytes: totalBytes(), heads: heads(),
      };
    }
    lanes.set(lane, { machine: a.machine, workspace: a.workspace, content: a.content, createdAt: new Date().toISOString() });
    return { ok: true, reason: 'written', blockBytes: bytes, dashboardBytes: totalBytes(), heads: heads() };
  });
  mockFetchCensus.mockReset().mockResolvedValue({ messages: [], gap: null });
  mockFetchCounts.mockReset().mockResolvedValue({ counts: null, gap: 'no-url' });
  mockCollectUserQuestions.mockReset().mockResolvedValue({ kind: 'served', view: QUESTIONS_VIEW });
  mockRefresh.mockReset().mockResolvedValue({
    success: true, dashboardPath: '/tmp/contract.md', timestamp: '2026-12-14', baseline: 'myia-ai-01',
    machines: [], metrics: { totalMachines: 0, machinesWithInventory: 0, machinesWithoutInventory: 0 },
  });
});

afterEach(async () => {
  await rm(storePath, { recursive: true, force: true });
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

describe('roosync_dashboard — contrat de sortie JSON (roo-extensions #5342)', { timeout: 60_000 }, () => {
  it.each(CASES)('$name', async (c) => {
    if (c.setup) await c.setup(ctx);

    let shape: Json;
    if (c.expect === 'throws') {
      let rejected = false;
      try {
        await roosyncDashboard(c.args);
      } catch {
        rejected = true;
      }
      expect(rejected, 'le handler doit rejeter (le registre rend `Error: …` + isError)').toBe(true);
      shape = 'throws';
    } else {
      const result = await roosyncDashboard(c.args);
      expect(result.success).toBe(c.expect === 'ok');
      shape = wireShape(result) as Json;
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
});
