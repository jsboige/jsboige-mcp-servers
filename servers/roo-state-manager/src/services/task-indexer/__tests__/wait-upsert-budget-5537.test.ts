/**
 * #5537 (decision issuecomment-7925567853) — `safeQdrantUpsert`:
 *   point 1 — the final `wait=true` batch asks for a client whose abort budget
 *             is above the engine's wait horizon, and hands the engine an
 *             explicit `timeout` in SECONDS (integer);
 *             `wait_timeout` (a RESOLVED 200) is RETRYABLE, never permanent;
 *   point 2 — ONE durable line per FAILED batch through `loopLog`, with the
 *             class, the batch duration, the points, the attempt number and the
 *             first ≤ 200 bytes of the response body — and never a URL, a
 *             credential or a payload.
 *
 * Engine grounding (v1.20.2, tag v1.20.2, read-only):
 *   - `src/common/update.rs:42-43` — `?timeout=` is parsed as
 *     `Option<DurationSeconds<String>>`: seconds, integer;
 *   - `lib/collection/src/collection/point_ops.rs:269-283` — with a user
 *     timeout a shard past its wait horizon returns the `wait_timeout` STATUS
 *     instead of the `Timeout` error;
 *   - `src/actix/helpers.rs:258` — `StorageError::Timeout` → HTTP 408.
 *
 * The real client's wire behaviour (its own abort error, the resolved
 * wait_timeout body, the 408 error shape) is exercised with NO mock in
 * `wait-upsert-real-client-5537.test.ts`; this file pins the upsert loop's own
 * decisions against a stub client.
 *
 * @module services/task-indexer/__tests__/wait-upsert-budget-5537
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

const mockUpsert = vi.fn();
const mockGetQdrantClient = vi.fn();
const mockLoopInfo = vi.fn();

vi.mock('../../qdrant.js', () => ({
    // A 0-arg forwarder would record `getQdrantClient()` as called with
    // `undefined`; rest-spreading keeps the call arity exactly as production
    // makes it, so the assertions below read like the real calls.
    getQdrantClient: (...args: any[]) => mockGetQdrantClient(...args),
    resetQdrantClient: vi.fn(),
}));

vi.mock('../../openai.js', () => ({
    default: vi.fn(),
    getEmbeddingModel: vi.fn(() => 'text-embedding-3-small'),
    getEmbeddingDimensions: vi.fn(() => 1536),
}));

vi.mock('../EmbeddingValidator.js', () => ({
    validateVectorGlobal: vi.fn(),
    sanitizePayload: vi.fn((p: any) => p || {}),
}));

vi.mock('../QdrantHealthMonitor.js', () => ({
    networkMetrics: { qdrantCalls: 0, bytesTransferred: 0 },
}));

vi.mock('@vibesync/core/utils/logger', () => ({
    getDefaultLogger: () => ({ info: mockLoopInfo, warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

function points(n: number) {
    return Array.from({ length: n }, (_, i) => ({
        id: `pt-${i}`,
        vector: [0.1, 0.2],
        payload: { task_id: 't-5537', content: 'x' },
    })) as any[];
}

function failLines() {
    return mockLoopInfo.mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith('[#5537-upsert-fail]'));
}

const ENV_KEYS = ['QDRANT_WAIT_UPSERT_TIMEOUT_MS', 'INDEXING_BATCH_SIZE', 'QDRANT_URL'];

describe('#5537 — safeQdrantUpsert: budget, wait_timeout and the durable line', () => {
    const envBackup: Record<string, string | undefined> = {};

    beforeEach(() => {
        vi.resetModules();
        for (const k of ENV_KEYS) { envBackup[k] = process.env[k]; delete process.env[k]; }
        mockUpsert.mockReset();
        mockGetQdrantClient.mockReset();
        mockGetQdrantClient.mockReturnValue({ upsert: mockUpsert });
        mockLoopInfo.mockReset();
    });

    afterEach(() => {
        vi.useRealTimers();
        for (const k of ENV_KEYS) {
            if (envBackup[k] === undefined) delete process.env[k];
            else process.env[k] = envBackup[k];
        }
    });

    test('default budget: 75 000 ms, above the ~60 s engine horizon; engine timeout = half of it, floored, in whole seconds', async () => {
        const { waitUpsertBudgetMs, waitUpsertEngineTimeoutSeconds } = await import('../VectorIndexer.js');
        expect(waitUpsertBudgetMs()).toBe(75_000);
        expect(waitUpsertEngineTimeoutSeconds()).toBe(37);
        expect(Number.isInteger(waitUpsertEngineTimeoutSeconds())).toBe(true);
        expect(waitUpsertEngineTimeoutSeconds() * 1000).toBeLessThan(waitUpsertBudgetMs());

        process.env.QDRANT_WAIT_UPSERT_TIMEOUT_MS = '90000';
        expect(waitUpsertBudgetMs()).toBe(90_000);
        expect(waitUpsertEngineTimeoutSeconds()).toBe(45);

        for (const bad of ['0', '-5', 'garbage', '']) {
            process.env.QDRANT_WAIT_UPSERT_TIMEOUT_MS = bad;
            expect(waitUpsertBudgetMs()).toBe(75_000);
        }
        // A tiny budget still yields a valid non-zero engine timeout (the route
        // takes seconds; 0 would mean "no timeout" to it).
        process.env.QDRANT_WAIT_UPSERT_TIMEOUT_MS = '1';
        expect(waitUpsertEngineTimeoutSeconds()).toBe(1);
    });

    test('the wait=true batch asks for an extended client and sends wait + engine timeout (seconds)', async () => {
        const { safeQdrantUpsert } = await import('../VectorIndexer.js');
        mockUpsert.mockResolvedValue({ operation_id: 7, status: 'completed' });

        const ok = await safeQdrantUpsert(points(1));
        expect(ok).toBe(true);

        expect(mockGetQdrantClient).toHaveBeenCalledWith({ timeoutMs: 75_000 });
        const [, args] = mockUpsert.mock.calls[0];
        expect(args.wait).toBe(true);
        expect(args.timeout).toBe(37);
        expect(Number.isInteger(args.timeout)).toBe(true);
        expect(failLines()).toHaveLength(0); // no failure line on a success
    });

    test('a wait=false batch keeps the read client and sends NO engine timeout', async () => {
        process.env.INDEXING_BATCH_SIZE = '1';
        const { safeQdrantUpsert } = await import('../VectorIndexer.js');
        mockUpsert.mockResolvedValue({ operation_id: 1, status: 'acknowledged' });

        const ok = await safeQdrantUpsert(points(2));
        expect(ok).toBe(true);
        expect(mockUpsert).toHaveBeenCalledTimes(2);

        expect(mockGetQdrantClient).toHaveBeenNthCalledWith(1);
        expect(mockUpsert.mock.calls[0][1].wait).toBe(false);
        expect('timeout' in mockUpsert.mock.calls[0][1]).toBe(false);

        expect(mockGetQdrantClient).toHaveBeenNthCalledWith(2, { timeoutMs: 75_000 });
        expect(mockUpsert.mock.calls[1][1].wait).toBe(true);
        expect(mockUpsert.mock.calls[1][1].timeout).toBe(37);
    });

    test('a .env budget override is the one handed to the client', async () => {
        process.env.QDRANT_WAIT_UPSERT_TIMEOUT_MS = '120000';
        const { safeQdrantUpsert } = await import('../VectorIndexer.js');
        mockUpsert.mockResolvedValue({ operation_id: 7, status: 'completed' });

        await safeQdrantUpsert(points(1));
        expect(mockGetQdrantClient).toHaveBeenCalledWith({ timeoutMs: 120_000 });
        expect(mockUpsert.mock.calls[0][1].timeout).toBe(60);
    });

    test('wait_timeout is RETRYABLE: 3 attempts, false, never permanent — one durable line per failed attempt', async () => {
        const { safeQdrantUpsert } = await import('../VectorIndexer.js');
        mockUpsert.mockResolvedValue({ operation_id: 2, status: 'wait_timeout' });

        const ctx: { permanentFailure?: boolean } = {};
        const started = Date.now();
        const ok = await safeQdrantUpsert(points(3), ctx);
        const elapsed = Date.now() - started;

        expect(ok).toBe(false);
        expect(mockUpsert).toHaveBeenCalledTimes(3);      // 2 s + 4 s backoff
        expect(elapsed).toBeGreaterThanOrEqual(5500);
        expect(ctx.permanentFailure).toBeUndefined();      // retryable

        const lines = failLines();
        expect(lines).toHaveLength(3);
        for (const l of lines) {
            expect(l).toContain('class=wait_timeout');
            expect(l).toContain('wait=true');
            expect(l).toContain('points=3');
            expect(l).toContain('http_status=200');
            expect(l).toMatch(/attempt=[123]\/3/);
            expect(l).toMatch(/duration_ms=\d+/);
            expect(l).toContain('body=');
            expect(l).toContain('wait_timeout');
            expect(l).not.toContain('http://');
            expect(l).not.toContain('https://');
            expect(l).not.toContain('api-key');
        }
    }, 20000);

    test('wait_timeout then completed: the batch succeeds on retry; only the failed attempt is logged', async () => {
        const { safeQdrantUpsert } = await import('../VectorIndexer.js');
        mockUpsert
            .mockResolvedValueOnce({ operation_id: 3, status: 'wait_timeout' })
            .mockResolvedValueOnce({ operation_id: 4, status: 'completed' });

        const ok = await safeQdrantUpsert(points(1));
        expect(ok).toBe(true);
        expect(mockUpsert).toHaveBeenCalledTimes(2);

        const lines = failLines();
        expect(lines).toHaveLength(1);
        expect(lines[0]).toContain('class=wait_timeout');
        expect(lines[0]).toContain('attempt=1/3');
    }, 15000);

    test('a client abort is classed client_timeout and the line carries the attempt number', async () => {
        const { safeQdrantUpsert } = await import('../VectorIndexer.js');
        mockUpsert.mockRejectedValue(Object.assign(new Error('This operation was aborted'), {
            name: 'QdrantClientTimeoutError',
        }));

        const ok = await safeQdrantUpsert(points(1));
        expect(ok).toBe(false);

        const lines = failLines();
        expect(lines).toHaveLength(3);
        expect(lines[0]).toContain('class=client_timeout');
        expect(lines[0]).toContain('attempt=1/3');
        expect(lines[0]).toContain('points=1');
    }, 15000);

    test('an HTTP 400 in the MEASURED ApiError shape (.status + .data): permanent, and the 99-byte body lands on disk', async () => {
        const { safeQdrantUpsert } = await import('../VectorIndexer.js');
        // Shape measured 22/12 against the real client + a fake HTTP server
        // (see wait-upsert-real-client-5537.test.ts): `.name` is "Error", the
        // status and the body are `.status` and `.data`.
        const apiError = Object.assign(new Error('Bad Request'), {
            status: 400,
            statusText: 'Bad Request',
            data: { status: { error: 'Json error: Timeout: Update operation timed out in 128.00 seconds on 1 out of 2 shards.' } },
        });
        mockUpsert.mockRejectedValue(apiError);

        const ctx: { permanentFailure?: boolean } = {};
        const ok = await safeQdrantUpsert(points(2), ctx);
        expect(ok).toBe(false);
        expect(ctx.permanentFailure).toBe(true);
        expect(mockUpsert).toHaveBeenCalledTimes(1); // permanent: no retry

        const lines = failLines();
        expect(lines).toHaveLength(1);
        expect(lines[0]).toContain('class=http');
        expect(lines[0]).toContain('http_status=400');
        expect(lines[0]).toContain('wait=true');
        expect(lines[0]).toContain('body=');
        expect(lines[0]).toContain('Json error: Timeout');
        expect(lines[0].length).toBeLessThan(500);
    });

    test('an HTTP 400 in the fallback QdrantClientUnexpectedResponseError shape (status only in the message)', async () => {
        const { safeQdrantUpsert } = await import('../VectorIndexer.js');
        const body = JSON.stringify({ status: { error: 'Json error: Timeout: Update operation timed out in 128.00 seconds on 1 out of 2 shards.' } });
        mockUpsert.mockRejectedValue(Object.assign(new Error(`Unexpected Response: 400 (Bad Request)\n${body}`), {
            name: 'QdrantClientUnexpectedResponseError',
        }));

        const ctx: { permanentFailure?: boolean } = {};
        const ok = await safeQdrantUpsert(points(2), ctx);
        expect(ok).toBe(false);
        expect(ctx.permanentFailure).toBe(true);
        expect(mockUpsert).toHaveBeenCalledTimes(1); // permanent: no retry

        const lines = failLines();
        expect(lines).toHaveLength(1);
        expect(lines[0]).toContain('class=http');           // status parsed out of the client's message
        expect(lines[0]).toContain('http_status=400');
        expect(lines[0]).toContain('body=');
        expect(lines[0]).toContain('Timeout');
        expect(lines[0].length).toBeLessThan(400);
    });

    test('an HTTP 408 in the MEASURED ApiError shape (the engine Timeout path, actix/helpers.rs:258) is RETRYABLE', async () => {
        const { safeQdrantUpsert } = await import('../VectorIndexer.js');
        mockUpsert.mockRejectedValue(Object.assign(new Error('Request Timeout'), {
            status: 408,
            statusText: 'Request Timeout',
            data: { status: { error: 'Timeout: Update operation timed out in 60.00 seconds on 1 out of 1 shards.' } },
        }));

        const ctx: { permanentFailure?: boolean } = {};
        const ok = await safeQdrantUpsert(points(1), ctx);
        expect(ok).toBe(false);
        expect(ctx.permanentFailure).toBeUndefined(); // retryable, not the #2209 permanent path
        expect(mockUpsert).toHaveBeenCalledTimes(3);

        const lines = failLines();
        expect(lines).toHaveLength(3);
        expect(lines.every((l) => l.includes('class=http') && l.includes('http_status=408') && l.includes('Update operation timed out'))).toBe(true);
    }, 15000);

    test('an HTTP 408 in the fallback message shape is classed http too', async () => {
        const { safeQdrantUpsert } = await import('../VectorIndexer.js');
        mockUpsert.mockRejectedValue(Object.assign(new Error('Unexpected Response: 408 (Request Timeout)\n{"status":{"error":"Timeout: Update operation timed out in 60.00 seconds on 1 out of 1 shards."}}'), {
            name: 'QdrantClientUnexpectedResponseError',
        }));

        const ctx: { permanentFailure?: boolean } = {};
        const ok = await safeQdrantUpsert(points(1), ctx);
        expect(ok).toBe(false);
        expect(ctx.permanentFailure).toBeUndefined();
        expect(mockUpsert).toHaveBeenCalledTimes(3);

        const lines = failLines();
        expect(lines).toHaveLength(3);
        expect(lines.every((l) => l.includes('class=http') && l.includes('http_status=408'))).toBe(true);
    }, 15000);

    test('a legacy error.response.status shape is still classed http (the existing doubles)', async () => {
        const { safeQdrantUpsert, upsertErrorHttpStatus, classifyUpsertError } = await import('../VectorIndexer.js');
        const legacy = Object.assign(new Error('Service Unavailable'), {
            response: { status: 503, statusText: 'Service Unavailable', data: { error: 'busy' } },
        });
        expect(upsertErrorHttpStatus(legacy)).toBe(503);
        expect(classifyUpsertError(legacy)).toBe('http');

        mockUpsert.mockRejectedValue(legacy);
        await safeQdrantUpsert(points(1));
        const line = failLines()[0];
        expect(line).toContain('class=http');
        expect(line).toContain('http_status=503');
        expect(line).toContain('body=');
    }, 15000);

    test('a connection reset is classed connection_reset and carries no body field', async () => {
        const { safeQdrantUpsert } = await import('../VectorIndexer.js');
        mockUpsert.mockRejectedValue(Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }));

        const ok = await safeQdrantUpsert(points(1));
        expect(ok).toBe(false);

        const lines = failLines();
        expect(lines).toHaveLength(3);
        expect(lines[0]).toContain('class=connection_reset');
        expect(lines[0]).not.toContain('body=');
        expect(lines[0]).not.toContain('http_status=');
    }, 15000);

    test('the durable line never carries the Qdrant URL, a credential or a payload', async () => {
        const { safeQdrantUpsert } = await import('../VectorIndexer.js');
        process.env.QDRANT_URL = 'http://user:secret-pass@10.0.0.1:6333';
        mockUpsert.mockRejectedValue(Object.assign(new Error('Unexpected Response: 400 (Bad Request)\n{"status":{"error":"bad"}}'), {
            name: 'QdrantClientUnexpectedResponseError',
        }));

        await safeQdrantUpsert([{ id: 'p', vector: [0.5], payload: { content: 'PAYLOAD-TEXT', api_key: 'SECRET-KEY' } }] as any[]);

        const joined = failLines().join('\n');
        expect(joined).not.toContain('secret-pass');
        expect(joined).not.toContain('10.0.0.1');
        expect(joined).not.toContain('SECRET-KEY');
        expect(joined).not.toContain('PAYLOAD-TEXT');
        expect(joined).not.toContain('0.5');
    });

    test('an oversized body is truncated to 200 characters in the line', async () => {
        const { safeQdrantUpsert } = await import('../VectorIndexer.js');
        mockUpsert.mockRejectedValue(Object.assign(new Error('Unexpected Response: 400 (Bad Request)'), {
            name: 'QdrantClientUnexpectedResponseError',
            response: { status: 400, data: { error: 'x'.repeat(5000) } },
        }));

        await safeQdrantUpsert(points(1));
        const bodyField = / body=(.*)$/.exec(failLines()[0])?.[1] ?? '';
        expect(bodyField.length).toBeLessThan(240);
        expect(bodyField).toContain('xxxxxxxxxx');
    });
});
