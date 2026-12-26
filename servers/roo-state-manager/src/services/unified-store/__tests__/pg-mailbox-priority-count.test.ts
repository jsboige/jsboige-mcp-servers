/**
 * roo-extensions#5431 volet 2 (a) — the UNREAD priority breakdown is an aggregate.
 *
 * The notification footer needs three numbers every minute: the unread count
 * and the URGENT/HIGH counts among the unread. The background tick used to
 * read a page of 1,000 unread rows and count them in JS: a cost proportional
 * to the backlog, and above 1,000 unread a LOWER bound, not the truth.
 *
 * These tests pin the replacement, next to the #4731 count they extend:
 * - `countRooSyncMailbox(machine, workspace, { withPriority: true })` answers
 *   the breakdown in ONE row. The verdict is written once, in a MATERIALIZED
 *   CTE (a CTE merged into its parent is evaluated once per reference); the
 *   candidate clause and the verdict are the count's own text, so the numbers
 *   agree with the list the same reader gets.
 * - the legacy call (no flag) keeps its exact SQL and its exact return shape —
 *   the #4731 tests in pg-mailbox-count.test.ts stay the proof of that path.
 * - `countChannelUnreadPrioritiesFromPg` takes the aggregate path, and says
 *   "unknown" (falls to the row-counting path) when a double predates the
 *   breakdown: an undefined priority count is never read as zero.
 */

import { describe, test, expect, vi, beforeEach } from 'vitest';

const mockQuery = vi.fn().mockResolvedValue({ rows: [] });
const mockConnect = vi.fn().mockResolvedValue({ query: mockQuery, release: vi.fn() });
const mockPool = { on: vi.fn(), connect: mockConnect, query: mockQuery, end: vi.fn() };

vi.mock('pg', () => ({ default: { Pool: vi.fn(() => mockPool) } }));

import { PgUnifiedStoreReader } from '../PgUnifiedStoreReader.js';
import { countChannelUnreadPrioritiesFromPg } from '../roosync-channel-read.js';
import type { RooSyncMessageRow } from '../types.js';

function newReader(): PgUnifiedStoreReader {
  return new PgUnifiedStoreReader({ connectionString: 'postgres://t:t@localhost:5432/x' });
}

/** The mailbox-aggregate call, i.e. the one SELECT ... FROM roosync_messages. */
function aggregateCall(): [unknown, unknown] {
  const call = mockQuery.mock.calls.find((c) =>
    String(c[0]).includes('FROM roosync_messages')
  );
  expect(call).toBeDefined();
  return call as unknown as [unknown, unknown];
}

function occurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

function sampleRow(overrides?: Partial<RooSyncMessageRow>): RooSyncMessageRow {
  return {
    id: 'msg-20260818T100000-aaaaaa',
    thread_id: null,
    from_machine: 'myia-po-2023',
    from_workspace: 'roo-extensions',
    to_machine: 'myia-web2',
    to_workspace: 'roo-extensions',
    subject: '[TASK] test',
    body: '',
    priority: 'MEDIUM',
    status: 'unread',
    tags: [],
    attachment_refs: [],
    created_at: '2026-08-18T10:00:00.000Z',
    reply_to: null,
    read_by: [],
    read_by_workspace: [],
    options: {},
    ...overrides,
  };
}

describe('#5431 volet 2 (a) — countRooSyncMailbox({ withPriority: true })', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockConnect.mockResolvedValue({ query: mockQuery, release: vi.fn() });
    mockQuery.mockResolvedValue({ rows: [{ total: '1200', unread: '1200', read: '0', urgent: '3', high: '2' }] });
  });

  test('answers total/unread/read and the UNREAD-scoped breakdown in one row', async () => {
    const reader = newReader();
    const counts = await reader.countRooSyncMailbox('myia-web2', 'roo-extensions', { withPriority: true });

    expect(counts).toEqual({ total: 1200, unread: 1200, read: 0, urgent: 3, high: 2 });
    // ONE mailbox query (the reader's init verifies the pool first).
    const mailboxCalls = mockQuery.mock.calls.filter((c) =>
      String(c[0]).includes('FROM roosync_messages')
    );
    expect(mailboxCalls).toHaveLength(1);
  });

  test('the verdict is written ONCE, in a MATERIALIZED CTE', async () => {
    const reader = newReader();
    await reader.countRooSyncMailbox('myia-web2', 'roo-extensions', { withPriority: true });
    const [sqlRaw] = aggregateCall();
    const sql = String(sqlRaw);

    expect(sql).toContain('WITH mailbox AS MATERIALIZED (');
    // One instance of the verdict text: its broadcast branch names read_by
    // exactly once per instance.
    expect(occurrences(sql, 'jsonb_array_length(read_by) = 0')).toBe(1);
    // The outer query reads the stored verdict, never the verdict expression.
    expect(sql).toContain('COUNT(*) FILTER (WHERE unread)::int AS unread');
    expect(sql).toContain('COUNT(*) FILTER (WHERE NOT unread)::int AS read');
    expect(sql).toContain("COUNT(*) FILTER (WHERE unread AND priority = 'URGENT')::int AS urgent");
    expect(sql).toContain("COUNT(*) FILTER (WHERE unread AND priority = 'HIGH')::int AS high");
    expect(sql.trimEnd().endsWith('FROM mailbox')).toBe(true);
  });

  test('same live set and recipient clause as the count, and no body', async () => {
    const reader = newReader();
    await reader.countRooSyncMailbox('myia-web2', 'roo-extensions', { withPriority: true });

    const [sqlRaw, params] = aggregateCall();
    const sql = String(sqlRaw);
    expect(sql).toContain("status <> 'archived'");
    expect(sql).toContain('destroyed_at IS NULL');
    expect(sql).toContain('to_machine = ANY($1::text[])');
    expect(sql).not.toContain('body');
    expect(sql).not.toContain('SELECT *');
    // The bound values are the count's ($1 candidate clause, $2/$3 the
    // reader workspace, $4 the canonical machine).
    expect(params).toEqual([['myia-web2', 'all', 'All'], 'roo-extensions', 'roo-extensions', 'myia-web2']);
  });

  test('workspace-less reader binds the same NULLs as the count', async () => {
    const reader = newReader();
    await reader.countRooSyncMailbox('myia-web2', undefined, { withPriority: true });
    const [sqlRaw, params] = aggregateCall();
    expect(params).toEqual([['myia-web2', 'all', 'All'], null, null, 'myia-web2']);
    expect(String(sqlRaw)).toContain('$2::text IS NULL');
  });

  test('the legacy call (no flag) keeps its exact SQL and its exact return shape', async () => {
    mockQuery.mockResolvedValue({ rows: [{ total: '1200', unread: '1200', read: '0', urgent: '3', high: '2' }] });
    const reader = newReader();
    const counts = await reader.countRooSyncMailbox('myia-web2', 'roo-extensions');

    // No urgent/high key at all: `toEqual` is strict about missing keys.
    expect(counts).toEqual({ total: 1200, unread: 1200, read: 0 });
    const [sqlRaw] = aggregateCall();
    const sql = String(sqlRaw);
    expect(sql).not.toContain('priority');
    expect(sql).not.toContain('MATERIALIZED');
    expect(sql).toContain('COUNT(*) FILTER (WHERE NOT (');
    expect(sql.trimStart().startsWith('SELECT COUNT(*)::int AS total')).toBe(true);
  });

  test('a missing row answers zeros, never undefined counts', async () => {
    mockQuery.mockResolvedValue({ rows: [] });
    const reader = newReader();
    const counts = await reader.countRooSyncMailbox('myia-web2', 'roo-extensions', { withPriority: true });
    expect(counts).toEqual({ total: 0, unread: 0, read: 0, urgent: 0, high: 0 });
  });

  test('failure propagates (the wrapper turns it into the null fallback contract)', async () => {
    mockQuery.mockImplementation(async (text: unknown) => {
      if (String(text).includes('FROM roosync_messages')) throw new Error('PG down');
      return { rows: [] };
    });
    const reader = newReader();
    await expect(
      reader.countRooSyncMailbox('myia-web2', 'roo-extensions', { withPriority: true })
    ).rejects.toThrow('PG down');
  });
});

describe('#5431 volet 2 (a) — countChannelUnreadPrioritiesFromPg', () => {
  /** The same six rows for every path: the three must agree. */
  const rows: RooSyncMessageRow[] = [
    sampleRow({ id: 'u1', priority: 'URGENT', status: 'unread' }),
    sampleRow({ id: 'u2', priority: 'HIGH', status: 'unread' }),
    sampleRow({ id: 'u3', priority: 'URGENT', status: 'read' }),
    // Machine-wide: this workspace in read_by_workspace => read for it.
    sampleRow({ id: 'u4', to_workspace: '', priority: 'URGENT', status: 'unread', read_by_workspace: ['myia-web2:roo-extensions'] }),
    // Machine-wide: another workspace tracked, not this one => unread (#3960).
    sampleRow({ id: 'u5', to_workspace: '', priority: 'URGENT', status: 'unread', read_by_workspace: ['myia-web2:other'] }),
    // Addressed to another workspace: not this reader's.
    sampleRow({ id: 'u6', to_workspace: 'other', priority: 'URGENT', status: 'unread' }),
  ];

  test('takes the aggregate path — asks for the breakdown, never fetches rows', async () => {
    const count = vi.fn().mockResolvedValue({ total: 1200, unread: 1200, read: 0, urgent: 3, high: 2 });
    const getMailbox = vi.fn().mockRejectedValue(new Error('rows must not be fetched'));
    const reader = {
      isNull: () => false,
      getRooSyncMailbox: getMailbox,
      countRooSyncMailbox: count,
    } as unknown as Parameters<typeof countChannelUnreadPrioritiesFromPg>[0];

    const counts = await countChannelUnreadPrioritiesFromPg(reader, 'myia-web2', 'roo-extensions');

    expect(counts).toEqual({ unread: 1200, urgent: 3, high: 2 });
    expect(count).toHaveBeenCalledTimes(1);
    expect(count).toHaveBeenCalledWith('myia-web2', 'roo-extensions', { withPriority: true });
    expect(getMailbox).not.toHaveBeenCalled();
  });

  test('a legacy short machine id stays on the aggregate, bound canonically', async () => {
    const count = vi.fn().mockResolvedValue({ total: 1, unread: 1, read: 0, urgent: 1, high: 0 });
    const getMailbox = vi.fn().mockRejectedValue(new Error('rows must not be fetched'));
    const reader = {
      isNull: () => false,
      getRooSyncMailbox: getMailbox,
      countRooSyncMailbox: count,
    } as unknown as Parameters<typeof countChannelUnreadPrioritiesFromPg>[0];

    const counts = await countChannelUnreadPrioritiesFromPg(reader, 'po-2024', 'roo-extensions');

    expect(counts).toEqual({ unread: 1, urgent: 1, high: 0 });
    expect(count).toHaveBeenCalledWith('myia-po-2024', 'roo-extensions', { withPriority: true });
  });

  test('a double without the breakdown is not read as "zero urgent": the rows are counted', async () => {
    // The method is on IUnifiedStoreReader, but several doubles are cast, not
    // typed. The legacy shape ({total, unread, read}) means "unknown".
    const count = vi.fn().mockResolvedValue({ total: 6, unread: 6, read: 0 });
    const getMailbox = vi.fn().mockResolvedValue(rows);
    const reader = {
      isNull: () => false,
      getRooSyncMailbox: getMailbox,
      countRooSyncMailbox: count,
    } as unknown as Parameters<typeof countChannelUnreadPrioritiesFromPg>[0];

    const counts = await countChannelUnreadPrioritiesFromPg(reader, 'myia-web2', 'roo-extensions');

    expect(counts).toEqual({ unread: 3, urgent: 2, high: 1 });
    expect(getMailbox).toHaveBeenCalledWith('myia-web2', { bodyChars: 0 });
  });

  test('a reader without the aggregate method counts the rows (perReaderStatus verdict)', async () => {
    const getMailbox = vi.fn().mockResolvedValue(rows);
    const reader = {
      isNull: () => false,
      getRooSyncMailbox: getMailbox,
    } as unknown as Parameters<typeof countChannelUnreadPrioritiesFromPg>[0];

    const counts = await countChannelUnreadPrioritiesFromPg(reader, 'myia-web2', 'roo-extensions');

    // u1 (unread, URGENT) + u2 (unread, HIGH) + u5 (machine-wide unread for
    // this workspace, URGENT). u3 is read, u4 is read for this workspace,
    // u6 is addressed to another workspace.
    expect(counts).toEqual({ unread: 3, urgent: 2, high: 1 });
  });

  test('a composite id keeps the row-counting path (parity with the list)', async () => {
    const count = vi.fn().mockResolvedValue({ total: 9, unread: 9, read: 0, urgent: 9, high: 0 });
    const getMailbox = vi.fn().mockResolvedValue(rows);
    const reader = {
      isNull: () => false,
      getRooSyncMailbox: getMailbox,
      countRooSyncMailbox: count,
    } as unknown as Parameters<typeof countChannelUnreadPrioritiesFromPg>[0];

    const counts = await countChannelUnreadPrioritiesFromPg(reader, 'myia-web2:roo-extensions', 'roo-extensions');

    // The raw id is what the row comparison uses: no row matches it.
    expect(counts).toEqual({ unread: 0, urgent: 0, high: 0 });
    expect(count).not.toHaveBeenCalled();
    expect(getMailbox).toHaveBeenCalledWith('myia-web2', { bodyChars: 0 });
  });

  test('failure answers null (the caller falls back)', async () => {
    const getMailbox = vi.fn().mockRejectedValue(new Error('PG down'));
    const reader = {
      isNull: () => false,
      getRooSyncMailbox: getMailbox,
    } as unknown as Parameters<typeof countChannelUnreadPrioritiesFromPg>[0];

    await expect(
      countChannelUnreadPrioritiesFromPg(reader, 'myia-web2', 'roo-extensions')
    ).resolves.toBeNull();
  });
});
