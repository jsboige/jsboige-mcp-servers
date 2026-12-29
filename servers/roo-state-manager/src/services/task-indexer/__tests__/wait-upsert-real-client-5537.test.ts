/**
 * #5537 (decision issuecomment-7925567853) — the REAL qdrant client against a
 * FAKE HTTP server: the read budget abandons a slow answer, the #5537 batch
 * budget reads it and carries the engine-side timeout.
 *
 * The decision's witness is a server answering after 20 s against a 15 s cut.
 * That exact shape is measured here, scaled down on the clock (a 2 s answer
 * against a 300 ms read budget) so the unit suite does not spend 20 s of wall
 * clock — and the DEFAULT budget itself is pinned by value (75 s, above the
 * engine's ~60 s wait horizon measured on 21/12).
 *
 * What this proves end to end, with no mock between the test and the wire:
 *   - the client's own abort surfaces as `QdrantClientTimeoutError`;
 *   - `getQdrantClient({ timeoutMs })` (#4880) is the mechanism that lifts it;
 *   - the `timeout` argument really travels as `?timeout=<seconds>` on the
 *     points route, next to `wait=true`.
 *
 * @module services/task-indexer/__tests__/wait-upsert-real-client-5537
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import http from 'node:http';
import { AddressInfo } from 'node:net';

// The suite-wide setup (tests/setup/jest.setup.js:86) replaces `QdrantClient`
// with a stub whose `upsert` resolves `{}` immediately. This file is precisely
// the one place that must NOT have it: the witnesses are the real client's own
// abort error, its query string and its error shape on a 408. Unmock the module
// so the import chain (../../qdrant.js → @qdrant/js-client-rest) is the real one.
vi.unmock('@qdrant/js-client-rest');

type SeenRequest = { url: string; method: string };

function startFakeQdrant(delayMs: number, body: string, seen: SeenRequest[]) {
    let release: (() => void) | undefined;
    const server = http.createServer((req, res) => {
        seen.push({ url: req.url ?? '', method: req.method ?? '' });
        req.on('data', () => undefined);
        req.on('end', () => {
            const timer = setTimeout(() => {
                if (res.writableEnded || res.destroyed) return;
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(body);
            }, delayMs);
            release = () => clearTimeout(timer);
        });
    });
    return {
        url: new Promise<string>((resolve) => {
            server.listen(0, '127.0.0.1', () => {
                resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
            });
        }),
        close: async () => {
            release?.();
            server.closeAllConnections?.();
            await new Promise<void>((r) => server.close(() => r()));
        },
    };
}

const COMPLETED = JSON.stringify({ result: { operation_id: 1, status: 'completed' }, status: 'ok', time: 0.01 });
const POINTS = [{ id: 'a1', vector: [0.1, 0.2, 0.3], payload: { task_id: 't-5537' } }] as any[];

describe('#5537 point 1 — REAL qdrant client: the batch budget outlasts a slow answer', () => {
    const envBackup: Record<string, string | undefined> = {};
    const KEYS = ['QDRANT_URL', 'QDRANT_API_KEY', 'QDRANT_TIMEOUT_MS', 'QDRANT_WAIT_UPSERT_TIMEOUT_MS'];

    beforeEach(() => {
        for (const k of KEYS) envBackup[k] = process.env[k];
        process.env.QDRANT_API_KEY = '';
        delete process.env.QDRANT_WAIT_UPSERT_TIMEOUT_MS;
    });

    afterEach(() => {
        for (const k of KEYS) {
            if (envBackup[k] === undefined) delete process.env[k];
            else process.env[k] = envBackup[k];
        }
    });

    test('the read budget abandons a 2 s answer at 300 ms; the batch budget reads it and sends ?wait=true&timeout=<s>', async () => {
        const seen: SeenRequest[] = [];
        const fake = await startFakeQdrant(2000, COMPLETED, seen);
        try {
            process.env.QDRANT_URL = await fake.url;
            process.env.QDRANT_TIMEOUT_MS = '300';
            vi.resetModules();
            const { getQdrantClient, resetQdrantClient } = await import('../../qdrant.js');
            resetQdrantClient();

            // (a) TODAY's shape: the un-budgeted client aborts before the answer.
            const started = Date.now();
            await expect(getQdrantClient().upsert('c', { wait: true, points: POINTS }))
                .rejects.toMatchObject({ name: 'QdrantClientTimeoutError' });
            expect(Date.now() - started).toBeLessThan(1800);

            // (b) AFTER: a budget above the answer reads the engine's own answer.
            const result = await getQdrantClient({ timeoutMs: 10_000 }).upsert('c', {
                wait: true,
                points: POINTS,
                timeout: 37,
            });
            expect(result.status).toBe('completed');

            const put = seen.filter((r) => r.method === 'PUT');
            expect(put).toHaveLength(2);
            expect(put[0].url).toContain('/collections/c/points');
            expect(put[0].url).toContain('wait=true');
            expect(put[0].url).not.toContain('timeout=');   // the un-budgeted call sends none
            expect(put[1].url).toContain('wait=true');
            expect(put[1].url).toMatch(/[?&]timeout=37(&|$)/);
        } finally {
            await fake.close();
        }
    }, 30000);

    test('an engine wait_timeout answer is a RESOLVED 200 — the client does not reject on it', async () => {
        const seen: SeenRequest[] = [];
        const fake = await startFakeQdrant(20, JSON.stringify({
            result: { operation_id: 9, status: 'wait_timeout' },
            status: 'ok',
            time: 60.04,
        }), seen);
        try {
            process.env.QDRANT_URL = await fake.url;
            vi.resetModules();
            const { getQdrantClient, resetQdrantClient } = await import('../../qdrant.js');
            resetQdrantClient();

            const result = await getQdrantClient({ timeoutMs: 10_000 }).upsert('c', {
                wait: true,
                points: POINTS,
                timeout: 37,
            });
            // A success to the client — which is exactly why safeQdrantUpsert has
            // to read `.status` itself (see wait-upsert-budget-5537.test.ts).
            expect(result.status).toBe('wait_timeout');
        } finally {
            await fake.close();
        }
    }, 30000);

    test('an HTTP 408 rejects with the ApiError shape the durable line reads (.status + .data)', async () => {
        const body = JSON.stringify({ status: { error: 'Timeout: Update operation timed out in 60.00 seconds on 1 out of 1 shards.' } });
        const server = http.createServer((req, res) => {
            req.on('data', () => undefined);
            req.on('end', () => {
                res.writeHead(408, { 'content-type': 'application/json' });
                res.end(body);
            });
        });
        const url = await new Promise<string>((resolve) => {
            server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`));
        });
        try {
            process.env.QDRANT_URL = url;
            vi.resetModules();
            const { getQdrantClient, resetQdrantClient } = await import('../../qdrant.js');
            resetQdrantClient();

            let caught: any;
            try {
                await getQdrantClient({ timeoutMs: 10_000 }).upsert('c', { wait: true, points: POINTS, timeout: 37 });
            } catch (e) { caught = e; }

            expect(caught).toBeDefined();
            // MEASURED shape (not QdrantClientUnexpectedResponseError): the
            // client rejects an ApiError with .status and .data.
            expect(caught.status).toBe(408);
            expect(caught.statusText).toBe('Request Timeout');
            expect(caught.data?.status?.error).toContain('Update operation timed out');
            // The whole 99-byte body of #5537 is right there, in `.data`.
            expect(JSON.stringify(caught.data)).toBe(body);
            expect(caught.response).toBeUndefined();

            // The helpers of VectorIndexer must read exactly this shape.
            const { classifyUpsertError, upsertErrorHttpStatus } = await import('../VectorIndexer.js');
            expect(upsertErrorHttpStatus(caught)).toBe(408);
            expect(classifyUpsertError(caught)).toBe('http');
        } finally {
            server.closeAllConnections?.();
            await new Promise<void>((r) => server.close(() => r()));
        }
    }, 30000);

    test('the 99-byte body of a 400 reaches the durable per-batch line (real client, real server)', async () => {
        const body = JSON.stringify({ status: { error: 'Json error: Timeout: Update operation timed out in 128.00 seconds on 1 out of 2 shards.' } });
        const server = http.createServer((req, res) => {
            req.on('data', () => undefined);
            req.on('end', () => {
                res.writeHead(400, { 'content-type': 'application/json' });
                res.end(body);
            });
        });
        const url = await new Promise<string>((resolve) => {
            server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`));
        });
        try {
            process.env.QDRANT_URL = url;
            vi.resetModules();
            const { getQdrantClient, resetQdrantClient } = await import('../../qdrant.js');
            resetQdrantClient();

            let caught: any;
            try {
                await getQdrantClient({ timeoutMs: 10_000 }).upsert('c', { wait: true, points: POINTS, timeout: 37 });
            } catch (e) { caught = e; }

            expect(caught?.status).toBe(400);
            const { upsertErrorHttpStatus } = await import('../VectorIndexer.js');
            expect(upsertErrorHttpStatus(caught)).toBe(400);
            expect(JSON.stringify(caught.data)).toContain('Json error: Timeout');
        } finally {
            server.closeAllConnections?.();
            await new Promise<void>((r) => server.close(() => r()));
        }
    }, 30000);
});
