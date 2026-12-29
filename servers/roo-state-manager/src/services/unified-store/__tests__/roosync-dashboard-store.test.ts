/**
 * Tests for the RooSync dashboard PG store (#3151 Phase C).
 *
 * Covers the Phase C acceptance points:
 *   - Dashboard ↔ rows mapping is full-fidelity (round-trip parity with the
 *     GDrive markdown semantics: frontmatter → status_json, intercom section
 *     → journal rows)
 *   - readDashboardFromPg: gate off → null; PG failure → null (caller falls
 *     back to the GDrive file — dégradation gracieuse); key miss → null
 *     (under-show protection, same contract as the Phase B message channel)
 *   - dualWriteDashboardSync / dualWriteDashboardDelete / backfill: never
 *     throw, correct writer calls, backfill mode flag, condensed mode flag
 *     (archived_at stamps ONLY on condensation — CRITICAL 1) and failure
 *     warns (divergence observable — CRITICAL 2)
 *   - SQL shape of the concrete PgUnifiedStoreWriter.syncRooSyncDashboard
 *     (sync vs backfill modes) and PgUnifiedStoreReader.getRooSyncDashboard
 *     (active-set filter, ordering) — asserted against captured query text
 *
 * Reader/writer factories are mocked so no Postgres is needed.
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Dashboard } from '../../../tools/roosync/dashboard-schemas.js';
import type {
  RooSyncDashboardRow,
  RooSyncDashboardMessageRow,
} from '../types.js';

// ─── Reader factory mock (controllable double) ──────────────────────

const mockGetRooSyncDashboard = vi.fn().mockResolvedValue(null);
const mockGetArchivedIds = vi.fn().mockResolvedValue(null);
// #4131 residual — archive surface reads (read_archive PG fallback).
const mockGetArchivedBatches = vi.fn().mockResolvedValue(null);
const mockGetArchivedBatch = vi.fn().mockResolvedValue(null);
// Review #1244 : isNull pilotable — la vraie factory rend un Null reader sans
// UNIFIED_STORE_DUAL_WRITE=1 ; le test du reader dédié exige ce comportement.
// Invariant (#1369, arbitrage NanoClaw 05/10) : value=false ⇔ factory réelle
// non-Null (UNIFIED_STORE_DUAL_WRITE=1) ; value=true ⇔ Null reader (gate off).
// Synchroniser avec le gate dans chaque test — un test écrit gate off mais
// value=false oublié divergerait silencieusement de la factory réelle.
const mockFactoryIsNull = { value: false };

vi.mock('../reader-factory.js', () => ({
  getUnifiedStoreReader: () => ({
    isNull: () => mockFactoryIsNull.value,
    getRooSyncDashboard: mockGetRooSyncDashboard,
    // #3782 tombstones : décision merge — ids archivés sur la clé.
    getArchivedRooSyncDashboardMessageIds: mockGetArchivedIds,
    getArchivedRooSyncDashboardBatches: mockGetArchivedBatches,
    getArchivedRooSyncDashboardBatch: mockGetArchivedBatch,
  }),
  resetReaderInstance: vi.fn(),
}));

// ─── Writer factory mock (dual-write assertions) ────────────────────
// Module scope: vi.mock factories are hoisted, so referenced consts must
// live here (same pattern as roosync-channel-dual-write.test.ts).

const mockSyncRooSyncDashboard = vi.fn().mockResolvedValue(undefined);
const mockDeleteRooSyncDashboard = vi.fn().mockResolvedValue(undefined);

vi.mock('../writer-factory.js', () => ({
  getUnifiedStoreWriter: () => ({
    syncRooSyncDashboard: mockSyncRooSyncDashboard,
    deleteRooSyncDashboard: mockDeleteRooSyncDashboard,
  }),
  resetWriterInstance: vi.fn(),
}));

// ─── pg mock (SQL shape assertions on the concrete classes) ─────────

const mockQuery = vi.fn().mockResolvedValue({ rows: [] });
const mockConnect = vi.fn().mockResolvedValue({ query: mockQuery, release: vi.fn() });
const mockPool = { on: vi.fn(), connect: mockConnect, query: mockQuery, end: vi.fn() };
// Options reçues par CHAQUE `new Pool(...)` d'un lecteur réel (déréférencé
// seulement à l'appel, comme mockPool — même raison de survie au hoisting).
const mockPoolConfigs: Array<Record<string, unknown>> = [];

vi.mock('pg', () => ({
  default: {
    Pool: vi.fn((config: Record<string, unknown>) => {
      mockPoolConfigs.push(config);
      return mockPool;
    }),
  },
}));

// ─── Logger mock (dual-write failure warns must be observable) ──────
// vi.hoisted: the store calls createLogger at module scope, so the factory
// runs at import time — before const declarations. Same lazy-call reason
// the reader/writer factories below survive hoisting without it.

const { mockLoggerWarn, mockLoggerInfo } = vi.hoisted(() => ({
  mockLoggerWarn: vi.fn(),
  mockLoggerInfo: vi.fn(),
}));

vi.mock('@vibesync/core/utils/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: mockLoggerInfo, warn: mockLoggerWarn, error: vi.fn() }),
}));

// Import AFTER the factory mocks are registered.
import {
  getDashboardPgReader,
  mapDashboardToRows,
  mapRowsToDashboard,
  readDashboardFromPg,
  dualWriteDashboardSync,
  dualWriteDashboardDelete,
  backfillDashboardToStore,
  fetchArchivedDashboardMessageIds,
  fetchArchivedDashboardBatches,
  fetchArchivedDashboardBatch,
  mapRowToIntercomMessage,
  resetArchivedIdsReaderForTests,
  resetArchiveReaderForTests,
} from '../roosync-dashboard-store.js';
import { PgUnifiedStoreWriter } from '../PgUnifiedStoreWriter.js';
import { PgUnifiedStoreReader } from '../PgUnifiedStoreReader.js';

// ─── Helpers ─────────────────────────────────────────────────────────

function sampleDashboard(overrides?: Partial<Dashboard>): Dashboard {
  return {
    type: 'workspace',
    key: 'workspace-roo-extensions',
    lastModified: '2026-08-21T10:00:00.000Z',
    lastModifiedBy: { machineId: 'myia-po-2025', workspace: 'roo-extensions' },
    status: { markdown: '# Status\n\nEverything nominal.', lastDiffCommit: 'abc123' },
    intercom: {
      messages: [
        {
          id: 'myia-po-2025:roo-extensions:ic-20260821T0900-a1b2',
          timestamp: '2026-08-21T09:00:00.000Z',
          author: { machineId: 'myia-po-2025', workspace: 'roo-extensions' },
          content: '[CLAIMED] starting work',
          teamStage: 'team-exec',
          reply_to: 'myia-ai-01:roo-extensions:ic-20260820T0800-c3d4',
          acknowledged_at: { 'myia-ai-01': '2026-08-21T09:30:00.000Z' },
        },
        {
          id: 'myia-po-2026:roo-extensions:ic-20260821T0930-e5f6',
          timestamp: '2026-08-21T09:30:00.000Z',
          author: { machineId: 'myia-po-2026', workspace: 'roo-extensions' },
          content: '[REPLY] ack',
        },
      ],
      totalMessages: 47,
      lastCondensedAt: '2026-08-20T00:00:00.000Z',
    },
    ...overrides,
  };
}

function sampleDashboardRow(): RooSyncDashboardRow {
  const { row } = mapDashboardToRows(sampleDashboard());
  return row;
}

function sampleMessageRow(overrides?: Partial<RooSyncDashboardMessageRow>): RooSyncDashboardMessageRow {
  return {
    id: 12,
    dashboard_key: 'workspace-roo-extensions',
    message_id: 'myia-po-2025:roo-extensions:ic-20260821T0900-a1b2',
    author_machine: 'myia-po-2025',
    author_workspace: 'roo-extensions',
    content: '[CLAIMED] starting work',
    tags: [],
    team_stage: 'team-exec',
    reply_to: 'myia-ai-01:roo-extensions:ic-20260820T0800-c3d4',
    acknowledged_at: { 'myia-ai-01': '2026-08-21T09:30:00.000Z' },
    archived_at: null,
    created_at: '2026-08-21T09:00:00.000Z',
    ...overrides,
  };
}

function withReadGate(fn: () => void | Promise<void>): () => Promise<void> {
  return async () => {
    process.env.UNIFIED_STORE_DASHBOARD_READ_PG = '1';
    process.env.UNIFIED_STORE_PG_URL = 'postgres://t:t@localhost:5432/x';
    try {
      await fn();
    } finally {
      delete process.env.UNIFIED_STORE_DASHBOARD_READ_PG;
    }
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockGetRooSyncDashboard.mockReset().mockResolvedValue(null);
  mockGetArchivedIds.mockReset().mockResolvedValue(null);
  mockSyncRooSyncDashboard.mockReset().mockResolvedValue(undefined);
  mockDeleteRooSyncDashboard.mockReset().mockResolvedValue(undefined);
  mockQuery.mockReset().mockResolvedValue({ rows: [] });
  // mockConnect closes over mockQuery — re-establish after the resets so the
  // concrete writer/reader self-init (pool.connect → SELECT 1) succeeds.
  mockConnect.mockReset().mockResolvedValue({ query: mockQuery, release: vi.fn() });
});

afterEach(() => {
  delete process.env.UNIFIED_STORE_DASHBOARD_READ_PG;
  delete process.env.UNIFIED_STORE_PG_URL;
});

// ─── Mapping parity ─────────────────────────────────────────────────

describe('Dashboard ↔ rows mapping (full-fidelity round-trip)', () => {
  test('every Dashboard field survives mapDashboardToRows → mapRowsToDashboard', () => {
    const original = sampleDashboard();
    const { row, messages } = mapDashboardToRows(original);
    const reconstructed = mapRowsToDashboard(row, messages);

    expect(reconstructed.type).toBe(original.type);
    expect(reconstructed.key).toBe(original.key);
    expect(reconstructed.lastModified).toBe(original.lastModified);
    expect(reconstructed.lastModifiedBy).toEqual(original.lastModifiedBy);
    expect(reconstructed.status.markdown).toBe(original.status.markdown);
    expect(reconstructed.status.lastDiffCommit).toBe(original.status.lastDiffCommit);
    expect(reconstructed.intercom.lastCondensedAt).toBe(original.intercom.lastCondensedAt);
    expect(reconstructed.intercom.totalMessages).toBe(original.intercom.totalMessages);
    expect(reconstructed.intercom.messages).toEqual(original.intercom.messages);
  });

  test('key split: machine / workspace / global', () => {
    const machine = mapDashboardToRows(sampleDashboard({
      type: 'machine', key: 'machine-myia-ai-01', lastModifiedBy: { machineId: 'x', workspace: 'y' },
    }));
    expect(machine.row.machine_id).toBe('myia-ai-01');
    expect(machine.row.workspace).toBeNull();

    const workspace = mapDashboardToRows(sampleDashboard());
    expect(workspace.row.workspace).toBe('roo-extensions');
    expect(workspace.row.machine_id).toBeNull();

    const global = mapDashboardToRows(sampleDashboard({
      type: 'global', key: 'global', lastModifiedBy: { machineId: 'x', workspace: 'y' },
    }));
    expect(global.row.machine_id).toBeNull();
    expect(global.row.workspace).toBeNull();
  });

  test('journal rows carry the dashboard key and message metadata', () => {
    const { row, messages } = mapDashboardToRows(sampleDashboard());
    expect(messages).toHaveLength(2);
    for (const m of messages) {
      expect(m.dashboard_key).toBe(row.key);
      expect(m.message_id).toMatch(/^myia-po-\d+:roo-extensions:ic-/);
      expect(m.archived_at).toBeNull();
      expect(m.tags).toEqual([]);
    }
    expect(messages[0].team_stage).toBe('team-exec');
    expect(messages[0].reply_to).toBe('myia-ai-01:roo-extensions:ic-20260820T0800-c3d4');
    expect(messages[0].acknowledged_at).toEqual({ 'myia-ai-01': '2026-08-21T09:30:00.000Z' });
    expect(messages[1].team_stage).toBeNull();
    expect(messages[1].reply_to).toBeNull();
  });

  test('#4003: message tags survive the row round-trip (absent tags stay absent)', () => {
    const withTags = sampleDashboard();
    withTags.intercom.messages[0].tags = ['DONE', 'claude-interactive'];
    const { row, messages } = mapDashboardToRows(withTags);
    expect(messages[0].tags).toEqual(['DONE', 'claude-interactive']);
    expect(messages[1].tags).toEqual([]);

    const reconstructed = mapRowsToDashboard(row, messages);
    expect(reconstructed.intercom.messages[0].tags).toEqual(['DONE', 'claude-interactive']);
    // A no-tags row must NOT surface an empty array on the message (absent stays absent).
    expect(reconstructed.intercom.messages[1].tags).toBeUndefined();
  });

  test('optional fields are omitted, not undefined-polluted (jsonb round-trip)', () => {
    const { row, messages } = mapDashboardToRows({
      type: 'global',
      key: 'global',
      lastModified: '2026-08-21T10:00:00.000Z',
      lastModifiedBy: { machineId: 'm', workspace: 'w' },
      status: { markdown: '' },
      intercom: { messages: [], totalMessages: 0 },
    });
    // JSON.stringify of status_json must not carry undefined-valued keys
    const json = JSON.parse(JSON.stringify(row.status_json));
    expect(json.lastCondensedAt).toBeUndefined();
    expect(json.totalMessages).toBe(0);
    expect(messages).toEqual([]);
  });
});

// ─── Read path ──────────────────────────────────────────────────────

describe('readDashboardFromPg', () => {
  test('gate off → null, reader untouched', async () => {
    const result = await readDashboardFromPg('workspace-roo-extensions');
    expect(result).toBeNull();
    expect(mockGetRooSyncDashboard).not.toHaveBeenCalled();
  });

  test('gate on, key miss → null (fallback to GDrive)', withReadGate(async () => {
    mockGetRooSyncDashboard.mockResolvedValueOnce(null);
    const result = await readDashboardFromPg('workspace-unknown');
    expect(result).toBeNull();
    expect(mockGetRooSyncDashboard).toHaveBeenCalledWith('workspace-unknown');
  }));

  test('gate on, PG failure → null (dégradation gracieuse)', withReadGate(async () => {
    mockGetRooSyncDashboard.mockRejectedValueOnce(new Error('connection refused'));
    const result = await readDashboardFromPg('workspace-roo-extensions');
    expect(result).toBeNull();
  }));

  test('gate on, hit → Dashboard reconstructed from active journal rows', withReadGate(async () => {
    mockGetRooSyncDashboard.mockResolvedValueOnce({
      dashboard: sampleDashboardRow(),
      messages: [sampleMessageRow()],
    });
    const result = await readDashboardFromPg('workspace-roo-extensions');
    expect(result).not.toBeNull();
    expect(result!.status.markdown).toBe('# Status\n\nEverything nominal.');
    expect(result!.intercom.messages).toHaveLength(1);
    expect(result!.intercom.messages[0].id).toBe('myia-po-2025:roo-extensions:ic-20260821T0900-a1b2');
    expect(result!.intercom.messages[0].reply_to).toBeDefined();
    expect(result!.intercom.totalMessages).toBe(47);
  }));

  // #4304 — trou d'instrument : une lecture dashboard servie par PG ne loguait
  // RIEN (seuls les replis étaient visibles), le ratio fichier/PG attendu pour
  // la bascule du 27/10 (#4131) était inmesurable. Chaque lecture servie émet
  // maintenant une ligne info, même famille que `[channel-pg] inbox served`
  // (MessageManager) : format grep-able dans les logs de siège.
  test('#4304: gate on, hit → ligne d\'instrument "[dashboard-pg] dashboard served from PG"', withReadGate(async () => {
    mockGetRooSyncDashboard.mockResolvedValueOnce({
      dashboard: sampleDashboardRow(),
      messages: [sampleMessageRow()],
    });
    const result = await readDashboardFromPg('workspace-roo-extensions');
    expect(result).not.toBeNull();
    expect(mockLoggerInfo).toHaveBeenCalledWith(
      expect.stringMatching(
        /\[dashboard-pg\] dashboard served from PG in \d+ms \(workspace-roo-extensions, \d+ messages\)/
      )
    );
  }));

  test('null message_id row → deterministic id stable across two reads', withReadGate(async () => {
    const row = sampleMessageRow({ id: 91, message_id: null });
    mockGetRooSyncDashboard.mockResolvedValue({ dashboard: sampleDashboardRow(), messages: [row] });
    const first = await readDashboardFromPg('workspace-roo-extensions');
    const second = await readDashboardFromPg('workspace-roo-extensions');
    expect(first!.intercom.messages[0].id).toBe('myia-po-2025:roo-extensions:pg-91');
    expect(first!.intercom.messages[0].id).toBe(second!.intercom.messages[0].id);
  }));

  test('getDashboardPgReader is null when the reader factory yields Null', async () => {
    // reader-factory is module-mocked non-Null; simulate the Null case via the
    // gate logic contract instead — same assertion as the channel reader tests.
    delete process.env.UNIFIED_STORE_PG_URL;
    process.env.UNIFIED_STORE_DASHBOARD_READ_PG = '1';
    expect(getDashboardPgReader()).toBeNull();
    delete process.env.UNIFIED_STORE_DASHBOARD_READ_PG;
  });
});

// ─── Write path ─────────────────────────────────────────────────────

describe('dualWriteDashboardSync / Delete / Backfill', () => {
  test('sync maps and forwards to the writer', async () => {
    await dualWriteDashboardSync(sampleDashboard());
    expect(mockSyncRooSyncDashboard).toHaveBeenCalledTimes(1);
    const [row, messages] = mockSyncRooSyncDashboard.mock.calls[0];
    expect(row.key).toBe('workspace-roo-extensions');
    expect(messages).toHaveLength(2);
    // no flags on the plain live path — no stamping (CRITICAL 1)
    expect(mockSyncRooSyncDashboard.mock.calls[0][2]).toBeUndefined();
  });

  test('condensed sync forwards the condensed flag (the only stamping mode)', async () => {
    await dualWriteDashboardSync(sampleDashboard(), { condensed: true });
    expect(mockSyncRooSyncDashboard).toHaveBeenCalledWith(
      expect.objectContaining({ key: 'workspace-roo-extensions' }),
      expect.any(Array),
      { condensed: true }
    );
  });

  test('sync never throws on writer failure and warns (CRITICAL 2 — divergence must be observable)', async () => {
    mockSyncRooSyncDashboard.mockRejectedValueOnce(new Error('PG down'));
    await expect(dualWriteDashboardSync(sampleDashboard())).resolves.toBeUndefined();
    expect(mockLoggerWarn).toHaveBeenCalledWith(
      expect.stringContaining('dual-write sync failed'),
      expect.objectContaining({ key: 'workspace-roo-extensions', condensed: false })
    );
  });

  test('delete forwards the key and never throws', async () => {
    await dualWriteDashboardDelete('workspace-roo-extensions');
    expect(mockDeleteRooSyncDashboard).toHaveBeenCalledWith('workspace-roo-extensions');
    mockDeleteRooSyncDashboard.mockRejectedValueOnce(new Error('PG down'));
    await expect(dualWriteDashboardDelete('workspace-roo-extensions')).resolves.toBeUndefined();
    expect(mockLoggerWarn).toHaveBeenCalledWith(
      expect.stringContaining('dual-write delete failed'),
      expect.objectContaining({ key: 'workspace-roo-extensions' })
    );
  });

  test('backfill passes the backfill mode flag', async () => {
    await backfillDashboardToStore(sampleDashboard());
    expect(mockSyncRooSyncDashboard).toHaveBeenCalledWith(
      expect.objectContaining({ key: 'workspace-roo-extensions' }),
      expect.any(Array),
      { backfill: true }
    );
  });
});

// ─── SQL shape — concrete writer (#3151 Phase C) ────────────────────

describe('PgUnifiedStoreWriter.syncRooSyncDashboard SQL shape', () => {
  const writer = new PgUnifiedStoreWriter({ connectionString: 'postgres://t:t@localhost:5432/x' });

  function queries(): string[] {
    return mockQuery.mock.calls.map(c => String(c[0]));
  }

  test('plain sync: transactional upserts, NO archive stamp (CRITICAL 1)', async () => {
    await writer.syncRooSyncDashboard(sampleDashboardRow(), [sampleMessageRow()]);
    const sql = queries().join('\n---\n');
    expect(sql).toContain('BEGIN');
    expect(sql).toContain('INSERT INTO roosync_dashboards');
    expect(sql).toContain('ON CONFLICT (key) DO UPDATE SET');
    expect(sql).toContain('version = roosync_dashboards.version + 1');
    expect(sql).toContain('INSERT INTO roosync_dashboard_messages');
    expect(sql).toContain('ON CONFLICT (dashboard_key, message_id) DO UPDATE SET');
    expect(sql).toContain('COMMIT');
    // A plain write's snapshot can lag concurrent appends from the other
    // machines — stamping here would archive messages still live on GDrive.
    expect(sql).not.toContain('SET archived_at');
  });

  test('plain sync with an EMPTY message list: NO stamp (stale-empty snapshot must not archive everything)', async () => {
    await writer.syncRooSyncDashboard(sampleDashboardRow(), []);
    const stampCall = mockQuery.mock.calls.find(c =>
      String(c[0]).includes('SET archived_at')
    );
    expect(stampCall).toBeUndefined();
  });

  test('condensed sync: transactional upserts + archive stamp', async () => {
    await writer.syncRooSyncDashboard(sampleDashboardRow(), [sampleMessageRow()], { condensed: true });
    const sql = queries().join('\n---\n');
    expect(sql).toContain('BEGIN');
    expect(sql).toContain('ON CONFLICT (key) DO UPDATE SET');
    expect(sql).toContain('ON CONFLICT (dashboard_key, message_id) DO UPDATE SET');
    expect(sql).toContain('SET archived_at = COALESCE(archived_at, NOW())');
    expect(sql).toContain('AND NOT (message_id = ANY($2))');
    expect(sql).toContain('COMMIT');
  });

  test('sync mode: NULL message_id rows are excluded from the journal batch', async () => {
    await writer.syncRooSyncDashboard(sampleDashboardRow(), [
      sampleMessageRow(),
      sampleMessageRow({ id: 2, message_id: null }),
    ]);
    const journalCall = mockQuery.mock.calls.find(c =>
      String(c[0]).includes('INSERT INTO roosync_dashboard_messages')
    );
    expect(journalCall).toBeDefined();
    const idsParam = journalCall![1][1] as string[];
    expect(idsParam).toHaveLength(1);
    expect(idsParam[0]).toBe('myia-po-2025:roo-extensions:ic-20260821T0900-a1b2');
  });

  test('#1280 — journal batch binds tags ($6) from the rows, not a constant []', async () => {
    await writer.syncRooSyncDashboard(sampleDashboardRow(), [
      sampleMessageRow({ tags: ['CLAIMED', 'claude-interactive'] }),
      sampleMessageRow({ id: 2, message_id: 'myia-po-2026:roo-extensions:ic-20260821T0930-e5f6', tags: [] }),
    ]);
    const journalCall = mockQuery.mock.calls.find(c =>
      String(c[0]).includes('INSERT INTO roosync_dashboard_messages')
    );
    expect(journalCall).toBeDefined();
    // $6::jsonb[] — one JSON array per row, threaded from the mapper's tags
    // (the pre-#1280 writer bound a constant '[]' here).
    const tagsParam = journalCall![1][5] as string[];
    expect(tagsParam).toEqual(['["CLAIMED","claude-interactive"]', '[]']);
    // Non-backfill DO UPDATE must refresh the column on re-sync.
    expect(String(journalCall![0])).toContain('tags = EXCLUDED.tags');
  });

  // ─── #5461 — ONE row per conflict key before the UNNEST ────────────

  const DUP_ID = 'myia-po-2025:roo-extensions:ic-20260821T0900-a1b2';
  const OTHER_ID = 'myia-po-2026:roo-extensions:ic-20260821T0930-e5f6';

  function journalCall(): (string | unknown[])[] | undefined {
    return mockQuery.mock.calls.find(c => String(c[0]).includes('INSERT INTO roosync_dashboard_messages'));
  }

  test('#5461: a message_id the batch carries twice reaches UNNEST once — the LAST occurrence, on the live path', async () => {
    const droppedBefore = writer.getMetrics().dashboardDuplicatesDropped;
    const outcome = await writer.syncRooSyncDashboardChecked(sampleDashboardRow(), [
      sampleMessageRow({ content: '[CLAIMED] first occurrence' }),
      sampleMessageRow({ id: 2, message_id: OTHER_ID, content: '[REPLY] ack', acknowledged_at: null }),
      sampleMessageRow({ id: 3, content: '[CLAIMED] last occurrence', acknowledged_at: { 'myia-ai-01': '2026-08-21T10:00:00.000Z' } }),
    ]);

    // The live path: written, not swallowed — PostgreSQL would have refused the batch.
    expect(outcome).toMatchObject({ ok: true, reason: 'written' });
    const call = journalCall();
    expect(call).toBeDefined();
    expect(String(call![0])).toContain('ON CONFLICT (dashboard_key, message_id) DO UPDATE SET');
    // Every array the statement UNNESTs has the width of the deduplicated batch…
    const params = call![1] as unknown[];
    expect(params).toHaveLength(10);
    for (const [index, param] of params.entries()) {
      expect(param, `$${index + 1}`).toHaveLength(2);
    }
    // …so each conflict key is proposed exactly once, in the order of first appearance…
    expect(params[0]).toEqual(['workspace-roo-extensions', 'workspace-roo-extensions']);
    expect(params[1]).toEqual([DUP_ID, OTHER_ID]);
    // …and the row kept is the last one: the newest state of the message.
    expect(params[4]).toEqual(['[CLAIMED] last occurrence', '[REPLY] ack']);
    expect(params[8]).toEqual([JSON.stringify({ 'myia-ai-01': '2026-08-21T10:00:00.000Z' }), null]);
    // The dashboard row was written in the same transaction, before the journal batch.
    const sql = queries();
    const begin = sql.indexOf('BEGIN');
    const dashboardAt = sql.findIndex(q => q.includes('INSERT INTO roosync_dashboards'));
    const messagesAt = sql.findIndex(q => q.includes('INSERT INTO roosync_dashboard_messages'));
    expect(begin).toBeGreaterThanOrEqual(0);
    expect(dashboardAt).toBeGreaterThan(begin);
    expect(messagesAt).toBeGreaterThan(dashboardAt);
    expect(sql.lastIndexOf('COMMIT')).toBeGreaterThan(messagesAt);
    expect(sql).not.toContain('ROLLBACK');
    expect(writer.getMetrics().dashboardDuplicatesDropped).toBe(droppedBefore + 1);
  });

  test('#5461: a condensation stamps against the deduplicated ids', async () => {
    await writer.syncRooSyncDashboard(sampleDashboardRow(), [
      sampleMessageRow(),
      sampleMessageRow({ id: 2, message_id: null }),
      sampleMessageRow({ id: 3 }),
    ], { condensed: true });

    expect((journalCall()![1][1] as string[])).toEqual([DUP_ID]);
    const stampCall = mockQuery.mock.calls.find(c => String(c[0]).includes('SET archived_at'));
    expect(stampCall![1][1]).toEqual([DUP_ID]);
  });

  test('#5461: the backfill write deduplicates the same way', async () => {
    await writer.syncRooSyncDashboard(sampleDashboardRow(), [
      sampleMessageRow(),
      sampleMessageRow({ id: 2, message_id: OTHER_ID }),
      sampleMessageRow({ id: 3, content: 'last' }),
    ], { backfill: true });

    const call = journalCall();
    expect(String(call![0])).toContain('ON CONFLICT (dashboard_key, message_id) DO NOTHING');
    expect((call![1] as unknown[])[1]).toEqual([DUP_ID, OTHER_ID]);
    expect((call![1] as unknown[])[4]).toEqual(['last', '[CLAIMED] starting work']);
  });

  test('#5461: the conflict key is the pair — the same message_id under another dashboard key is another row', async () => {
    const droppedBefore = writer.getMetrics().dashboardDuplicatesDropped;
    await writer.syncRooSyncDashboard(sampleDashboardRow(), [
      sampleMessageRow(),
      sampleMessageRow({ id: 2, dashboard_key: 'workspace-seat-b' }),
    ]);

    expect((journalCall()![1] as unknown[])[1]).toEqual([DUP_ID, DUP_ID]);
    expect(writer.getMetrics().dashboardDuplicatesDropped).toBe(droppedBefore);
  });

  test('#5461: a batch without a duplicate drops nothing and counts nothing', async () => {
    const droppedBefore = writer.getMetrics().dashboardDuplicatesDropped;
    await writer.syncRooSyncDashboard(sampleDashboardRow(), [
      sampleMessageRow(),
      sampleMessageRow({ id: 2, message_id: OTHER_ID }),
      sampleMessageRow({ id: 3, message_id: null }),
    ]);

    expect((journalCall()![1] as unknown[])[1]).toEqual([DUP_ID, OTHER_ID]);
    expect(writer.getMetrics().dashboardDuplicatesDropped).toBe(droppedBefore);
  });

  test('backfill mode: DO NOTHING everywhere, NO archive stamp', async () => {
    await writer.syncRooSyncDashboard(sampleDashboardRow(), [sampleMessageRow()], { backfill: true });
    const sql = queries().join('\n---\n');
    expect(sql).toContain('ON CONFLICT (key) DO NOTHING');
    expect(sql).toContain('ON CONFLICT (dashboard_key, message_id) DO NOTHING');
    expect(sql).not.toContain('DO UPDATE SET');
    expect(sql).not.toContain('SET archived_at');
  });

  test('condensed sync with an empty message list: stamp uses the sentinel (condensation archived everything)', async () => {
    await writer.syncRooSyncDashboard(sampleDashboardRow(), [], { condensed: true });
    const journalCall = mockQuery.mock.calls.find(c =>
      String(c[0]).includes('INSERT INTO roosync_dashboard_messages')
    );
    expect(journalCall).toBeUndefined();
    const stampCall = mockQuery.mock.calls.find(c =>
      String(c[0]).includes('SET archived_at')
    );
    expect(stampCall![1][1]).toEqual(['__none__']);
  });

  test('deleteRooSyncDashboard deletes by key (journal cascades via FK)', async () => {
    await writer.deleteRooSyncDashboard('workspace-roo-extensions');
    expect(mockQuery).toHaveBeenCalledWith(
      'DELETE FROM roosync_dashboards WHERE key = $1',
      ['workspace-roo-extensions']
    );
  });

  test('archiveRooSyncDashboardMessages: targeted idempotent stamp, honest rowCount', async () => {
    mockQuery.mockReset().mockResolvedValue({ rows: [], rowCount: 2 });
    const n = await writer.archiveRooSyncDashboardMessages('workspace-roo-extensions', ['id-a', 'id-b']);
    expect(n).toBe(2);
    const call = mockQuery.mock.calls.find(c => String(c[0]).includes('SET archived_at'));
    expect(call).toBeDefined();
    const sql = String(call![0]);
    // Idempotent + honestly counted: only NULL stamps count, COALESCE keeps
    // the first stamp if a live condensation raced the same row.
    expect(sql).toContain('AND archived_at IS NULL');
    expect(sql).toContain('SET archived_at = COALESCE(archived_at, NOW())');
    expect(sql).toContain('message_id = ANY($2)');
    expect(call![1]).toEqual(['workspace-roo-extensions', ['id-a', 'id-b']]);
  });

  test('archiveRooSyncDashboardMessages: empty ids → 0, no query at all', async () => {
    const n = await writer.archiveRooSyncDashboardMessages('workspace-roo-extensions', []);
    expect(n).toBe(0);
    expect(mockQuery).not.toHaveBeenCalled();
  });
});

// ─── SQL shape — concrete reader (#3151 Phase C) ────────────────────

describe('PgUnifiedStoreReader.getRooSyncDashboard SQL shape', () => {
  const reader = new PgUnifiedStoreReader({ connectionString: 'postgres://t:t@localhost:5432/x' });

  test('miss → null without a journal query', async () => {
    // First call = self-init SELECT 1, second = the key lookup.
    mockQuery.mockResolvedValueOnce({ rows: [{ '1': 1 }] }).mockResolvedValueOnce({ rows: [] });
    const result = await reader.getRooSyncDashboard('global');
    expect(result).toBeNull();
    expect(mockQuery).toHaveBeenCalledTimes(2);
    // The journal query must not have run on a dashboard-row miss
    for (const call of mockQuery.mock.calls) {
      expect(String(call[0])).not.toContain('roosync_dashboard_messages');
    }
  });

  test('hit → dashboard + active messages, ordered oldest-first', async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [{
        key: 'global',
        type: 'global',
        machine_id: null,
        workspace: null,
        content: '# Status',
        status_json: { lastModified: '2026-08-21T10:00:00.000Z', lastModifiedBy: { machineId: 'm', workspace: 'w' } },
        updated_at: new Date('2026-08-21T10:00:00.000Z'),
        version: 3,
      }],
    });
    mockQuery.mockResolvedValueOnce({ rows: [
      { id: 2, dashboard_key: 'global', message_id: 'b', author_machine: 'm2', author_workspace: 'w', content: 'second', tags: [], team_stage: null, reply_to: null, acknowledged_at: null, archived_at: null, created_at: new Date('2026-08-21T09:30:00.000Z') },
      { id: 1, dashboard_key: 'global', message_id: 'a', author_machine: 'm1', author_workspace: 'w', content: 'first', tags: [], team_stage: null, reply_to: null, acknowledged_at: null, archived_at: null, created_at: new Date('2026-08-21T09:00:00.000Z') },
    ]});

    const result = await reader.getRooSyncDashboard('global');
    expect(result).not.toBeNull();
    expect(result!.dashboard.version).toBe(3);
    expect(result!.messages.map(m => m.message_id)).toEqual(['b', 'a']); // server-side ordering preserved

    const journalSql = String(mockQuery.mock.calls[1][0]);
    expect(journalSql).toContain('archived_at IS NULL');
    expect(journalSql).toContain('ORDER BY created_at ASC, id ASC');
  });
});

// ─── #3782 tombstones — wrapper fetchArchivedDashboardMessageIds ────

describe('fetchArchivedDashboardMessageIds (#3782 merge tombstones)', () => {
  function withDualWriteGate(fn: () => void | Promise<void>): () => Promise<void> {
    return async () => {
      process.env.UNIFIED_STORE_DUAL_WRITE = '1';
      process.env.UNIFIED_STORE_PG_URL = 'postgres://t:t@localhost:5432/x';
      try {
        await fn();
      } finally {
        delete process.env.UNIFIED_STORE_DUAL_WRITE;
        delete process.env.UNIFIED_STORE_PG_URL;
      }
    };
  }

  test('gate off (pas de PG_URL) → null, reader jamais consulté', async () => {
    delete process.env.UNIFIED_STORE_PG_URL;
    const result = await fetchArchivedDashboardMessageIds('workspace-coursia-fork');
    expect(result).toBeNull();
    expect(mockGetArchivedIds).not.toHaveBeenCalled();
  });

  test('review #1244 : SANS dual-write mais AVEC PG_URL → tombstones ACTIFS via reader dédié (vrai câblage, pas de mock factory)', withDualWriteGate(async () => {
    // Finding review #1244 : la factory rend un Null reader sans
    // UNIFIED_STORE_DUAL_WRITE=1 — l'ancien test mockait la factory entière
    // et validait le gate sans le câblage réel. Ici le double factory rend
    // isNull=true (comme la vraie factory le ferait) et le fetch passe quand
    // même : un PgUnifiedStoreReader DÉDIÉ est construit pour ce chemin et
    // traverse la vraie classe + le pool pg mocké.
    delete process.env.UNIFIED_STORE_DUAL_WRITE;
    mockFactoryIsNull.value = true;
    resetArchivedIdsReaderForTests();
    try {
      mockGetArchivedIds.mockClear();
      mockQuery.mockClear();
      // Self-init probe (SELECT 1) puis la requête archived.
      mockQuery.mockResolvedValueOnce({ rows: [{ '1': 1 }] })
        .mockResolvedValueOnce({ rows: [{ message_id: 'ic-x' }] });
      const result = await fetchArchivedDashboardMessageIds('workspace-coursia-fork');
      expect(result).toBeInstanceOf(Set);
      expect([...result!]).toEqual(['ic-x']);
      // Servi par le reader dédié (pool pg), PAS par le double factory.
      expect(mockGetArchivedIds).not.toHaveBeenCalled();
      const call = mockQuery.mock.calls.find(c => String(c[0]).includes('archived_at IS NOT NULL'));
      expect(call).toBeDefined();
      expect(call![1]).toEqual(['workspace-coursia-fork']);
    } finally {
      mockFactoryIsNull.value = false;
    }
  }));

  test('gate on, hit → Set des ids archivés (le merge peut filtrer l\'union)', withDualWriteGate(async () => {
    mockGetArchivedIds.mockResolvedValueOnce(['ic-a', 'ic-b', 'ic-c']);
    const result = await fetchArchivedDashboardMessageIds('workspace-coursia-fork');
    expect(result).toBeInstanceOf(Set);
    expect([...result!]).toEqual(['ic-a', 'ic-b', 'ic-c']);
    expect(mockGetArchivedIds).toHaveBeenCalledWith('workspace-coursia-fork', undefined); // merge path: whole archived history
  }));

  test('gate on, un seul id demandé → transmis au reader (dédup de l\'append, pas l\'histoire entière)', withDualWriteGate(async () => {
    mockGetArchivedIds.mockResolvedValueOnce(['stall-x']);
    const result = await fetchArchivedDashboardMessageIds('workspace-roo-extensions', 'stall-x');
    expect([...result!]).toEqual(['stall-x']);
    expect(mockGetArchivedIds).toHaveBeenCalledWith('workspace-roo-extensions', 'stall-x');
  }));

  test('gate on, reader sans histoire → [] puis Set vide → union inchangée', withDualWriteGate(async () => {
    mockGetArchivedIds.mockResolvedValueOnce([]);
    const result = await fetchArchivedDashboardMessageIds('global');
    expect(result).toBeInstanceOf(Set);
    expect(result!.size).toBe(0);
  }));

  test('gate on, reader null → null (fail-open explicite)', withDualWriteGate(async () => {
    mockGetArchivedIds.mockResolvedValueOnce(null);
    const result = await fetchArchivedDashboardMessageIds('global');
    expect(result).toBeNull();
  }));

  test('gate on, reader en échec → null + WARN (jamais de throw vers le merge)', withDualWriteGate(async () => {
    mockGetArchivedIds.mockRejectedValueOnce(new Error('connection refused'));
    const result = await fetchArchivedDashboardMessageIds('global');
    expect(result).toBeNull();
    expect(mockLoggerWarn).toHaveBeenCalledWith(
      expect.stringContaining('archived-id fetch failed'),
      expect.objectContaining({ key: 'global' })
    );
  }));

  test('gate on, reader muet > 3 s → timeout → null (le merge n\'attend jamais)', withDualWriteGate(async () => {
    mockGetArchivedIds.mockImplementationOnce(() => new Promise<string[] | null>(() => { /* never resolves */ }));
    vi.useFakeTimers();
    try {
      const pending = fetchArchivedDashboardMessageIds('global');
      await vi.advanceTimersByTimeAsync(3000);
      const result = await pending;
      expect(result).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  }));
});

// ─── SQL shape — reader concret, ids archivés ───────────────────────

describe('PgUnifiedStoreReader.getArchivedRooSyncDashboardMessageIds SQL shape', () => {
  const reader = new PgUnifiedStoreReader({ connectionString: 'postgres://t:t@localhost:5432/x' });

  test('hit → ids archivés, filtre archived_at IS NOT NULL, clé paramétrée', async () => {
    // Premier appel = self-init SELECT 1.
    mockQuery.mockResolvedValueOnce({ rows: [{ '1': 1 }] })
      .mockResolvedValueOnce({ rows: [{ message_id: 'ic-a' }, { message_id: 'ic-b' }] });
    const result = await reader.getArchivedRooSyncDashboardMessageIds('workspace-coursia-fork');
    expect(result).toEqual(['ic-a', 'ic-b']);

    const call = mockQuery.mock.calls.find(c => String(c[0]).includes('archived_at IS NOT NULL'));
    expect(call).toBeDefined();
    const sql = String(call![0]);
    expect(sql).toContain('FROM roosync_dashboard_messages');
    expect(sql).toContain('dashboard_key = $1');
    expect(sql).toContain('message_id IS NOT NULL');
    expect(call![1]).toEqual(['workspace-coursia-fork']);
  });

  test('aucun archivé → [] (pas null : l\'histoire existe, elle est vide)', async () => {
    // Reader déjà initialisé par le test précédent (init() garde) — pas de SELECT 1.
    mockQuery.mockResolvedValueOnce({ rows: [] });
    const result = await reader.getArchivedRooSyncDashboardMessageIds('global');
    expect(result).toEqual([]);
  });

  test('avec un messageId → requête ciblée sur cet id (index unique), LIMIT 1, deux paramètres', async () => {
    mockQuery.mockClear();
    mockQuery.mockResolvedValueOnce({ rows: [{ message_id: 'stall-x' }] });
    const result = await reader.getArchivedRooSyncDashboardMessageIds('workspace-roo-extensions', 'stall-x');
    expect(result).toEqual(['stall-x']);
    const call = mockQuery.mock.calls.find(c => String(c[0]).includes('archived_at IS NOT NULL'));
    expect(call).toBeDefined();
    const sql = String(call![0]);
    expect(sql).toContain('message_id = $2');
    expect(sql).toContain('LIMIT 1');
    expect(call![1]).toEqual(['workspace-roo-extensions', 'stall-x']);
  });
});

// ─── #4131 residual — archive surface reads (read_archive PG fallback) ──
//
// Mesuré po-2024 26/11 : 9 lots de condensation en PG sur 30 h, 2 fichiers
// sur le miroir du siège. `read_archive` ne lisait que le miroir — la fenêtre
// d'un siège n'était pas celle de la flotte.

describe('fetchArchivedDashboardBatches / fetchArchivedDashboardBatch (#4131 residual)', () => {
  function withPgUrl(fn: () => void | Promise<void>): () => Promise<void> {
    return async () => {
      process.env.UNIFIED_STORE_PG_URL = 'postgres://t:t@localhost:5432/x';
      try {
        await fn();
      } finally {
        delete process.env.UNIFIED_STORE_PG_URL;
        delete process.env.UNIFIED_STORE_DUAL_WRITE;
      }
    };
  }

  beforeEach(() => {
    mockLoggerWarn.mockClear();
  });

  // `primeReader` remplace le défaut de `mockQuery` : on le rend, sinon les
  // describes suivants (lectures concrètes du reader) liraient `undefined`.
  afterEach(() => {
    resetArchiveReaderForTests();
    mockQuery.mockReset().mockResolvedValue({ rows: [] });
  });

  /**
   * Arme le lecteur d'archive DÉDIÉ (vraie classe, pool `pg` mocké) : le
   * self-init (`SELECT 1`) puis, dans l'ordre, les réponses du test. Depuis la
   * review ms#1934 les lectures d'archive ne passent plus par le double de
   * factory : elles ont leur pool, donc c'est `mockQuery` qui les sert.
   */
  function primeReader(...responses: Array<{ rows: unknown[] } | 'hang' | Error>): void {
    resetArchiveReaderForTests();
    mockQuery.mockReset();
    mockQuery.mockResolvedValueOnce({ rows: [{ '1': 1 }] });
    // #5969 — la sonde de l'index des tags répond AVANT la lecture demandée.
    // Négative ici : ces tests mesurent le SQL des archives, pas le prédicat
    // épinglé (couvert par roosync-dashboard-pinned.test.ts).
    mockQuery.mockResolvedValueOnce({ rows: [{ indexed: false }] });
    for (const response of responses) {
      if (response === 'hang') {
        mockQuery.mockImplementationOnce(() => new Promise(() => { /* never resolves */ }));
      } else if (response instanceof Error) {
        mockQuery.mockRejectedValueOnce(response);
      } else {
        mockQuery.mockResolvedValueOnce(response);
      }
    }
  }

  test('la porte est la CAPACITÉ (PG_URL) : sans PG_URL → gap `no-url`, reader jamais consulté', async () => {
    delete process.env.UNIFIED_STORE_PG_URL;
    resetArchiveReaderForTests();
    mockQuery.mockClear();
    expect(await fetchArchivedDashboardBatches('workspace-x')).toEqual({ batches: [], gap: 'no-url' });
    expect(await fetchArchivedDashboardBatch('workspace-x', '2026-11-25T17:02:29.000Z'))
      .toEqual({ messages: null, gap: 'no-url' });
    expect(mockQuery).not.toHaveBeenCalled();
  });

  test('hit → les lots du reader, ordre conservé (plus récent d\'abord), fenêtre complète', withPgUrl(async () => {
    primeReader({ rows: [
      { batch_at: new Date('2026-11-26T00:07:21.000Z'), message_count: 19 },
      { batch_at: new Date('2026-11-25T22:58:23.000Z'), message_count: 17 },
    ] });
    expect(await fetchArchivedDashboardBatches('workspace-roo-extensions')).toEqual({
      batches: [
        { archivedAt: '2026-11-26T00:07:21.000Z', messageCount: 19 },
        { archivedAt: '2026-11-25T22:58:23.000Z', messageCount: 17 },
      ],
      gap: null,
    });
    const call = mockQuery.mock.calls.find(c => String(c[0]).includes('date_trunc'));
    expect(call![1]).toEqual(['workspace-roo-extensions']);
  }));

  test('clé sans archive → [] : l\'histoire existe, elle est vide (≠ fenêtre partielle)', withPgUrl(async () => {
    primeReader({ rows: [] });
    expect(await fetchArchivedDashboardBatches('global')).toEqual({ batches: [], gap: null });
  }));

  test('hit lot → lignes du journal en IntercomMessage, le mapping de la lecture vivante', withPgUrl(async () => {
    primeReader({ rows: [{
      id: 7,
      dashboard_key: 'workspace-roo-extensions',
      message_id: 'myia-po-2024:roo-extensions:ic-1',
      author_machine: 'myia-po-2024',
      author_workspace: 'roo-extensions',
      content: '[DEGRADED] lecture d\'archive aveugle',
      tags: ['ERROR', 'claude-interactive'],
      team_stage: null,
      reply_to: 'ic-0',
      acknowledged_at: null,
      archived_at: '2026-11-25T17:02:29.100Z',
      created_at: '2026-11-25T16:40:00.000Z',
    }] });
    const result = await fetchArchivedDashboardBatch('workspace-roo-extensions', '2026-11-25T17:02:29.000Z');
    // archiveData.messages doit avoir la forme que le chemin fichier sert.
    expect(result).toEqual({
      messages: [{
        id: 'myia-po-2024:roo-extensions:ic-1',
        timestamp: '2026-11-25T16:40:00.000Z',
        author: { machineId: 'myia-po-2024', workspace: 'roo-extensions' },
        content: '[DEGRADED] lecture d\'archive aveugle',
        reply_to: 'ic-0',
        tags: ['ERROR', 'claude-interactive'],
      }],
      gap: null,
    });
    const call = mockQuery.mock.calls.find(c => String(c[0]).includes('date_trunc'));
    expect(call![1]).toEqual(['workspace-roo-extensions', '2026-11-25T17:02:29.000Z']);
  }));

  test('lecteur en échec → gap `error` + WARN, des deux lectures (jamais de throw vers read_archive)', withPgUrl(async () => {
    primeReader(new Error('connection refused'));
    expect(await fetchArchivedDashboardBatches('global')).toEqual({ batches: [], gap: 'error' });
    primeReader(new Error('connection refused'));
    expect(await fetchArchivedDashboardBatch('global', '2026-11-25T17:02:29.000Z'))
      .toEqual({ messages: null, gap: 'error' });
    expect(mockLoggerWarn).toHaveBeenCalledWith(
      expect.stringContaining('[archive-pg] batch listing failed'),
      expect.objectContaining({ key: 'global' })
    );
    expect(mockLoggerWarn).toHaveBeenCalledWith(
      expect.stringContaining('[archive-pg] batch read failed'),
      expect.objectContaining({ key: 'global', batchSecondIso: '2026-11-25T17:02:29.000Z' })
    );
  }));

  test('lecteur muet > 3 s → gap `timeout`, des deux lectures', withPgUrl(async () => {
    vi.useFakeTimers();
    try {
      primeReader('hang');
      const pendingBatches = fetchArchivedDashboardBatches('global');
      await vi.advanceTimersByTimeAsync(3000);
      expect(await pendingBatches).toEqual({ batches: [], gap: 'timeout' });
      primeReader('hang');
      const pendingBatch = fetchArchivedDashboardBatch('global', '2026-11-25T17:02:29.000Z');
      await vi.advanceTimersByTimeAsync(3000);
      expect(await pendingBatch).toEqual({ messages: null, gap: 'timeout' });
      expect(mockLoggerWarn).toHaveBeenCalledWith(
        expect.stringContaining('[archive-pg] batch listing timed out'),
        expect.objectContaining({ key: 'global' })
      );
    } finally {
      vi.useRealTimers();
    }
  }));

  test('les lectures d\'archive ont leur PROPRE pool (poolMax 1) et bornent la requête ET la connexion SOUS la course de 3 s', withPgUrl(async () => {
    mockPoolConfigs.length = 0;
    primeReader({ rows: [] });
    expect(await fetchArchivedDashboardBatches('workspace-roo-extensions'))
      .toEqual({ batches: [], gap: null });
    // Ni le double de factory ni le pool partagé : un pool à nous, borné.
    expect(mockGetArchivedBatches).not.toHaveBeenCalled();
    const config = mockPoolConfigs[mockPoolConfigs.length - 1];
    expect(config.max).toBe(1);
    expect(config.statement_timeout as number).toBeLessThan(3000);
    // La phase de CONNEXION aussi : sans cette borne le pool garde le défaut
    // de 15 s, la course client rend la main à 3 s et le connect orphelin
    // occupe l'unique slot du pool (review ms#1934, finding 3).
    expect(config.connectionTimeoutMillis as number).toBeLessThan(3000);
    expect(config.connectionTimeoutMillis as number).toBeLessThan(15000);
  }));

  test('timeout de CONNEXION (signature node-postgres) → gap `timeout`, pas `error` : PG n\'a pas répondu à temps', withPgUrl(async () => {
    // Depuis la borne de connexion (2 500 ms < course 3 000 ms) c'est le POOL
    // qui rejette le premier, avant la course : sans cette classification le
    // listing aurait dit « lecture PG en échec » là où il disait « n'a pas
    // répondu à temps » quand la course gagnait.
    const connectTimeout = new Error('Connection terminated due to connection timeout');
    primeReader(connectTimeout);
    expect(await fetchArchivedDashboardBatches('global')).toEqual({ batches: [], gap: 'timeout' });
    primeReader(new Error('Connection terminated due to connection timeout'));
    expect(await fetchArchivedDashboardBatch('global', '2026-11-25T17:02:29.000Z'))
      .toEqual({ messages: null, gap: 'timeout' });
    expect(mockLoggerWarn).toHaveBeenCalledWith(
      expect.stringContaining('[archive-pg] batch listing timed out (connection)'),
      expect.objectContaining({ key: 'global' })
    );
    expect(mockLoggerWarn).toHaveBeenCalledWith(
      expect.stringContaining('[archive-pg] batch read timed out (connection)'),
      expect.objectContaining({ key: 'global', batchSecondIso: '2026-11-25T17:02:29.000Z' })
    );
  }));
});

describe('PgUnifiedStoreReader — SQL shape des lectures de lots (#4131 residual)', () => {
  const reader = new PgUnifiedStoreReader({ connectionString: 'postgres://t:t@localhost:5432/x' });

  test('lots : groupés par date_trunc(second, archived_at), archived_at IS NOT NULL, clé paramétrée, plus récent d\'abord', async () => {
    mockQuery.mockClear();
    // Premier appel = self-init SELECT 1 ; puis la sonde de l'index des tags (#5969).
    mockQuery.mockResolvedValueOnce({ rows: [{ '1': 1 }] })
      .mockResolvedValueOnce({ rows: [{ indexed: true }] })
      .mockResolvedValueOnce({
        rows: [
          { batch_at: new Date('2026-11-26T00:07:21.400Z'), message_count: 19 },
          { batch_at: new Date('2026-11-25T22:58:23.900Z'), message_count: 17 },
        ],
      });
    const result = await reader.getArchivedRooSyncDashboardBatches('workspace-roo-extensions');
    expect(result).toEqual([
      { archivedAt: '2026-11-26T00:07:21.400Z', messageCount: 19 },
      { archivedAt: '2026-11-25T22:58:23.900Z', messageCount: 17 },
    ]);

    const call = mockQuery.mock.calls.find(c => String(c[0]).includes('date_trunc'));
    expect(call).toBeDefined();
    const sql = String(call![0]);
    expect(sql).toContain("date_trunc('second', archived_at)");
    expect(sql).toContain('FROM roosync_dashboard_messages');
    expect(sql).toContain('dashboard_key = $1');
    expect(sql).toContain('archived_at IS NOT NULL');
    expect(sql).toContain(`roosync_dashboard_tags_lower(tags) @> '{pinned}'::text[]`);
    expect(sql).toContain('AND id NOT IN (');
    expect(sql).toContain('GROUP BY 1');
    expect(sql).toContain('ORDER BY 1 DESC');
    expect(call![1]).toEqual(['workspace-roo-extensions']);
  });

  test('un lot : date_trunc(second) = $2::timestamptz, ordre du fichier (created_at ASC, id ASC), lignes mappées', async () => {
    mockQuery.mockClear();
    // Reader déjà initialisé par le test précédent — pas de SELECT 1.
    mockQuery.mockResolvedValueOnce({
      rows: [
        { id: 2, dashboard_key: 'workspace-roo-extensions', message_id: 'ic-b', author_machine: 'm', author_workspace: 'w', content: 'second', tags: [], team_stage: null, reply_to: null, acknowledged_at: null, archived_at: new Date('2026-11-25T17:02:29.500Z'), created_at: new Date('2026-11-25T16:41:00.000Z') },
        { id: 1, dashboard_key: 'workspace-roo-extensions', message_id: 'ic-a', author_machine: 'm', author_workspace: 'w', content: 'first', tags: [], team_stage: null, reply_to: null, acknowledged_at: null, archived_at: new Date('2026-11-25T17:02:29.200Z'), created_at: new Date('2026-11-25T16:40:00.000Z') },
      ],
    });
    const result = await reader.getArchivedRooSyncDashboardBatch('workspace-roo-extensions', '2026-11-25T17:02:29.000Z');
    expect(result.map(m => m.message_id)).toEqual(['ic-b', 'ic-a']); // server-side ordering preserved
    expect(result[1].archived_at).toBe('2026-11-25T17:02:29.200Z');

    const sql = String(mockQuery.mock.calls[0][0]);
    expect(sql).toContain('FROM roosync_dashboard_messages');
    expect(sql).toContain('dashboard_key = $1');
    expect(sql).toContain('archived_at IS NOT NULL');
    expect(sql).toContain("date_trunc('second', archived_at) = $2::timestamptz");
    expect(sql).toContain('ORDER BY created_at ASC, id ASC');
    expect(mockQuery.mock.calls[0][1]).toEqual(['workspace-roo-extensions', '2026-11-25T17:02:29.000Z']);
  });
});

describe('mapRowToIntercomMessage (#4131 residual — mapping partagé)', () => {
  test('ligne sans message_id → id déterministe dérivé du BIGSERIAL, champs optionnels absents', () => {
    const msg = mapRowToIntercomMessage({
      id: 42,
      dashboard_key: 'global',
      message_id: null,
      author_machine: 'm',
      author_workspace: 'w',
      content: 'legacy',
      tags: [],
      team_stage: null,
      reply_to: null,
      acknowledged_at: null,
      archived_at: null,
      created_at: '2026-11-25T16:40:00.000Z',
    });
    expect(msg).toEqual({
      id: 'm:w:pg-42',
      timestamp: '2026-11-25T16:40:00.000Z',
      author: { machineId: 'm', workspace: 'w' },
      content: 'legacy',
    });
  });
});
