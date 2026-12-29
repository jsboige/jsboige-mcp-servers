/**
 * #5670 — a pass must not keep the vectors of the windows it already wrote.
 *
 * A vector is about 20 KB (2 560 numbers) and a first pass on a long session embeds
 * tens of thousands of sub-chunks: kept until the end, they took the indexing leader
 * from 0.6 to 1.4 GB on ai-01 (29 015 sub-chunks, 24/12/2026).
 *
 * Every vector handed out by the fake embedding API is tracked by a WeakRef; after a
 * forced collection, the ones still reachable are the ones the indexer holds. The fakes
 * that receive or return vectors are plain functions on purpose: a `vi.fn` records its
 * arguments and results, and would keep the vectors alive by itself.
 */
import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import * as os from 'os';
import * as path from 'path';
import * as fsp from 'fs/promises';
import * as v8 from 'v8';
import * as vm from 'vm';

const WINDOW = 256; // UPSERT_WINDOW_SUBCHUNKS

const fakes = vi.hoisted(() => ({
	chunks: [] as any[],
	embed: (async () => ({ data: [] })) as (args: any) => Promise<any>,
	upsert: (async () => undefined) as (collection: string, body: any) => Promise<any>,
}));

vi.mock('../../qdrant.js', () => ({
	getQdrantClient: () => ({
		getCollections: async () => ({ collections: [{ name: process.env.QDRANT_COLLECTION_NAME || 'roo_tasks_semantic_index' }] }),
		createCollection: async () => undefined,
		createPayloadIndex: async () => ({ result: { status: 'acknowledged' } }),
		upsert: (collection: string, body: any) => fakes.upsert(collection, body),
		count: async () => ({ count: 0 }),
		retrieve: async () => [],
		scroll: async () => ({ points: [], next_page_offset: null }),
	}),
}));

vi.mock('../../openai.js', () => ({
	default: () => ({ embeddings: { create: (args: any) => fakes.embed(args) } }),
	getEmbeddingModel: () => 'text-embedding-3-small',
	getEmbeddingDimensions: () => 4,
}));

vi.mock('../EmbeddingValidator.js', () => ({
	validateVectorGlobal: () => undefined,
	sanitizePayload: (p: any) => p || {},
}));

vi.mock('../ChunkExtractor.js', () => ({
	extractChunksFromTask: async () => fakes.chunks,
	extractChunksFromClaudeSession: async () => [],
	splitChunk: (c: any) => [c],
	MAX_CHUNKS_PER_TASK: 50000,
	computeChunkId: () => 'mock-deterministic-uuid',
}));

vi.mock('../QdrantHealthMonitor.js', () => ({
	networkMetrics: { qdrantCalls: 0, bytesTransferred: 0 },
}));

v8.setFlagsFromString('--expose_gc');
const gc = vm.runInNewContext('gc') as () => void;

/** A WeakRef keeps its target until the current job ends: leave it, then collect. */
async function collect(): Promise<void> {
	for (let i = 0; i < 3; i++) {
		await new Promise(resolve => setImmediate(resolve));
		gc();
	}
}

const chunk = (i: number, content = `content number ${i}`) => ({
	chunk_id: `c-${i}`, content, indexed: true, task_id: 't1', sequence_order: i,
	chunk_type: 'message_exchange', role: 'user', total_chunks: 1, chunk_index: 1,
});

describe('indexTask releases the vectors of a written window (#5670)', () => {
	const ENV = ['INDEX_HASH_LEDGER_DIR', 'EMBEDDING_CACHE_MAX_ENTRIES', 'EMBEDDING_OPS_PER_MINUTE'] as const;
	const saved: Record<string, string | undefined> = {};
	let ledgerTmpDir: string;
	let vectors: WeakRef<number[]>[];
	let embedded: string[];
	const live = () => vectors.filter(ref => ref.deref() !== undefined).length;

	beforeEach(async () => {
		for (const key of ENV) saved[key] = process.env[key];
		ledgerTmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'rsm-ledger-5670-'));
		process.env.INDEX_HASH_LEDGER_DIR = ledgerTmpDir;
		process.env.EMBEDDING_OPS_PER_MINUTE = '0';
		// The process-wide cache is bounded on its own (#4153): out of the picture here.
		process.env.EMBEDDING_CACHE_MAX_ENTRIES = '0';
		vi.spyOn(console, 'log').mockImplementation(() => {});
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		vectors = [];
		embedded = [];
		fakes.embed = async ({ input }: any) => {
			const inputs: string[] = Array.isArray(input) ? input : [input];
			embedded.push(...inputs);
			return {
				data: inputs.map((_, i) => {
					const embedding = [i, 1, 0, 0];
					vectors.push(new WeakRef(embedding));
					return { embedding, index: i };
				}),
				model: 'text-embedding-3-small',
				usage: { prompt_tokens: 1, total_tokens: 1 },
			};
		};
		fakes.upsert = async () => undefined;
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		for (const key of ENV) {
			if (saved[key] === undefined) delete process.env[key];
			else process.env[key] = saved[key];
		}
		await fsp.rm(ledgerTmpDir, { recursive: true, force: true }).catch(() => {});
	});

	async function run(chunks: any[]) {
		fakes.chunks = chunks;
		vi.resetModules();
		const { indexTask, resetCircuitBreakerForTest } = await import('../VectorIndexer.js');
		resetCircuitBreakerForTest();
		return indexTask('t1', '/nowhere');
	}

	test('while a later window is written, the vectors of the earlier ones are gone', async () => {
		const total = 3 * WINDOW;
		const liveAtUpsert: number[] = [];
		fakes.upsert = async () => {
			await collect();
			liveAtUpsert.push(live());
		};

		const points = await run(Array.from({ length: total }, (_, i) => chunk(i)));

		expect(vectors).toHaveLength(total);
		// The first value proves the probe sees the vectors in use; the maximum is the subject.
		// (A window is written in several upserts, hence more values than windows.)
		expect(liveAtUpsert.length).toBeGreaterThanOrEqual(3);
		expect(liveAtUpsert[0]).toBe(WINDOW);
		expect(Math.max(...liveAtUpsert)).toBeLessThanOrEqual(WINDOW + 16); // one batch of slack

		await collect();
		expect(live()).toBe(0);
		expect(points).toHaveLength(total); // the report is complete, without the vectors
		expect(points[0]).toMatchObject({ id: 'c-0', payload: { content: 'content number 0' } });
	});

	test('a content that comes back in a later window is not embedded a second time', async () => {
		const chunks = Array.from({ length: 2 * WINDOW }, (_, i) => chunk(i));
		chunks[0] = chunk(0, 'the same text');
		chunks[2 * WINDOW - 1] = chunk(2 * WINDOW - 1, 'the same text');
		const written: string[] = [];
		fakes.upsert = async (_collection, { points }) => { written.push(...points.map((p: any) => p.id)); };

		await run(chunks);

		expect(embedded.filter(text => text === 'the same text')).toHaveLength(1);
		expect(written).toEqual(expect.arrayContaining(['c-0', `c-${2 * WINDOW - 1}`]));
	});
});
