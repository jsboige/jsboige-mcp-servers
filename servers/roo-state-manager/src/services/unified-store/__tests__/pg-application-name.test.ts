/**
 * `application_name` of the unified-store pools (roo-extensions#5330).
 *
 * Neither pool told the server who it was, so a refused batch left a
 * server-side error line no lane could claim. These tests pin what the server
 * now reads on every unified-store connection — the role, then the seat,
 * inside the 63 bytes PostgreSQL keeps — on both pools, on a recycled pool and
 * through both factories.
 *
 * @module services/unified-store/__tests__/pg-application-name.test
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { hostname } from 'os';
import { join } from 'path';
import { fileURLToPath } from 'url';

const mockPool = {
  on: vi.fn(),
  connect: vi.fn(),
  query: vi.fn(),
  end: vi.fn(),
};

vi.mock('pg', () => ({
  default: { Pool: vi.fn(() => mockPool) },
}));

import pg from 'pg';
import { PgUnifiedStoreReader } from '../PgUnifiedStoreReader.js';
import { PgUnifiedStoreWriter } from '../PgUnifiedStoreWriter.js';
import { getUnifiedStoreReader, resetReaderInstance } from '../reader-factory.js';
import { getUnifiedStoreWriter, resetWriterInstance } from '../writer-factory.js';
import {
  PG_APPLICATION_NAME_MAX_BYTES,
  pgApplicationName,
  resolveSeatId,
  resolveServedVintage,
} from '../pg-application-name.js';

const PoolMock = vi.mocked(pg.Pool);

const PG_URL = 'postgres://test:test@localhost:5432/unified_store';
const WRITER_PREFIX = 'roo-state-manager:writer:';
const READER_PREFIX = 'roo-state-manager:reader:';
const VINTAGE = 'build-d7c9e1a3bbfe84c3';

const machineIdBefore = process.env.ROOSYNC_MACHINE_ID;

function setSeat(id: string | undefined): void {
  if (id === undefined) delete process.env.ROOSYNC_MACHINE_ID;
  else process.env.ROOSYNC_MACHINE_ID = id;
}

describe('pgApplicationName()', () => {
  test('role first, then the seat — the two pools of one seat never share a name', () => {
    expect(pgApplicationName('writer', 'myia-po-2026', null)).toBe('roo-state-manager:writer:myia-po-2026');
    expect(pgApplicationName('reader', 'myia-po-2026', null)).toBe('roo-state-manager:reader:myia-po-2026');
  });

  test('the build vintage rides along, whole, when it fits', () => {
    const name = pgApplicationName('writer', 'myia-po-2026', VINTAGE);
    expect(name).toBe('roo-state-manager:writer:myia-po-2026:build-d7c9e1a3bbfe84c3');
    expect(Buffer.byteLength(name, 'utf8'), name).toBe(60); // 25 + 12 + 1 + 22
  });

  test('a vintage that fits to the last byte is kept: 15 bytes of seat, no more', () => {
    // 25 bytes of prefix + 15 of seat + 23 of vintage = the whole budget.
    const seat = 'x'.repeat(15);
    const whole = `${WRITER_PREFIX}${seat}:${VINTAGE}`;
    expect(pgApplicationName('writer', seat, VINTAGE)).toBe(whole);
    expect(Buffer.byteLength(whole, 'utf8')).toBe(PG_APPLICATION_NAME_MAX_BYTES);
    // One byte more of seat: the vintage goes, the seat stays whole.
    const longer = 'x'.repeat(16);
    expect(pgApplicationName('writer', longer, VINTAGE)).toBe(`${WRITER_PREFIX}${longer}`);
  });

  test('a seat that leaves no room drops the vintage — never a part of it', () => {
    const seat = 's'.repeat(38); // 25 bytes of prefix + 38 = the whole budget
    const name = pgApplicationName('writer', seat, VINTAGE);
    expect(name).toBe(`${WRITER_PREFIX}${seat}`);
    expect(Buffer.byteLength(name, 'utf8'), name).toBe(PG_APPLICATION_NAME_MAX_BYTES);
  });

  test('a seat longer than the budget is cut between two characters; the role never is', () => {
    const name = pgApplicationName('reader', 'é'.repeat(40), null);
    expect(name).toBe(`${READER_PREFIX}${'é'.repeat(19)}`); // 25 + 19 × 2 bytes
    expect(Buffer.byteLength(name, 'utf8'), name).toBe(PG_APPLICATION_NAME_MAX_BYTES);
    expect(Buffer.from(name, 'utf8').toString('utf8'), name).toBe(name); // no character cut in half
  });

  test('the budget counts bytes, not characters', () => {
    // 25 bytes of prefix + 15 two-byte characters + 23 of vintage: 78 bytes,
    // and exactly 63 characters — in characters, the vintage would fit.
    const seat = 'é'.repeat(15);
    expect(pgApplicationName('writer', seat, VINTAGE)).toBe(`${WRITER_PREFIX}${seat}`);
    // 20 two-byte characters: 45 characters with the prefix, 65 bytes.
    expect(pgApplicationName('reader', 'é'.repeat(20), null)).toBe(`${READER_PREFIX}${'é'.repeat(19)}`);
  });

  test('whatever the seat and the vintage, the name fits what the server keeps and keeps its role', () => {
    const seats = ['', 'a', 'x'.repeat(37), 'x'.repeat(38), 'x'.repeat(39), 'x'.repeat(50), 'y'.repeat(200), 'seaté'.repeat(20), '座席'.repeat(30)];
    for (const seat of seats) {
      for (const vintage of [null, VINTAGE]) {
        const name = pgApplicationName('writer', seat, vintage);
        expect(name.startsWith(WRITER_PREFIX), name).toBe(true);
        expect(Buffer.byteLength(name, 'utf8'), name).toBeLessThanOrEqual(PG_APPLICATION_NAME_MAX_BYTES);
        expect(Buffer.from(name, 'utf8').toString('utf8'), name).toBe(name);
        // A seat the budget covers is never shortened, vintage or not.
        if (Buffer.byteLength(WRITER_PREFIX + seat, 'utf8') <= PG_APPLICATION_NAME_MAX_BYTES) {
          expect(name === `${WRITER_PREFIX}${seat}` || name === `${WRITER_PREFIX}${seat}:${vintage}`, name).toBe(true);
        }
      }
    }
  });
});

describe('resolveSeatId()', () => {
  test('the seat is ROOSYNC_MACHINE_ID, lowercased as the config validates it', () => {
    expect(resolveSeatId('MyIA-Web1', 'irrelevant-host')).toBe('myia-web1');
    expect(resolveSeatId('  myia-po-2026  ', 'irrelevant-host')).toBe('myia-po-2026');
  });

  test('without it, the hostname — lowercased too', () => {
    setSeat(undefined); // the suite pins ROOSYNC_MACHINE_ID: absent has to be made
    expect(resolveSeatId()).toBe(hostname().toLowerCase());
    // A blank value counts as absent as well.
    expect(resolveSeatId('   ', 'MYIA-PO-2026')).toBe('myia-po-2026');
    expect(resolveSeatId('', 'MYIA-PO-2026')).toBe('myia-po-2026');
  });

  test('given nothing, it reads the live environment', () => {
    setSeat('Seat-From-Env');
    expect(resolveSeatId()).toBe('seat-from-env');
    setSeat(undefined);
    expect(resolveSeatId()).toBe(hostname().toLowerCase());
  });

  test('whatever the source, the seat is one token — nothing in it can be read back as another', () => {
    // The config validates the machine id against [a-z0-9_-], but only warns on
    // an invalid one: the raw value stays reachable, and the journal line reads
    // the seat as a `seat=<token>` pair. `undefined` for the machine id means
    // "read the environment": the variable is removed so the host is used.
    setSeat(undefined);
    expect(resolveSeatId('x role=reader y', 'irrelevant-host')).toBe('x-role-reader-y');
    expect(resolveSeatId('MYIA PO_2026', 'irrelevant-host')).toBe('myia-po_2026');
    expect(resolveSeatId(undefined, 'host 01')).toBe('host-01');
    expect(resolveSeatId(undefined, 'MYIA-WEB1.example.com')).toBe('myia-web1-example-com');
    expect(resolveSeatId(undefined, '***'), 'a hostname made of other characters only').toBe('---');
    expect(resolveSeatId(undefined, ''), 'no machine id and no hostname').toBe('unknown');
  });
});

describe('resolveServedVintage()', () => {
  test('the vintaged directory the process was launched from', () => {
    const entry = join('srv', 'roo-state-manager', VINTAGE, 'index.js');
    expect(resolveServedVintage(entry)).toBe(VINTAGE);
    // Resolved first: a `.` segment on the way in is not read for the
    // directory. Written raw — `join` would normalise it away first.
    expect(resolveServedVintage(`repo/${VINTAGE}/./index.js`)).toBe(VINTAGE);
  });

  test('anything else is not a vintage: the sources, a plain build dir, a test runner', () => {
    expect(resolveServedVintage(join('repo', 'servers', 'roo-state-manager', 'src', 'index.ts'))).toBeNull();
    expect(resolveServedVintage(join('repo', 'servers', 'roo-state-manager', 'build', 'index.js'))).toBeNull();
    expect(resolveServedVintage(join('repo', 'node_modules', 'vitest', 'dist', 'cli.js'))).toBeNull();
    // The directory is read at the end of the whole path: one that leaves the
    // vintaged dir on the way does not count. Written raw — `join` would
    // normalise it away first.
    expect(resolveServedVintage(`repo/${VINTAGE}/../src/index.ts`)).toBeNull();
    expect(resolveServedVintage(`repo/src/../${VINTAGE}/../index.js`)).toBeNull();
  });

  test('a vintage is what the wrapper agrees to serve — 16 lowercase hex digits, nothing looser', () => {
    const notAVintage = [
      'build-1',
      'build-abc',
      'build-0123456789abcde', // 15 digits
      'build-0123456789abcdef0', // 17 digits
      `build-${VINTAGE.slice(6).toUpperCase()}`, // uppercase
      'build-',
      `build-${VINTAGE.slice(6)}..`, // a vintage, then something else
      `build-${VINTAGE.slice(6)}.old`,
    ];
    for (const name of notAVintage) {
      expect(resolveServedVintage(join('srv', name, 'index.js')), name).toBeNull();
    }
  });

  test('the rule is a copy of the one the wrapper serves by: the two must agree on a name', async () => {
    // `readMarkerVintage()` in mcp-wrapper.cjs decides which build the wrapper
    // serves; the helper copies its rule instead of importing it. The wrapper's
    // rule is read from its own source and played against this one, on names
    // that tell the two apart: the test sees either side loosen — and says
    // nothing about a variable renamed in the wrapper.
    // The real `fs`: the suite doubles the module globally.
    const fs = await vi.importActual<typeof import('fs')>('fs');
    const wrapper = fs.readFileSync(fileURLToPath(new URL('../../../../mcp-wrapper.cjs', import.meta.url)), 'utf-8');
    const rules = [
      ...new Set([...wrapper.matchAll(/\/(\^build-\[[^\]]+\]\{\d+\}\$)\//g)].map((match) => match[1] ?? '')),
    ];
    expect(rules, 'the vintage rule of mcp-wrapper.cjs, as written in its source').toHaveLength(1);
    const wrapperRule = new RegExp(rules[0] ?? '');

    const hex = '0123456789abcdef';
    const names = [
      `build-${hex}`, // a vintage
      `build-${hex.slice(1)}`, // 15 digits
      `build-${hex}0`, // 17 digits
      `build-${hex.toUpperCase()}`, // uppercase
      `build-${hex.slice(0, 12)}`, // 12 digits: a wrapper loosened alone, or a helper loosened alone
      `xbuild-${hex}`, // something before
      `build-${hex}x`, // something after
      `build-${hex}..`,
      'build-',
      'build',
    ];
    for (const name of names) {
      const acceptedHere = resolveServedVintage(join('srv', name, 'index.js')) === name;
      expect(acceptedHere, `${name}: accepted here iff the wrapper accepts it`).toBe(wrapperRule.test(name));
    }
  });

  test('no entry point, no vintage', () => {
    expect(resolveServedVintage('')).toBeNull();
    expect(resolveServedVintage(null)).toBeNull();
  });

  test('left to itself, the vintage is the one the process was launched from', () => {
    const entryBefore = process.argv[1];
    process.argv[1] = join('srv', 'roo-state-manager', VINTAGE, 'index.js');
    try {
      expect(resolveServedVintage()).toBe(VINTAGE);
      expect(pgApplicationName('writer', 'myia-po-2026')).toBe(
        `roo-state-manager:writer:myia-po-2026:${VINTAGE}`
      );
    } finally {
      process.argv[1] = entryBefore;
    }
  });
});

describe('both pools declare it (#5330)', () => {
  beforeEach(() => {
    PoolMock.mockClear();
    mockPool.on.mockReturnValue(undefined);
    mockPool.connect.mockResolvedValue({ query: vi.fn().mockResolvedValue({ rows: [] }), release: vi.fn() });
    mockPool.query.mockResolvedValue({ rows: [], rowCount: 0 });
    mockPool.end.mockResolvedValue(undefined);
    setSeat('seat-a');
    resetReaderInstance();
    resetWriterInstance();
  });

  afterEach(() => {
    delete process.env.UNIFIED_STORE_DUAL_WRITE;
    delete process.env.UNIFIED_STORE_PG_URL;
  });

  test('the reader pool opens as roo-state-manager:reader:<seat>', async () => {
    const reader = new PgUnifiedStoreReader({ connectionString: PG_URL });
    await reader.init();

    // Exact: the test runner's own entry directory is not taken for a build vintage.
    expect(PoolMock.mock.calls[0][0]?.application_name).toBe('roo-state-manager:reader:seat-a');
  });

  test('the replacement pool a recycle builds carries the same name', async () => {
    const reader = new PgUnifiedStoreReader({ connectionString: PG_URL });
    await reader.init();
    expect(reader.recyclePool()).toBe(true);

    expect(PoolMock).toHaveBeenCalledTimes(2);
    expect(PoolMock.mock.calls[1][0]?.application_name).toBe('roo-state-manager:reader:seat-a');
  });

  test('the writer pool opens as roo-state-manager:writer:<seat>', async () => {
    const writer = new PgUnifiedStoreWriter({ connectionString: PG_URL });
    await writer.init();

    expect(PoolMock.mock.calls[0][0]?.application_name).toBe('roo-state-manager:writer:seat-a');
  });

  test('both factories build pools with the same names', async () => {
    process.env.UNIFIED_STORE_DUAL_WRITE = '1';
    process.env.UNIFIED_STORE_PG_URL = PG_URL;

    await getUnifiedStoreWriter().init();
    await getUnifiedStoreReader().init();

    expect(PoolMock).toHaveBeenCalledTimes(2);
    expect(PoolMock.mock.calls[0][0]?.application_name).toBe('roo-state-manager:writer:seat-a');
    expect(PoolMock.mock.calls[1][0]?.application_name).toBe('roo-state-manager:reader:seat-a');
  });

  test('a seat with no ROOSYNC_MACHINE_ID is named by its hostname', async () => {
    setSeat(undefined);
    const reader = new PgUnifiedStoreReader({ connectionString: PG_URL });
    await reader.init();

    expect(PoolMock.mock.calls[0][0]?.application_name).toBe(`roo-state-manager:reader:${hostname().toLowerCase()}`);
  });

  test('a seat that changed its identity between two pools is read again, not cached', async () => {
    await new PgUnifiedStoreReader({ connectionString: PG_URL }).init();
    setSeat('seat-b');
    await new PgUnifiedStoreWriter({ connectionString: PG_URL }).init();

    expect(PoolMock.mock.calls[0][0]?.application_name).toBe('roo-state-manager:reader:seat-a');
    expect(PoolMock.mock.calls[1][0]?.application_name).toBe('roo-state-manager:writer:seat-b');
  });
});

afterEach(() => {
  setSeat(machineIdBefore);
});
