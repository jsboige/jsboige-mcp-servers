/**
 * Tests for the periodic GDrive→PG dashboard reconcile (#3151 Phase C
 * residual — symmetric to the channel reconcile #3292).
 *
 * @module services/unified-store/__tests__/roosync-dashboard-reconcile
 *
 * Real fixture files in a temp dashboards dir + injected reader/writer
 * doubles. The env gate is driven directly (save/restore in
 * beforeEach/afterEach), same contract as the channel reconcile tests.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { existsSync, rmSync, mkdirSync, writeFileSync } from 'fs';
import { join } from 'path';
import {
  reconcileDashboardsFromGDrive,
  isDashboardReconcileArmed,
  startDashboardReconcileDaemon,
  stopDashboardReconcileDaemon,
  getDashboardReconcileStatus,
  shouldLogSourceError,
} from '../roosync-dashboard-reconcile.js';
import { extractPersistedMessageIds } from '../../../tools/roosync/dashboard-markdown.js';
import type { RooSyncDashboardRow, RooSyncDashboardMessageRow } from '../types.js';

vi.unmock('fs');
vi.unmock('fs/promises');

function fixture(key: string, messages: string[], idlessCount = 0): string {
  const blocks: string[] = [];
  let i = 0;
  for (const id of messages) {
    // Real write format: [msg:] sits IMMEDIATELY after the header line —
    // the parser anchors it there (dashboard-markdown.ts msgMatch regex).
    blocks.push(
      `### [2026-09-17T10:0${i}:00Z] m1|w1\n[msg: ${id}]\ncontent ${i}\n\n---`
    );
    i++;
  }
  for (let j = 0; j < idlessCount; j++) {
    blocks.push(`### [2026-09-17T10:1${j}:00Z] m1|w1\nid-less content ${j}\n\n---`);
  }
  return [
    '---',
    'type: workspace',
    `key: ${key}`,
    "lastModified: '2026-09-17T10:00:00Z'",
    'lastModifiedBy:',
    '  machineId: m1',
    '  workspace: w1',
    `totalMessages: ${messages.length + idlessCount}`,
    '---',
    '',
    '## Status',
    '',
    'status body',
    '',
    '## Intercom',
    '',
    ...blocks.map((b) => b + '\n'),
  ].join('\n');
}

describe('roosync-dashboard-reconcile (#3151 Phase C)', () => {
  let dashboardsDir: string;
  let savedDualWrite: string | undefined;
  let savedPgUrl: string | undefined;
  let savedArchiveSwitch: string | undefined;
  let readerThrows: Set<string>;
  /** Writer double — records every sync call. */
  let writerCalls: { key: string; row: RooSyncDashboardRow; messages: RooSyncDashboardMessageRow[]; opts?: Record<string, unknown> }[];
  /** Writer double — records every archival call. */
  let archiveCalls: { key: string; ids: string[] }[];
  /** Simulated PG journal state — the reader double serves THIS, the writer
   * double mutates it (DO NOTHING insert), so the module's honest post-insert
   * re-read sees the healed state exactly like the real store. */
  let pgIds: Map<string, string[]>;
  /** created_at per (key, id) — defaults to an OLD timestamp so rows are
   * archivable by default; the archival tests pin explicit ones. */
  let pgCreatedAt: Map<string, string>;
  /** (key, id) pairs served with message_id NULL (pre-fingerprint rows). */
  let pgNullIds: Set<string>;

  const readerDouble = {
    async getRooSyncDashboard(key: string) {
      if (readerThrows.has(key)) throw new Error('pg down for ' + key);
      const ids = pgIds.get(key);
      if (!ids) return null;
      return {
        dashboard: {} as RooSyncDashboardRow,
        messages: ids.map((id) => ({
          dashboard_key: key,
          message_id: pgNullIds.has(`${key}:${id}`) ? null : id,
          created_at: pgCreatedAt.get(`${key}:${id}`) ?? '2026-09-01T00:00:00Z',
        } as RooSyncDashboardMessageRow)),
      };
    },
  };

  const writerDouble = {
    async syncRooSyncDashboard(
      row: RooSyncDashboardRow,
      messages: RooSyncDashboardMessageRow[],
      opts?: Record<string, unknown>
    ) {
      writerCalls.push({ key: row.key, row, messages, opts });
      // Simulate the DO NOTHING insert: the journal gains the ids.
      const ids = pgIds.get(row.key) ?? [];
      ids.push(...messages.map((m) => m.message_id as string));
      pgIds.set(row.key, ids);
    },
    async archiveRooSyncDashboardMessages(key: string, messageIds: string[]) {
      archiveCalls.push({ key, ids: [...messageIds] });
      return messageIds.length; // simulate all newly archived
    },
  };

  const readerViewing = (key: string, ids: string[]) => {
    pgIds.set(key, [...ids]);
  };

  /** Pin alive rows with explicit created_at (and optional null message_id). */
  const readerViewingRows = (
    key: string,
    rows: Array<{ id: string; createdAt?: string; nullId?: boolean }>
  ) => {
    const ids: string[] = [];
    for (const r of rows) {
      ids.push(r.id);
      if (r.createdAt) pgCreatedAt.set(`${key}:${r.id}`, r.createdAt);
      if (r.nullId) pgNullIds.add(`${key}:${r.id}`);
    }
    pgIds.set(key, ids);
  };

  beforeEach(() => {
    dashboardsDir = join(__dirname, '../../../__test-data__/reconcile-dashboards');
    if (existsSync(dashboardsDir)) rmSync(dashboardsDir, { recursive: true, force: true });
    mkdirSync(dashboardsDir, { recursive: true });
    savedDualWrite = process.env.UNIFIED_STORE_DUAL_WRITE;
    savedPgUrl = process.env.UNIFIED_STORE_PG_URL;
    savedArchiveSwitch = process.env.ROOSYNC_DASHBOARD_RECONCILE_ARCHIVE;
    delete process.env.ROOSYNC_DASHBOARD_RECONCILE_ARCHIVE;
    process.env.UNIFIED_STORE_DUAL_WRITE = '1';
    process.env.UNIFIED_STORE_PG_URL = 'postgres://user:pass@pg.test:5432/store';
    readerThrows = new Set();
    writerCalls = [];
    archiveCalls = [];
    pgIds = new Map();
    pgCreatedAt = new Map();
    pgNullIds = new Set();
  });

  afterEach(() => {
    process.env.UNIFIED_STORE_DUAL_WRITE = savedDualWrite;
    process.env.UNIFIED_STORE_PG_URL = savedPgUrl;
    if (savedArchiveSwitch === undefined) delete process.env.ROOSYNC_DASHBOARD_RECONCILE_ARCHIVE;
    else process.env.ROOSYNC_DASHBOARD_RECONCILE_ARCHIVE = savedArchiveSwitch;
    stopDashboardReconcileDaemon();
    if (existsSync(dashboardsDir)) rmSync(dashboardsDir, { recursive: true, force: true });
  });

  test('not armed → skipped-not-armed, zero IO', async () => {
    // #4131: "not armed" is now the explicit kill-switch — the ABSENCE of the
    // flag means "follow the default", i.e. armed when a PG URL is configured.
    process.env.UNIFIED_STORE_DUAL_WRITE = '0';
    delete process.env.UNIFIED_STORE_PG_URL;
    expect(isDashboardReconcileArmed()).toBe(false);
    writeFileSync(join(dashboardsDir, 'workspace-a.md'), fixture('workspace-a', ['id-1']));
    const result = await reconcileDashboardsFromGDrive({
      dashboardsDir,
      reader: readerDouble as never,
      writer: writerDouble as never,
    });
    expect(result.status).toBe('skipped-not-armed');
    expect(writerCalls).toHaveLength(0);
  });

  test('imports ONLY the missing journal rows of a gap key, with backfill semantics', async () => {
    writeFileSync(join(dashboardsDir, 'workspace-a.md'), fixture('workspace-a', ['id-1', 'id-2', 'id-3']));
    readerViewing('workspace-a', ['id-1', 'id-2']); // id-3 is disk-only
    const result = await reconcileDashboardsFromGDrive({
      dashboardsDir,
      reader: readerDouble as never,
      writer: writerDouble as never,
    });
    expect(result.status).toBe('ok');
    expect(result.keysWithGap).toBe(1);
    expect(result.gapMessages).toBe(1);
    expect(result.alreadyPresent).toBe(2);
    expect(result.reconciled).toBe(1);
    expect(writerCalls).toHaveLength(1);
    expect(writerCalls[0].key).toBe('workspace-a');
    expect(writerCalls[0].messages.map((m) => m.message_id)).toEqual(['id-3']);
    expect(writerCalls[0].opts).toEqual({ backfill: true });
    // Full dashboard row (status content), not a truncated one.
    expect(writerCalls[0].row.content).toContain('status body');
  });

  test('no gap → no writer call', async () => {
    writeFileSync(join(dashboardsDir, 'workspace-a.md'), fixture('workspace-a', ['id-1']));
    readerViewing('workspace-a', ['id-1']);
    const result = await reconcileDashboardsFromGDrive({
      dashboardsDir,
      reader: readerDouble as never,
      writer: writerDouble as never,
    });
    expect(result.keysWithGap).toBe(0);
    expect(writerCalls).toHaveLength(0);
  });

  test('key never backfilled (reader null) → all persisted ids imported', async () => {
    writeFileSync(join(dashboardsDir, 'machine-x.md'), fixture('machine-x', ['id-1', 'id-2']));
    const result = await reconcileDashboardsFromGDrive({
      dashboardsDir,
      reader: readerDouble as never,
      writer: writerDouble as never,
    });
    expect(result.keysWithGap).toBe(1);
    expect(result.gapMessages).toBe(2);
    expect(result.reconciled).toBe(2);
    expect(writerCalls[0].messages).toHaveLength(2);
  });

  test('id-less (pre-v3) messages are skipped and counted, never imported', async () => {
    writeFileSync(join(dashboardsDir, 'workspace-a.md'), fixture('workspace-a', ['id-1'], 2));
    const result = await reconcileDashboardsFromGDrive({
      dashboardsDir,
      reader: readerDouble as never,
      writer: writerDouble as never,
    });
    expect(result.idlessSkipped).toBe(2);
    expect(result.gapMessages).toBe(1); // only id-1
    expect(writerCalls[0].messages.map((m) => m.message_id)).toEqual(['id-1']);
  });

  test('reader failure on one key → that key is not blind-imported, others proceed', async () => {
    writeFileSync(join(dashboardsDir, 'workspace-a.md'), fixture('workspace-a', ['id-1']));
    writeFileSync(join(dashboardsDir, 'workspace-b.md'), fixture('workspace-b', ['id-2']));
    readerThrows.add('workspace-a');
    const result = await reconcileDashboardsFromGDrive({
      dashboardsDir,
      reader: readerDouble as never,
      writer: writerDouble as never,
    });
    expect(result.errors).toBe(1);
    expect(result.failures[0]).toContain('workspace-a.md');
    expect(writerCalls).toHaveLength(1);
    expect(writerCalls[0].key).toBe('workspace-b');
  });

  test('corrupt file (no frontmatter) → counted, pass continues', async () => {
    writeFileSync(join(dashboardsDir, 'workspace-bad.md'), 'no frontmatter here');
    writeFileSync(join(dashboardsDir, 'workspace-ok.md'), fixture('workspace-ok', ['id-1']));
    const result = await reconcileDashboardsFromGDrive({
      dashboardsDir,
      reader: readerDouble as never,
      writer: writerDouble as never,
    });
    expect(result.errors).toBe(1);
    expect(result.parsedKeys).toBe(1);
    expect(writerCalls[0].key).toBe('workspace-ok');
  });

  test('unkeyed files (.bak, DASHBOARD.md, archives) are not scanned', async () => {
    writeFileSync(join(dashboardsDir, 'workspace-a.md.bak'), fixture('workspace-a', ['id-1']));
    writeFileSync(join(dashboardsDir, 'DASHBOARD.md'), fixture('x', ['id-2']));
    const result = await reconcileDashboardsFromGDrive({
      dashboardsDir,
      reader: readerDouble as never,
      writer: writerDouble as never,
    });
    expect(result.filesScanned).toBe(0);
    expect(writerCalls).toHaveLength(0);
  });

  test('BOM + CRLF files parse (same normalization as the tool read path)', async () => {
    const content = fixture('workspace-a', ['id-1']);
    const crlf = content.replace(/\n/g, '\r\n');
    writeFileSync(join(dashboardsDir, 'workspace-a.md'), '﻿' + crlf, 'utf-8');
    const result = await reconcileDashboardsFromGDrive({
      dashboardsDir,
      reader: readerDouble as never,
      writer: writerDouble as never,
    });
    expect(result.parsedKeys).toBe(1);
    expect(result.gapMessages).toBe(1);
  });

  // ─── Archival pass (#3151-D gate — family A heals, family B reported) ──

  test('archival pass: alive-but-absent PG rows get archived (family A hole)', async () => {
    // File shows only id-1 (@2026-09-17); PG still shows id-condensed alive
    // (default old created_at) — the condensation's archived_at never landed.
    writeFileSync(join(dashboardsDir, 'workspace-a.md'), fixture('workspace-a', ['id-1']));
    readerViewing('workspace-a', ['id-1', 'id-condensed']);
    const result = await reconcileDashboardsFromGDrive({
      dashboardsDir,
      reader: readerDouble as never,
      writer: writerDouble as never,
    });
    expect(result.archivedRows).toBe(1);
    expect(archiveCalls).toEqual([{ key: 'workspace-a', ids: ['id-condensed'] }]);
    expect(result.staleFileKeys).toEqual([]);
    expect(result.forkFiles).toEqual([]);
  });

  test('file BEHIND PG (dead mirror, family B) → staleFileKeys, never archived', async () => {
    writeFileSync(join(dashboardsDir, 'workspace-a.md'), fixture('workspace-a', ['id-1']));
    readerViewingRows('workspace-a', [
      { id: 'id-1', createdAt: '2026-09-17T10:00:00Z' },
      // PG holds an append the file never saw — the file is 2+ days behind.
      { id: 'id-newer', createdAt: '2026-09-19T10:00:00Z' },
    ]);
    const result = await reconcileDashboardsFromGDrive({
      dashboardsDir,
      reader: readerDouble as never,
      writer: writerDouble as never,
    });
    expect(result.archivedRows).toBe(0);
    expect(archiveCalls).toHaveLength(0);
    expect(result.staleFileKeys).toEqual(['workspace-a.md']);
  });

  test('GDrive conflict copy ("name (1).md") → forkFiles, never archived', async () => {
    writeFileSync(join(dashboardsDir, 'workspace-a (1).md'), fixture('workspace-a (1)', ['id-1']));
    readerViewing('workspace-a (1)', ['id-1', 'id-condensed']);
    const result = await reconcileDashboardsFromGDrive({
      dashboardsDir,
      reader: readerDouble as never,
      writer: writerDouble as never,
    });
    expect(result.forkFiles).toEqual(['workspace-a (1).md']);
    expect(result.archivedRows).toBe(0);
    expect(archiveCalls).toHaveLength(0);
  });

  test('#4596 conflict copy is never a backfill source — no sync call under the fork key', async () => {
    // Twin-key mechanics: the fork file parses under its fork key, PG knows
    // nothing about that key → every id looked like a gap → the insert pass
    // created/refreshed the PG twin every pass. The fork must be invisible to
    // the whole per-file pass instead.
    writeFileSync(join(dashboardsDir, 'workspace-a.md'), fixture('workspace-a', ['id-1', 'id-2']));
    writeFileSync(join(dashboardsDir, 'workspace-a (1).md'), fixture('workspace-a (1)', ['id-twin']));
    readerViewing('workspace-a', ['id-1']);
    const result = await reconcileDashboardsFromGDrive({
      dashboardsDir,
      reader: readerDouble as never,
      writer: writerDouble as never,
    });
    // Zero writer call under the fork key — the PG twin is neither created
    // nor maintained. Mutant: without the head-of-loop skip, id-twin counts
    // as a gap under the unknown fork key and this assertion fails.
    expect(writerCalls.filter((c) => c.key === 'workspace-a (1)')).toHaveLength(0);
    // Canonical healing intact: id-2 is a real gap, imported exactly once.
    expect(writerCalls).toHaveLength(1);
    expect(writerCalls[0].key).toBe('workspace-a');
    expect(writerCalls[0].messages.map((m) => m.message_id)).toEqual(['id-2']);
    // The fork stays visible to operators.
    expect(result.forkFiles).toEqual(['workspace-a (1).md']);
  });

  test('rows younger than the min age are deferred (racing-append protection)', async () => {
    // Fresh file (message @now); PG alive: id-1 slightly older than the file
    // (gate passes) + a 1 h-old hole — too young for the 24 h default.
    const now = new Date().toISOString();
    // replaceAll: the fixture's FIRST '2026-09-17T10:00:00Z' is the
    // frontmatter lastModified — the message header must move too.
    const freshFile = fixture('workspace-a', ['id-1']).replaceAll('2026-09-17T10:00:00Z', now);
    writeFileSync(join(dashboardsDir, 'workspace-a.md'), freshFile);
    readerViewingRows('workspace-a', [
      { id: 'id-1', createdAt: new Date(Date.now() - 10_000).toISOString() },
      { id: 'young-hole', createdAt: new Date(Date.now() - 3600_000).toISOString() },
    ]);
    const result = await reconcileDashboardsFromGDrive({
      dashboardsDir,
      reader: readerDouble as never,
      writer: writerDouble as never,
    });
    expect(result.archiveTooYoung).toBe(1);
    expect(result.archivedRows).toBe(0);
    expect(archiveCalls).toHaveLength(0);
  });

  test('null message_id rows are never archived (pre-fingerprint rows)', async () => {
    writeFileSync(join(dashboardsDir, 'workspace-a.md'), fixture('workspace-a', ['id-1']));
    readerViewingRows('workspace-a', [
      { id: 'id-1', createdAt: '2026-09-17T10:00:00Z' },
      { id: 'row-null-id', createdAt: '2026-09-16T10:00:00Z', nullId: true },
    ]);
    const result = await reconcileDashboardsFromGDrive({
      dashboardsDir,
      reader: readerDouble as never,
      writer: writerDouble as never,
    });
    expect(result.archivedRows).toBe(0);
    expect(archiveCalls).toHaveLength(0);
    expect(result.staleFileKeys).toEqual([]); // id-less rows are not candidates at all
  });

  test('kill-switch ROOSYNC_DASHBOARD_RECONCILE_ARCHIVE=0 → insert-only, no classification', async () => {
    process.env.ROOSYNC_DASHBOARD_RECONCILE_ARCHIVE = '0';
    writeFileSync(join(dashboardsDir, 'workspace-a.md'), fixture('workspace-a', ['id-1']));
    writeFileSync(join(dashboardsDir, 'workspace-b (1).md'), fixture('workspace-b (1)', ['id-2']));
    readerViewing('workspace-a', ['id-1', 'id-condensed']);
    const result = await reconcileDashboardsFromGDrive({
      dashboardsDir,
      reader: readerDouble as never,
      writer: writerDouble as never,
    });
    expect(result.archivedRows).toBe(0);
    // #4596 — forks are classified by the file scan itself now (they gate the
    // insert pass too), not only by the archival pass behind this kill-switch.
    expect(result.forkFiles).toEqual(['workspace-b (1).md']);
    expect(result.staleFileKeys).toEqual([]);
    expect(archiveCalls).toHaveLength(0);
    // The insert pass keeps running for canonicals; the fork key is skipped at
    // the head of the file loop — never imported, never a twin (#4596).
    expect(result.keysWithGap).toBe(0);
  });

  test('daemon: start is idempotent, stop keeps lastRun readable', async () => {
    vi.useFakeTimers();
    try {
      startDashboardReconcileDaemon({ dashboardsDir });
      expect(getDashboardReconcileStatus().running).toBe(true);
      startDashboardReconcileDaemon({ dashboardsDir }); // duplicate — ignored
      stopDashboardReconcileDaemon();
      const status = getDashboardReconcileStatus();
      expect(status.running).toBe(false);
      expect(status.lastRun).toBeNull(); // never fired (90s initial delay not advanced)
    } finally {
      vi.useRealTimers();
    }
  });

  test('daemon: stop before the first pass leaves no timer armed (#5327)', () => {
    vi.useFakeTimers();
    try {
      startDashboardReconcileDaemon({ dashboardsDir });
      stopDashboardReconcileDaemon();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('roosync-dashboard-reconcile — unreadable source (#4131)', () => {
  // Measured 28/10 on this fleet: `dashboards directory unreadable … UNKNOWN:
  // unknown error, scandir 'G:\…'` failed the WHOLE run every 6 h on every RSM
  // host of a machine. G: is an export/backup source now: a seat without it
  // has nothing to diff FROM, and a DriveFS outage is transient. Both must be
  // a typed skip that says why — never a thrown run.

  let savedDualWrite: string | undefined;
  let savedPgUrl: string | undefined;
  let writerCalls: string[];
  const writerDouble = {
    syncRooSyncDashboard: async (key: string) => {
      writerCalls.push(key);
    },
    archiveRooSyncDashboardMessages: async () => {},
  };
  const dataDir = join(__dirname, '../../../__test-data__');

  beforeEach(() => {
    savedDualWrite = process.env.UNIFIED_STORE_DUAL_WRITE;
    savedPgUrl = process.env.UNIFIED_STORE_PG_URL;
    process.env.UNIFIED_STORE_DUAL_WRITE = '1';
    process.env.UNIFIED_STORE_PG_URL = 'postgres://user:pass@pg.test:5432/store';
    writerCalls = [];
    mkdirSync(dataDir, { recursive: true });
  });

  afterEach(() => {
    process.env.UNIFIED_STORE_DUAL_WRITE = savedDualWrite;
    process.env.UNIFIED_STORE_PG_URL = savedPgUrl;
    stopDashboardReconcileDaemon();
  });

  test('absent dashboards dir (no G: mount) → typed skip, nothing written, no throw', async () => {
    const missing = join(dataDir, 'reconcile-missing-4131');
    if (existsSync(missing)) rmSync(missing, { recursive: true, force: true });
    const result = await reconcileDashboardsFromGDrive({
      dashboardsDir: missing,
      writer: writerDouble as never,
    });
    expect(result.status).toBe('skipped-source-unreadable');
    expect(result.sourceError).toContain('reconcile-missing-4131');
    expect(result.filesScanned).toBe(0);
    expect(result.parsedKeys).toBe(0);
    expect(typeof result.durationMs).toBe('number');
    expect(writerCalls).toHaveLength(0);
  });

  test('a FILE at the dashboards path (ENOTDIR) → same typed skip', async () => {
    const asFile = join(dataDir, 'reconcile-not-a-dir-4131.md');
    writeFileSync(asFile, 'not a dashboard dir');
    const result = await reconcileDashboardsFromGDrive({
      dashboardsDir: asFile,
      writer: writerDouble as never,
    });
    expect(result.status).toBe('skipped-source-unreadable');
    expect(result.sourceError).toContain('reconcile-not-a-dir-4131.md');
    expect(writerCalls).toHaveLength(0);
  });

  test('two consecutive unreadable passes report the skip and build a streak', async () => {
    const missing = join(dataDir, 'reconcile-missing-twice-4131');
    if (existsSync(missing)) rmSync(missing, { recursive: true, force: true });
    const first = await reconcileDashboardsFromGDrive({
      dashboardsDir: missing,
      writer: writerDouble as never,
    });
    const second = await reconcileDashboardsFromGDrive({
      dashboardsDir: missing,
      writer: writerDouble as never,
    });
    expect(first.status).toBe('skipped-source-unreadable');
    expect(second.status).toBe('skipped-source-unreadable');
    expect(second.sourceError).toBe(first.sourceError);
    // The streak is what tells a hiccup from "no G: for a week" (ms#1550 review
    // reserve 2). Relative assertion: the module counter is process-wide.
    expect(second.sourceUnavailable!.consecutivePasses).toBe(
      first.sourceUnavailable!.consecutivePasses + 1
    );
    expect(second.sourceUnavailable!.since).toBe(first.sourceUnavailable!.since);
  });

  test('shouldLogSourceError: one WARN per distinct reason, per process', () => {
    // The dedupe used to be a comment nothing asserted (ms#1550 review,
    // reserve 1) — it is now a pure function with its own guard.
    expect(shouldLogSourceError('G: gone', null)).toBe(true);
    expect(shouldLogSourceError('G: gone', 'G: gone')).toBe(false);
    expect(shouldLogSourceError('G: other failure', 'G: gone')).toBe(true);
  });

  test('source readable again after a skip → the pass runs normally (no sticky skip)', async () => {
    const dir = join(dataDir, 'reconcile-recovered-4131');
    const missing = join(dataDir, 'reconcile-recovered-4131-absent');
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
    if (existsSync(missing)) rmSync(missing, { recursive: true, force: true });
    // 1) skip while the source is absent
    const skipped = await reconcileDashboardsFromGDrive({
      dashboardsDir: missing,
      writer: writerDouble as never,
    });
    expect(skipped.status).toBe('skipped-source-unreadable');
    // 2) the mount comes back — the same process must reconcile again
    mkdirSync(dir, { recursive: true });
    const result = await reconcileDashboardsFromGDrive({
      dashboardsDir: dir,
      writer: writerDouble as never,
    });
    expect(result.status).toBe('ok');
    expect(result.sourceError).toBeUndefined();
    expect(result.sourceUnavailable).toBeUndefined(); // streak reset
    expect(result.filesScanned).toBe(0);
  });
});

describe('extractPersistedMessageIds', () => {
  test('collects [msg:] ids only — [reply-to:] and bare headers excluded', () => {
    const content = [
      '## Intercom',
      '',
      '### [t1] m|w',
      '',
      '[msg: abc]',
      '[reply-to: xyz]',
      '',
      'body',
      '',
      '### [t2] m|w',
      '',
      'no id line',
      '',
    ].join('\n');
    const ids = extractPersistedMessageIds(content);
    expect(ids.size).toBe(1);
    expect(ids.has('abc')).toBe(true);
    expect(ids.has('xyz')).toBe(false);
  });
});
