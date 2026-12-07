/**
 * Tests for VectorIndexer.ts
 * Issue #492 - Coverage for QdrantRateLimiter, retryWithBackoff, circuit breaker, ensureCollectionExists
 *
 * @module services/task-indexer/__tests__/VectorIndexer
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import * as crypto from 'crypto';
import * as os from 'os';
import * as path from 'path';
import * as fsp from 'fs/promises';

// #4861: B2 subtracts the per-seat index-hash ledger before scrolling. Tests
// below describe FIRST indexings; isolate the ledger per test so a later test
// on a reused task_id does not see the earlier one's hashes as "already
// written" and skip its embedding.
let ledgerTmpDir: string;

// Hoisted mock declarations (accessible in vi.mock factories)
const { mockGetCollections, mockCreateCollection, mockCreatePayloadIndex, mockUpsert, mockDeleteCollection, mockCount, mockRetrieve, mockScroll, mockDelete } = vi.hoisted(() => ({
	mockGetCollections: vi.fn(),
	mockCreateCollection: vi.fn(),
	mockCreatePayloadIndex: vi.fn(),
	mockUpsert: vi.fn(),
	mockDeleteCollection: vi.fn(),
	mockCount: vi.fn(),
	mockRetrieve: vi.fn(),
	mockScroll: vi.fn(),
	mockDelete: vi.fn()
}));

const { mockEmbeddingsCreate } = vi.hoisted(() => ({
	mockEmbeddingsCreate: vi.fn().mockResolvedValue({
		data: [{ embedding: new Array(1536).fill(0.1) }],
		model: 'text-embedding-3-small',
		usage: { prompt_tokens: 10, total_tokens: 10 }
	})
}));

/** Re-apply embeddings mock after vi.clearAllMocks() resets return values */
function setupEmbeddingMock() {
	mockEmbeddingsCreate.mockResolvedValue({
		data: [{ embedding: new Array(1536).fill(0.1) }],
		model: 'text-embedding-3-small',
		usage: { prompt_tokens: 10, total_tokens: 10 }
	});
	mockUpsert.mockResolvedValue(undefined);
}

// Mock external dependencies
vi.mock('../../qdrant.js', () => ({
	getQdrantClient: vi.fn(() => ({
		getCollections: mockGetCollections,
		createCollection: mockCreateCollection,
		createPayloadIndex: mockCreatePayloadIndex,
		upsert: mockUpsert,
		deleteCollection: mockDeleteCollection,
		count: mockCount,
		retrieve: mockRetrieve,
		scroll: mockScroll,
		delete: mockDelete
	}))
}));

vi.mock('../../openai.js', () => ({
	default: vi.fn(() => ({
		embeddings: { create: mockEmbeddingsCreate }
	})),
	getEmbeddingModel: vi.fn(() => 'text-embedding-3-small'),
	getEmbeddingDimensions: vi.fn(() => 1536)
}));

vi.mock('../EmbeddingValidator.js', () => ({
	validateVectorGlobal: vi.fn(),
	sanitizePayload: vi.fn((p: any) => p || {})
}));

vi.mock('../ChunkExtractor.js', () => ({
	extractChunksFromTask: vi.fn().mockResolvedValue([]),
	splitChunk: vi.fn((chunk: any) => [chunk]),
	MAX_CHUNKS_PER_TASK: 5000,
	computeChunkId: vi.fn(() => 'mock-deterministic-uuid')
}));

vi.mock('../QdrantHealthMonitor.js', () => ({
	networkMetrics: { qdrantCalls: 0, bytesTransferred: 0 }
}));

describe('VectorIndexer', () => {
	beforeEach(async () => {
		vi.clearAllMocks();
		vi.useFakeTimers();
		// #4861: fresh empty ledger dir per test (see the import-site note).
		ledgerTmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'rsm-ledger-vi-'));
		process.env.INDEX_HASH_LEDGER_DIR = ledgerTmpDir;
		// clearAllMocks() strips implementations; a test that reaches indexTask
		// needs an answering scroll mock or B2 now (correctly) fails closed.
		// Permissive default: nothing exists in Qdrant.
		mockScroll.mockResolvedValue({ points: [], next_page_offset: null });
        // #4910: a failed count now skips retrieve. These fixtures model a healthy
        // server, so answer the size probe explicitly to keep retrieve under test.
        mockCount.mockResolvedValue({ count: 100 });
	});

	afterEach(async () => {
		vi.useRealTimers();
		delete process.env.INDEX_HASH_LEDGER_DIR;
		if (ledgerTmpDir) {
			await fsp.rm(ledgerTmpDir, { recursive: true, force: true }).catch(() => {});
		}
	});

	// ============================================================
	// QdrantRateLimiter
	// ============================================================

	describe('QdrantRateLimiter', () => {
		test('executes a single async function', async () => {
			const { QdrantRateLimiter } = await import('../VectorIndexer.js');
			const limiter = new QdrantRateLimiter();

			const result = await limiter.execute(async () => 42);
			expect(result).toBe(42);
		});

		test('queues multiple operations sequentially', async () => {
			vi.useRealTimers();
			const { QdrantRateLimiter } = await import('../VectorIndexer.js');
			const limiter = new QdrantRateLimiter();
			const order: number[] = [];

			const p1 = limiter.execute(async () => { order.push(1); return 1; });
			const p2 = limiter.execute(async () => { order.push(2); return 2; });
			const p3 = limiter.execute(async () => { order.push(3); return 3; });

			const results = await Promise.all([p1, p2, p3]);

			expect(results).toEqual([1, 2, 3]);
			expect(order).toEqual([1, 2, 3]);
		});

		test('propagates errors from async function', async () => {
			const { QdrantRateLimiter } = await import('../VectorIndexer.js');
			const limiter = new QdrantRateLimiter();

			await expect(
				limiter.execute(async () => { throw new Error('test error'); })
			).rejects.toThrow('test error');
		});
	});

	// ============================================================
	// retryWithBackoff
	// ============================================================

	describe('retryWithBackoff', () => {
		test('succeeds on first attempt', async () => {
			vi.useRealTimers();
			const { retryWithBackoff } = await import('../VectorIndexer.js');

			const fn = vi.fn().mockResolvedValue('success');
			const result = await retryWithBackoff(fn, 'testOp', 3);

			expect(result).toBe('success');
			expect(fn).toHaveBeenCalledTimes(1);
		});

		test('retries on failure and succeeds eventually', async () => {
			vi.useRealTimers();
			const { retryWithBackoff } = await import('../VectorIndexer.js');

			const fn = vi.fn()
				.mockRejectedValueOnce(new Error('fail1'))
				.mockResolvedValue('ok');

			const result = await retryWithBackoff(fn, 'testOp', 3);
			expect(result).toBe('ok');
			expect(fn).toHaveBeenCalledTimes(2);
		});

		test('throws after max retries exhausted', async () => {
			vi.useRealTimers();
			const { retryWithBackoff } = await import('../VectorIndexer.js');

			const fn = vi.fn().mockRejectedValue(new Error('persistent failure'));

			await expect(retryWithBackoff(fn, 'testOp', 2)).rejects.toThrow('persistent failure');
			expect(fn).toHaveBeenCalledTimes(2);
		});

		test('uses default maxRetries of 3', async () => {
			vi.useRealTimers();
			const { retryWithBackoff } = await import('../VectorIndexer.js');

			const fn = vi.fn().mockRejectedValue(new Error('fail'));

			await expect(retryWithBackoff(fn, 'testOp')).rejects.toThrow('fail');
			expect(fn).toHaveBeenCalledTimes(3);
		});
	});

	// ============================================================
	// ensureCollectionExists
	// ============================================================

	describe('ensureCollectionExists', () => {
		test('does nothing if collection already exists', async () => {
			const { ensureCollectionExists } = await import('../VectorIndexer.js');
			const expectedCollection = process.env.QDRANT_COLLECTION_NAME || 'roo_tasks_semantic_index';

			mockGetCollections.mockResolvedValue({
				collections: [{ name: expectedCollection }]
			});

			await ensureCollectionExists();
			expect(mockCreateCollection).not.toHaveBeenCalled();
		});

		test('creates collection if not found', async () => {
			const { ensureCollectionExists } = await import('../VectorIndexer.js');
			const expectedCollection = process.env.QDRANT_COLLECTION_NAME || 'roo_tasks_semantic_index';

			mockGetCollections.mockResolvedValue({
				collections: [{ name: 'other_collection' }]
			});

			await ensureCollectionExists();
			expect(mockCreateCollection).toHaveBeenCalledWith(
				expectedCollection,
				expect.objectContaining({
					vectors: expect.objectContaining({
						size: 1536,
						distance: 'Cosine'
					})
				})
			);
		});

		test('creates collection with correct hnsw config', async () => {
			const { ensureCollectionExists } = await import('../VectorIndexer.js');

			mockGetCollections.mockResolvedValue({ collections: [] });

			await ensureCollectionExists();
			expect(mockCreateCollection).toHaveBeenCalledWith(
				expect.any(String),
				expect.objectContaining({
					hnsw_config: { max_indexing_threads: 2 }
				})
			);
		});

		test('throws on Qdrant connection error', async () => {
			const { ensureCollectionExists } = await import('../VectorIndexer.js');

			mockGetCollections.mockRejectedValue(new Error('Connection refused'));

			await expect(ensureCollectionExists()).rejects.toThrow('Connection refused');
		});

		// #2699/#2700: payload index on task_id must be ensured (idempotent, every boot)
		test('ensures a task_id payload index when collection already exists', async () => {
			const { ensureCollectionExists } = await import('../VectorIndexer.js');
			const expectedCollection = process.env.QDRANT_COLLECTION_NAME || 'roo_tasks_semantic_index';

			mockGetCollections.mockResolvedValue({ collections: [{ name: expectedCollection }] });
			mockCreatePayloadIndex.mockResolvedValue({ result: { operation_id: 1, status: 'acknowledged' } });

			await ensureCollectionExists();

			// Index creation runs regardless of whether the collection was just created
			expect(mockCreateCollection).not.toHaveBeenCalled();
			expect(mockCreatePayloadIndex).toHaveBeenCalledWith(
				expectedCollection,
				expect.objectContaining({
					field_name: 'task_id',
					field_schema: 'keyword',
					wait: false,  // non-blocking: index builds in background
				})
			);
		});

		test('ensures a task_id payload index after creating a new collection', async () => {
			const { ensureCollectionExists } = await import('../VectorIndexer.js');

			mockGetCollections.mockResolvedValue({ collections: [] });
			mockCreateCollection.mockResolvedValue(undefined);
			mockCreatePayloadIndex.mockResolvedValue({ result: { operation_id: 1, status: 'acknowledged' } });

			await ensureCollectionExists();

			expect(mockCreateCollection).toHaveBeenCalled();
			expect(mockCreatePayloadIndex).toHaveBeenCalledWith(
				expect.any(String),
				expect.objectContaining({ field_name: 'task_id' })
			);
		});

		test('does not throw if task_id payload index creation fails (non-fatal)', async () => {
			const { ensureCollectionExists } = await import('../VectorIndexer.js');

			mockGetCollections.mockResolvedValue({ collections: [] });
			mockCreateCollection.mockResolvedValue(undefined);
			mockCreatePayloadIndex.mockRejectedValue(new Error('Index conflict'));

			// Index failure must not block startup — the collection existing is enough
			await expect(ensureCollectionExists()).resolves.not.toThrow();
			expect(mockCreatePayloadIndex).toHaveBeenCalled();
		});

		// #2712: every filtered field must get a payload index — a missing index
		// degenerates filtered queries to a full scan (github-2699 doom-loop source).
		test('#2712: ensures ALL 11 filtered payload indexes (github-2699 resilience)', async () => {
			const { ensureCollectionExists } = await import('../VectorIndexer.js');

			mockGetCollections.mockResolvedValue({ collections: [] });
			mockCreateCollection.mockResolvedValue(undefined);
			mockCreatePayloadIndex.mockResolvedValue({ result: { operation_id: 1, status: 'acknowledged' } });

			await ensureCollectionExists();

			const expectedIndexes: Record<string, string> = {
				task_id: 'keyword',
				contentHash: 'keyword',   // #1985 dedup filter — the loop-killer
				workspace: 'keyword',
				workspace_name: 'keyword',
				model: 'keyword',
				role: 'keyword',
				source: 'keyword',
				tool_name: 'keyword',
				chunk_type: 'keyword',
				has_error: 'bool',
				timestamp: 'datetime',
			};
			expect(mockCreatePayloadIndex).toHaveBeenCalledTimes(11);
			for (const [field, schema] of Object.entries(expectedIndexes)) {
				expect(mockCreatePayloadIndex).toHaveBeenCalledWith(
					expect.any(String),
					expect.objectContaining({ field_name: field, field_schema: schema, wait: false })
				);
			}
		});
	});

	// ============================================================
	// safeQdrantUpsert
	// ============================================================

	describe('safeQdrantUpsert', () => {
		test('upserts points successfully', async () => {
			vi.useRealTimers();
			const { safeQdrantUpsert } = await import('../VectorIndexer.js');

			mockUpsert.mockResolvedValue(undefined);
			const vector = new Array(1536).fill(0.1);
			const points = [{
				id: 'test-id',
				vector,
				payload: { task_id: 'task-1', content: 'test' }
			}];

			const result = await safeQdrantUpsert(points);
			expect(result).toBe(true);
			expect(mockUpsert).toHaveBeenCalled();
		});

		test('returns false on HTTP 400 error without retry', async () => {
			vi.useRealTimers();
			// Need fresh module for circuit breaker state
			vi.resetModules();
			const { safeQdrantUpsert } = await import('../VectorIndexer.js');

			const error = Object.assign(new Error('Bad Request'), {
				response: { status: 400, statusText: 'Bad Request', data: {} }
			});
			mockUpsert.mockRejectedValue(error);
			const vector = new Array(1536).fill(0.1);

			const result = await safeQdrantUpsert([{
				id: 'test-id',
				vector,
				payload: { task_id: 'task-1' }
			}]);
			expect(result).toBe(false);
			// Should NOT retry on 400
			expect(mockUpsert).toHaveBeenCalledTimes(1);
		});
	});

	// ============================================================
	// resetCollection
	// ============================================================

	describe('resetCollection', () => {
		test('deletes and recreates collection', async () => {
			const { resetCollection } = await import('../VectorIndexer.js');
			const expectedCollection = process.env.QDRANT_COLLECTION_NAME || 'roo_tasks_semantic_index';

			mockDeleteCollection.mockResolvedValue(undefined);
			mockCreateCollection.mockResolvedValue(undefined);

			await resetCollection();

			expect(mockDeleteCollection).toHaveBeenCalledWith(expectedCollection);
			expect(mockCreateCollection).toHaveBeenCalledWith(
				expectedCollection,
				expect.objectContaining({
					vectors: expect.objectContaining({
						size: 1536,
						distance: 'Cosine'
					})
				})
			);
		});

		test('recreates even if delete fails (collection did not exist)', async () => {
			const { resetCollection } = await import('../VectorIndexer.js');

			mockDeleteCollection.mockRejectedValue(new Error('Not found'));
			mockCreateCollection.mockResolvedValue(undefined);

			await resetCollection();
			expect(mockCreateCollection).toHaveBeenCalled();
		});

		test('throws if create fails after delete', async () => {
			const { resetCollection } = await import('../VectorIndexer.js');

			mockDeleteCollection.mockResolvedValue(undefined);
			mockCreateCollection.mockRejectedValue(new Error('Create failed'));

			await expect(resetCollection()).rejects.toThrow('Create failed');
		});

		// #2712/#2700: a reset must recreate every filtered-field index — otherwise a future
		// reset reintroduces the github-2699 doom-loop (resetCollection previously created none).
		test('#2712: recreates all filtered payload indexes after reset (#2700 gap)', async () => {
			const { resetCollection } = await import('../VectorIndexer.js');

			mockDeleteCollection.mockResolvedValue(undefined);
			mockCreateCollection.mockResolvedValue(undefined);
			mockCreatePayloadIndex.mockResolvedValue({ result: { operation_id: 1, status: 'acknowledged' } });

			await resetCollection();

			// Fresh collection starts with 0 indexes; all 11 filtered fields must be re-indexed.
			expect(mockCreatePayloadIndex).toHaveBeenCalledTimes(11);
			expect(mockCreatePayloadIndex).toHaveBeenCalledWith(
				expect.any(String),
				expect.objectContaining({ field_name: 'contentHash', field_schema: 'keyword', wait: false })
			);
			expect(mockCreatePayloadIndex).toHaveBeenCalledWith(
				expect.any(String),
				expect.objectContaining({ field_name: 'timestamp', field_schema: 'datetime', wait: false })
			);
		});

		// Fleet-safety floor guard (recidivist P1 2026-07-13 & 2026-07-18): a reset must
		// refuse to wipe a populated production collection unless force=true is passed.
		test('P1 guard: refuses to wipe a populated collection (> floor) without force', async () => {
			const { resetCollection, RESET_SAFETY_FLOOR } = await import('../VectorIndexer.js');

			mockCount.mockResolvedValue({ count: RESET_SAFETY_FLOOR + 1 });
			mockDeleteCollection.mockResolvedValue(undefined);

			await expect(resetCollection()).rejects.toThrow(/refused/i);
			expect(mockDeleteCollection).not.toHaveBeenCalled();
		});

		test('P1 guard: wipes a populated collection when force=true', async () => {
			const { resetCollection, RESET_SAFETY_FLOOR } = await import('../VectorIndexer.js');

			mockCount.mockResolvedValue({ count: RESET_SAFETY_FLOOR + 1 });
			mockDeleteCollection.mockResolvedValue(undefined);
			mockCreateCollection.mockResolvedValue(undefined);
			mockCreatePayloadIndex.mockResolvedValue({ result: { operation_id: 1, status: 'acknowledged' } });

			await resetCollection({ force: true });
			expect(mockDeleteCollection).toHaveBeenCalled();
		});

		test('P1 guard: proceeds without force when below the safety floor', async () => {
			const { resetCollection } = await import('../VectorIndexer.js');

			mockCount.mockResolvedValue({ count: 5 });
			mockDeleteCollection.mockResolvedValue(undefined);
			mockCreateCollection.mockResolvedValue(undefined);
			mockCreatePayloadIndex.mockResolvedValue({ result: { operation_id: 1, status: 'acknowledged' } });

			await resetCollection();
			expect(mockDeleteCollection).toHaveBeenCalled();
		});

		// #873 (fail-CLOSED): a transient count() error on a possibly-populated collection must
		// REFUSE — the previous fail-open catch (count→0) was the silent-wipe path for a
		// healthy 1.3M collection hit by a timeout / rate-limit / connection reset.
		test('#873 fail-closed: refuses on a NON-not-found count error without force', async () => {
			const { resetCollection } = await import('../VectorIndexer.js');

			mockCount.mockRejectedValue(new Error('ETIMEDOUT: Qdrant connection timed out'));
			mockDeleteCollection.mockResolvedValue(undefined);

			await expect(resetCollection()).rejects.toThrow(/unable to determine point count/i);
			expect(mockDeleteCollection).not.toHaveBeenCalled();
		});

		// #873 (fail-OPEN only when positively absent): a genuine not-found (404) means there is
		// nothing to protect, so the reset must proceed and recreate the collection.
		test('#873 fail-open: proceeds when count throws a not-found (404) error without force', async () => {
			const { resetCollection } = await import('../VectorIndexer.js');

			const notFound: any = new Error('Not Found');
			notFound.status = 404;
			mockCount.mockRejectedValue(notFound);
			mockDeleteCollection.mockResolvedValue(undefined);
			mockCreateCollection.mockResolvedValue(undefined);
			mockCreatePayloadIndex.mockResolvedValue({ result: { operation_id: 1, status: 'acknowledged' } });

			await resetCollection();
			expect(mockDeleteCollection).toHaveBeenCalled();
		});
	});

	// ============================================================
	// countPointsByHostOs
	// ============================================================

	describe('countPointsByHostOs', () => {
		test('returns count for given hostOs', async () => {
			vi.useRealTimers();
			const { countPointsByHostOs } = await import('../VectorIndexer.js');

		// #4928: the function asks the probe values first. One call in, the probe
		// answered 0 -- so `host_os` is indexed, the second probe is not asked and
		// the second call is the host's.
			mockCount.mockResolvedValueOnce({ count: 0 });
			mockCount.mockResolvedValueOnce({ count: 42 });

			const result = await countPointsByHostOs('win32-x64-MYHOST');
			expect(result).toBe(42);
			expect(mockCount).toHaveBeenCalledTimes(2);
			const expectedCollection = process.env.QDRANT_COLLECTION_NAME || 'roo_tasks_semantic_index';
			expect(mockCount).toHaveBeenCalledWith(
				expectedCollection,
				expect.objectContaining({
					filter: expect.objectContaining({
						must: expect.arrayContaining([
							expect.objectContaining({
								key: 'host_os',
								match: { value: 'win32-x64-MYHOST' }
							})
						])
					})
				})
			);
		});

		// #4928: the per-host count is a cardinality ESTIMATE on purpose. An exact
		// filtered scan over the served collection (16.3M points measured on ai-01)
		// is what its caller abandons at 10s (#1199) while the engine keeps scanning
		// to its own timer -- and the abandoned count opens a 12-15 min read-path
		// block. The number only feeds verifyQdrantConsistency, compared against a
		// 25% tolerance, so precision is not needed. Contract: flipping this to
		// `exact: true` must fail here, not silently restore the block.
		test('pins the cardinality estimate: exact stays false (#4928)', async () => {
			vi.useRealTimers();
			const { countPointsByHostOs } = await import('../VectorIndexer.js');

			mockCount.mockResolvedValueOnce({ count: 0 });
			mockCount.mockResolvedValueOnce({ count: 12_345 });

			const result = await countPointsByHostOs('win32-x64-MYHOST');
			expect(result).toBe(12_345);
			const expectedCollection = process.env.QDRANT_COLLECTION_NAME || 'roo_tasks_semantic_index';
			expect(mockCount).toHaveBeenCalledWith(
				expectedCollection,
				expect.objectContaining({ exact: false })
			);
			// Both calls: `exact: true` on the probe would be the full filtered scan
			// that ms#1933 removed, only worse (no matching value to stop on).
			expect(mockCount.mock.calls.every((call: any[]) => call[1]?.exact === false)).toBe(true);
		});

		// #4928: measured on roo_tasks_semantic_index, 29/11 -- with `host_os` unindexed
		// the engine answered the same 9,322,530 for the probe value and for the seat's
		// real host (of 18,645,247 points); on the indexed `workspace_name` the probe
		// answered 0. Two absent values are asked, so a point that happens to carry the
		// first one cannot hide the host (review Hermes): non-zero twice = no per-host
		// number, null, and the host is not asked at all.
		test('answers null without asking for the host when both absent probes are non-zero (#4928)', async () => {
			vi.useRealTimers();
			const { countPointsByHostOs } = await import('../VectorIndexer.js');

			mockCount.mockResolvedValueOnce({ count: 9_322_530 });
			mockCount.mockResolvedValueOnce({ count: 9_322_530 });

			const result = await countPointsByHostOs('win32-x64-MYHOST');
			expect(result).toBeNull();
			expect(mockCount).toHaveBeenCalledTimes(2);
			const probed = mockCount.mock.calls.map((call: any[]) => call[1].filter.must[0].match.value);
			expect(probed).not.toContain('win32-x64-MYHOST');
			expect(new Set(probed).size).toBe(2);
		});

		// review Hermes, reserve 1: one non-zero answer does not make the field unindexed
		// -- it is also what a single point carrying that probe value answers on an
		// indexed field. The second absent value answers 0 there, and only then is the
		// host asked for and its number returned.
		test('one carried probe value does not hide the host: the second absent value answers 0 (#4928)', async () => {
			vi.useRealTimers();
			const { countPointsByHostOs } = await import('../VectorIndexer.js');

			mockCount.mockResolvedValueOnce({ count: 1 });
			mockCount.mockResolvedValueOnce({ count: 0 });
			mockCount.mockResolvedValueOnce({ count: 42 });

			const result = await countPointsByHostOs('win32-x64-MYHOST');
			expect(result).toBe(42);
			expect(mockCount).toHaveBeenCalledTimes(3);
			const asked = mockCount.mock.calls.map((call: any[]) => call[1].filter.must[0].match.value);
			expect(asked[0]).not.toBe('win32-x64-MYHOST');
			expect(asked[1]).not.toBe('win32-x64-MYHOST');
			expect(asked[0]).not.toBe(asked[1]);
			expect(asked[2]).toBe('win32-x64-MYHOST');
			expect(mockCount.mock.calls.every((call: any[]) => call[1]?.exact === false)).toBe(true);
		});

		test('a failed second probe is null too: the host is not asked after a failed read (#4928)', async () => {
			vi.useRealTimers();
			const { countPointsByHostOs } = await import('../VectorIndexer.js');

			mockCount.mockResolvedValueOnce({ count: 9_322_530 });
			mockCount.mockRejectedValueOnce(new Error('Qdrant down'));

			const result = await countPointsByHostOs('win32-x64-MYHOST');
			expect(result).toBeNull();
			expect(mockCount).toHaveBeenCalledTimes(2);
		});

		test('answers null on error: a failed read is not a count of zero (#4928)', async () => {
			vi.useRealTimers();
			const { countPointsByHostOs } = await import('../VectorIndexer.js');

			mockCount.mockRejectedValue(new Error('Qdrant down'));

			const result = await countPointsByHostOs('test-os');
			expect(result).toBeNull();
		});
	});

	// ============================================================
	// indexTask
	// ============================================================

	describe('indexTask', () => {
		test('returns empty array when no chunks extracted', async () => {
			const { indexTask } = await import('../VectorIndexer.js');
			const { extractChunksFromTask } = await import('../ChunkExtractor.js');
			const expectedCollection = process.env.QDRANT_COLLECTION_NAME || 'roo_tasks_semantic_index';

			// Restore the mock after clearAllMocks
			(extractChunksFromTask as any).mockResolvedValue([]);

			mockGetCollections.mockResolvedValue({
				collections: [{ name: expectedCollection }]
			});

			const result = await indexTask('task-123', '/fake/path');
			expect(result).toEqual([]);
		});

		test('propagates errors instead of swallowing them (#1273)', async () => {
			const { indexTask } = await import('../VectorIndexer.js');
			const { extractChunksFromTask } = await import('../ChunkExtractor.js');
			const expectedCollection = process.env.QDRANT_COLLECTION_NAME || 'roo_tasks_semantic_index';

			mockGetCollections.mockResolvedValue({
				collections: [{ name: expectedCollection }]
			});

			// Simulate a real error from chunk extraction
			(extractChunksFromTask as any).mockRejectedValue(new Error('Qdrant connection refused'));

			await expect(indexTask('task-fail', '/fake/path')).rejects.toThrow('Qdrant connection refused');
		});
	});

	// ============================================================
	// updateSkeletonIndexTimestamp
	// ============================================================

	describe('updateSkeletonIndexTimestamp', () => {
		test('is an exported function', async () => {
			const mod = await import('../VectorIndexer.js');
			expect(typeof mod.updateSkeletonIndexTimestamp).toBe('function');
		});
	});

	// ============================================================
	// #2018 Phase 2 — preflightDedupByChunkId tests
	// ============================================================

	describe('#2018 Phase 2: preflightDedupByChunkId', () => {
		test('skips chunks that already exist with same contentHash', async () => {
			const { indexTask } = await import('../VectorIndexer.js');
			const { extractChunksFromTask } = await import('../ChunkExtractor.js');
			const { splitChunk } = await import('../ChunkExtractor.js');
			const expectedCollection = process.env.QDRANT_COLLECTION_NAME || 'roo_tasks_semantic_index';

			const chunkContent = 'Hello world test content';
			const contentHash = crypto.createHash('sha256').update(chunkContent).digest('hex');
			const chunkId = 'test-chunk-id-1';

			(extractChunksFromTask as any).mockResolvedValue([{
				chunk_id: chunkId, content: chunkContent, indexed: true,
				sequence_order: 0, chunk_type: 'message_exchange', role: 'user',
				total_chunks: 1, chunk_index: 0
			}]);
			(splitChunk as any).mockImplementation((c: any) => [c]);

			mockGetCollections.mockResolvedValue({ collections: [{ name: expectedCollection }] });

			// Simulate: Qdrant retrieve finds the chunk already exists
			mockRetrieve.mockResolvedValue([{
				id: chunkId,
				payload: { contentHash }
			}]);

			const result = await indexTask('task-dedup-1', '/fake/path');

			// Should skip embedding entirely (no upsert needed)
			expect(mockUpsert).not.toHaveBeenCalled();
			expect(result).toEqual([]);
		});

		test('indexes chunks not present in Qdrant', async () => {
			vi.useRealTimers();
			const { indexTask } = await import('../VectorIndexer.js');
			const { extractChunksFromTask } = await import('../ChunkExtractor.js');
			const { splitChunk } = await import('../ChunkExtractor.js');
			const expectedCollection = process.env.QDRANT_COLLECTION_NAME || 'roo_tasks_semantic_index';

			setupEmbeddingMock();

			(extractChunksFromTask as any).mockResolvedValue([{
				chunk_id: 'new-chunk-1', content: 'New content to index', indexed: true,
				sequence_order: 0, chunk_type: 'message_exchange', role: 'user',
				total_chunks: 1, chunk_index: 0
			}]);
			(splitChunk as any).mockImplementation((c: any) => [c]);

			mockGetCollections.mockResolvedValue({ collections: [{ name: expectedCollection }] });

			// Simulate: Qdrant retrieve finds nothing
			mockRetrieve.mockResolvedValue([]);

			const result = await indexTask('task-new-1', '/fake/path');

			expect(mockUpsert).toHaveBeenCalled();
			expect(result.length).toBeGreaterThan(0);
		});

		test('re-indexes chunks with changed contentHash (content edit)', async () => {
			vi.useRealTimers();
			const { indexTask } = await import('../VectorIndexer.js');
			const { extractChunksFromTask } = await import('../ChunkExtractor.js');
			const { splitChunk } = await import('../ChunkExtractor.js');
			const expectedCollection = process.env.QDRANT_COLLECTION_NAME || 'roo_tasks_semantic_index';

			setupEmbeddingMock();

			(extractChunksFromTask as any).mockResolvedValue([{
				chunk_id: 'chunk-edit-1', content: 'Updated content after edit', indexed: true,
				sequence_order: 0, chunk_type: 'message_exchange', role: 'user',
				total_chunks: 1, chunk_index: 0
			}]);
			(splitChunk as any).mockImplementation((c: any) => [c]);

			mockGetCollections.mockResolvedValue({ collections: [{ name: expectedCollection }] });

			// Qdrant has old version with different contentHash
			mockRetrieve.mockResolvedValue([{
				id: 'chunk-edit-1',
				payload: { contentHash: 'old-hash-different-from-current' }
			}]);

			const result = await indexTask('task-edit-1', '/fake/path');

			expect(mockUpsert).toHaveBeenCalled();
		});

		test('#2165: backs off WITHOUT embedding when pre-flight dedup cannot reach Qdrant', async () => {
			vi.useRealTimers();
			const { indexTask, resetCircuitBreakerForTest } = await import('../VectorIndexer.js');
			const { extractChunksFromTask } = await import('../ChunkExtractor.js');
			const { splitChunk } = await import('../ChunkExtractor.js');
			const expectedCollection = process.env.QDRANT_COLLECTION_NAME || 'roo_tasks_semantic_index';

			resetCircuitBreakerForTest();
			setupEmbeddingMock();

			(extractChunksFromTask as any).mockResolvedValue([{
				chunk_id: 'chunk-fail-1', content: 'Content despite failure', indexed: true,
				sequence_order: 0, chunk_type: 'message_exchange', role: 'user',
				total_chunks: 1, chunk_index: 0
			}]);
			(splitChunk as any).mockImplementation((c: any) => [c]);

			mockGetCollections.mockResolvedValue({ collections: [{ name: expectedCollection }] });

			// Qdrant retrieve throws — pre-flight dedup cannot determine what is already indexed.
			mockRetrieve.mockRejectedValue(new Error('Network unreachable'));

			// #2165: Previously this fell through and re-embedded everything (the hammering bug).
			// Now it must throw a CIRCUIT_BREAKER_OPEN error and burn ZERO embeddings.
			await expect(indexTask('task-fail-1', '/fake/path')).rejects.toMatchObject({
				code: 'CIRCUIT_BREAKER_OPEN'
			});

			// The whole point of the fix: no embedding API call, no upsert.
			expect(mockEmbeddingsCreate).not.toHaveBeenCalled();
			expect(mockUpsert).not.toHaveBeenCalled();
		});
	});

	// ============================================================
	// #2165 — Circuit breaker observability + pre-embedding short-circuit
	// ============================================================

	describe('#2165: circuit breaker observability', () => {
		test('getCircuitBreakerState exposes a readable snapshot', async () => {
			const { getCircuitBreakerState, resetCircuitBreakerForTest } = await import('../VectorIndexer.js');
			resetCircuitBreakerForTest();

			const snap = getCircuitBreakerState();
			expect(snap.state).toBe('CLOSED');
			expect(snap.failureCount).toBe(0);
			expect(snap.msUntilHalfOpen).toBe(0);
		});

		test('isCircuitBreakerBlocking is false when CLOSED', async () => {
			const { isCircuitBreakerBlocking, resetCircuitBreakerForTest } = await import('../VectorIndexer.js');
			resetCircuitBreakerForTest();
			expect(isCircuitBreakerBlocking()).toBe(false);
		});

		test('breaker opens after repeated upsert failures and then blocks', async () => {
			vi.useRealTimers();
			vi.resetModules();
			const { safeQdrantUpsert, isCircuitBreakerBlocking, getCircuitBreakerState, resetCircuitBreakerForTest } =
				await import('../VectorIndexer.js');
			resetCircuitBreakerForTest();

			const networkError = Object.assign(new Error('ECONNREFUSED'), {
				response: { status: 503, statusText: 'Service Unavailable', data: {} }
			});
			mockUpsert.mockRejectedValue(networkError);

			const points = [{ id: 'cb-test-1', vector: new Array(1536).fill(0.1), payload: { task_id: 't1' } }];

			// 3 failed attempts trip the breaker (MAX_RETRY_ATTEMPTS)
			await safeQdrantUpsert(points);
			await safeQdrantUpsert(points);
			await safeQdrantUpsert(points);

			const snap = getCircuitBreakerState();
			expect(snap.state).toBe('OPEN');
			expect(isCircuitBreakerBlocking()).toBe(true);
			expect(snap.msUntilHalfOpen).toBeGreaterThan(0);
		}, 30000);

		test('#2165: indexTask short-circuits BEFORE embedding when breaker is OPEN', async () => {
			vi.useRealTimers();
			vi.resetModules();
			const { indexTask, safeQdrantUpsert, resetCircuitBreakerForTest } = await import('../VectorIndexer.js');
			const { extractChunksFromTask, splitChunk } = await import('../ChunkExtractor.js');
			const expectedCollection = process.env.QDRANT_COLLECTION_NAME || 'roo_tasks_semantic_index';

			resetCircuitBreakerForTest();
			setupEmbeddingMock();
			mockGetCollections.mockResolvedValue({ collections: [{ name: expectedCollection }] });

			// Trip the breaker via 3 failed upserts.
			const netErr = Object.assign(new Error('ECONNREFUSED'), {
				response: { status: 503, statusText: 'Service Unavailable', data: {} }
			});
			mockUpsert.mockRejectedValue(netErr);
			const pts = [{ id: 'cb-x', vector: new Array(1536).fill(0.1), payload: { task_id: 'tx' } }];
			await safeQdrantUpsert(pts);
			await safeQdrantUpsert(pts);
			await safeQdrantUpsert(pts);

			// Now the breaker is OPEN. indexTask must NOT extract/embed anything.
			mockEmbeddingsCreate.mockClear();
			(extractChunksFromTask as any).mockResolvedValue([{
				chunk_id: 'c1', content: 'should never be embedded', indexed: true,
				sequence_order: 0, chunk_type: 'message_exchange', role: 'user',
				total_chunks: 1, chunk_index: 0
			}]);
			(splitChunk as any).mockImplementation((c: any) => [c]);

			await expect(indexTask('task-breaker-open', '/fake/path')).rejects.toMatchObject({
				code: 'CIRCUIT_BREAKER_OPEN'
			});

			// Zero GPU burned — this is the core #2165 fix.
			expect(mockEmbeddingsCreate).not.toHaveBeenCalled();
			// And it bailed before even touching the chunk extractor.
			expect(extractChunksFromTask).not.toHaveBeenCalled();
		}, 30000);
	});
	describe('VectorIndexer — additional coverage (#815 Cluster B)', () => {
		function makePoint(id: string, dim = 1536): { id: string; vector: number[]; payload: any } {
			return { id, vector: new Array(dim).fill(0.1), payload: { task_id: id, content: 'x' } };
		}
		function httpStatusError(status: number, message = 'err') {
			return Object.assign(new Error(message), { response: { status, statusText: message, data: {} } });
		}

		// ─── updateSkeletonIndexTimestamp (L1172-1192) — only typeof-checked before ───
		describe('updateSkeletonIndexTimestamp — behavior', () => {
			test('writes metadata.qdrantIndexedAt (ISO) and preserves existing metadata', async () => {
				vi.useRealTimers();
				const { updateSkeletonIndexTimestamp } = await import('../VectorIndexer.js');
				const os = await import('os');
				const fsp = await import('fs/promises');
				const pathMod = await import('path');
				const dir = await fsp.mkdtemp(pathMod.join(os.tmpdir(), 'vi-sk-'));
				try {
					const skelDir = pathMod.join(dir, '.skeletons');
					await fsp.mkdir(skelDir);
					const skelPath = pathMod.join(skelDir, 'task-x.json');
					await fsp.writeFile(skelPath, JSON.stringify({ metadata: { messageCount: 5 }, sequence: [] }), 'utf8');

					await updateSkeletonIndexTimestamp('task-x', dir);

					const after = JSON.parse(await fsp.readFile(skelPath, 'utf8'));
					expect(after.metadata.messageCount).toBe(5); // preserved
					expect(typeof after.metadata.qdrantIndexedAt).toBe('string');
					expect(after.metadata.qdrantIndexedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/); // ISO 8601
					// sanity: the stamp is recent (within the last 5 seconds)
					expect(Date.now() - new Date(after.metadata.qdrantIndexedAt).getTime()).toBeLessThan(5000);
				} finally {
					await fsp.rm(dir, { recursive: true, force: true });
				}
			});

			test('creates metadata when absent before stamping (L1181 `|| {}`)', async () => {
				vi.useRealTimers();
				const { updateSkeletonIndexTimestamp } = await import('../VectorIndexer.js');
				const os = await import('os');
				const fsp = await import('fs/promises');
				const pathMod = await import('path');
				const dir = await fsp.mkdtemp(pathMod.join(os.tmpdir(), 'vi-sk2-'));
				try {
					const skelDir = pathMod.join(dir, '.skeletons');
					await fsp.mkdir(skelDir);
					const skelPath = pathMod.join(skelDir, 'no-meta.json');
					await fsp.writeFile(skelPath, JSON.stringify({ sequence: [{ role: 'user' }] }), 'utf8'); // no metadata key

					await updateSkeletonIndexTimestamp('no-meta', dir);

					const after = JSON.parse(await fsp.readFile(skelPath, 'utf8'));
					expect(after.metadata).toBeDefined();
					expect(after.metadata.qdrantIndexedAt).toMatch(/^\d{4}-/);
				} finally {
					await fsp.rm(dir, { recursive: true, force: true });
				}
			});

			test('swallows the error (no throw) when the skeleton file is missing (L1188-1191)', async () => {
				vi.useRealTimers();
				const { updateSkeletonIndexTimestamp } = await import('../VectorIndexer.js');
				// Non-existent storage location 	 fs.readFile throws ENOENT 	 caught 	 resolves undefined.
				await expect(
					updateSkeletonIndexTimestamp('ghost', '/definitely/not/a/real/storage/path'),
				).resolves.toBeUndefined();
			});
		});

		// ─── resetEmbeddingCircuitBreaker (L91-101) — #2634 runtime reset, returns previous ───
		describe('resetEmbeddingCircuitBreaker (#2634)', () => {
			test('returns the previous OPEN snapshot and resets the breaker to CLOSED', async () => {
				vi.useRealTimers();
				vi.resetModules();
				const { safeQdrantUpsert, resetEmbeddingCircuitBreaker, getCircuitBreakerState, resetCircuitBreakerForTest } =
					await import('../VectorIndexer.js');
				resetCircuitBreakerForTest();

				// Trip the breaker: 3 failed upserts with a retryable (503) error 	 recordFailure ×3 	 OPEN.
				mockUpsert.mockRejectedValue(httpStatusError(503, 'ECONNREFUSED'));
				const pts = [makePoint('cb-a')];
				await safeQdrantUpsert(pts);
				await safeQdrantUpsert(pts);
					await safeQdrantUpsert(pts);
				expect(getCircuitBreakerState().state).toBe('OPEN');

				const prev = resetEmbeddingCircuitBreaker();

				expect(prev.state).toBe('OPEN'); // previous snapshot returned for audit (#2634)
				expect(prev.failureCount).toBeGreaterThanOrEqual(3);
				expect(getCircuitBreakerState().state).toBe('CLOSED'); // reset took effect
				expect(getCircuitBreakerState().failureCount).toBe(0);
			}, 30000);
		});

		// ─── Embedding metrics (L132-140) ───
		describe('embedding metrics', () => {
			test('getEmbeddingMetrics returns a defensive copy — mutation does not leak (L133 `{ ..._metrics }`)', async () => {
				const { getEmbeddingMetrics, resetEmbeddingMetricsForTest } = await import('../VectorIndexer.js');
				resetEmbeddingMetricsForTest();
				const m1 = getEmbeddingMetrics();
				expect(m1.embeddings_called_total).toBe(0);
				(m1 as any).embeddings_called_total = 999; // mutate the returned snapshot
				const m2 = getEmbeddingMetrics();
				expect(m2.embeddings_called_total).toBe(0); // internal state unaffected
			});

			test('resetEmbeddingMetricsForTest zeroes all 12 counters (#4153: +1 gauge, excluded)', async () => {
				const { getEmbeddingMetrics, resetEmbeddingMetricsForTest } = await import('../VectorIndexer.js');
				resetEmbeddingMetricsForTest();
				const m = getEmbeddingMetrics();
				// 12 cumulative counters + embeddings_cache_size, a live gauge (#4153)
				// reflecting the cache size — not resettable, excluded from the zero loop.
				expect(Object.keys(m)).toHaveLength(13);
				for (const k of Object.keys(m)) {
					if (k === 'embeddings_cache_size') continue;
					expect((m as any)[k]).toBe(0);
				}
			});
		});

		// ─── upsertPointsBatch (L1267-1346) — batched upsert w/ retry + 400 short-circuit ───
		describe('upsertPointsBatch', () => {
			test('upserts a single batch with wait=true on last batch (default options)', async () => {
				vi.useRealTimers();
				vi.resetModules();
				const { upsertPointsBatch } = await import('../VectorIndexer.js');
				mockUpsert.mockResolvedValue(undefined);
				const points = [makePoint('a'), makePoint('b')]; // 2 points < default batchSize 100
				await upsertPointsBatch(points);
				expect(mockUpsert).toHaveBeenCalledTimes(1);
				expect(mockUpsert).toHaveBeenCalledWith(
					expect.any(String),
					expect.objectContaining({ wait: true, points: expect.arrayContaining([expect.objectContaining({ id: 'a' })]) }),
				);
			});

			test('splits into multiple batches per batchSize (wait=true only on last, L1284-1287)', async () => {
				vi.useRealTimers();
				vi.resetModules();
				const { upsertPointsBatch } = await import('../VectorIndexer.js');
				mockUpsert.mockResolvedValue(undefined);
				const points = [makePoint('a'), makePoint('b')];
				await upsertPointsBatch(points, { batchSize: 1 });
				expect(mockUpsert).toHaveBeenCalledTimes(2);
				const calls = mockUpsert.mock.calls;
				expect(calls[0][1]).toEqual(expect.objectContaining({ wait: false })); // first batch
				expect(calls[1][1]).toEqual(expect.objectContaining({ wait: true })); // last batch
			});

			test('does NOT retry on HTTP 400 — throws immediately (L1323-1326)', async () => {
				vi.useRealTimers();
				vi.resetModules();
				const { upsertPointsBatch } = await import('../VectorIndexer.js');
				mockUpsert.mockRejectedValue(httpStatusError(400, 'Bad Request'));
				await expect(upsertPointsBatch([makePoint('a')], { maxRetries: 3 })).rejects.toThrow('Bad Request');
				expect(mockUpsert).toHaveBeenCalledTimes(1); // permanent error — no retry
			});

			test('retries a transient error then gives up after maxRetries (L1329-1337)', async () => {
			vi.useRealTimers();
				vi.resetModules();
				const { upsertPointsBatch } = await import('../VectorIndexer.js');
				mockUpsert.mockRejectedValue(new Error('timeout')); // transient (no .response.status)
				await expect(upsertPointsBatch([makePoint('a')], { maxRetries: 2 })).rejects.toThrow('timeout');
				expect(mockUpsert).toHaveBeenCalledTimes(2); // initial attempt + 1 retry
			}, 15000);
		});

		// ─── cleanupOldVectors (L1355-1450) — age-based vector cleanup ───
		describe('cleanupOldVectors', () => {
			// #4928: the live count is a cardinality estimate, so it can read 0 or
			// low while candidates exist — only the scroll loop decides.
			test('live: an estimated count of 0 does not gate the deletion — scroll decides', async () => {
				vi.useRealTimers();
				vi.resetModules();
				const { cleanupOldVectors } = await import('../VectorIndexer.js');
				mockCount.mockResolvedValue({ count: 0 });
				mockScroll.mockResolvedValue({ points: [{ id: 'p1' }], next_page_offset: null });
				mockDelete.mockResolvedValue(undefined);
				const result = await cleanupOldVectors(90);
				expect(result.deletedCount).toBe(1);
				expect(mockDelete).toHaveBeenCalledWith(
					expect.any(String),
					expect.objectContaining({ points: ['p1'], wait: true }),
				);
			});

			test('live: an empty scroll deletes nothing and skips the delete call', async () => {
				vi.useRealTimers();
				vi.resetModules();
				const { cleanupOldVectors } = await import('../VectorIndexer.js');
				mockCount.mockResolvedValue({ count: 0 });
				const result = await cleanupOldVectors(90);
				expect(result.deletedCount).toBe(0);
				expect(result.cutoffDate).toMatch(/^\d{4}-/); // ISO
				expect(result.workspaceFilter).toBeUndefined();
				expect(mockScroll).toHaveBeenCalledTimes(1);
				expect(mockDelete).not.toHaveBeenCalled();
			});

			test('live path asks for an estimate, dry run keeps the exact count (#4928)', async () => {
				vi.useRealTimers();
				vi.resetModules();
				const { cleanupOldVectors } = await import('../VectorIndexer.js');
				mockCount.mockResolvedValue({ count: 3 });
				await cleanupOldVectors(90, false);
				expect(mockCount).toHaveBeenLastCalledWith(
					expect.any(String),
					expect.objectContaining({ exact: false }),
				);
				mockScroll.mockResolvedValue({ points: [], next_page_offset: null });
				await cleanupOldVectors(90, true);
				expect(mockCount).toHaveBeenLastCalledWith(
					expect.any(String),
					expect.objectContaining({ exact: true }),
				);
			});

			test('dryRun counts candidates without deleting (L1396-1399)', async () => {
				vi.useRealTimers();
				vi.resetModules();
				const { cleanupOldVectors } = await import('../VectorIndexer.js');
				mockCount.mockResolvedValue({ count: 7 });
				const result = await cleanupOldVectors(90, true);
				expect(result.deletedCount).toBe(7);
				expect(mockDelete).not.toHaveBeenCalled(); // dry run — no deletion
				expect(mockScroll).not.toHaveBeenCalled();
			});

			test('live delete: scrolls + deletes the batch, stops when next_page_offset is null (L1406-1446)', async () => {
				vi.useRealTimers();
				vi.resetModules();
				const { cleanupOldVectors } = await import('../VectorIndexer.js');
				mockCount.mockResolvedValue({ count: 2 });
				mockScroll.mockResolvedValue({ points: [{ id: 'p1' }, { id: 'p2' }], next_page_offset: null });
				mockDelete.mockResolvedValue(undefined);
				const result = await cleanupOldVectors(90, false);
				expect(result.deletedCount).toBe(2);
				expect(mockDelete).toHaveBeenCalledWith(
					expect.any(String),
					expect.objectContaining({ points: ['p1', 'p2'], wait: true }),
				);
				expect(mockScroll).toHaveBeenCalledTimes(1); // loop terminated after one batch
			});

			test('applies workspaceFilter as an additional must condition (L1371-1376)', async () => {
				vi.useRealTimers();
				vi.resetModules();
				const { cleanupOldVectors } = await import('../VectorIndexer.js');
				mockCount.mockResolvedValue({ count: 0 });
				await cleanupOldVectors(90, false, 'my-workspace');
				// count filter must contain BOTH the timestamp range AND the workspace_name match
				expect(mockCount).toHaveBeenCalledWith(
					expect.any(String),
					expect.objectContaining({
						filter: expect.objectContaining({
							must: expect.arrayContaining([
								expect.objectContaining({ key: 'workspace_name', match: { value: 'my-workspace' } }),
							]),
						}),
					}),
				);
			});
		});
	});

	// ============================================================
	// collectExistingContentHashes — the pagination cursor must advance
	// ============================================================

	describe('collectExistingContentHashes', () => {
		/** Build a scroll mock over `pages`, recording every offset it is called with. */
		function scrollOverPages(pages: Record<string, any>, hardStop = 6) {
			const offsets: unknown[] = [];
			const scroll = vi.fn(async (_collection: string, params: any) => {
				offsets.push(params.offset);
				// A stuck cursor would spin forever and hang the suite instead of failing it.
				if (offsets.length > hardStop) {
					throw new Error(`cursor never advanced — same page re-requested ${offsets.length}x`);
				}
				return pages[params.offset ?? '__first__'];
			});
			return { scroll, offsets };
		}

		test('advances the cursor across pages, collects every hash, and terminates', async () => {
			vi.useRealTimers();
			vi.resetModules();
			const { collectExistingContentHashes } = await import('../VectorIndexer.js');

			const { scroll, offsets } = scrollOverPages({
				__first__: { points: [{ payload: { contentHash: 'h1' } }], next_page_offset: 'p2' },
				p2: { points: [{ payload: { contentHash: 'h2' } }], next_page_offset: 'p3' },
				p3: { points: [{ payload: { contentHash: 'h3' } }], next_page_offset: null },
			});

			const found = new Set<string>();
			await collectExistingContentHashes({ scroll }, ['h1', 'h2', 'h3'], found);

			// The defect: every request carried page 1's offset, so this read
			// [undefined, 'p2', 'p2', 'p2', …] and never ended.
			expect(offsets).toEqual([undefined, 'p2', 'p3']);
			expect(new Set(offsets).size).toBe(offsets.length); // no offset requested twice
			expect([...found].sort()).toEqual(['h1', 'h2', 'h3']);
		});

		test('sends no offset on the first request', async () => {
			vi.useRealTimers();
			vi.resetModules();
			const { collectExistingContentHashes } = await import('../VectorIndexer.js');

			const { scroll } = scrollOverPages({
				__first__: { points: [], next_page_offset: null },
			});

			await collectExistingContentHashes({ scroll }, ['h1'], new Set());

			expect(scroll).toHaveBeenCalledTimes(1);
			expect(scroll.mock.calls[0][1]).not.toHaveProperty('offset');
		});

		test('stops after one page when Qdrant returns no next offset', async () => {
			vi.useRealTimers();
			vi.resetModules();
			const { collectExistingContentHashes } = await import('../VectorIndexer.js');

			const { scroll } = scrollOverPages({
				__first__: { points: [{ payload: { contentHash: 'only' } }], next_page_offset: null },
			});

			const found = new Set<string>();
			await collectExistingContentHashes({ scroll }, ['only'], found);

			expect(scroll).toHaveBeenCalledTimes(1);
			expect([...found]).toEqual(['only']);
		});

		// #4992: the head of a split original is present only under ITS OWN id, so the
		// B2 scroll also needs the `chunk_id` of each returned point — but only when
		// the caller asks: the exported contract above is unchanged.
		test('#4992: returns the chunk_ids only to a caller that passes `existingIds` (payload include stays legacy otherwise)', async () => {
			vi.useRealTimers();
			vi.resetModules();
			const { collectExistingContentHashes } = await import('../VectorIndexer.js');

			const page = { points: [{ id: 'p1', payload: { contentHash: 'h1', chunk_id: 'c-own', role: 'user' } }], next_page_offset: null };
			const withIds = vi.fn(async () => page);
			const hashes = new Set<string>();
			const ids = new Set<string>();
			await collectExistingContentHashes({ scroll: withIds }, ['h1'], hashes, 't-1', ids);
			expect([...hashes]).toEqual(['h1']);
			expect([...ids]).toEqual(['c-own']);
			expect(withIds.mock.calls[0][1].with_payload).toEqual({ include: ['contentHash', 'chunk_id'] });

			const legacy = vi.fn(async () => page);
			await collectExistingContentHashes({ scroll: legacy }, ['h1'], new Set<string>());
			expect(legacy.mock.calls[0][1].with_payload).toEqual({ include: ['contentHash'] });
		});

		test('#4992: a point whose payload carries no chunk_id contributes no id', async () => {
			vi.useRealTimers();
			vi.resetModules();
			const { collectExistingContentHashes } = await import('../VectorIndexer.js');

			const scroll = vi.fn(async () => ({ points: [{ payload: { contentHash: 'h1' } }], next_page_offset: null }));
			const ids = new Set<string>();
			const found = new Set<string>();
			await collectExistingContentHashes({ scroll }, ['h1'], found, 't-1', ids);
			expect([...found]).toEqual(['h1']);
			expect(ids.size).toBe(0);
		});
	});

	describe('#4352 TextEncodeInput — unpaired surrogates never reach the embeddings input', () => {
		test('strips them at pipeline entry with a warn naming the chunk; the task completes', async () => {
			vi.useRealTimers();
			vi.resetModules();
			const { indexTask } = await import('../VectorIndexer.js');
			const { extractChunksFromTask } = await import('../ChunkExtractor.js');
			const { splitChunk } = await import('../ChunkExtractor.js');
			const expectedCollection = process.env.QDRANT_COLLECTION_NAME || 'roo_tasks_semantic_index';

			// The server, faithfully: transformers rejects any input element holding
			// an unpaired surrogate — dead-lettered live as `400 TextEncodeInput must
			// be Union[TextInputSequence, Tuple[InputSequence, InputSequence]]`
			// (po-2028, 29/10: 2 tasks × 2 sub-chunks looping in retry).
			const hasUnpaired = (s: string): boolean => {
				for (let i = 0; i < s.length; i++) {
					const c = s.charCodeAt(i);
					if (c >= 0xD800 && c <= 0xDBFF) {
						const n = s.charCodeAt(i + 1);
						if (!(n >= 0xDC00 && n <= 0xDFFF)) return true;
					} else if (c >= 0xDC00 && c <= 0xDFFF) {
						const p = s.charCodeAt(i - 1);
						if (!(p >= 0xD800 && p <= 0xDBFF)) return true;
					}
				}
				return false;
			};
			setupEmbeddingMock();
			mockEmbeddingsCreate.mockImplementation(async ({ input }: any) => {
				const items = Array.isArray(input) ? input : [input];
				if (items.some((i: any) => typeof i !== 'string' || hasUnpaired(i))) {
					const err: any = new Error('400 TextEncodeInput must be Union[TextInputSequence, Tuple[InputSequence, InputSequence]]');
					err.status = 400;
					throw err;
				}
				return { data: items.map((_: any, i: number) => ({ index: i, embedding: new Array(1536).fill(0.1) })) };
			});

			(extractChunksFromTask as any).mockResolvedValue([
				{
					chunk_id: 'clean-1', content: 'Clean content', indexed: true,
					sequence_order: 0, chunk_type: 'message_exchange', role: 'user',
					total_chunks: 1, chunk_index: 0
				},
				{
					// A lone high surrogate — the exact shape a source value can carry
					// (splitChunk no longer creates them at the cut, this is the belt
					// for the source itself).
					chunk_id: 'broken-1', content: 'Broken \uD800 half', indexed: true,
					sequence_order: 1, chunk_type: 'message_exchange', role: 'user',
					total_chunks: 1, chunk_index: 0
				},
			]);
			(splitChunk as any).mockImplementation((c: any) => [c]);

			mockGetCollections.mockResolvedValue({ collections: [{ name: expectedCollection }] });
			mockRetrieve.mockResolvedValue([]);

			const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => { });
			try {
				const result = await indexTask('task-textencode-1', '/fake/path');

				expect(result.length).toBeGreaterThan(0);
				expect(mockUpsert).toHaveBeenCalled();
				expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('broken-1'));
			} finally {
				warnSpy.mockRestore();
			}
		});
	});

});
