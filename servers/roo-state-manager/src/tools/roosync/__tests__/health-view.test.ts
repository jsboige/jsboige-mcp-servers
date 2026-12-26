/**
 * Coverage for src/tools/roosync/health-view.ts (Cluster E file 1/3).
 *
 * Previously UNTESTED (R=2.0 — only the qdrant probe was exercised indirectly).
 * This file adds genuine branch coverage for the two most behavior-critical
 * exports plus the scoring orchestration:
 *
 *  - probeQdrantBackend(): the full #2628 regression suite. This is the fix
 *    that stops masking a live Qdrant 503/401/timeout as "OK" (env vars present
 *    but backend down). The source comment (L244-245) explicitly says "the
 *    regression suite asserts 503/401/timeout → false" — it did not exist.
 *  - formatMarkdown(): pure rendering incl. the 4-way Qdrant/Embeddings status
 *    that surfaces #2628/#2547 (MISSING / OK+reachable / FAIL-unreachable / OK).
 *  - roosyncHealthView(): orchestration + computeScore, covering the #2628
 *    scoring branch (configured-but-unreachable Qdrant → -10) and the
 *    includeEnvCheck toggle.
 *
 * Tests-only, 0 source runtime touched. Assertions anchored on the real source
 * contract (#815 scepticism method) — never fabricated.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';

// --- Mocks (relative to this test file; resolve to the same modules the source imports) ---

// Capabilities: controls qdrant/embeddings/sharedPath "configured" booleans.
const mockIsAvailable = vi.fn();
vi.mock('@vibesync/core/utils/server-capabilities', () => ({
  getServerCapabilities: () => ({ isAvailable: mockIsAvailable }),
}));

// Qdrant live probe uses global fetch; mocked per-test.
const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);

// Embedding backend probe (probeEmbeddingBackend).
const mockEmbeddingsCreate = vi.fn();
vi.mock('../../../services/openai.js', () => ({
  default: () => ({ embeddings: { create: mockEmbeddingsCreate } }),
  // #4352 (a5): the embeddings probe uses the interactive (query) client.
  getEmbeddingQueryClient: () => ({ embeddings: { create: mockEmbeddingsCreate } }),
  getEmbeddingModel: () => 'test-embed-model',
}));

// Drift collection: roosyncCompareConfig returns counts/items we control.
const mockCompareConfig = vi.fn();
vi.mock('../compare-config.js', () => ({
  roosyncCompareConfig: mockCompareConfig,
}));

// shared-state-path: point collectSystemHealth at a non-existent dashboards dir
// so it short-circuits to {0,0,0,['DASHBOARDS_DIR_MISSING']} (no machine deduction).
// Hoisted so tests can re-point it at a real temp dashboards dir (#3160).
const { mockGetSharedStatePath } = vi.hoisted(() => ({
  mockGetSharedStatePath: vi.fn(() => '/tmp/health-view-test-nonexistent-shared'),
}));
vi.mock('../../../utils/shared-state-path.js', () => ({
  getSharedStatePath: mockGetSharedStatePath,
  assertSharedStoreAccessible: () => {},
}));

// Registry source for collectSystemHealth (#3160): lazy-roosync's getRooSyncService.
const { mockGetRooSyncService } = vi.hoisted(() => ({
  mockGetRooSyncService: vi.fn(),
}));
vi.mock('../../../services/lazy-roosync.js', () => ({
  getRooSyncService: mockGetRooSyncService,
}));

// Stable localMachineId (os.hostname varies by runner). Partial mock: keep the
// real module (createLogger → dashboard-activity needs os.tmpdir()) and only
// override hostname.
vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, hostname: () => 'myia-test-machine' };
});

// NOTE: collectSystemHealth still imports fs + dashboard-activity + lazy-roosync.
// With a non-existent shared path, existsSync(dashboardsDir) is false → it returns
// early before touching those, so they need no mock.

import { probeQdrantBackend, formatMarkdown, roosyncHealthView, type HealthViewResult } from '../health-view.js';
// ms#1569: parity assertion — the two presence tools must agree on the total.
import { roosyncGetStatus } from '../get-status.js';

beforeEach(() => {
  vi.clearAllMocks();
  mockIsAvailable.mockReset();
  mockFetch.mockReset();
  mockEmbeddingsCreate.mockReset();
  mockCompareConfig.mockReset();
  mockGetSharedStatePath.mockReturnValue('/tmp/health-view-test-nonexistent-shared');
  mockGetRooSyncService.mockReset();
  // Default: everything configured & available; drift clean.
  mockIsAvailable.mockImplementation((cap: string) => cap === 'sharedPath' || cap === 'qdrant' || cap === 'embeddings');
  mockCompareConfig.mockResolvedValue({
    target: 'remote',
    summary: { critical: 0, important: 0, warning: 0, info: 0 },
    differences: [],
  });
  // Default clean env: ALL 6 CRITICAL_ENV_VARS present (4× EMBEDDING_* warning +
  // QDRANT_URL + QDRANT_API_KEY critical). Without this, collectEnvCheck returns
  // missing EMBEDDING_* on runners where those vars are absent (CI) → "Set ..."
  // recommendations → generateRecommendations never reaches its "All systems
  // nominal" empty-recs branch (the HEALTHY-baseline test would flake).
  // Locally these leak in via .env; CI has no .env → must be set explicitly.
  // The "missing env" test deletes QDRANT_URL/QDRANT_API_KEY explicitly.
  process.env.QDRANT_URL = 'https://qdrant.example.com';
  process.env.QDRANT_API_KEY = 'test-key';
  process.env.EMBEDDING_MODEL = 'test-model';
  process.env.EMBEDDING_DIMENSIONS = '1536';
  process.env.EMBEDDING_API_BASE_URL = 'https://embed.example.com';
  process.env.EMBEDDING_API_KEY = 'test-embed-key';
});

afterEach(() => {
  // Restore env vars we may have stubbed.
  const envKeys = [
    'QDRANT_URL', 'QDRANT_API_KEY', 'QDRANT_HEALTH_PROBE_TIMEOUT_MS',
    'EMBEDDING_MODEL', 'EMBEDDING_DIMENSIONS', 'EMBEDDING_API_BASE_URL', 'EMBEDDING_API_KEY',
  ];
  for (const k of envKeys) delete process.env[k];
  // Clean up temp dashboards dirs created by #3160 tests.
  if (tempDashboardsDir) {
    rmSync(tempDashboardsDir, { recursive: true, force: true });
    tempDashboardsDir = undefined;
  }
});

// Temp dashboards dir for the #3160 real-dir test (cleaned up in afterEach).
let tempDashboardsDir: string | undefined;

// ============================================================
// Part A — probeQdrantBackend (#2628 regression suite)
// ============================================================
describe('probeQdrantBackend (#2628/#2977 regression suite)', () => {
  it('returns reachable:false + kind unconfigured when QDRANT_URL is not set', async () => {
    delete process.env.QDRANT_URL;
    const r = await probeQdrantBackend();
    expect(r.reachable).toBe(false);
    expect(r.kind).toBe('unconfigured');
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('is reachable on a 2xx response and strips trailing slashes from the URL', async () => {
    process.env.QDRANT_URL = 'https://qdrant.example.com///';
    mockFetch.mockResolvedValueOnce({ ok: true, status: 200 });
    const r = await probeQdrantBackend();
    expect(r.reachable).toBe(true);
    expect(r.kind).toBe('ok');
    expect(mockFetch).toHaveBeenCalledTimes(1);
    const calledUrl = mockFetch.mock.calls[0][0] as string;
    expect(calledUrl).toBe('https://qdrant.example.com/collections');
  });

  // #4880: the probe dials the SAME URL as the Qdrant client.
  it('dials a localhost QDRANT_URL as 127.0.0.1 (kill switch keeps the name)', async () => {
    process.env.QDRANT_URL = 'http://localhost:6333';
    delete process.env.QDRANT_LOOPBACK_LITERAL;
    mockFetch.mockResolvedValueOnce({ ok: true, status: 200 });
    await probeQdrantBackend();
    expect(mockFetch.mock.calls[0][0]).toBe('http://127.0.0.1:6333/collections');
    process.env.QDRANT_LOOPBACK_LITERAL = '0';
    try {
      mockFetch.mockResolvedValueOnce({ ok: true, status: 200 });
      await probeQdrantBackend();
      expect(mockFetch.mock.calls[1][0]).toBe('http://localhost:6333/collections');
    } finally {
      delete process.env.QDRANT_LOOPBACK_LITERAL;
    }
  });

  // #2977: each non-reachable outcome now carries a cause-specific kind. 401/403 = AUTH
  // (server up, key refused); 503/500/404 = HTTP (server answered, request failed).
  it.each([
    ['503 service unavailable', 503, 'http'],
    ['500 internal error', 500, 'http'],
    ['404 not found', 404, 'http'],
    ['401 unauthorized (auth failure)', 401, 'auth'],
    ['403 forbidden (auth failure)', 403, 'auth'],
  ])('returns reachable:false + kind %s on HTTP %s (resp.ok false)', async (_label, status, expectedKind) => {
    process.env.QDRANT_URL = 'https://qdrant.example.com';
    // Simulate the real resp.ok semantics: ok is true only for 2xx. Return the status so
    // the probe can classify auth (401/403) vs http (other non-2xx) — the #2977 distinction.
    const okStatus = status >= 200 && status < 300;
    mockFetch.mockReset();
    mockFetch.mockResolvedValueOnce({ ok: okStatus, status });
    const r = await probeQdrantBackend();
    expect(r.reachable).toBe(false);
    expect(r.kind).toBe(expectedKind);
    expect(r.status).toBe(status);
  });

  it('returns reachable:false + kind network when fetch throws (ECONNRESET / fetch failed)', async () => {
    process.env.QDRANT_URL = 'https://qdrant.example.com';
    mockFetch.mockRejectedValueOnce(new Error('fetch failed'));
    const r = await probeQdrantBackend();
    expect(r.reachable).toBe(false);
    expect(r.kind).toBe('network');
  });

  it('returns reachable:false + kind timeout on AbortError', async () => {
    process.env.QDRANT_URL = 'https://qdrant.example.com';
    process.env.QDRANT_HEALTH_PROBE_TIMEOUT_MS = '50';
    // fetch rejects with an AbortError-like object when the controller aborts.
    const abortErr = new Error('The operation was aborted');
    abortErr.name = 'AbortError';
    // Make fetch hang past the 50ms timeout so the AbortController fires.
    mockFetch.mockImplementationOnce(() => new Promise((_resolve, reject) => {
      setTimeout(() => reject(abortErr), 200);
    }));
    const start = Date.now();
    const r = await probeQdrantBackend();
    expect(r.reachable).toBe(false);
    expect(r.kind).toBe('timeout');
    // Bounded: should return well before the 200ms fake-fetch reject.
    expect(Date.now() - start).toBeLessThan(500);
  });

  it('sends api-key header when QDRANT_API_KEY is set', async () => {
    process.env.QDRANT_URL = 'https://qdrant.example.com';
    process.env.QDRANT_API_KEY = 'secret-key';
    mockFetch.mockResolvedValueOnce({ ok: true });
    await probeQdrantBackend();
    const opts = mockFetch.mock.calls[0][1] as RequestInit;
    expect(opts.method).toBe('GET');
    expect((opts.headers as Record<string, string>)['api-key']).toBe('secret-key');
    expect((opts.headers as Record<string, string>)['Content-Type']).toBe('application/json');
  });

  it('does not set api-key header when QDRANT_API_KEY is absent', async () => {
    process.env.QDRANT_URL = 'https://qdrant.example.com';
    delete process.env.QDRANT_API_KEY;
    mockFetch.mockResolvedValueOnce({ ok: true });
    await probeQdrantBackend();
    const opts = mockFetch.mock.calls[0][1] as RequestInit;
    expect((opts.headers as Record<string, string>)['api-key']).toBeUndefined();
  });
});

// ============================================================
// Part B — formatMarkdown (pure rendering, 4-way #2628/#2547 status)
// ============================================================
describe('formatMarkdown', () => {
  const base: HealthViewResult = {
    status: 'HEALTHY',
    score: 100,
    timestamp: '2026-07-01T00:00:00.000Z',
    localMachine: 'myia-test',
    systemHealth: { machinesOnline: 6, machinesUnknown: 0, machinesTotal: 6, flags: [], lastSeenByMachine: {} },
    capabilities: { sharedPath: true, qdrant: true, embeddings: true },
    drift: { checked: true, driftSource: 'myia-test', driftTarget: 'remote', driftTargetSelection: 'registry-default', critical: 0, important: 0, warning: 0, info: 0, items: [] },
    envCheck: { checked: true, missing: [], present: ['QDRANT_URL'] },
    recommendations: ['All systems nominal'],
  };

  it('renders OK icon for HEALTHY', () => {
    const md = formatMarkdown({ ...base, status: 'HEALTHY' });
    expect(md).toContain('[OK] Cluster Health View — myia-test');
    expect(md).toContain('**Status:** HEALTHY | **Score:** 100/100');
  });

  it('renders WARN icon for WARNING', () => {
    expect(formatMarkdown({ ...base, status: 'WARNING', score: 65 })).toContain('[WARN]');
  });

  it('renders CRIT icon for CRITICAL', () => {
    expect(formatMarkdown({ ...base, status: 'CRITICAL', score: 30 })).toContain('[CRIT]');
  });

  it('reports Qdrant MISSING when not configured', () => {
    const md = formatMarkdown({ ...base, capabilities: { ...base.capabilities, qdrant: false } });
    expect(md).toContain('Qdrant: MISSING (not configured)');
  });

  it('reports Qdrant FAIL when configured but unreachable (#2628)', () => {
    const md = formatMarkdown({
      ...base,
      capabilities: { ...base.capabilities, qdrant: true, qdrantReachable: false },
    });
    expect(md).toContain('Qdrant: FAIL (configured but unreachable)');
  });

  it('reports Qdrant OK when configured + reachable', () => {
    const md = formatMarkdown({
      ...base,
      capabilities: { ...base.capabilities, qdrant: true, qdrantReachable: true },
    });
    expect(md).toContain('Qdrant: OK (configured + reachable)');
  });

  it('reports Qdrant OK (configured) when reachable is undefined', () => {
    const md = formatMarkdown({ ...base });
    expect(md).toContain('Qdrant: OK (configured)');
  });

  it('reports Embeddings DEGRADED when configured but unreachable (#2547)', () => {
    const md = formatMarkdown({
      ...base,
      capabilities: { ...base.capabilities, embeddings: true, embeddingsReachable: false },
    });
    expect(md).toContain('Embeddings: DEGRADED (configured but unreachable)');
  });

  it('renders drift items capped at 10 with an "and N more" line', () => {
    const items = Array.from({ length: 12 }, (_, i) => ({
      category: 'cat', severity: 'WARNING', path: `/p${i}`, description: `d${i}`,
    }));
    const md = formatMarkdown({ ...base, drift: { ...base.drift, warning: 12, items } });
    expect(md).toContain('... and 2 more');
  });

  it('renders "Not checked" when drift was not checked', () => {
    const md = formatMarkdown({ ...base, drift: { ...base.drift, checked: false, driftTarget: 'error: boom' } });
    expect(md).toContain('Not checked (error: boom)');
  });

  // #1161: the drift pair must be named, and a guessed target must say so.
  it('renders the drift pair with the "not a baseline" warning on a registry-default target (#1161)', () => {
    const md = formatMarkdown(base);
    expect(md).toContain('**Drift:** myia-test vs remote');
    expect(md).toContain('PAS une baseline flotte');
  });

  it('renders the drift pair without the warning on an explicit target (#1161)', () => {
    const md = formatMarkdown({ ...base, drift: { ...base.drift, driftTargetSelection: 'explicit' } });
    expect(md).toContain('**Drift:** myia-test vs remote');
    expect(md).not.toContain('PAS une baseline flotte');
  });

  it('lists MISSING env vars with severity', () => {
    const md = formatMarkdown({
      ...base,
      envCheck: { checked: true, missing: [{ name: 'QDRANT_URL', severity: 'critical' }], present: [] },
    });
    expect(md).toContain('MISSING: QDRANT_URL (critical)');
  });
});

// ============================================================
// Part C — roosyncHealthView orchestration + scoring (#2628 branch)
// ============================================================
describe('roosyncHealthView orchestration + scoring', () => {
  it('returns HEALTHY when everything is configured, reachable, and drift is clean', async () => {
    // qdrant probe (fetch) + embedding probe both succeed.
    mockFetch.mockResolvedValue({ ok: true });
    mockEmbeddingsCreate.mockResolvedValue({ data: [{ embedding: [0.1, 0.2, 0.3] }] });
    const result = await roosyncHealthView({});
    expect(result.status).toBe('HEALTHY');
    expect(result.score).toBeGreaterThanOrEqual(80);
    expect(result.capabilities.qdrantReachable).toBe(true);
    expect(result.capabilities.embeddingsReachable).toBe(true);
    expect(result.recommendations).toContain('All systems nominal');
  });

  // #1161: drift target transparency — explicit vs registry-default. The score
  // must no longer depend on the observer's seat without the reader knowing.
  it('#1161: explicit driftTarget is forwarded to roosyncCompareConfig and marked explicit', async () => {
    mockFetch.mockResolvedValue({ ok: true });
    mockEmbeddingsCreate.mockResolvedValue({ data: [{ embedding: [0.1] }] });
    mockCompareConfig.mockResolvedValue({
      target: 'myia-ai-01',
      summary: { critical: 0, important: 0, warning: 0, info: 0 },
      differences: [],
    });
    const result = await roosyncHealthView({ driftTarget: 'myia-ai-01' });
    expect(mockCompareConfig).toHaveBeenCalledWith(
      expect.objectContaining({ source: 'myia-test-machine', target: 'myia-ai-01', granularity: 'full' })
    );
    expect(result.drift.driftTargetSelection).toBe('explicit');
    expect(result.drift.driftSource).toBe('myia-test-machine');
    expect(result.drift.driftTarget).toBe('myia-ai-01');
  });

  it('#1161: without driftTarget the call omits target and the result is marked registry-default', async () => {
    mockFetch.mockResolvedValue({ ok: true });
    mockEmbeddingsCreate.mockResolvedValue({ data: [{ embedding: [0.1] }] });
    const result = await roosyncHealthView({});
    const called = mockCompareConfig.mock.calls[0][0] as Record<string, unknown>;
    expect(called.source).toBe('myia-test-machine');
    expect(called).not.toHaveProperty('target');
    expect(result.drift.driftTargetSelection).toBe('registry-default');
  });

  it('#2628: configured-but-unreachable Qdrant deducts score and surfaces a FAIL verdict + recommendation', async () => {
    // qdrant configured (isAvailable true) but the live probe 503s.
    mockFetch.mockResolvedValue({ ok: false }); // unreachable
    mockEmbeddingsCreate.mockResolvedValue({ data: [{ embedding: [0.1] }] });
    const result = await roosyncHealthView({});
    // Source: qdrantReachable===false → -10 vs reachable. Score still >= 50 here
    // (sharedPath+embeddings+drift clean) but strictly less than the HEALTHY baseline.
    expect(result.capabilities.qdrantReachable).toBe(false);
    expect(result.score).toBeLessThan(100);
    // #2977: the recommendation now names the cause (HTTP/AUTH/TIMEOUT/NETWORK), not just
    // "a real outage". The prefix stays stable across all branches, so assert it.
    expect(result.recommendations).toEqual(
      expect.arrayContaining([
        expect.stringContaining('Qdrant configured but NOT REACHABLE'),
      ])
    );
  });

  it('#2977 follow-up (web1 review): network-kind recommendation interpolates the configured QDRANT_URL host, not a hardcoded qdrant.myia.io', async () => {
    // qdrant configured, embeddings configured; fetch THROWS → probe kind 'network'.
    process.env.QDRANT_URL = 'https://qdrant-custom.example.io';
    process.env.QDRANT_API_KEY = 'test-key';
    mockFetch.mockRejectedValueOnce(new Error('fetch failed'));
    mockEmbeddingsCreate.mockResolvedValue({ data: [{ embedding: [0.1] }] });
    const result = await roosyncHealthView({});
    expect(result.capabilities.qdrantReachable).toBe(false);
    expect(result.capabilities.qdrantProbe?.kind).toBe('network');
    const rec = result.recommendations.find((r) => r.includes('NOT REACHABLE'));
    expect(rec).toBeDefined();
    // Host is derived from QDRANT_URL — the hint matches the actual deployment.
    expect(rec).toContain('qdrant-custom.example.io');
    expect(rec).not.toContain('qdrant.myia.io');
  });

  it('includeEnvCheck=false skips env var collection', async () => {
    mockFetch.mockResolvedValue({ ok: true });
    mockEmbeddingsCreate.mockResolvedValue({ data: [{ embedding: [0.1] }] });
    const result = await roosyncHealthView({ includeEnvCheck: false });
    expect(result.envCheck.checked).toBe(false);
    expect(result.envCheck.missing).toEqual([]);
  });

  it('missing critical env vars reduces the score', async () => {
    // Embeddings configured false → probe skipped; qdrant configured + reachable.
    mockIsAvailable.mockImplementation((cap: string) => cap === 'sharedPath' || cap === 'qdrant');
    mockFetch.mockResolvedValue({ ok: true });
    // Force QDRANT_URL + QDRANT_API_KEY missing (critical env vars).
    delete process.env.QDRANT_URL;
    delete process.env.QDRANT_API_KEY;
    const result = await roosyncHealthView({});
    expect(result.envCheck.missing.map(m => m.name)).toEqual(
      expect.arrayContaining(['QDRANT_URL', 'QDRANT_API_KEY'])
    );
    // 2 critical env missing → -20. Score must reflect the deduction.
    expect(result.score).toBeLessThanOrEqual(80);
  });

  it('#3160: surfaces lastSeenByMachine + offline detail from a real dashboards dir', async () => {
    // Real dashboards dir: ai-01 fresh (<8h), po-2025 stale (>8h), web1 never seen.
    const dir = mkdtempSync(tmpdir() + '/health-view-3160-');
    tempDashboardsDir = dir;
    mkdirSync(dir + '/dashboards', { recursive: true });
    const fresh = new Date().toISOString();
    const stale = new Date(Date.now() - 28 * 3600 * 1000).toISOString();
    writeFileSync(dir + '/dashboards/workspace-test.md',
      `## Intercom\n` +
      `### [${fresh}] myia-ai-01|roo-extensions\nfresh message\n` +
      `### [${stale}] myia-po-2025|roo-extensions\nstale message\n`
    );
    mockGetSharedStatePath.mockReturnValue(dir);
    mockGetRooSyncService.mockResolvedValue({
      getKnownMachineIds: () => ['myia-ai-01', 'myia-po-2025', 'myia-web1'],
    });
    mockFetch.mockResolvedValue({ ok: true });
    mockEmbeddingsCreate.mockResolvedValue({ data: [{ embedding: [0.1] }] });

    const result = await roosyncHealthView({});

    // Presence: ai-01 online; po-2025 stale (>8h); web1 never seen.
    expect(result.systemHealth.machinesOnline).toBe(1);
    expect(result.systemHealth.machinesUnknown).toBe(2);
    // Provenance per machine — the #3160 diagnostic payload.
    expect(result.systemHealth.lastSeenByMachine['myia-ai-01']).toBe(fresh);
    expect(result.systemHealth.lastSeenByMachine['myia-po-2025']).toBe(stale);
    expect(result.systemHealth.lastSeenByMachine['myia-web1']).toBeNull();
    // #3160: recommendation says UNKNOWN (unobserved), NOT "offline"/"down",
    // names the machines and their last-seen (null → "never"), and gates
    // escalation behind a re-read instead of suggesting [WAKE].
    const offlineRec = result.recommendations.find(r => r.includes('machine(s) UNKNOWN'));
    expect(offlineRec).toBeDefined();
    expect(offlineRec).toContain('NOT confirmed down');
    expect(offlineRec).toContain('myia-po-2025 last-seen');
    expect(offlineRec).toContain('myia-web1 last-seen never');
    expect(offlineRec).toContain('stale GDrive mirror');
    expect(offlineRec).not.toContain('machine(s) offline');
  });

  it('#4344: a newer message sitting in archive/ beats the stale live line (real archive path)', async () => {
    // health-view runs the REAL dashboard-activity (no mock): the widened
    // archive lookup is pinned end-to-end here. po-2025's live line is 28h
    // old, but a message archived 2h ago (condensed 1h ago) carries a fresher
    // timestamp — the exact web2 shape the issue reported.
    const dir = mkdtempSync(tmpdir() + '/health-view-4344-');
    tempDashboardsDir = dir;
    mkdirSync(dir + '/dashboards/archive', { recursive: true });
    const stale = new Date(Date.now() - 28 * 3600 * 1000);
    const archived = new Date(Date.now() - 2 * 3600 * 1000);
    const condensed = new Date(Date.now() - 1 * 3600 * 1000);
    writeFileSync(dir + '/dashboards/workspace-test.md',
      `## Intercom\n### [${stale.toISOString()}] myia-po-2025|roo-extensions\nstale live line\n`);
    // Archive names embed the condensation date, `:` replaced by `-`, seconds
    // precision — the shape `dateOf`/`isoOf` parse.
    const fname = 'workspace-test-' + condensed.toISOString().slice(0, 19).replace(/:/g, '-') + '.md';
    writeFileSync(dir + '/dashboards/archive/' + fname,
      `### [${archived.toISOString()}] myia-po-2025|roo-extensions\narchived [DONE]\n`);
    mockGetSharedStatePath.mockReturnValue(dir);
    mockGetRooSyncService.mockResolvedValue({
      getKnownMachineIds: () => ['myia-po-2025'],
    });
    mockFetch.mockResolvedValue({ ok: true });
    mockEmbeddingsCreate.mockResolvedValue({ data: [{ embedding: [0.1] }] });

    const result = await roosyncHealthView({});

    // The archived timestamp beats the stale live floor: recovered lastSeen,
    // machine online again — the freeze is gone.
    expect(result.systemHealth.lastSeenByMachine['myia-po-2025']).toBe(archived.toISOString());
    expect(result.systemHealth.machinesOnline).toBe(1);
    expect(result.systemHealth.machinesUnknown).toBe(0);
  });

  it('#4344 review: count, list and flags derive from one canonical stale set', async () => {
    // Two stale FLEET machines, one on each side of the registry boundary — the
    // shape the coordinator flagged: `machinesStale: 2` with `staleMachines: []`.
    //  - myia-po-2026: listed in the registry, last activity 9 days old, so it is
    //    classified by the registry loop.
    //  - myia-po-2027: canonical fleet seat ABSENT from the registry, 30 days
    //    old, so only the activity loop can see it (#4344 residual: still STALE).
    //  - myia-po-2025-win32-x64: 30 days old too, but an author name the fleet
    //    does not know. Until #2478 this line was the "activity-only ghost" and
    // was STALE; it is now set aside — named, not classified.
    const dir = mkdtempSync(tmpdir() + '/health-view-4344-set-');
    tempDashboardsDir = dir;
    mkdirSync(dir + '/dashboards', { recursive: true });
    const fresh = new Date().toISOString();
    const nineDays = new Date(Date.now() - 9 * 24 * 3600 * 1000).toISOString();
    const thirtyDays = new Date(Date.now() - 30 * 24 * 3600 * 1000).toISOString();
    writeFileSync(dir + '/dashboards/workspace-test.md',
      `## Intercom\n` +
      `### [${fresh}] myia-ai-01|roo-extensions\nfresh message\n` +
      `### [${nineDays}] myia-po-2026|roo-extensions\nnine days silent\n`
    );
    writeFileSync(dir + '/dashboards/workspace-fleet.md',
      `## Intercom\n### [${thirtyDays}] myia-po-2027|roo-extensions\nfleet seat silent 30 days\n`
    );
    writeFileSync(dir + '/dashboards/workspace-ghost.md',
      `## Intercom\n### [${thirtyDays}] myia-po-2025-win32-x64|roo-extensions\nghost line\n`
    );
    mockGetSharedStatePath.mockReturnValue(dir);
    mockGetRooSyncService.mockResolvedValue({
      getKnownMachineIds: () => ['myia-ai-01', 'myia-po-2026'],
    });
    mockFetch.mockResolvedValue({ ok: true });
    mockEmbeddingsCreate.mockResolvedValue({ data: [{ embedding: [0.1] }] });

    const result = await roosyncHealthView({});

    // The structured list names exactly what the count counts — the contract the
    // coordinator asked for (it was `machinesStale: 2, staleMachines: []`).
    expect(result.systemHealth.machinesStale).toBe(2);
    expect(result.systemHealth.staleMachines).toHaveLength(2);
    expect(result.systemHealth.machinesStale).toBe(result.systemHealth.staleMachines.length);
    expect(result.systemHealth.staleMachines).toEqual(
      expect.arrayContaining(['myia-po-2026', 'myia-po-2027'])
    );
    // Exactly one STALE: flag per member — the fleet seat outside the registry
    // included, because get-status flags it and the two tools must agree (#2546).
    const staleFlags = result.systemHealth.flags.filter(f => f.startsWith('STALE:'));
    expect(staleFlags).toHaveLength(2);
    expect(staleFlags).toEqual(
      expect.arrayContaining(['STALE:myia-po-2026', 'STALE:myia-po-2027'])
    );
    // #2478: the off-fleet author name is named and classified nowhere.
    expect(result.systemHealth.offFleetMachines).toEqual([
      { id: 'myia-po-2025-win32-x64', lastSeen: thirtyDays },
    ]);
    expect(result.systemHealth.staleMachines).not.toContain('myia-po-2025-win32-x64');
    expect(result.systemHealth.flags).not.toContain('STALE:myia-po-2025-win32-x64');
    expect(result.systemHealth.lastSeenByMachine).not.toHaveProperty('myia-po-2025-win32-x64');
    // Presence arithmetic stays coherent: 1 online, 0 unknown, 2 stale.
    expect(result.systemHealth.machinesOnline).toBe(1);
    expect(result.systemHealth.machinesUnknown).toBe(0);
    // ms#1569 blocking point 2: a fleet seat outside the registry is
    // observability, not a fleet member. Two registry machines -> the total is
    // 2, NOT 3 (the activity-only id must not inflate the denominator).
    expect(result.systemHealth.machinesTotal).toBe(2);
  });

  it('ms#1569 + #2478: machinesTotal is registry-based, and both tools set the off-fleet name aside alike', async () => {
    // The same fixture the coordinator flagged: 2 registry machines plus one
    // -win32-x64 author name. Both tools report the SAME total (the registry).
    // Until #2478 both listed the name as STALE; since #2478 neither does, and
    // both name it in `offFleetMachines` — the two tools still tell the same
    // story (#2546), only the story changed.
    const dir = mkdtempSync(tmpdir() + '/health-view-4344-parity-');
    tempDashboardsDir = dir;
    mkdirSync(dir + '/dashboards', { recursive: true });
    const fresh = new Date().toISOString();
    const nineDays = new Date(Date.now() - 9 * 24 * 3600 * 1000).toISOString();
    const thirtyDays = new Date(Date.now() - 30 * 24 * 3600 * 1000).toISOString();
    writeFileSync(dir + '/dashboards/workspace-test.md',
      `## Intercom\n` +
      `### [${fresh}] myia-ai-01|roo-extensions\nfresh message\n` +
      `### [${nineDays}] myia-po-2026|roo-extensions\nnine days silent\n`
    );
    writeFileSync(dir + '/dashboards/workspace-ghost.md',
      `## Intercom\n### [${thirtyDays}] myia-po-2025-win32-x64|roo-extensions\nghost line\n`
    );
    const registry = ['myia-ai-01', 'myia-po-2026'];
    mockGetSharedStatePath.mockReturnValue(dir);
    mockGetRooSyncService.mockResolvedValue({
      getKnownMachineIds: () => registry,
      // get-status reads these; both are .catch()-guarded but must exist.
      loadDashboard: async () => null,
      loadPendingDecisions: async () => [],
      getConfig: () => ({ machineId: 'myia-test-machine' }),
      getHeartbeatService: () => ({ getAllSchedulerMetrics: () => new Map() }),
    });
    mockFetch.mockResolvedValue({ ok: true });
    mockEmbeddingsCreate.mockResolvedValue({ data: [{ embedding: [0.1] }] });

    const health = await roosyncHealthView({});
    const status = await roosyncGetStatus({});

    expect(health.systemHealth.machinesTotal).toBe(registry.length);
    expect(status.machines.total).toBe(registry.length);
    expect(health.systemHealth.machinesTotal).toBe(status.machines.total);
    // ...and the registry's stale machine is the only one either tool flags.
    expect(health.systemHealth.staleMachines).toEqual(['myia-po-2026']);
    expect(status.machines.staleMachines).toEqual(['myia-po-2026']);
    // #2478: the off-fleet author name is named by both, classified by neither.
    const setAside = [{ id: 'myia-po-2025-win32-x64', lastSeen: thirtyDays }];
    expect(health.systemHealth.offFleetMachines).toEqual(setAside);
    expect(status.offFleetMachines).toEqual(setAside);
    expect(health.systemHealth.staleMachines).not.toContain('myia-po-2025-win32-x64');
    expect(status.machines.staleMachines).not.toContain('myia-po-2025-win32-x64');
    expect(health.systemHealth.flags).not.toContain('STALE:myia-po-2025-win32-x64');
    expect(status.flags).not.toContain('STALE:myia-po-2025-win32-x64');
    expect(health.systemHealth.lastSeenByMachine).not.toHaveProperty('myia-po-2025-win32-x64');
    expect(status.machineLastSeen).not.toHaveProperty('myia-po-2025-win32-x64');
  });

  describe('#2478 — off-fleet author names: admission and absence', () => {
    const GHOST = 'myia-po-2025-win32-x64';
    let savedRoster: string | undefined;

    beforeEach(() => {
      savedRoster = process.env.ROO_FLEET_ROSTER;
      delete process.env.ROO_FLEET_ROSTER;
    });
    afterEach(() => {
      if (savedRoster === undefined) delete process.env.ROO_FLEET_ROSTER;
      else process.env.ROO_FLEET_ROSTER = savedRoster;
    });

    /** One registry machine online + one 30-day-old line signed `ghost`. */
    const writeFixture = (ghost: string): string => {
      const dir = mkdtempSync(tmpdir() + '/health-view-2478-');
      tempDashboardsDir = dir;
      mkdirSync(dir + '/dashboards', { recursive: true });
      const fresh = new Date().toISOString();
      const thirtyDays = new Date(Date.now() - 30 * 24 * 3600 * 1000).toISOString();
      writeFileSync(dir + '/dashboards/workspace-test.md',
        `## Intercom\n### [${fresh}] myia-ai-01|roo-extensions\nfresh message\n`);
      writeFileSync(dir + '/dashboards/workspace-ghost.md',
        `## Intercom\n### [${thirtyDays}] ${ghost}|roo-extensions\nguest line\n`
      );
      return thirtyDays;
    };

    it('a name admitted by ROO_FLEET_ROSTER is a fleet machine: stale and flagged, not set aside', async () => {
      // Closed-when box 4 of the issue: a machine added through the roster is
      // not filtered. It is outside the registry and >7d old, so the #4344
      // residual applies — STALE with its flag, in both tools.
      process.env.ROO_FLEET_ROSTER = `myia-po-2029, ${GHOST}`;
      const registry = ['myia-ai-01'];
      const thirtyDays = writeFixture(GHOST);
      mockGetSharedStatePath.mockReturnValue(tempDashboardsDir!);
      mockGetRooSyncService.mockResolvedValue({
        getKnownMachineIds: () => registry,
        loadDashboard: async () => null,
        loadPendingDecisions: async () => [],
        getConfig: () => ({ machineId: 'myia-test-machine' }),
        getHeartbeatService: () => ({ getAllSchedulerMetrics: () => new Map() }),
      });
      mockFetch.mockResolvedValue({ ok: true });
      mockEmbeddingsCreate.mockResolvedValue({ data: [{ embedding: [0.1] }] });

      const health = await roosyncHealthView({});
      const status = await roosyncGetStatus({});

      expect(health.systemHealth.staleMachines).toEqual([GHOST]);
      expect(health.systemHealth.flags).toContain(`STALE:${GHOST}`);
      expect(health.systemHealth.lastSeenByMachine[GHOST]).toBe(thirtyDays);
      expect(status.machines.staleMachines).toEqual([GHOST]);
      expect(status.flags).toContain(`STALE:${GHOST}`);
      // Nothing was set aside: the field is absent from both answers.
      expect(health.systemHealth).not.toHaveProperty('offFleetMachines');
      expect(status).not.toHaveProperty('offFleetMachines');
    });

    it('without any off-fleet name the field is absent from both answers', async () => {
      // Box 3 of the issue: an off-fleet name absent >7d is no longer STALE.
      // This is the control — a FLEET seat in the same position stays STALE.
      const dir = mkdtempSync(tmpdir() + '/health-view-2478-clean-');
      tempDashboardsDir = dir;
      mkdirSync(dir + '/dashboards', { recursive: true });
      const nineDays = new Date(Date.now() - 9 * 24 * 3600 * 1000).toISOString();
      writeFileSync(dir + '/dashboards/workspace-test.md',
        `## Intercom\n### [${nineDays}] myia-po-2026|roo-extensions\nnine days silent\n`
      );
      const registry = ['myia-po-2026'];
      mockGetSharedStatePath.mockReturnValue(dir);
      mockGetRooSyncService.mockResolvedValue({
        getKnownMachineIds: () => registry,
        loadDashboard: async () => null,
        loadPendingDecisions: async () => [],
        getConfig: () => ({ machineId: 'myia-test-machine' }),
        getHeartbeatService: () => ({ getAllSchedulerMetrics: () => new Map() }),
      });
      mockFetch.mockResolvedValue({ ok: true });
      mockEmbeddingsCreate.mockResolvedValue({ data: [{ embedding: [0.1] }] });

      const health = await roosyncHealthView({});
      const status = await roosyncGetStatus({});

      // Box 3, control half: a REGISTRY machine absent >7d is still STALE.
      expect(health.systemHealth.staleMachines).toEqual(['myia-po-2026']);
      expect(status.machines.staleMachines).toEqual(['myia-po-2026']);
      expect(health.systemHealth).not.toHaveProperty('offFleetMachines');
      expect(status).not.toHaveProperty('offFleetMachines');
    });
  });

  it('ms#1569: a stale machine is named with the REGISTRY spelling in both tools', async () => {
    // Only reachable when the two spellings differ: the activity key is always
    // lowercase, the registry id keeps whatever was written. Before the fix,
    // health-view kept the lowercase activity key (stored first) while
    // get-status kept the registry id — same machine, two names in the fleet.
    const dir = mkdtempSync(tmpdir() + '/health-view-4344-case-');
    tempDashboardsDir = dir;
    mkdirSync(dir + '/dashboards', { recursive: true });
    const nineDays = new Date(Date.now() - 9 * 24 * 3600 * 1000).toISOString();
    writeFileSync(dir + '/dashboards/workspace-test.md',
      `## Intercom\n### [${nineDays}] myia-po-2026|roo-extensions\nnine days silent\n`
    );
    const registry = ['MyIA-Po-2026'];
    mockGetSharedStatePath.mockReturnValue(dir);
    mockGetRooSyncService.mockResolvedValue({
      getKnownMachineIds: () => registry,
      loadDashboard: async () => null,
      loadPendingDecisions: async () => [],
      getConfig: () => ({ machineId: 'myia-test-machine' }),
      getHeartbeatService: () => ({ getAllSchedulerMetrics: () => new Map() }),
    });
    mockFetch.mockResolvedValue({ ok: true });
    mockEmbeddingsCreate.mockResolvedValue({ data: [{ embedding: [0.1] }] });

    const health = await roosyncHealthView({});
    const status = await roosyncGetStatus({});

    expect(health.systemHealth.staleMachines).toEqual(['MyIA-Po-2026']);
    expect(health.systemHealth.flags).toContain('STALE:MyIA-Po-2026');
    expect(status.machines.staleMachines).toEqual(['MyIA-Po-2026']);
  });
});
