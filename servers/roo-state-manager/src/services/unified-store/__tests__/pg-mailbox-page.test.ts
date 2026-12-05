/**
 * roo-extensions#4731 lever 3 (step b) — the inbox PAGE is a SQL window.
 *
 * `readInbox` fetched the recipient's whole live mailbox and sliced the page
 * in JS: a caller asking for ONE window (`page`/`per_page`, or a `limit`)
 * still had the whole mailbox cross the wire. Step (a) replaced the COUNT with
 * an aggregate (ms#2062); step (b) replaces the PAGE with LIMIT/OFFSET applied
 * in SQL, on the SAME rows — same candidate clause, same recipient predicate,
 * same `perReaderStatus` branches (the predicates are shared with the count,
 * in roosync-mailbox-predicates.ts).
 *
 * These tests pin:
 *   - the query shape: the window, the deterministic ORDER BY, the shared
 *     predicates, the parameter layout;
 *   - the CONTIGUITY of the placeholders — PostgreSQL infers a parameter's
 *     type from where it is referenced, so a bound-but-unreferenced value
 *     leaves a hole and the server refuses the whole query ("could not
 *     determine data type of parameter $4", measured live on 04/12). The SQL
 *     string alone does not show it: only EXECUTING it does.
 *   - the READ verdict, which is NOT the complement of the unread one (a live
 *     row whose status is neither 'read' nor 'unread' is in NEITHER page) —
 *     checked against the shared oracle corpus of step (a);
 *   - the eligibility plan: a bare machine id, no filter, an explicit window;
 *   - the fallback: a reader without the paged method keeps the full read.
 */

import { describe, test, expect, vi, beforeEach } from 'vitest';

const mockQuery = vi.fn().mockResolvedValue({ rows: [] });
const mockConnect = vi.fn().mockResolvedValue({ query: mockQuery, release: vi.fn() });
const mockPool = { on: vi.fn(), connect: mockConnect, query: mockQuery, end: vi.fn() };

vi.mock('pg', () => ({ default: { Pool: vi.fn(() => mockPool) } }));

import { PgUnifiedStoreReader } from '../PgUnifiedStoreReader.js';
import {
  mailboxEffectiveReadSql,
  mailboxEffectiveUnreadSql,
  mailboxRecipientVisibleSql,
} from '../roosync-mailbox-predicates.js';
import { planChannelInboxPage, readChannelInboxPageFromPg } from '../roosync-channel-read.js';
import {
  MAILBOX_ORACLE_CORPUS,
  jsVerdict,
  sqlIsRead,
  sqlRecipientVisible,
} from './mailbox-oracle.fixture.js';

function newReader(): PgUnifiedStoreReader {
  return new PgUnifiedStoreReader({ connectionString: 'postgres://t:t@localhost:5432/x' });
}

/** The paged call — the one SELECT ... ORDER BY created_at DESC, id DESC. */
function pageCall() {
  const call = mockQuery.mock.calls.find((c) =>
    String(c[0]).includes('ORDER BY created_at DESC, id DESC')
  );
  expect(call).toBeDefined();
  return call!;
}

/** The LAST paged call — several tests issue the same query with other args. */
function lastPageCall() {
  const calls = mockQuery.mock.calls.filter((c) =>
    String(c[0]).includes('ORDER BY created_at DESC, id DESC')
  );
  expect(calls.length).toBeGreaterThan(0);
  return calls[calls.length - 1]!;
}

/**
 * Every placeholder the SQL REFERENCES, sorted.
 *
 * PostgreSQL infers a parameter's type from its use: a parameter that is
 * bound but never referenced has no inferable type and the server refuses the
 * whole query. The numbering must therefore be contiguous — 1..max, with no
 * hole and no bound-but-unreferenced value.
 */
function referencedPlaceholders(sql: string): number[] {
  const found = new Set<number>();
  for (const match of sql.matchAll(/\$(\d+)/g)) found.add(Number(match[1]));
  return [...found].sort((a, b) => a - b);
}

/** The WHERE clause of a query — the projection carries read_by as a column. */
function whereClause(sql: string): string {
  return sql.slice(sql.indexOf('WHERE'));
}

describe('#4731 lever 3 (b) — getRooSyncMailboxPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockConnect.mockResolvedValue({ query: mockQuery, release: vi.fn() });
    mockQuery.mockResolvedValue({ rows: [] });
  });

  test('the window is applied in SQL, with a deterministic order', async () => {
    const reader = newReader();
    await reader.getRooSyncMailboxPage('myia-web2', {
      workspaceId: 'roo-extensions',
      status: 'all',
      limit: 10,
      offset: 20,
    });

    const [sql, params] = pageCall();
    expect(String(sql)).toContain('LIMIT $4 OFFSET $5');
    // A total order: the mailbox read orders by created_at alone, which is
    // enough when the whole set comes back; an OFFSET page without a tie-break
    // may repeat a row on one page and lose it on the next.
    expect(String(sql)).toContain('ORDER BY created_at DESC, id DESC');
    // Same live set and candidate clause as the count (index parity).
    expect(String(sql)).toContain("status <> 'archived'");
    expect(String(sql)).toContain('destroyed_at IS NULL');
    expect(String(sql)).toContain('to_machine = ANY($1::text[])');
    // The recipient predicate is SHARED with the count — one definition.
    expect(String(sql)).toContain('regexp_replace(rtrim(replace(to_workspace');
    expect(String(sql)).not.toContain('SELECT *');
    // $1 = candidates, $2/$3 = the reader workspace (raw / normalized),
    // $4/$5 = the window. The canonical machine is NOT bound: under status
    // 'all' no verdict predicate references it, and a bound-but-unreferenced
    // placeholder makes PostgreSQL refuse the query.
    expect(params).toEqual([
      ['myia-web2', 'all', 'All'],
      'roo-extensions',
      'roo-extensions',
      10,
      20,
    ]);
  });

  test('the status predicate is the asked verdict — read is NOT the complement of unread', async () => {
    const reader = newReader();

    await reader.getRooSyncMailboxPage('myia-web2', {
      workspaceId: 'roo-extensions',
      status: 'unread',
      limit: 5,
      offset: 0,
    });
    let sql = String(pageCall()[0]);
    // The unread CASE: broadcast via read_by, machine-wide via
    // read_by_workspace, targeted via the global status.
    expect(sql).toContain('jsonb_array_length(read_by) = 0');
    expect(sql).toContain("status = 'unread'");
    expect(sql).toContain("status <> 'read'");

    await reader.getRooSyncMailboxPage('myia-web2', {
      workspaceId: 'roo-extensions',
      status: 'read',
      limit: 5,
      offset: 0,
    });
    sql = String(lastPageCall()[0]);
    // The READ CASE: a third status is in NEITHER page — the count files it
    // under read, but the LIST (the page's own source) excludes it, so the
    // page must not inherit the count's complement.
    expect(sql).toContain("status = 'read'");
    expect(sql).not.toContain("status <> 'read'");
    expect(sql).toContain('read_by @> to_jsonb(ARRAY[$4::text])');
  });

  test('"all" binds no status predicate', async () => {
    const reader = newReader();
    await reader.getRooSyncMailboxPage('myia-web2', {
      workspaceId: 'roo-extensions',
      status: 'all',
      limit: 5,
      offset: 0,
    });
    // read_by / read_by_workspace are PROJECTED columns — only the WHERE
    // clause may carry the verdict.
    const where = whereClause(String(lastPageCall()[0]));
    expect(where).not.toContain('read_by');
    expect(where).not.toContain('read_by_workspace');
  });

  test('bodyChars bounds the body projection', async () => {
    const reader = newReader();
    await reader.getRooSyncMailboxPage('myia-web2', {
      workspaceId: 'roo-extensions',
      status: 'all',
      limit: 5,
      offset: 0,
      bodyChars: 101,
    });
    const [sql, params] = pageCall();
    expect(String(sql)).toContain('LEFT(body, $4) AS body');
    expect(params).toEqual([
      ['myia-web2', 'all', 'All'],
      'roo-extensions',
      'roo-extensions',
      101,
      5,
      0,
    ]);
  });

  test('a workspace-less reader binds NULL for the workspace pair', async () => {
    const reader = newReader();
    await reader.getRooSyncMailboxPage('myia-web2', {
      status: 'all',
      limit: 5,
      offset: 0,
    });
    expect(pageCall()[1]).toEqual([
      ['myia-web2', 'all', 'All'],
      null,
      null,
      5,
      0,
    ]);
  });

  test('a bodyChars of 0 binds nothing — the body is projected as an empty string', async () => {
    const reader = newReader();
    await reader.getRooSyncMailboxPage('myia-web2', {
      workspaceId: 'roo-extensions',
      status: 'all',
      limit: 5,
      offset: 0,
      bodyChars: 0,
    });
    const [sql, params] = pageCall();
    expect(String(sql)).toContain("'' AS body");
    expect(String(sql)).not.toContain('LEFT(body');
    expect(params).toEqual([
      ['myia-web2', 'all', 'All'],
      'roo-extensions',
      'roo-extensions',
      5,
      0,
    ]);
  });

  test('a verdict page binds the canonical machine right after the workspace pair', async () => {
    // status 'unread' / 'read': the verdict predicates reference the canonical
    // machine, so it IS bound — and it is the only extra value.
    for (const status of ['unread', 'read'] as const) {
      vi.clearAllMocks();
      await newReader().getRooSyncMailboxPage('po-2024', {
        workspaceId: 'roo-extensions',
        status,
        limit: 5,
        offset: 0,
        bodyChars: 101,
      });
      const [sql, params] = lastPageCall();
      // A legacy short id is canonicalized on the way to the bind.
      expect(params, status).toEqual([
        ['po-2024', 'all', 'All'],
        'roo-extensions',
        'roo-extensions',
        'myia-po-2024',
        101,
        5,
        0,
      ]);
      expect(String(sql), status).toContain('read_by @> to_jsonb(ARRAY[$4::text])');
      expect(String(sql), status).toContain('LEFT(body, $5) AS body');
      expect(String(sql), status).toContain('LIMIT $6 OFFSET $7');
    }
  });

  test('the placeholders are CONTIGUOUS — PostgreSQL refuses an unreferenced one', async () => {
    // Measured live on 04/12: under status 'all' the page bound the canonical
    // machine as $4 and never referenced it. PostgreSQL infers a parameter's
    // type from its use, found none for $4, and refused the whole query
    // ("could not determine data type of parameter $4") — on every machine,
    // while 77 unit tests asserting the SQL STRING were green. A string
    // assertion cannot see a hole: this one recomputes it from the pair
    // (SQL, params), for every shape the tool can emit.
    const statuses = ['all', 'unread', 'read'] as const;
    const bodyVariants = [undefined, 0, 101] as const;
    for (const status of statuses) {
      for (const bodyChars of bodyVariants) {
        for (const workspaceId of [undefined, 'roo-extensions']) {
          vi.clearAllMocks();
          const reader = newReader();
          await reader.getRooSyncMailboxPage('myia-web2', {
            workspaceId,
            status,
            limit: 10,
            offset: 20,
            bodyChars,
          });
          const label = `${status} / bodyChars ${String(bodyChars)} / ws ${String(workspaceId)}`;
          const [sql, params] = lastPageCall();
          const referenced = referencedPlaceholders(String(sql));
          // No hole: the referenced placeholders are exactly 1..max.
          expect(referenced, label).toEqual(
            Array.from({ length: referenced.length }, (_, i) => i + 1)
          );
          // No bound-but-unreferenced value: the parameter count IS the
          // highest placeholder.
          expect((params as unknown[]).length, label).toBe(referenced.length);
          expect(referenced.length, label).toBeGreaterThan(0);
          // The window is always the last two: the limit, then the offset.
          expect(
            String(sql).endsWith(`LIMIT $${referenced.length - 1} OFFSET $${referenced.length}`),
            label
          ).toBe(true);
        }
      }
    }
  });

  test('the count keeps its own layout contiguous (it is live in production)', async () => {
    // The count binds $1..$4 and the unread verdict references all four —
    // which is why it never met the refusal. Pinned here so that a change to
    // the shared fragments cannot open a hole in it either.
    const reader = newReader();
    await reader.countRooSyncMailbox('myia-web2', 'roo-extensions');
    const call = mockQuery.mock.calls.find((c) =>
      String(c[0]).includes('COUNT(*)::int AS total')
    );
    expect(call).toBeDefined();
    const referenced = referencedPlaceholders(String(call![0]));
    expect(referenced).toEqual([1, 2, 3, 4]);
    expect((call![1] as unknown[]).length).toBe(4);
  });

  test('a verdict predicate without its canonical machine fails loudly', () => {
    // The shared fragments take the placeholder NAMES from the caller: a
    // verdict built without the canonical one would compare against nothing
    // and read every broadcast as unread.
    expect(() => mailboxEffectiveUnreadSql({ readerWorkspace: '$2', normalizedWorkspace: '$3' }))
      .toThrow(/canonical machine placeholder is required/);
    expect(() => mailboxEffectiveReadSql({ readerWorkspace: '$2', normalizedWorkspace: '$3' }))
      .toThrow(/canonical machine placeholder is required/);
    // The recipient predicate does not need it.
    expect(mailboxRecipientVisibleSql({ readerWorkspace: '$2', normalizedWorkspace: '$3' }))
      .toContain('$2::text IS NOT NULL');
  });

  test('an invalid window is refused rather than silently corrected', async () => {
    const reader = newReader();
    await expect(
      reader.getRooSyncMailboxPage('myia-web2', { status: 'all', limit: -1, offset: 0 })
    ).rejects.toThrow(RangeError);
    await expect(
      reader.getRooSyncMailboxPage('myia-web2', { status: 'all', limit: 10, offset: 1.5 })
    ).rejects.toThrow(RangeError);
  });

  test('failure propagates (the wrapper turns it into the null fallback contract)', async () => {
    mockQuery.mockImplementation(async (text: unknown) => {
      if (String(text).includes('ORDER BY created_at DESC, id DESC')) throw new Error('PG down');
      return { rows: [] };
    });
    const reader = newReader();
    await expect(
      reader.getRooSyncMailboxPage('myia-web2', { status: 'all', limit: 5, offset: 0 })
    ).rejects.toThrow('PG down');
  });
});

describe('#4731 lever 3 (b) — the READ verdict vs the JS list filter', () => {
  test('every row of the shared corpus agrees (workspace reader)', () => {
    for (const [label, row] of MAILBOX_ORACLE_CORPUS) {
      const expected = jsVerdict(row, 'myia-web2', 'roo-extensions');
      const visible = sqlRecipientVisible(row, 'myia-web2', 'roo-extensions');
      expect({ label, visible }).toEqual({ label, visible: expected !== null });
      if (expected !== null) {
        expect({ label, read: sqlIsRead(row, 'myia-web2', 'roo-extensions') })
          .toEqual({ label, read: expected === 'read' });
      }
    }
  });

  test('every row of the shared corpus agrees (workspace-less reader)', () => {
    for (const [label, row] of MAILBOX_ORACLE_CORPUS) {
      const expected = jsVerdict(row, 'myia-web2', undefined);
      const visible = sqlRecipientVisible(row, 'myia-web2', undefined);
      expect({ label, visible }).toEqual({ label, visible: expected !== null });
      if (expected !== null) {
        expect({ label, read: sqlIsRead(row, 'myia-web2', undefined) })
          .toEqual({ label, read: expected === 'read' });
      }
    }
  });

  test('where the GLOBAL status decides, a third status is in neither page', () => {
    // Targeted rows, and the legacy arms (empty read_by on a broadcast,
    // nothing tracked on a machine-wide row): the JS effective status is the
    // RAW value, so the list excludes the row from both pages. The count files
    // it under read (complement of the unread verdict); the read page must
    // not — this is the one place `NOT (unread)` and the read CASE differ.
    const third = MAILBOX_ORACLE_CORPUS.filter(([, row]) => row.status === 'purged');
    expect(third.length).toBeGreaterThan(0);
    let checked = 0;
    for (const [label, row] of third) {
      const verdict = jsVerdict(row, 'myia-web2', 'roo-extensions');
      // Not visible, or a per-reader arm answers for it.
      if (verdict === null || verdict === 'unread') continue;
      expect({ label, verdict }).toEqual({ label, verdict: 'purged' });
      expect({ label, read: sqlIsRead(row, 'myia-web2', 'roo-extensions') })
        .toEqual({ label, read: false });
      checked++;
    }
    // The corpus must actually reach the discriminating rows, or this proves nothing.
    expect(checked).toBeGreaterThan(0);
  });
});

describe('#4731 lever 3 (b) — the eligibility plan', () => {
  test('page/perPage → the window', () => {
    expect(planChannelInboxPage({ machineId: 'myia-web2', page: 3, perPage: 10 }))
      .toEqual({ limit: 10, offset: 20 });
  });

  test('limit alone → the first window', () => {
    expect(planChannelInboxPage({ machineId: 'myia-web2', limit: 25 }))
      .toEqual({ limit: 25, offset: 0 });
  });

  test('no window → null (the whole mailbox, as before)', () => {
    expect(planChannelInboxPage({ machineId: 'myia-web2' })).toBeNull();
  });

  test('a filter → null: the filters apply BEFORE the pagination (#3351)', () => {
    expect(planChannelInboxPage({ machineId: 'myia-web2', page: 2, perPage: 10, hasFilters: true }))
      .toBeNull();
    expect(planChannelInboxPage({ machineId: 'myia-web2', limit: 10, hasFilters: true }))
      .toBeNull();
  });

  test('a composite id or a broadcast word → null (parity with the list wins)', () => {
    for (const machineId of ['myia-web2:roo-extensions', 'myia-web2:', 'all', 'All']) {
      expect(planChannelInboxPage({ machineId, page: 1, perPage: 10 }), machineId).toBeNull();
    }
  });

  test('a legacy short machine id stays pageable (both paths canonicalize it)', () => {
    expect(planChannelInboxPage({ machineId: 'po-2024', page: 1, perPage: 10 }))
      .toEqual({ limit: 10, offset: 0 });
  });

  test('an out-of-range window falls back to the full read', () => {
    expect(planChannelInboxPage({ machineId: 'myia-web2', page: 0, perPage: 10 })).toBeNull();
    expect(planChannelInboxPage({ machineId: 'myia-web2', page: 1.5, perPage: 10 })).toBeNull();
    expect(planChannelInboxPage({ machineId: 'myia-web2', page: 2, perPage: 0 })).toBeNull();
    expect(planChannelInboxPage({ machineId: 'myia-web2', limit: 0 })).toBeNull();
    expect(planChannelInboxPage({ machineId: 'myia-web2', limit: -5 })).toBeNull();
  });

  test('a window beyond the safe-integer range falls back to the full read', () => {
    // `Number.isInteger(1e20)` is true, so an integer-only bound would hand
    // PostgreSQL a bigint overflow — which takes the "PG outage" path
    // (closes the read, opens the breaker) on a caller input the historic
    // `slice()` accepted. A null plan keeps the historic full read: the
    // caller never reaches the paged method, so no paged query is emitted.
    expect(planChannelInboxPage({ machineId: 'myia-web2', limit: 1e20 })).toBeNull();
    expect(planChannelInboxPage({ machineId: 'myia-web2', page: 1e10, perPage: 1e10 })).toBeNull();
    // Each field alone is safe here; only the DERIVED offset overflows — the
    // bound has to cover the computed window, not just its inputs.
    expect(planChannelInboxPage({ machineId: 'myia-web2', page: 1e10, perPage: 1 }))
      .toEqual({ limit: 1, offset: 1e10 - 1 });
  });
});

describe('#4731 lever 3 (b) — the paged read fallback', () => {
  test('a reader without the paged method keeps the historic full read', async () => {
    const reader = {
      isNull: () => false,
      getRooSyncMailbox: vi.fn(),
    } as unknown as Parameters<typeof readChannelInboxPageFromPg>[0];

    const items = await readChannelInboxPageFromPg(
      reader,
      'myia-web2',
      'all',
      'roo-extensions',
      { limit: 10, offset: 0 }
    );

    // null = "PG could not serve it" → the caller falls back. NOT an empty
    // page: an empty array would be an authoritative "no rows".
    expect(items).toBeNull();
  });
});
