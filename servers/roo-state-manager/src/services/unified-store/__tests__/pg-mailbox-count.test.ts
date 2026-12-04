/**
 * roo-extensions#4731 lever 3 (step a) — the inbox COUNT is an aggregate.
 *
 * `getFilteredCount` only needs three numbers, but `countChannelInboxFromPg`
 * fetched the recipient's whole live mailbox (`getRooSyncMailbox`, no
 * LIMIT/OFFSET) and counted rows in JS. On a seat with a few hundred live
 * rows that is the same cost class as the read the issue measures: the volume
 * per call, not the SQL latency (15-17 ms measured by ai-01 on 14/11).
 *
 * These tests pin the replacement: a single COUNT(*) FILTER query whose
 * unread verdict reproduces `perReaderStatus` branch for branch — broadcast
 * (read_by per machine), machine-wide (read_by_workspace with the legacy
 * global-status fallback), targeted (global status) — and whose recipient
 * predicate reproduces `matchesRecipient`. It counts the UNREAD side, the
 * only verdict the row-counting path files there; read is the complement.
 *
 * The three pre-existing per-reader count tests in roosync-channel-read.test.ts
 * keep exercising the ROW-COUNTING fallback (their double has no aggregate
 * method). The aggregate's parity is pinned separately: by the semantic oracle
 * below, and by a wrapper test proving countChannelInboxFromPg actually takes
 * the aggregate path — a count test that silently used the fallback would
 * prove nothing about the SQL.
 */

import { describe, test, expect, vi, beforeEach } from 'vitest';

const mockQuery = vi.fn().mockResolvedValue({ rows: [] });
const mockConnect = vi.fn().mockResolvedValue({ query: mockQuery, release: vi.fn() });
const mockPool = { on: vi.fn(), connect: mockConnect, query: mockQuery, end: vi.fn() };

vi.mock('pg', () => ({ default: { Pool: vi.fn(() => mockPool) } }));

import { PgUnifiedStoreReader } from '../PgUnifiedStoreReader.js';
import { countChannelInboxFromPg } from '../roosync-channel-read.js';

function newReader(): PgUnifiedStoreReader {
  return new PgUnifiedStoreReader({ connectionString: 'postgres://t:t@localhost:5432/x' });
}

/** The mailbox-aggregate call, i.e. the one SELECT ... FROM roosync_messages. */
function aggregateCall() {
  const call = mockQuery.mock.calls.find((c) =>
    String(c[0]).includes('FROM roosync_messages')
  );
  expect(call).toBeDefined();
  return call!;
}

describe('#4731 lever 3 (a) — countRooSyncMailbox aggregate', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockConnect.mockResolvedValue({ query: mockQuery, release: vi.fn() });
    mockQuery.mockResolvedValue({ rows: [{ total: '3', unread: '2', read: '1' }] });
  });

  test('returns the aggregate numbers, and never fetches message rows', async () => {
    const reader = newReader();
    const counts = await reader.countRooSyncMailbox('myia-web2', 'roo-extensions');

    expect(counts).toEqual({ total: 3, unread: 2, read: 1 });
    const [sql] = aggregateCall();
    expect(String(sql)).toContain('COUNT(*)');
    // A count must not select the body, nor map rows back to messages.
    expect(String(sql)).not.toContain('body');
    expect(String(sql)).not.toContain('SELECT *');
  });

  test('same live set and recipient candidate clause as the mailbox read (index parity)', async () => {
    const reader = newReader();
    await reader.countRooSyncMailbox('myia-web2', 'roo-extensions');

    const [sql, params] = aggregateCall();
    expect(String(sql)).toContain("status <> 'archived'");
    expect(String(sql)).toContain('destroyed_at IS NULL');
    // Array-shaped candidate clause — idx_roosync_messages_mailbox_live
    // (migrations/011) serves it; the OR form degraded every plan. The
    // predicate itself must stay array-shaped: `to_machine IN (` may only
    // appear inside the status CASE (broadcast branch test), never as the
    // recipient clause.
    expect(String(sql)).toContain('to_machine = ANY($1::text[])');
    // Slice from the table, not from "WHERE": the FILTER(WHERE NOT (...))
    // above the FROM would otherwise be included in the slice.
    const whereClause = String(sql).slice(String(sql).indexOf('FROM roosync_messages'));
    expect(whereClause).not.toContain('to_machine IN (');
    expect(params).toEqual([['myia-web2', 'all', 'All'], 'roo-extensions', 'roo-extensions', 'myia-web2']);
  });

  test('reproduces the three perReaderStatus branches in SQL (#629, #3960)', async () => {
    const reader = newReader();
    await reader.countRooSyncMailbox('myia-web2', 'roo-extensions');
    const sql = String(aggregateCall()[0]);

    // Broadcast: read_by decides per machine; a NULL read_by falls back to the
    // global status (migrations/005 makes it NOT NULL, the CASE keeps the
    // historical null branch explicit).
    expect(sql).toContain('read_by');
    // Broadcast with NULL or '[]' read_by is the LEGACY shape: mapRowToMessage
    // only sets read_by when non-empty, so the JS verdict falls back to the
    // global status.
    expect(sql).toContain('jsonb_array_length(read_by) = 0');
    // Machine-wide: this workspace in read_by_workspace => read ...
    expect(sql).toContain('read_by_workspace');
    // ... ANY workspace tracked but not this one => unread (#3960) ...
    expect(sql).toContain('jsonb_array_length');
    // ... nothing tracked => the global status, which perReaderStatus answers
    // as 'unread' for anything but 'read'. The query counts the UNREAD side —
    // the only verdict the row-counting path files there — and takes read as
    // the complement; `status <> 'read'` is that legacy arm on its unread face.
    // (Pinning it matters: the column is TEXT with no CHECK, migrations/002,
    // so a status outside the type union must be filed the way the JS files
    // it, not the way "not read" would file it.)
    expect(sql).toContain("status = 'unread'");
    expect(sql).toContain("status <> 'read'");
    expect(sql).toContain('COUNT(*) FILTER (WHERE NOT (');
    // Targeted rows keep the global status.
    expect(sql).toContain('CASE');
  });

  test('workspace-less reader: machine-wide rows keep the global status (perReaderStatus returns null)', async () => {
    const reader = newReader();
    await reader.countRooSyncMailbox('myia-web2', undefined);
    const [sql, params] = aggregateCall();

    // No workspace binds when the caller is machine-wide; the canonical
    // machine id is still bound for the broadcast branch.
    expect(params).toEqual([['myia-web2', 'all', 'All'], null, null, 'myia-web2']);
    // The per-workspace branch is gated on $2 being NULL, never evaluated on
    // a null workspace.
    expect(sql).toContain('$2::text IS NULL');
  });

  test('failure propagates (the wrapper turns it into the null fallback contract)', async () => {
    mockQuery.mockImplementation(async (text: unknown) => {
      if (String(text).includes('FROM roosync_messages')) throw new Error('PG down');
      return { rows: [] };
    });
    const reader = newReader();
    await expect(reader.countRooSyncMailbox('myia-web2', 'roo-extensions')).rejects.toThrow('PG down');
  });

  test('the wrapper TAKES the aggregate path — never enumerates rows', async () => {
    // The pre-existing count tests use a double without this method, so they
    // exercise the row-counting fallback. This is the proof that the production
    // path reaches the SQL at all. Production hands the machine and the
    // workspace SEPARATELY (tools/roosync/read.ts splits a composite
    // `workspace` argument before getFilteredCount is called).
    const count = vi.fn().mockResolvedValue({ total: 7, unread: 3, read: 4 });
    const getMailbox = vi.fn().mockRejectedValue(new Error('rows must not be fetched'));
    const reader = {
      isNull: () => false,
      getRooSyncMailbox: getMailbox,
      countRooSyncMailbox: count,
    } as unknown as Parameters<typeof countChannelInboxFromPg>[0];

    const counts = await countChannelInboxFromPg(reader, 'myia-web2', 'roo-extensions');

    expect(counts).toEqual({ total: 7, unread: 3, read: 4 });
    expect(count).toHaveBeenCalledWith('myia-web2', 'roo-extensions');
    expect(getMailbox).not.toHaveBeenCalled();
  });

  test('a legacy short machine id stays on the aggregate, bound canonically', async () => {
    const count = vi.fn().mockResolvedValue({ total: 1, unread: 1, read: 0 });
    const getMailbox = vi.fn().mockRejectedValue(new Error('rows must not be fetched'));
    const reader = {
      isNull: () => false,
      getRooSyncMailbox: getMailbox,
      countRooSyncMailbox: count,
    } as unknown as Parameters<typeof countChannelInboxFromPg>[0];

    const counts = await countChannelInboxFromPg(reader, 'po-2024', 'roo-extensions');

    expect(counts).toEqual({ total: 1, unread: 1, read: 0 });
    expect(count).toHaveBeenCalledWith('myia-po-2024', 'roo-extensions');
    expect(getMailbox).not.toHaveBeenCalled();
  });

  test('a composite id or a broadcast word keeps the row-counting path', async () => {
    // matchesRecipient compares the RAW id (alias lookup, never split), so with
    // such an id the row-counting path — and the inbox LIST the same reader
    // gets — see no machine-addressed row. The aggregate binds the PARSED
    // machine and would count those rows: a count above the list. Parity wins
    // over the aggregate for these ids.
    for (const machineId of ['myia-web2:roo-extensions', 'myia-web2:', 'all', 'All']) {
      const count = vi.fn().mockResolvedValue({ total: 9, unread: 9, read: 0 });
      const getMailbox = vi.fn().mockResolvedValue([]);
      const reader = {
        isNull: () => false,
        getRooSyncMailbox: getMailbox,
        countRooSyncMailbox: count,
      } as unknown as Parameters<typeof countChannelInboxFromPg>[0];

      const counts = await countChannelInboxFromPg(reader, machineId, 'roo-extensions');

      expect(counts, machineId).toEqual({ total: 0, unread: 0, read: 0 });
      expect(count, machineId).not.toHaveBeenCalled();
      expect(getMailbox, machineId).toHaveBeenCalledTimes(1);
    }
  });
});

import {
  MAILBOX_ORACLE_CORPUS,
  sqlIsUnread,
  sqlRecipientVisible,
  jsVerdict,
} from './mailbox-oracle.fixture.js';

describe('#4731 lever 3 (a) — semantic oracle vs perReaderStatus/matchesRecipient', () => {
  const corpus = MAILBOX_ORACLE_CORPUS;
  test('every row agrees with the authoritative predicates (workspace reader)', () => {
    for (const [label, row] of corpus) {
      const expected = jsVerdict(row, 'myia-web2', 'roo-extensions');
      const visible = sqlRecipientVisible(row, 'myia-web2', 'roo-extensions');
      expect({ label, visible }).toEqual({ label, visible: expected !== null });
      if (expected !== null) {
        expect({ label, unread: sqlIsUnread(row, 'myia-web2', 'roo-extensions') })
          .toEqual({ label, unread: expected === 'unread' });
      }
    }
  });

  test('every row agrees with the authoritative predicates (workspace-less reader)', () => {
    for (const [label, row] of corpus) {
      const expected = jsVerdict(row, 'myia-web2', undefined);
      const visible = sqlRecipientVisible(row, 'myia-web2', undefined);
      expect({ label, visible }).toEqual({ label, visible: expected !== null });
      if (expected !== null) {
        expect({ label, unread: sqlIsUnread(row, 'myia-web2', undefined) })
          .toEqual({ label, unread: expected === 'unread' });
      }
    }
  });

  test('the aggregate counts equal the JS counts on the same corpus', () => {
    for (const ws of ['roo-extensions', undefined] as const) {
      const visible = corpus.filter(([, r]) => sqlRecipientVisible(r, 'myia-web2', ws));
      const bySql = { total: 0, unread: 0, read: 0 };
      for (const [, row] of visible) {
        bySql.total++;
        if (sqlIsUnread(row, 'myia-web2', ws)) bySql.unread++;
        else bySql.read++;
      }
      const byJs = { total: 0, unread: 0, read: 0 };
      for (const [, row] of corpus) {
        const verdict = jsVerdict(row, 'myia-web2', ws);
        if (verdict === null) continue;
        byJs.total++;
        if (verdict === 'unread') byJs.unread++;
        else byJs.read++;
      }
      expect({ ws, bySql }).toEqual({ ws, bySql: byJs });
      // The corpus must actually be discriminating, or this test proves nothing.
      expect(bySql.total).toBeGreaterThan(0);
      expect(bySql.unread).toBeGreaterThan(0);
      expect(bySql.read).toBeGreaterThan(0);
    }
  });
});
