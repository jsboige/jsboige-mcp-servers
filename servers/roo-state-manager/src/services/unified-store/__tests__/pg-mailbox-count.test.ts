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

/**
 * Semantic oracle — the SQL verdict, written out a second time in JS and
 * checked against the AUTHORITATIVE predicates (perReaderStatus +
 * matchesRecipient) on a corpus that exercises every branch.
 *
 * Why this is needed: the tests above assert the query TEXT. A shape test
 * passes on a query whose CASE is subtly wrong (e.g. testing the broadcast
 * branch against 'all' instead of the machine id, or normalizing the
 * workspace half of read_by_workspace, which canonicalizeFullId keeps
 * verbatim). There is no Docker on the review seat, so no real Postgres: this
 * second, independently written implementation is the executable spec the
 * aggregate was written against.
 *
 * The mirror answers the ONE question the aggregate answers — "is this row
 * unread for this reader?" — because that is the side the query counts; read
 * is its complement, exactly as the row-counting path divides the rows.
 *
 * Branch by branch (see PgUnifiedStoreReader.countRooSyncMailbox):
 *   broadcast  → read_by holds the canonical machine ⇒ read; a present
 *                non-empty read_by without it ⇒ unread; NULL/[] read_by ⇒
 *                global status ('unread' ⇔ status = 'unread');
 *   machine-wide (to_workspace empty), workspace reader →
 *                entry `${machine}:${workspaceId}` present ⇒ read;
 *                read_by_workspace non-empty without it ⇒ unread (#3960);
 *                nothing tracked ⇒ the global status, which perReaderStatus
 *                answers as 'unread' for any status but 'read';
 *   machine-wide, workspace-less reader → unread ⇔ status = 'unread';
 *   targeted   → unread ⇔ status = 'unread';
 *   recipient  → to_workspace empty ⇒ visible; else basename+lowercase of
 *                the stored workspace equals the reader's normalized one.
 */
import { matchesRecipient, perReaderStatus } from '../../../utils/message-helpers.js';

type Row = {
  to_machine: string;
  to_workspace: string;
  status: string;
  read_by: string[] | null;
  read_by_workspace: string[] | null;
};

/** Executable mirror of the SQL CASE (second, independent implementation). */
function sqlIsUnread(row: Row, machineId: string, workspaceId?: string): boolean {
  const isBroadcast = row.to_machine === 'all' || row.to_machine === 'All';
  const isMachineWide = !isBroadcast && !row.to_workspace;

  if (isBroadcast) {
    // NULL and [] are the legacy shape: mapRowToMessage drops an empty array,
    // so perReaderStatus sees `undefined` and answers null -> global status.
    if (row.read_by == null || row.read_by.length === 0) return row.status === 'unread';
    return !row.read_by.includes(machineId);                    // NOT (@> [machine])
  }
  if (isMachineWide) {
    if (!workspaceId) return row.status === 'unread';            // $2 IS NULL
    if (row.read_by_workspace == null) return row.status !== 'read';
    const entry = `${machineId}:${workspaceId}`;                 // verbatim ws half
    if (row.read_by_workspace.includes(entry)) return false;      // read
    if (row.read_by_workspace.length > 0) return true;           // #3960 unread
    return row.status !== 'read';                                // legacy global
  }
  return row.status === 'unread';                                // targeted
}

/** Executable mirror of the recipient predicate. */
function sqlRecipientVisible(row: Row, machineId: string, workspaceId?: string): boolean {
  if (row.to_machine === 'all' || row.to_machine === 'All') {
    // matchesRecipient('all'|'All') is true, but the row is reconstructed as
    // `all:<ws>` when to_workspace is set, and that string is NOT the literal
    // broadcast — it parses to machine "all" and matches no local machine.
    return !row.to_workspace;
  }
  if (row.to_machine !== machineId) return false;               // ANY($1)
  if (!row.to_workspace) return true;                           // machine-wide
  if (!workspaceId) return false;                               // $2 IS NULL
  // normalizeWorkspaceId = path.basename, which drops trailing separators.
  const basename = (v: string) =>
    v.replace(/\\/g, '/').replace(/\/+$/, '').split('/').pop()!.toLowerCase();
  return basename(row.to_workspace) === basename(workspaceId);
}

function jsVerdict(row: Row, machineId: string, workspaceId?: string): string | null {
  const to = row.to_workspace ? `${row.to_machine}:${row.to_workspace}` : row.to_machine;
  if (!matchesRecipient(to, machineId, workspaceId)) return null;
  // Same projection as mapRowToMessage (roosync-channel-read.ts): empty
  // read_by / read_by_workspace are DROPPED, not passed through as []. Passing
  // [] straight to perReaderStatus is exactly how the broadcast legacy row
  // escaped the oracle once already.
  const message: Parameters<typeof perReaderStatus>[0] = { to, status: row.status };
  if (row.read_by && row.read_by.length > 0) message.read_by = row.read_by;
  if (row.read_by_workspace && row.read_by_workspace.length > 0) {
    message.read_by_workspace = row.read_by_workspace;
  }
  return perReaderStatus(message, machineId, workspaceId) ?? row.status;
}

describe('#4731 lever 3 (a) — semantic oracle vs perReaderStatus/matchesRecipient', () => {
  const corpus: Array<[string, Row]> = [
    ['targeted unread', { to_machine: 'myia-web2', to_workspace: '', status: 'unread', read_by: [], read_by_workspace: [] }],
    ['targeted read', { to_machine: 'myia-web2', to_workspace: '', status: 'read', read_by: [], read_by_workspace: [] }],
    ['broadcast read here', { to_machine: 'all', to_workspace: '', status: 'unread', read_by: ['myia-web2'], read_by_workspace: [] }],
    ['broadcast read elsewhere', { to_machine: 'all', to_workspace: '', status: 'unread', read_by: ['myia-po-2025'], read_by_workspace: [] }],
    ['broadcast legacy null read_by, global read', { to_machine: 'all', to_workspace: '', status: 'read', read_by: null, read_by_workspace: [] }],
    ['broadcast legacy null read_by, global unread', { to_machine: 'All', to_workspace: '', status: 'unread', read_by: null, read_by_workspace: [] }],
    // The shape the merged write path actually produces for a pre-#629 read:
    // mapRowToMessage drops [], perReaderStatus returns null, the count reads
    // the GLOBAL status. JSONB NOT NULL DEFAULT '[]' makes this the common case,
    // not an exotic one.
    ['broadcast empty read_by, global read', { to_machine: 'all', to_workspace: '', status: 'read', read_by: [], read_by_workspace: [] }],
    ['broadcast empty read_by, global unread', { to_machine: 'all', to_workspace: '', status: 'unread', read_by: [], read_by_workspace: [] }],
    // A broadcast carrying a workspace half is not the literal 'all':
    // parseMachineWorkspace('all:ws').machineId !== the local machine, so
    // matchesRecipient rejects it for every reader.
    ['broadcast with a workspace half', { to_machine: 'all', to_workspace: 'roo-extensions', status: 'unread', read_by: [], read_by_workspace: [] }],
    ['machine-wide read by a DIFFERENT machine same workspace', { to_machine: 'myia-web2', to_workspace: '', status: 'unread', read_by: [], read_by_workspace: ['myia-ai-01:roo-extensions'] }],
    ['broadcast global read but not this machine', { to_machine: 'all', to_workspace: '', status: 'read', read_by: ['myia-ai-01'], read_by_workspace: [] }],
    ['machine-wide read by this workspace', { to_machine: 'myia-web2', to_workspace: '', status: 'unread', read_by: [], read_by_workspace: ['myia-web2:roo-extensions'] }],
    ['machine-wide read by another workspace', { to_machine: 'myia-web2', to_workspace: '', status: 'unread', read_by: [], read_by_workspace: ['myia-web2:vllm'] }],
    // Discriminating row for the #3960 branch: the global status is 'read'
    // (a legacy/workspace-less reader flipped it) but ANOTHER workspace is
    // tracked, so perReaderStatus returns 'unread' for THIS reader. Falling
    // back to the global status here hides the row from every other workspace
    // of the machine — the exact divergence #3960 exists to forbid.
    ['machine-wide global read, another workspace tracked', { to_machine: 'myia-web2', to_workspace: '', status: 'read', read_by: [], read_by_workspace: ['myia-web2:vllm'] }],
    ['machine-wide legacy no ws, global read', { to_machine: 'myia-web2', to_workspace: '', status: 'read', read_by: [], read_by_workspace: [] }],
    ['machine-wide legacy no ws, global unread', { to_machine: 'myia-web2', to_workspace: '', status: 'unread', read_by: [], read_by_workspace: [] }],
    ['machine-wide null read_by_workspace, global read', { to_machine: 'myia-web2', to_workspace: '', status: 'read', read_by: [], read_by_workspace: null }],
    ['ws-targeted same workspace unread', { to_machine: 'myia-web2', to_workspace: 'roo-extensions', status: 'unread', read_by: [], read_by_workspace: [] }],
    ['ws-targeted same workspace read', { to_machine: 'myia-web2', to_workspace: 'roo-extensions', status: 'read', read_by: [], read_by_workspace: [] }],
    ['ws-targeted other workspace', { to_machine: 'myia-web2', to_workspace: 'vllm', status: 'unread', read_by: [], read_by_workspace: [] }],
    ['ws-targeted other machine', { to_machine: 'myia-ai-01', to_workspace: '', status: 'unread', read_by: [], read_by_workspace: [] }],
    ['ws-targeted path-shaped, same basename', { to_machine: 'myia-web2', to_workspace: 'C:\\dev\\Roo-Extensions', status: 'unread', read_by: [], read_by_workspace: [] }],
    // path.basename drops trailing separators; the SQL basename must too.
    ['ws-targeted trailing separator, same workspace', { to_machine: 'myia-web2', to_workspace: 'roo-extensions/', status: 'unread', read_by: [], read_by_workspace: [] }],
    // `status` is TEXT with no CHECK (migrations/002): only the type union and
    // the write paths keep live rows to read/unread. The row-counting path
    // files ANY verdict but 'unread' under read, so the SQL must too — one row
    // per branch where the global status is what decides.
    ['targeted third status', { to_machine: 'myia-web2', to_workspace: 'roo-extensions', status: 'purged', read_by: [], read_by_workspace: [] }],
    ['broadcast null read_by, third status', { to_machine: 'all', to_workspace: '', status: 'purged', read_by: null, read_by_workspace: [] }],
    ['broadcast empty read_by, third status', { to_machine: 'All', to_workspace: '', status: 'purged', read_by: [], read_by_workspace: [] }],
    ['machine-wide nothing tracked, third status', { to_machine: 'myia-web2', to_workspace: '', status: 'purged', read_by: [], read_by_workspace: [] }],
    ['machine-wide null read_by_workspace, third status', { to_machine: 'myia-web2', to_workspace: '', status: 'purged', read_by: [], read_by_workspace: null }],
    ['machine-wide another workspace tracked, third status', { to_machine: 'myia-web2', to_workspace: '', status: 'purged', read_by: [], read_by_workspace: ['myia-web2:vllm'] }],
  ];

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
