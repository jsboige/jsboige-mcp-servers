/**
 * #5148 — pinned dashboard blocks at the STORE layer.
 *
 * The property the issue asks for is "a pinned block survives a condensation
 * byte for byte". At this layer it is a SQL invariant, pinned here:
 *
 *   - a pinned write INSERTs the trace row with `archived_at = NOW()` (born
 *     archived) — the live set (`archived_at IS NULL`) never contains it, so
 *     the condensation stamp (`UPDATE … SET archived_at … WHERE archived_at
 *     IS NULL`) cannot touch it, and the condense snapshot never feeds on it;
 *   - a pinned write NEVER issues the condensation stamp itself;
 *   - a lane's block is its NEWEST row; an empty-content head is a removal
 *     (history retained);
 *   - the archive batch listings exclude PINNED rows (no phantom 1-row batch);
 *   - caps refuse inside the transaction, naming the numbers, writing nothing;
 *   - an unchanged block writes no row (a cycle re-posting its block must not
 *     grow the journal forever).
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

// ─── pg mock ────────────────────────────────────────────────────────

const mockQuery = vi.fn().mockResolvedValue({ rows: [] });
const mockConnect = vi.fn();
const mockPool = { on: vi.fn(), connect: mockConnect, query: mockQuery, end: vi.fn() };

vi.mock('pg', () => ({
  default: {
    Pool: vi.fn(() => mockPool),
  },
}));

vi.mock('@vibesync/core/utils/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

// The facade's writer (writePinnedBlock only): lets a test read what reaches the store.
const mockWritePinned = vi.fn();
vi.mock('../writer-factory.js', () => ({
  getUnifiedStoreWriter: () => ({ writeRooSyncPinnedBlock: mockWritePinned }),
}));

import { PgUnifiedStoreWriter } from '../PgUnifiedStoreWriter.js';
import { PgUnifiedStoreReader } from '../PgUnifiedStoreReader.js';
import {
  buildPinnedIndex,
  countPinnedQuestions,
  fetchPinnedView,
  isCallerBlock,
  pinnedCaps,
  resetPinnedReaderForTests,
  toPinnedView,
  writePinnedBlock,
} from '../roosync-dashboard-pinned.js';
import type { RooSyncPinnedHeadRow } from '../types.js';

const PG_URL = 'postgres://t:t@localhost:5432/x';

interface HeadSeed {
  id: number;
  machine: string;
  workspace: string;
  content: string;
  createdAt?: Date;
}

function headRow(seed: HeadSeed): Record<string, unknown> {
  return {
    id: seed.id,
    message_id: `${seed.machine}:${seed.workspace}:pinned-20261206T000000-aaaa`,
    author_machine: seed.machine,
    author_workspace: seed.workspace,
    content: seed.content,
    tags: ['PINNED'],
    created_at: seed.createdAt ?? new Date('2026-12-01T00:00:00Z'),
  };
}

/**
 * Route the writer's transaction by SQL shape (robust to call order). Two
 * heads reads: the one before the insert sees `headsBefore`, the one after
 * sees `headsAfter` (default: headsBefore plus the written head).
 */
function armWriter(opts: {
  retired?: boolean;
  dashboard?: boolean;
  headsBefore?: HeadSeed[];
  headsAfter?: HeadSeed[];
  /** rowCount the INSERT reports (real pg: 1 written, 0 on ON CONFLICT DO NOTHING). */
  insertRowCount?: number;
}) {
  const calls: Array<{ sql: string; params?: unknown[] }> = [];
  let headsReads = 0;
  mockQuery.mockImplementation(async (sql: string, params?: unknown[]) => {
    calls.push({ sql, params });
    if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rows: [] };
    if (sql.includes('pg_advisory_xact_lock')) return { rows: [] };
    if (sql.includes('roosync_dashboard_retirements')) {
      return { rows: opts.retired ? [{ exists: 1 }] : [] };
    }
    if (sql.includes('FROM roosync_dashboards')) {
      return { rows: opts.dashboard === false ? [] : [{ exists: 1 }] };
    }
    if (sql.includes('DISTINCT ON (author_machine')) {
      headsReads++;
      const seeds = headsReads === 1
        ? opts.headsBefore ?? []
        : opts.headsAfter ?? [];
      return { rows: seeds.map(headRow) };
    }
    if (sql.includes('INSERT INTO roosync_dashboard_messages')) {
      return opts.insertRowCount === undefined ? { rows: [] } : { rows: [], rowCount: opts.insertRowCount };
    }
    return { rows: [] };
  });
  return {
    calls,
    inserts: () => calls.filter(c => c.sql.includes('INSERT INTO roosync_dashboard_messages')),
    stampUpdates: () => calls.filter(c => /UPDATE roosync_dashboard_messages/i.test(c.sql)),
  };
}

function newWriter(): PgUnifiedStoreWriter {
  return new PgUnifiedStoreWriter({ connectionString: PG_URL });
}

function blockInput(overrides: Partial<Parameters<PgUnifiedStoreWriter['writeRooSyncPinnedBlock']>[0]> = {}) {
  return {
    dashboardKey: 'global',
    machine: 'myia-ai-01',
    workspace: 'roo-extensions',
    content: '## Ma lane\n\npoint 1',
    messageId: 'myia-ai-01:roo-extensions:pinned-20261206T000000-zzzz',
    maxBlockBytes: 2048,
    maxDashboardBytes: 12800,
    ...overrides,
  };
}

beforeEach(() => {
  mockQuery.mockReset().mockResolvedValue({ rows: [] });
  mockConnect.mockReset().mockResolvedValue({ query: mockQuery, release: vi.fn() });
});

afterEach(() => {
  resetPinnedReaderForTests();
});

// ─── pure view ──────────────────────────────────────────────────────

describe('#5148 pinned view (pure)', () => {
  const CAPS = { maxBlockBytes: 2048, maxDashboardBytes: 12800, staleDays: 7 };

  function head(over: Partial<RooSyncPinnedHeadRow>): RooSyncPinnedHeadRow {
    return {
      id: 1,
      message_id: 'm',
      author_machine: 'm1',
      author_workspace: 'w1',
      content: 'x',
      tags: ['PINNED'],
      created_at: '2026-12-05T00:00:00.000Z',
      ...over,
    };
  }

  test('une tête vide (retrait) ne produit pas de bloc ; les autres sont triées par lane', () => {
    const view = toPinnedView(
      [
        head({ id: 3, author_machine: 'myia-po-2023', author_workspace: 'ws', content: 'B' }),
        head({ id: 2, author_machine: 'myia-ai-01', author_workspace: 'roo-extensions', content: '' }),
        head({ id: 1, author_machine: 'myia-ai-01', author_workspace: 'CoursIA', content: 'A' }),
      ],
      CAPS,
      new Date('2026-12-06T00:00:00Z').getTime(),
    );
    expect(view.gap).toBeNull();
    expect(view.blocks.map(b => b.lane)).toEqual(['myia-ai-01:CoursIA', 'myia-po-2023:ws']);
    expect(view.dashboardBytes).toBe(2);
    expect(view.blocks[0].ageDays).toBe(1);
    expect(view.blocks[0].stale).toBe(false);
  });

  test('octets comptés en UTF-8 ; périmé au-delà de staleDays', () => {
    const view = toPinnedView(
      [head({ content: 'éé', created_at: '2026-11-01T00:00:00.000Z' })],
      { ...CAPS, staleDays: 7 },
      new Date('2026-12-06T00:00:00Z').getTime(),
    );
    expect(view.blocks[0].bytes).toBe(4);
    expect(view.dashboardBytes).toBe(4);
    expect(view.blocks[0].stale).toBe(true);
    expect(view.blocks[0].ageDays).toBe(35);
  });

  test('caps (#5057) : 4 Ko par bloc et 128 Ko pour la table par défaut, surchargeables', () => {
    delete process.env.ROOSYNC_PINNED_BLOCK_MAX_BYTES;
    delete process.env.ROOSYNC_PINNED_DASHBOARD_PCT;
    delete process.env.ROOSYNC_PINNED_DASHBOARD_MAX_BYTES;
    delete process.env.ROOSYNC_PINNED_STALE_DAYS;
    // 4 KB, not 2: 6 lanes carry 6 to 10 questions, about 360 B each (23/12).
    expect(pinnedCaps(50 * 1024)).toEqual({
      maxBlockBytes: 4096,
      maxDashboardBytes: 131072,
      staleDays: 7,
    });

    process.env.ROOSYNC_PINNED_BLOCK_MAX_BYTES = '8192';
    process.env.ROOSYNC_PINNED_DASHBOARD_PCT = '10';
    process.env.ROOSYNC_PINNED_STALE_DAYS = '2';
    expect(pinnedCaps(50 * 1024)).toEqual({
      maxBlockBytes: 8192,
      maxDashboardBytes: 5120,
      staleDays: 2,
    });

    // Le plafond absolu l'emporte sur le pourcentage quand les deux sont posés.
    process.env.ROOSYNC_PINNED_DASHBOARD_MAX_BYTES = '70000';
    expect(pinnedCaps(50 * 1024).maxDashboardBytes).toBe(70000);

    // Hors bornes : on retombe sur les défauts plutôt que de désarmer la garde.
    process.env.ROOSYNC_PINNED_BLOCK_MAX_BYTES = '0';
    process.env.ROOSYNC_PINNED_DASHBOARD_PCT = '250';
    process.env.ROOSYNC_PINNED_DASHBOARD_MAX_BYTES = '-5';
    expect(pinnedCaps(50 * 1024).maxBlockBytes).toBe(4096);
    expect(pinnedCaps(50 * 1024).maxDashboardBytes).toBe(131072);
    delete process.env.ROOSYNC_PINNED_BLOCK_MAX_BYTES;
    delete process.env.ROOSYNC_PINNED_DASHBOARD_PCT;
    delete process.env.ROOSYNC_PINNED_DASHBOARD_MAX_BYTES;
    delete process.env.ROOSYNC_PINNED_STALE_DAYS;
  });

  test('#5057 — countPinnedQuestions compte les lignes qui ouvrent sur un id Q- en gras', () => {
    const content = [
      '[ASK-USER] ma lane',
      '**Q-alpha** (3 j) — première question',
      '- **Q-2026-12-07-2 — deux** : avec puce',
      '1. **Q-po2026-9 (56 j)** — numérotée',
      '## Q-heading sans gras — ne compte pas',
      'texte qui cite **Q-citee** au milieu — ne compte pas',
      '**pas une question** — ne compte pas',
    ].join('\n');
    expect(countPinnedQuestions(content)).toBe(3);
    expect(countPinnedQuestions('aucune question')).toBe(0);
  });

  test('#5057 — buildPinnedIndex expose lane, questions, âge, taille, jamais le contenu', () => {
    const view = toPinnedView(
      [
        { id: 1, message_id: 'a', author_machine: 'm2', author_workspace: 'w', content: '**Q-x** question', tags: ['PINNED'], created_at: '2026-12-20T00:00:00Z' },
        { id: 2, message_id: 'b', author_machine: 'm1', author_workspace: 'w', content: 'sans question', tags: ['PINNED'], created_at: '2026-12-20T00:00:00Z' },
      ],
      { maxBlockBytes: 4096, maxDashboardBytes: 65536, staleDays: 7 },
      new Date('2026-12-23T00:00:00Z').getTime(),
    );
    const index = buildPinnedIndex(view.blocks);
    expect(index.map(e => e.lane)).toEqual(['m1:w', 'm2:w']);
    expect(index[0]).toMatchObject({ questions: 0, ageDays: 3, stale: false, bytes: Buffer.byteLength('sans question', 'utf8') });
    expect(index[1]).toMatchObject({ questions: 1, ageDays: 3 });
    expect(JSON.stringify(index)).not.toContain('**Q-x**');
    expect(JSON.stringify(index)).not.toContain('sans question');
    expect(isCallerBlock(view.blocks[0], 'M1', 'w')).toBe(true);
    expect(isCallerBlock(view.blocks[0], 'm2', 'w')).toBe(false);
  });
});

// ─── facade read ────────────────────────────────────────────────────

describe('#5148 fetchPinnedView (facade)', () => {
  const CAPS = { maxBlockBytes: 2048, maxDashboardBytes: 12800, staleDays: 7 };

  test('sans PG_URL → gap no-url, reader jamais consulté', async () => {
    delete process.env.UNIFIED_STORE_PG_URL;
    resetPinnedReaderForTests();
    const view = await fetchPinnedView('global', CAPS);
    expect(view.gap).toBe('no-url');
    expect(view.blocks).toEqual([]);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  test('PG en erreur → gap error, aucune liste (jamais partiel)', async () => {
    process.env.UNIFIED_STORE_PG_URL = PG_URL;
    resetPinnedReaderForTests();
    mockQuery.mockRejectedValue(new Error('boom'));
    try {
      const view = await fetchPinnedView('global', CAPS);
      expect(view.gap).toBe('error');
      expect(view.blocks).toEqual([]);
    } finally {
      delete process.env.UNIFIED_STORE_PG_URL;
    }
  });

  test('PG répond → têtes mappées, gap null', async () => {
    process.env.UNIFIED_STORE_PG_URL = PG_URL;
    resetPinnedReaderForTests();
    const reader = new PgUnifiedStoreReader({ connectionString: PG_URL });
    mockQuery
      .mockResolvedValueOnce({ rows: [{ '1': 1 }] }) // SELECT 1 at init
      .mockResolvedValueOnce({ rows: [{ indexed: true }] }) // #5969 tags GIN probe
      .mockResolvedValueOnce({
        rows: [headRow({ id: 9, machine: 'myia-ai-01', workspace: 'roo-extensions', content: 'bloc' })],
      });
    // Prime the module's dedicated reader by going through the real class the
    // facade would have built: assert the reader method directly, then the
    // facade over the same mocked pool.
    const heads = await reader.getRooSyncPinnedHeads('global');
    expect(heads[0]).toMatchObject({
      id: 9,
      author_machine: 'myia-ai-01',
      author_workspace: 'roo-extensions',
      content: 'bloc',
      tags: ['PINNED'],
      created_at: '2026-12-01T00:00:00.000Z',
    });

    mockQuery
      .mockResolvedValueOnce({ rows: [{ '1': 1 }] })
      .mockResolvedValueOnce({ rows: [{ indexed: true }] })
      .mockResolvedValueOnce({
        rows: [headRow({ id: 9, machine: 'myia-ai-01', workspace: 'roo-extensions', content: 'bloc' })],
      });
    const view = await fetchPinnedView('global', CAPS);
    delete process.env.UNIFIED_STORE_PG_URL;
    expect(view.gap).toBeNull();
    expect(view.blocks).toHaveLength(1);
    expect(view.blocks[0].content).toBe('bloc');
  });

  test('le SELECT des têtes ne lit QUE les lignes archivées portant PINNED', async () => {
    process.env.UNIFIED_STORE_PG_URL = PG_URL;
    resetPinnedReaderForTests();
    mockQuery
      .mockResolvedValueOnce({ rows: [{ '1': 1 }] })
      .mockResolvedValueOnce({ rows: [{ indexed: true }] }) // #5969 tags GIN probe
      .mockResolvedValueOnce({ rows: [] });
    const reader = new PgUnifiedStoreReader({ connectionString: PG_URL });
    await reader.getRooSyncPinnedHeads('global');
    delete process.env.UNIFIED_STORE_PG_URL;
    const sql = String(mockQuery.mock.calls.at(-1)![0]).replace(/\s+/g, ' ');
    expect(sql).toContain("archived_at IS NOT NULL");
    expect(sql).toContain(`roosync_dashboard_tags_lower(tags) @> '{pinned}'::text[]`);
    expect(sql).toContain('DISTINCT ON (author_machine, author_workspace)');
    expect(sql).toContain('id DESC');
  });
});

// ─── writer ─────────────────────────────────────────────────────────

describe('#5148 writeRooSyncPinnedBlock (transaction)', () => {
  test('écrit une ligne NÉE ARCHIVÉE et n’émet jamais le tampon de condensation', async () => {
    const { calls, inserts, stampUpdates } = armWriter({
      headsBefore: [],
      headsAfter: [{ id: 42, machine: 'myia-ai-01', workspace: 'roo-extensions', content: '## Ma lane\n\npoint 1' }],
    });
    const outcome = await newWriter().writeRooSyncPinnedBlock(blockInput());

    expect(outcome.ok).toBe(true);
    expect(outcome.reason).toBe('written');
    expect(outcome.blockBytes).toBe(Buffer.byteLength('## Ma lane\n\npoint 1', 'utf8'));
    expect(outcome.heads).toHaveLength(1);

    expect(inserts()).toHaveLength(1);
    const insert = inserts()[0];
    expect(insert.sql).toContain('archived_at');
    expect(insert.sql).toMatch(/NOW\(\), NOW\(\)/); // created_at, archived_at
    expect(insert.params?.[5]).toBe(JSON.stringify(['PINNED']));

    // The pinned path NEVER stamps (that is the condensation's exclusive right).
    expect(stampUpdates()).toHaveLength(0);
    // And it serializes on its own per-key advisory lock.
    expect(calls.some(c => c.sql.includes('pg_advisory_xact_lock'))).toBe(true);
    expect(calls.at(-1)!.sql).toBe('COMMIT');
  });

  test('tag acteur quand un siège agit pour une autre lane', async () => {
    const { inserts } = armWriter({ headsBefore: [], headsAfter: [] });
    await newWriter().writeRooSyncPinnedBlock(
      blockInput({ actorTag: 'actor:myia-po-2023:roo-extensions' }),
    );
    expect(inserts()[0].params?.[5]).toBe(JSON.stringify(['PINNED', 'actor:myia-po-2023:roo-extensions']));
  });

  test('même contenu → `unchanged`, AUCUNE ligne (re-poster ne gonfle pas le journal)', async () => {
    const { inserts } = armWriter({
      headsBefore: [{ id: 7, machine: 'myia-ai-01', workspace: 'roo-extensions', content: '## Ma lane\n\npoint 1' }],
    });
    const outcome = await newWriter().writeRooSyncPinnedBlock(blockInput());
    expect(outcome).toMatchObject({ ok: true, reason: 'unchanged' });
    expect(inserts()).toHaveLength(0);
  });

  test('content vide = retrait : nouvelle tête vide, historique conservé', async () => {
    const { inserts } = armWriter({
      headsBefore: [{ id: 7, machine: 'myia-ai-01', workspace: 'roo-extensions', content: 'ancien' }],
      headsAfter: [{ id: 8, machine: 'myia-ai-01', workspace: 'roo-extensions', content: '' }],
    });
    const outcome = await newWriter().writeRooSyncPinnedBlock(blockInput({ content: '' }));
    expect(outcome).toMatchObject({ ok: true, reason: 'written', blockBytes: 0 });
    expect(inserts()).toHaveLength(1);
    expect(inserts()[0].params?.[4]).toBe('');
  });

  test('content vide sans bloc existant → `unchanged`, AUCUNE ligne (pas de trace inutile)', async () => {
    const { inserts } = armWriter({ headsBefore: [] });
    const outcome = await newWriter().writeRooSyncPinnedBlock(blockInput({ content: '' }));
    expect(outcome).toMatchObject({ ok: true, reason: 'unchanged', blockBytes: 0 });
    expect(inserts()).toHaveLength(0);
  });

  test('cap par bloc : refus nommé, rien n’est écrit', async () => {
    const { inserts } = armWriter({ headsBefore: [] });
    const outcome = await newWriter().writeRooSyncPinnedBlock(
      blockInput({ maxBlockBytes: 10, content: 'x'.repeat(11) }),
    );
    expect(outcome.ok).toBe(false);
    expect(outcome.reason).toBe('cap-block');
    expect(outcome.detail).toContain('11 octets > limite 10');
    expect(inserts()).toHaveLength(0);
  });

  test('#5057 — une lane déjà au-dessus du plafond réécrit jusqu’à sa taille actuelle (pas forcée de rétrécir)', async () => {
    const { inserts } = armWriter({
      headsBefore: [{ id: 1, machine: 'myia-ai-01', workspace: 'roo-extensions', content: 'x'.repeat(30) }],
    });
    const same = await newWriter().writeRooSyncPinnedBlock(
      blockInput({ maxBlockBytes: 10, content: 'y'.repeat(30) }),
    );
    expect(same.ok).toBe(true);
    expect(same.reason).toBe('written');
    expect(inserts()).toHaveLength(1);
  });

  test('#5057 — la clause du bloc existant ne laisse pas la lane grossir', async () => {
    const { inserts } = armWriter({
      headsBefore: [{ id: 1, machine: 'myia-ai-01', workspace: 'roo-extensions', content: 'x'.repeat(30) }],
    });
    const grown = await newWriter().writeRooSyncPinnedBlock(
      blockInput({ maxBlockBytes: 10, content: 'y'.repeat(31) }),
    );
    expect(grown.ok).toBe(false);
    expect(grown.reason).toBe('cap-block');
    expect(grown.detail).toContain('31 octets > limite 30');
    expect(inserts()).toHaveLength(0);
  });

  test('#5057 — un nouveau bloc reste plafonné à la limite, même quand une autre lane dépasse', async () => {
    const { inserts } = armWriter({
      headsBefore: [{ id: 1, machine: 'other', workspace: 'w', content: 'x'.repeat(30) }],
    });
    const outcome = await newWriter().writeRooSyncPinnedBlock(
      blockInput({ maxBlockBytes: 10, content: 'y'.repeat(11) }),
    );
    expect(outcome.ok).toBe(false);
    expect(outcome.reason).toBe('cap-block');
    expect(outcome.detail).toContain('11 octets > limite 10');
    expect(inserts()).toHaveLength(0);
  });

  test('cap par dashboard : le total APRÈS écriture dépasse la limite → refus', async () => {
    const { inserts } = armWriter({
      headsBefore: [
        { id: 1, machine: 'a', workspace: 'w', content: 'x'.repeat(100) },
        { id: 2, machine: 'b', workspace: 'w', content: 'y'.repeat(100) },
      ],
    });
    const outcome = await newWriter().writeRooSyncPinnedBlock(
      blockInput({ maxDashboardBytes: 250, content: 'z'.repeat(100) }),
    );
    expect(outcome).toMatchObject({ ok: false, reason: 'cap-dashboard' });
    expect(outcome.detail).toContain('300 octets > limite 250');
    expect(inserts()).toHaveLength(0);
  });

  test('le remplacement de SON PROPRE bloc ne compte pas double dans le total', async () => {
    const { inserts } = armWriter({
      headsBefore: [{ id: 1, machine: 'myia-ai-01', workspace: 'roo-extensions', content: 'x'.repeat(90) }],
    });
    const outcome = await newWriter().writeRooSyncPinnedBlock(
      blockInput({ maxDashboardBytes: 100, content: 'x'.repeat(100) }),
    );
    expect(outcome.ok).toBe(true);
    expect(outcome.dashboardBytes).toBe(100);
    expect(inserts()).toHaveLength(1);
  });

  test('dashboard inconnu en PG → `dashboard-absent` (le handler peut le créer puis réessayer)', async () => {
    const { inserts } = armWriter({ dashboard: false });
    const outcome = await newWriter().writeRooSyncPinnedBlock(blockInput());
    expect(outcome).toMatchObject({ ok: false, reason: 'dashboard-absent' });
    expect(inserts()).toHaveLength(0);
  });

  test('clé retirée (#3782) → `retired-skip`, rien n’est écrit', async () => {
    const { inserts } = armWriter({ retired: true });
    const outcome = await newWriter().writeRooSyncPinnedBlock(blockInput());
    expect(outcome).toMatchObject({ ok: false, reason: 'retired-skip' });
    expect(inserts()).toHaveLength(0);
  });

  test('les listings d’archives excluent les lignes de trace épinglées — tag ET id `:pinned-` (pas de lot fantôme, pas de message historique masqué)', async () => {
    const reader = new PgUnifiedStoreReader({ connectionString: PG_URL });
    mockQuery
      .mockResolvedValueOnce({ rows: [{ '1': 1 }] })
      .mockResolvedValueOnce({ rows: [{ indexed: true }] }) // #5969 tags GIN probe
      .mockResolvedValueOnce({ rows: [] });
    await reader.getArchivedRooSyncDashboardBatches('global');
    const firstSql = String(mockQuery.mock.calls.at(-1)![0]).replace(/\s+/g, ' ');
    const antiList = `AND id NOT IN ( SELECT id FROM roosync_dashboard_messages WHERE dashboard_key = $1 AND archived_at IS NOT NULL AND roosync_dashboard_tags_lower(tags) @> '{pinned}'::text[] AND COALESCE(message_id, '') LIKE '%:pinned-%')`;
    expect(firstSql).toContain(antiList);

    mockQuery.mockResolvedValueOnce({ rows: [] });
    await reader.getArchivedRooSyncDashboardBatch('global', '2026-12-01T00:00:00.000Z');
    const secondSql = String(mockQuery.mock.calls.at(-1)![0]).replace(/\s+/g, ' ');
    expect(secondSql).toContain(antiList);
  });

  // ─── ms#2097 review points ──────────────────────────────────────

  test('(A) re-post identique sur une tête PÉRIMÉE → tête neuve écrite (confirmer lève le drapeau)', async () => {
    const { inserts } = armWriter({
      headsBefore: [{
        id: 7, machine: 'myia-ai-01', workspace: 'roo-extensions', content: '## Ma lane\n\npoint 1',
        createdAt: new Date(Date.now() - 8 * 86_400_000),
      }],
    });
    const outcome = await newWriter().writeRooSyncPinnedBlock(blockInput({ staleDays: 7 }));
    expect(outcome).toMatchObject({ ok: true, reason: 'written' });
    expect(inserts()).toHaveLength(1);
  });

  test('(A) re-post identique sur une tête FRAÎCHE → toujours `unchanged`, aucune ligne', async () => {
    const { inserts } = armWriter({
      headsBefore: [{
        id: 7, machine: 'myia-ai-01', workspace: 'roo-extensions', content: '## Ma lane\n\npoint 1',
        createdAt: new Date(Date.now() - 6 * 86_400_000),
      }],
    });
    const outcome = await newWriter().writeRooSyncPinnedBlock(blockInput({ staleDays: 7 }));
    expect(outcome).toMatchObject({ ok: true, reason: 'unchanged' });
    expect(inserts()).toHaveLength(0);
  });

  test('(N1) un retrait passe même quand les autres lanes dépassent déjà le plafond', async () => {
    const { inserts } = armWriter({
      headsBefore: [
        { id: 1, machine: 'a', workspace: 'w', content: 'x'.repeat(300) },
        { id: 2, machine: 'myia-ai-01', workspace: 'roo-extensions', content: 'mon bloc' },
      ],
    });
    const outcome = await newWriter().writeRooSyncPinnedBlock(
      blockInput({ maxDashboardBytes: 250, content: '' }),
    );
    expect(outcome).toMatchObject({ ok: true, reason: 'written', blockBytes: 0 });
    expect(inserts()).toHaveLength(1);
  });

  test('(N2) collision d’identifiant (INSERT 0 ligne) → jamais annoncée `written`', async () => {
    const { calls } = armWriter({ headsBefore: [], insertRowCount: 0 });
    const outcome = await newWriter().writeRooSyncPinnedBlock(blockInput());
    expect(outcome.ok).toBe(false);
    expect(outcome.reason).toBe('error');
    expect(outcome.detail).toContain('identifiant de trace déjà pris');
    expect(calls.at(-1)!.sql).toBe('COMMIT');
  });

  test('(N4) les deux lectures de têtes ne retiennent que la forme `:pinned-` de message_id', async () => {
    const { calls } = armWriter({ headsBefore: [] });
    await newWriter().writeRooSyncPinnedBlock(blockInput());
    const writerHeads = calls.find(c => c.sql.includes('DISTINCT ON (author_machine'))!.sql;
    expect(writerHeads).toContain(`message_id LIKE '%:pinned-%'`);

    const reader = new PgUnifiedStoreReader({ connectionString: PG_URL });
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await reader.getRooSyncPinnedHeads('global');
    expect(String(mockQuery.mock.calls.at(-1)![0])).toContain(`message_id LIKE '%:pinned-%'`);
  });
});

describe('ms#2097 review N3 — writePinnedBlock (facade)', () => {
  test('la machine est normalisée en minuscules : `Test-Machine` n’ouvre pas une seconde lane', async () => {
    mockWritePinned.mockReset().mockResolvedValue({ ok: true, reason: 'written', heads: [] });
    await writePinnedBlock({
      dashboardKey: 'global',
      machine: 'Test-Machine',
      workspace: 'test-workspace',
      content: 'bloc',
      caps: { maxBlockBytes: 4096, maxDashboardBytes: 12800, staleDays: 7 },
    });
    const input = mockWritePinned.mock.calls[0][0];
    expect(input.machine).toBe('test-machine');
    expect(input.messageId.startsWith('test-machine:test-workspace:pinned-')).toBe(true);
    expect(input.staleDays).toBe(7);
  });
});

// ─── #5969 — the pinned tag on the indexed expression ────────────────

describe('#5969 pinned tag on the indexed expression (migration 014)', () => {
  const PG_INDEX_PROBE = 'pg_index';

  test('index VALID → une seule sonde pour les trois lectures, chacune sur l’expression indexée', async () => {
    const reader = new PgUnifiedStoreReader({ connectionString: PG_URL });
    mockQuery
      .mockResolvedValueOnce({ rows: [{ '1': 1 }] })
      .mockResolvedValueOnce({ rows: [{ indexed: true }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] });
    await reader.getRooSyncPinnedHeads('global');
    await reader.getArchivedRooSyncDashboardBatches('global');
    await reader.getArchivedRooSyncDashboardBatch('global', '2026-12-01T00:00:00.000Z');

    const probes = mockQuery.mock.calls.filter(c => String(c[0]).includes(PG_INDEX_PROBE));
    expect(probes).toHaveLength(1);
    const probeSql = String(probes[0]![0]);
    expect(probeSql).toContain("to_regclass('idx_roosync_dash_msgs_tags_lower')");
    expect(probeSql).not.toContain('leading_token');
    expect(probeSql).toContain('indisvalid');
    expect(probeSql).toContain('count(*) = 1');

    const reads = mockQuery.mock.calls.filter(c => !String(c[0]).includes(PG_INDEX_PROBE) && !String(c[0]).includes('SELECT 1'));
    expect(reads).toHaveLength(3);
    for (const call of reads) {
      expect(String(call[0])).toContain(`roosync_dashboard_tags_lower(tags) @> '{pinned}'::text[]`);
    }
    // les têtes lisent l'expression directement ; les listings d'archives en
    // font une anti-liste (un NOT(...) négatif ne peut pas prendre le GIN)
    expect(String(reads[0]![0])).toContain(`AND roosync_dashboard_tags_lower(tags) @> '{pinned}'::text[]`);
    expect(String(reads[1]![0])).toContain('AND id NOT IN (');
    expect(String(reads[2]![0])).toContain('AND id NOT IN (');
  });

  test.each([
    ['répond non', { rows: [{ indexed: false }] }],
    ['ne rend aucun rang', { rows: [] }],
    ['sonde en échec', new Error('catalogue illisible')],
  ] as Array<[string, { rows: unknown[] } | Error]>)('%s → prédicat d’avant, mot pour mot, sans l’expression', async (_name, answer) => {
    const reader = new PgUnifiedStoreReader({ connectionString: PG_URL });
    mockQuery.mockResolvedValueOnce({ rows: [{ '1': 1 }] });
    if (answer instanceof Error) mockQuery.mockRejectedValueOnce(answer);
    else mockQuery.mockResolvedValueOnce(answer);
    mockQuery.mockResolvedValueOnce({ rows: [] });

    await reader.getRooSyncPinnedHeads('global');
    const headsSql = String(mockQuery.mock.calls.at(-1)![0]).replace(/\s+/g, ' ');
    expect(headsSql).toContain(`AND tags @> '["PINNED"]'::jsonb`);
    expect(headsSql).not.toContain('roosync_dashboard_tags_lower');

    mockQuery.mockResolvedValueOnce({ rows: [] });
    await reader.getArchivedRooSyncDashboardBatches('global');
    const batchSql = String(mockQuery.mock.calls.at(-1)![0]).replace(/\s+/g, ' ');
    expect(batchSql).toContain(`NOT (COALESCE(tags @> '["PINNED"]'::jsonb, false) AND COALESCE(message_id, '') LIKE '%:pinned-%')`);
    expect(batchSql).not.toContain('roosync_dashboard_tags_lower');

    mockQuery.mockResolvedValueOnce({ rows: [] });
    await reader.getArchivedRooSyncDashboardBatch('global', '2026-12-01T00:00:00.000Z');
    const rowsSql = String(mockQuery.mock.calls.at(-1)![0]).replace(/\s+/g, ' ');
    expect(rowsSql).toContain(`NOT (COALESCE(tags @> '["PINNED"]'::jsonb, false) AND COALESCE(message_id, '') LIKE '%:pinned-%')`);
    expect(rowsSql).not.toContain('roosync_dashboard_tags_lower');
  });

  test('une réponse négative est redemandée après le délai de sonde ; une positive vaut pour la vie du lecteur', async () => {
    const t0 = Date.UTC(2026, 11, 29, 12, 0, 0);
    const now = vi.spyOn(Date, 'now').mockReturnValue(t0);
    try {
      const reader = new PgUnifiedStoreReader({ connectionString: PG_URL });
      mockQuery
        .mockResolvedValueOnce({ rows: [{ '1': 1 }] })
        .mockResolvedValueOnce({ rows: [{ indexed: false }] })
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [] });
      await reader.getRooSyncPinnedHeads('global');
      await reader.getArchivedRooSyncDashboardBatches('global');
      expect(mockQuery.mock.calls.filter(c => String(c[0]).includes(PG_INDEX_PROBE))).toHaveLength(1);

      now.mockReturnValue(t0 + 10 * 60 * 1000 + 1);
      mockQuery
        .mockResolvedValueOnce({ rows: [{ indexed: true }] })
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [] });
      await reader.getRooSyncPinnedHeads('global');
      await reader.getArchivedRooSyncDashboardBatches('global');
      expect(mockQuery.mock.calls.filter(c => String(c[0]).includes(PG_INDEX_PROBE))).toHaveLength(2);
      for (const call of mockQuery.mock.calls.slice(-2)) {
        expect(String(call[0])).toContain('roosync_dashboard_tags_lower(tags)');
      }
    } finally {
      now.mockRestore();
    }
  });

  // ─── #5960 — a failed probe is not a negative answer ───────────────

  test('une sonde en échec est redemandée après le délai court, pas dix minutes plus tard', async () => {
    const t0 = Date.UTC(2026, 11, 31, 3, 0, 0);
    const now = vi.spyOn(Date, 'now').mockReturnValue(t0);
    try {
      const reader = new PgUnifiedStoreReader({ connectionString: PG_URL });
      const probes = () => mockQuery.mock.calls.filter(c => String(c[0]).includes(PG_INDEX_PROBE));
      const headsSql = () => String(mockQuery.mock.calls.at(-1)![0]).replace(/\s+/g, ' ');
      mockQuery
        .mockResolvedValueOnce({ rows: [{ '1': 1 }] })
        .mockRejectedValueOnce(new Error('Connection terminated unexpectedly'))
        .mockResolvedValueOnce({ rows: [] });
      await reader.getRooSyncPinnedHeads('global');
      expect(probes()).toHaveLength(1);
      expect(headsSql()).toContain(`AND tags @> '["PINNED"]'::jsonb`);

      // avant le délai court : le prédicat d’avant, aucune nouvelle question
      now.mockReturnValue(t0 + 29_999);
      mockQuery.mockResolvedValueOnce({ rows: [] });
      await reader.getRooSyncPinnedHeads('global');
      expect(probes()).toHaveLength(1);
      expect(headsSql()).toContain(`AND tags @> '["PINNED"]'::jsonb`);

      // au délai court : la question revient, et l’index répond
      now.mockReturnValue(t0 + 30_000);
      mockQuery
        .mockResolvedValueOnce({ rows: [{ indexed: true }] })
        .mockResolvedValueOnce({ rows: [] });
      await reader.getRooSyncPinnedHeads('global');
      expect(probes()).toHaveLength(2);
      expect(headsSql()).toContain(`roosync_dashboard_tags_lower(tags) @> '{pinned}'::text[]`);
    } finally {
      now.mockRestore();
    }
  });

  // ─── row set: same for the tag as written by the server today ─────

  // The two predicate spellings, evaluated the way PostgreSQL evaluates
  // them: `tags @> '["PINNED"]'::jsonb` is exact-case JSONB containment,
  // `roosync_dashboard_tags_lower(tags) @> '{pinned}'::text[]` lowercases
  // every tag first (the SQL function of migration 014).
  const beforePredicate = (tags: unknown): boolean =>
    Array.isArray(tags) && tags.includes('PINNED');
  const indexedPredicate = (tags: unknown): boolean =>
    Array.isArray(tags) && tags.some(t => String(t).toLowerCase() === 'pinned');

  const corpus: Array<{ name: string; tags: unknown; caseVariant: boolean }> = [
    { name: 'la forme du writer (#5148)', tags: ['PINNED'], caseVariant: false },
    { name: 'tag acteur (#5148)', tags: ['PINNED', 'actor:myia-po-2023:roo-extensions'], caseVariant: false },
    { name: 'autre tag', tags: ['DONE', 'INFO'], caseVariant: false },
    { name: 'tableau vide', tags: [], caseVariant: false },
    { name: 'voisin qui contient PINNED', tags: ['PINNED-NOT', 'xPINNEDx'], caseVariant: false },
    { name: 'graphie minuscule', tags: ['pinned'], caseVariant: true },
    { name: 'graphie mixte', tags: ['Pinned'], caseVariant: true },
    { name: 'graphie mêlée à un autre tag', tags: ['DONE', 'pInNeD'], caseVariant: true },
  ];

  test('même jeu de lignes pour le tag tel que le serveur l’écrit aujourd’hui', () => {
    for (const row of corpus.filter(r => !r.caseVariant)) {
      expect(indexedPredicate(row.tags), row.name).toBe(beforePredicate(row.tags));
    }
    expect(indexedPredicate(['PINNED'])).toBe(true);
    expect(indexedPredicate(['PINNED', 'actor:myia-po-2023:roo-extensions'])).toBe(true);
  });

  test('le delta est exactement la casse : une ligne `pinned` dans une autre graphie est désormais servie', () => {
    for (const row of corpus.filter(r => r.caseVariant)) {
      expect(beforePredicate(row.tags), row.name).toBe(false);
      expect(indexedPredicate(row.tags), row.name).toBe(true);
    }
  });
});
