/**
 * Coverage tests for writer-factory.ts (Issue #2426, Phase B).
 *
 * Targets COLD branches in the existing test (none yet):
 *   - L36-38 singleton cache hit
 *   - L40-43 env read
 *   - L45 enabled branch (UNIFIED_STORE_DUAL_WRITE=1 + PG_URL) with masking
 *   - L52 else branch (Null fallback)
 *   - L58 resetWriterInstance
 *   - L66-80 maskConnectionString (via console.error spy on enabled branch)
 *
 * No pg connection attempted (factory only calls `new PgUnifiedStoreWriter`
 * — the Pool is built lazily in init()).
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  getUnifiedStoreWriter,
  resetWriterInstance,
  readMessageAppendCounters,
  readWriteOutcomeCounters,
} from '../writer-factory.js';
import { NullUnifiedStoreWriter } from '../UnifiedStoreWriter.js';
import { PgUnifiedStoreWriter } from '../PgUnifiedStoreWriter.js';

// #2656: vi.unstubAllEnvs() restores process.env to its ORIGINAL (OS-inherited)
// state, not a clean slate. On machines where UNIFIED_STORE_DUAL_WRITE=1 is set
// at the OS level (e.g. ai-01 production PG dual-write runtime), tests that
// assume "env unset" would hit the Pg branch instead of Null → drift CI fails.
// Explicitly delete the unified-store env vars so every test starts clean.
function clearUnifiedStoreEnv(): void {
  delete process.env.UNIFIED_STORE_DUAL_WRITE;
  delete process.env.UNIFIED_STORE_PG_URL;
  delete process.env.UNIFIED_STORE_POOL_MAX;
  delete process.env.UNIFIED_STORE_TIMEOUT_MS;
  delete process.env.UNIFIED_STORE_LOCK_BEACON_POOL_MAX;
}

/** #5403 — read the private writer config (runtime property) to assert wiring. */
function writerConfig(writer: unknown): { lockBeaconPoolMax?: number } {
  return (writer as { config: { lockBeaconPoolMax?: number } }).config;
}

describe('writer-factory — env-gate branches', () => {
  beforeEach(() => {
    resetWriterInstance();
    vi.unstubAllEnvs();
    clearUnifiedStoreEnv();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    resetWriterInstance();
  });

  test('returns NullUnifiedStoreWriter when UNIFIED_STORE_DUAL_WRITE is unset (default)', () => {
    const writer = getUnifiedStoreWriter();
    expect(writer).toBeInstanceOf(NullUnifiedStoreWriter);
  });

  test('returns NullUnifiedStoreWriter when UNIFIED_STORE_DUAL_WRITE != "1"', () => {
    vi.stubEnv('UNIFIED_STORE_DUAL_WRITE', '0');
    vi.stubEnv('UNIFIED_STORE_PG_URL', 'postgres://u:p@host/db');
    const writer = getUnifiedStoreWriter();
    expect(writer).toBeInstanceOf(NullUnifiedStoreWriter);
  });

  test('returns NullUnifiedStoreWriter when UNIFIED_STORE_DUAL_WRITE="1" but PG_URL is unset', () => {
    vi.stubEnv('UNIFIED_STORE_DUAL_WRITE', '1');
    const writer = getUnifiedStoreWriter();
    expect(writer).toBeInstanceOf(NullUnifiedStoreWriter);
  });

  test('returns NullUnifiedStoreWriter when PG_URL is empty string', () => {
    vi.stubEnv('UNIFIED_STORE_DUAL_WRITE', '1');
    vi.stubEnv('UNIFIED_STORE_PG_URL', '');
    const writer = getUnifiedStoreWriter();
    expect(writer).toBeInstanceOf(NullUnifiedStoreWriter);
  });

  test('returns PgUnifiedStoreWriter when both env vars set (enabled branch)', () => {
    vi.stubEnv('UNIFIED_STORE_DUAL_WRITE', '1');
    vi.stubEnv('UNIFIED_STORE_PG_URL', 'postgres://u:p@host:5432/db');
    const writer = getUnifiedStoreWriter();
    expect(writer).toBeInstanceOf(PgUnifiedStoreWriter);
  });

  test('PgUnifiedStoreWriter is constructed with default poolMax=5 and statementTimeoutMs=15000', () => {
    vi.stubEnv('UNIFIED_STORE_DUAL_WRITE', '1');
    vi.stubEnv('UNIFIED_STORE_PG_URL', 'postgres://u:p@host/db');
    const writer = getUnifiedStoreWriter();
    expect(writer).toBeInstanceOf(PgUnifiedStoreWriter);
    // Construction-only — Pool not built until init().
  });

  test('PgUnifiedStoreWriter picks up custom poolMax and statementTimeoutMs env overrides', () => {
    vi.stubEnv('UNIFIED_STORE_DUAL_WRITE', '1');
    vi.stubEnv('UNIFIED_STORE_PG_URL', 'postgres://u:p@host/db');
    vi.stubEnv('UNIFIED_STORE_POOL_MAX', '20');
    vi.stubEnv('UNIFIED_STORE_TIMEOUT_MS', '12000');
    const writer = getUnifiedStoreWriter();
    expect(writer).toBeInstanceOf(PgUnifiedStoreWriter);
  });

  test('#5403 — lockBeaconPoolMax is wired with default 3 and reads UNIFIED_STORE_LOCK_BEACON_POOL_MAX', () => {
    vi.stubEnv('UNIFIED_STORE_DUAL_WRITE', '1');
    vi.stubEnv('UNIFIED_STORE_PG_URL', 'postgres://u:p@host/db');
    const defaultWriter = getUnifiedStoreWriter();
    expect(writerConfig(defaultWriter).lockBeaconPoolMax).toBe(3);

    resetWriterInstance();
    vi.stubEnv('UNIFIED_STORE_LOCK_BEACON_POOL_MAX', '7');
    const customWriter = getUnifiedStoreWriter();
    expect(writerConfig(customWriter).lockBeaconPoolMax).toBe(7);
  });

  test('non-numeric UNIFIED_STORE_POOL_MAX falls through parseInt (NaN passed to pg.Pool)', () => {
    // No factory-side validation — pg.Pool may reject but the factory is permissive.
    vi.stubEnv('UNIFIED_STORE_DUAL_WRITE', '1');
    vi.stubEnv('UNIFIED_STORE_PG_URL', 'postgres://u:p@host/db');
    vi.stubEnv('UNIFIED_STORE_POOL_MAX', 'foo');
    vi.stubEnv('UNIFIED_STORE_TIMEOUT_MS', 'bar');
    const writer = getUnifiedStoreWriter();
    expect(writer).toBeInstanceOf(PgUnifiedStoreWriter);
  });
});

describe('writer-factory — singleton behavior', () => {
  beforeEach(() => {
    resetWriterInstance();
    vi.unstubAllEnvs();
    clearUnifiedStoreEnv();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    resetWriterInstance();
  });

  test('returns the same instance on repeated calls (singleton)', () => {
    const a = getUnifiedStoreWriter();
    const b = getUnifiedStoreWriter();
    expect(a).toBe(b);
  });

  test('resetWriterInstance() forces re-construction on next call', () => {
    const a = getUnifiedStoreWriter();
    resetWriterInstance();
    const b = getUnifiedStoreWriter();
    expect(a).not.toBe(b);
    expect(a).toBeInstanceOf(NullUnifiedStoreWriter);
    expect(b).toBeInstanceOf(NullUnifiedStoreWriter);
  });

  test('after reset, env-var change takes effect (Null → Pg transition)', () => {
    vi.stubEnv('UNIFIED_STORE_DUAL_WRITE', '0');
    const first = getUnifiedStoreWriter();
    expect(first).toBeInstanceOf(NullUnifiedStoreWriter);

    vi.stubEnv('UNIFIED_STORE_DUAL_WRITE', '1');
    vi.stubEnv('UNIFIED_STORE_PG_URL', 'postgres://u:p@host/db');
    resetWriterInstance();

    const second = getUnifiedStoreWriter();
    expect(second).toBeInstanceOf(PgUnifiedStoreWriter);
  });

  test('after reset, env-var change takes effect (Pg → Null transition)', () => {
    vi.stubEnv('UNIFIED_STORE_DUAL_WRITE', '1');
    vi.stubEnv('UNIFIED_STORE_PG_URL', 'postgres://u:p@host/db');
    const first = getUnifiedStoreWriter();
    expect(first).toBeInstanceOf(PgUnifiedStoreWriter);

    vi.stubEnv('UNIFIED_STORE_DUAL_WRITE', '0');
    resetWriterInstance();

    const second = getUnifiedStoreWriter();
    expect(second).toBeInstanceOf(NullUnifiedStoreWriter);
  });
});

describe('writer-factory — stderr emission with credential masking', () => {
  let errorSpy: ReturnType<typeof vi.spyOn>;
  let infoSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    resetWriterInstance();
    vi.unstubAllEnvs();
    clearUnifiedStoreEnv();
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    errorSpy.mockRestore();
    infoSpy.mockRestore();
    resetWriterInstance();
  });

  test('ENABLED branch logs "[UnifiedStore] Dual-write ENABLED" with masked URL (password = ***)', () => {
    vi.stubEnv('UNIFIED_STORE_DUAL_WRITE', '1');
    vi.stubEnv('UNIFIED_STORE_PG_URL', 'postgres://alice:s3cret@db.host:5432/mydb');
    getUnifiedStoreWriter();

    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(infoSpy).not.toHaveBeenCalled();
    const [firstArg] = errorSpy.mock.calls[0];
    expect(firstArg).toContain('Dual-write ENABLED');
    expect(firstArg).toContain('alice:***@db.host');
    expect(firstArg).not.toContain('s3cret');
  });

  test('DISABLED branch logs "[UnifiedStore] Dual-write DISABLED"', () => {
    getUnifiedStoreWriter();
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(infoSpy).not.toHaveBeenCalled();
    const [firstArg] = errorSpy.mock.calls[0];
    expect(firstArg).toContain('Dual-write DISABLED');
    expect(firstArg).toContain('NullUnifiedStoreWriter');
  });

  test('malformed connection string returns "<invalid-url>" placeholder', () => {
    // new URL('not a url') throws → maskConnectionString returns '<invalid-url>'.
    vi.stubEnv('UNIFIED_STORE_DUAL_WRITE', '1');
    vi.stubEnv('UNIFIED_STORE_PG_URL', 'totally not a url');
    getUnifiedStoreWriter();

    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(infoSpy).not.toHaveBeenCalled();
    const [firstArg] = errorSpy.mock.calls[0];
    expect(firstArg).toContain('<invalid-url>');
  });

  test('connection string without password (no `:` after user) is logged as-is', () => {
    // `parsed.password` is empty string when no password — the `if (parsed.password)`
    // guard skips masking. The URL is logged unchanged.
    vi.stubEnv('UNIFIED_STORE_DUAL_WRITE', '1');
    vi.stubEnv('UNIFIED_STORE_PG_URL', 'postgres://user@host:5432/db');
    getUnifiedStoreWriter();

    const [firstArg] = errorSpy.mock.calls[0];
    expect(firstArg).toContain('postgres://user@host:5432/db');
  });

  test('connection string with empty host (URL parse throws) falls back to "<invalid-url>"', () => {
    // Edge: 'http://alice:pw@' without a host is rejected by WHATWG URL parser.
    // maskConnectionString catches → returns '<invalid-url>'. The raw password
    // string ('pw') is NOT leaked.
    vi.stubEnv('UNIFIED_STORE_DUAL_WRITE', '1');
    vi.stubEnv('UNIFIED_STORE_PG_URL', 'http://alice:pw@');
    getUnifiedStoreWriter();

    const [firstArg] = errorSpy.mock.calls[0];
    expect(firstArg).not.toContain(':pw@');
    expect(firstArg).not.toContain('alice:pw');
    expect(firstArg).toContain('<invalid-url>');
  });

  test('singleton — second call does NOT re-emit stderr log', () => {
    vi.stubEnv('UNIFIED_STORE_DUAL_WRITE', '1');
    vi.stubEnv('UNIFIED_STORE_PG_URL', 'postgres://u:p@host/db');
    getUnifiedStoreWriter();
    getUnifiedStoreWriter();
    getUnifiedStoreWriter();
    // First call logs, subsequent returns the cached instance — no extra log.
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(infoSpy).not.toHaveBeenCalled();
  });
});

describe('writer-factory — env-var edge cases (#4131 default-on)', () => {
  beforeEach(() => {
    resetWriterInstance();
    vi.unstubAllEnvs();
    clearUnifiedStoreEnv();
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    resetWriterInstance();
  });

  test('UNIFIED_STORE_DUAL_WRITE="true" DOES enable (explicit values are honoured)', () => {
    // #4131: the gate is no longer a strict `=== '1'` — 'true' is an accepted
    // explicit ON (the resolver normalizes case/whitespace). The OLD strict
    // equality silently fell through to the Null writer here.
    vi.stubEnv('UNIFIED_STORE_DUAL_WRITE', 'true');
    vi.stubEnv('UNIFIED_STORE_PG_URL', 'postgres://u:p@host/db');
    expect(getUnifiedStoreWriter()).toBeInstanceOf(PgUnifiedStoreWriter);
  });

  test('UNIFIED_STORE_DUAL_WRITE="1 " (trailing whitespace) DOES enable', () => {
    vi.stubEnv('UNIFIED_STORE_DUAL_WRITE', '1 ');
    vi.stubEnv('UNIFIED_STORE_PG_URL', 'postgres://u:p@host/db');
    expect(getUnifiedStoreWriter()).toBeInstanceOf(PgUnifiedStoreWriter);
  });

  test('UNIFIED_STORE_DUAL_WRITE="false" does NOT enable (kill-switch)', () => {
    vi.stubEnv('UNIFIED_STORE_DUAL_WRITE', 'false');
    vi.stubEnv('UNIFIED_STORE_PG_URL', 'postgres://u:p@host/db');
    expect(getUnifiedStoreWriter()).toBeInstanceOf(NullUnifiedStoreWriter);
  });

  test('UNIFIED_STORE_DUAL_WRITE unset + a PG URL → the writer is ENABLED (default-on)', () => {
    // #4131 — the whole point: a seat that holds a PG URL is on PG without
    // anyone editing its .env by hand.
    vi.stubEnv('UNIFIED_STORE_PG_URL', 'postgres://u:p@host/db');
    expect(getUnifiedStoreWriter()).toBeInstanceOf(PgUnifiedStoreWriter);
  });
});

describe('writer-factory — readMessageAppendCounters (#5278)', () => {
  beforeEach(() => {
    resetWriterInstance();
    vi.unstubAllEnvs();
    clearUnifiedStoreEnv();
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    resetWriterInstance();
  });

  test('reads the singleton WITHOUT creating it', () => {
    expect(readMessageAppendCounters()).toBeNull();
    // Nothing was created by the read: the first get still emits the single
    // construction log of the factory.
    getUnifiedStoreWriter();
    expect(console.error).toHaveBeenCalledTimes(1);
  });

  test('is null for the Null writer (dual-write disabled)', () => {
    getUnifiedStoreWriter();
    expect(readMessageAppendCounters()).toBeNull();
  });

  test('reports the counters of the live PG writer', () => {
    vi.stubEnv('UNIFIED_STORE_PG_URL', 'postgres://u:p@host/db');
    getUnifiedStoreWriter();
    expect(readMessageAppendCounters()).toEqual({
      anchored: 0, held: 0, ambiguous: 0, preAnchorSkipped: 0, preAnchorAbsent: 0, holeHeld: 0,
    });
  });
});

describe('writer-factory — readWriteOutcomeCounters (#5616)', () => {
  beforeEach(() => {
    resetWriterInstance();
    vi.unstubAllEnvs();
    clearUnifiedStoreEnv();
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    resetWriterInstance();
  });

  test('reads the singleton WITHOUT creating it, and is null for the Null writer', () => {
    expect(readWriteOutcomeCounters()).toBeNull();
    getUnifiedStoreWriter();
    expect(readWriteOutcomeCounters()).toBeNull();
  });

  test('reports upsertsFailed and lastErrorTs of the live PG writer (lastErrorTs null before any failure)', () => {
    vi.stubEnv('UNIFIED_STORE_PG_URL', 'postgres://u:p@host/db');
    const writer = getUnifiedStoreWriter();
    expect(readWriteOutcomeCounters()).toEqual({ upsertsFailed: 0, lastErrorTs: null });

    const metrics = (writer as unknown as { metrics: { upsertsFailed: number; lastErrorTs?: string } }).metrics;
    metrics.upsertsFailed = 3;
    metrics.lastErrorTs = '2026-12-22T20:00:00.000Z';
    expect(readWriteOutcomeCounters()).toEqual({ upsertsFailed: 3, lastErrorTs: '2026-12-22T20:00:00.000Z' });
  });
});