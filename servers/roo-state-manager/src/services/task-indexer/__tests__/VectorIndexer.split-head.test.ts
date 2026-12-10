/**
 * #4992 — the HEAD of a split original must be indexed under ITS OWN id.
 *
 * Measured 07/12 (po-2024, read-only probe of the collection): the best passage
 * of the #4992 bench query was part 42/58 of a compaction summary whose parts
 * 1..31 were absent from the index, so the search's provenance pass could not
 * retrieve part 1 and failed closed (`tool_continuation_status: 'unknown'`).
 * Cause: the B2 contentHash preflight and the #1985 post-embed dedup skipped a
 * sub-chunk whose contentHash exists for the task — and consecutive compaction
 * summaries of one session share byte-identical leading parts, so the later head
 * was never written under its own id while its parts 2..n were. Blast radius of
 * a 5,000-point uniform sample: 11.5 % of the split originals (329/2,863) had
 * no part 1, over 249 tasks.
 *
 * The search classifies parts 2..n by retrieving part 1 BY ID, so a missing head
 * is not one lost point: every continuation of that message stays unclassified.
 *
 * This file pins:
 *   1. a head whose hash exists under ANOTHER id (a twin) is kept by B2 and
 *      upserted under its own id;
 *   2. the #1985 post-embed dedup keeps such a head too (a twin may land between
 *      B2's answer and the dedup's scroll);
 *   3. a head returned under its OWN id is skipped without an embed, and its id
 *      is learned (`head <id>`, ledger v1.3) — from the scroll and from the
 *      upsert — so the next pass does not scan its hash (steady state: the
 *      #4861 proportionality is unchanged);
 *   4. a pre-v1.3 ledger (the head's hash listed present, no head line) does not
 *      skip a head: it is scanned once and rescued — the healing path of the
 *      sessions indexed before this fix;
 *   5. the rule is for heads only — a part 2..n whose hash exists under another
 *      id is still skipped (the #1985/#2369 contract).
 *
 * File-backed ledger, real timers (like the sibling b2-incremental suite).
 */
import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import * as crypto from 'crypto';
import * as os from 'os';
import * as path from 'path';
import * as fsp from 'fs/promises';

// Same pacer pin as the sibling B2 suite: read ONCE at module load.
process.env.EMBEDDING_OPS_PER_MINUTE = '0';

const {
	mockGetCollections, mockCreateCollection, mockCreatePayloadIndex,
	mockUpsert, mockCount, mockRetrieve, mockScroll,
} = vi.hoisted(() => ({
	mockGetCollections: vi.fn(),
	mockCreateCollection: vi.fn(),
	mockCreatePayloadIndex: vi.fn(),
	mockUpsert: vi.fn(),
	mockCount: vi.fn(),
	mockRetrieve: vi.fn(),
	mockScroll: vi.fn(),
}));
const { mockEmbeddingsCreate } = vi.hoisted(() => ({ mockEmbeddingsCreate: vi.fn() }));
const { mockExtractTask, mockSplitChunk } = vi.hoisted(() => ({
	mockExtractTask: vi.fn(),
	mockSplitChunk: vi.fn(),
}));
const { mockValidateVector, mockSanitizePayload } = vi.hoisted(() => ({
	mockValidateVector: vi.fn(),
	mockSanitizePayload: vi.fn((p: any) => p || {}),
}));

vi.mock('../../qdrant.js', () => ({
	getQdrantClient: vi.fn(() => ({
		getCollections: mockGetCollections,
		createCollection: mockCreateCollection,
		createPayloadIndex: mockCreatePayloadIndex,
		upsert: mockUpsert,
		count: mockCount,
		retrieve: mockRetrieve,
		scroll: mockScroll,
		deleteCollection: vi.fn().mockResolvedValue(undefined),
	})),
}));

vi.mock('../../openai.js', () => ({
	default: vi.fn(() => ({ embeddings: { create: mockEmbeddingsCreate } })),
	getEmbeddingModel: vi.fn(() => 'text-embedding-3-small'),
	getEmbeddingDimensions: vi.fn(() => 1536),
}));

vi.mock('../EmbeddingValidator.js', () => ({
	validateVectorGlobal: mockValidateVector,
	sanitizePayload: mockSanitizePayload,
}));

vi.mock('../ChunkExtractor.js', () => ({
	extractChunksFromTask: mockExtractTask,
	extractChunksFromClaudeSession: vi.fn(),
	splitChunk: mockSplitChunk,
	MAX_CHUNKS_PER_TASK: 50000,
	computeChunkId: vi.fn(() => 'mock-deterministic-uuid'),
}));

vi.mock('../QdrantHealthMonitor.js', () => ({
	networkMetrics: { qdrantCalls: 0, bytesTransferred: 0 },
}));

import { ledgerFileName } from '../IndexedHashLedger.js';

const COLLECTION = process.env.QDRANT_COLLECTION_NAME || 'roo_tasks_semantic_index';
const TASK = 't-4992';

/** The leading part two compaction summaries of one session share byte for byte. */
const SHARED = 'This session is being continued from a previous conversation that ran out of context. Shared leading part of the summary.';
/** What the LATER summary says after the shared part. */
const OWN_TAIL = 'The later summary goes on with a second part of its own.';
const SHARED_HASH = crypto.createHash('sha256').update(SHARED).digest('hex');
const OWN_TAIL_HASH = crypto.createHash('sha256').update(OWN_TAIL).digest('hex');

function part(chunkId: string, original: string, index: number, total: number, content: string): any {
	return {
		chunk_id: chunkId,
		content,
		indexed: true,
		task_id: TASK,
		sequence_order: index,
		chunk_type: 'message_exchange',
		role: 'user',
		total_chunks: total,
		chunk_index: index,
		original_chunk_id: original,
	};
}

/** Message B, the LATER summary: its part 1 has the same bytes as message A's part 1. */
const HEAD_B = part('b-1', 'orig-b', 1, 2, SHARED);
const TAIL_B = part('b-2', 'orig-b', 2, 2, OWN_TAIL);
const MESSAGE_B: any = {
	chunk_id: 'orig-b',
	content: `${SHARED}\n${OWN_TAIL}`,
	indexed: true,
	task_id: TASK,
	sequence_order: 1,
	chunk_type: 'message_exchange',
	role: 'user',
	total_chunks: 1,
	chunk_index: 1,
};

function embedOk() {
	return (req: any) => {
		const n = Array.isArray(req.input) ? req.input.length : 1;
		return Promise.resolve({
			data: Array.from({ length: n }, () => ({ embedding: new Array(1536).fill(0.1) })),
		});
	};
}

let ledgerTmpDir: string;

describe('VectorIndexer — #4992 the head of a split original is indexed under its own id', () => {
	beforeEach(async () => {
		vi.clearAllMocks();
		ledgerTmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'rsm-ledger-4992-'));
		process.env.INDEX_HASH_LEDGER_DIR = ledgerTmpDir;
		mockGetCollections.mockResolvedValue({ collections: [{ name: COLLECTION }] });
		mockCreateCollection.mockResolvedValue(undefined);
		mockCreatePayloadIndex.mockResolvedValue({ result: { status: 'acknowledged' } });
		mockUpsert.mockResolvedValue(undefined);
		mockCount.mockResolvedValue({ count: 100 });   // small collection → chunk_id preflight proceeds
		mockRetrieve.mockResolvedValue([]);             // chunk_id preflight: nothing exists under these ids
		mockValidateVector.mockReset().mockImplementation(() => {});
		mockSanitizePayload.mockReset().mockImplementation((p: any) => p || {});
		mockSplitChunk.mockReset().mockImplementation((c: any) => (c.chunk_id === 'orig-b' ? [HEAD_B, TAIL_B] : [c]));
		mockExtractTask.mockReset().mockResolvedValue([MESSAGE_B]);
		mockEmbeddingsCreate.mockReset().mockImplementation(embedOk());
	});

	afterEach(async () => {
		delete process.env.INDEX_HASH_LEDGER_DIR;
		if (ledgerTmpDir) {
			await fsp.rm(ledgerTmpDir, { recursive: true, force: true }).catch(() => {});
		}
	});

	async function freshModule() {
		vi.resetModules();
		mockEmbeddingsCreate.mockImplementation(embedOk());
		const mod = await import('../VectorIndexer.js');
		mod.resetCircuitBreakerForTest();
		return mod;
	}

	function silenceConsole() {
		const spies = [
			vi.spyOn(console, 'log').mockImplementation(() => {}),
			vi.spyOn(console, 'warn').mockImplementation(() => {}),
			vi.spyOn(console, 'error').mockImplementation(() => {}),
		];
		return () => spies.forEach(s => s.mockRestore());
	}

	/** Make the mocked Qdrant hold exactly `stored` for the task: the scroll answers each requested hash with its point(s). */
	function qdrantHolds(stored: Array<{ id: string; hash: string }>) {
		mockScroll.mockImplementation((_collection: string, params: any) => {
			const requested: string[] = (params?.filter?.should ?? [])
				.map((m: any) => m?.match?.value)
				.filter(Boolean);
			return Promise.resolve({
				points: stored
					.filter(p => requested.includes(p.hash))
					.map(p => ({ id: p.id, payload: { contentHash: p.hash, chunk_id: p.id } })),
				next_page_offset: null,
			});
		});
	}

	async function ledgerLines(): Promise<string[]> {
		const files = (await fsp.readdir(ledgerTmpDir)).filter(f => f.endsWith('.hashes'));
		if (files.length === 0) return [];
		expect(files.length).toBe(1);
		return (await fsp.readFile(path.join(ledgerTmpDir, files[0]), 'utf8')).split('\n').filter(Boolean);
	}

	/** Spy the file logger and return the B2 "done" loop lines, in order. */
	async function captureB2DoneLines() {
		const { getDefaultLogger } = await import('@vibesync/core/utils/logger');
		const lines: string[] = [];
		const spy = vi.spyOn(getDefaultLogger(), 'info').mockImplementation((line: string) => {
			lines.push(String(line));
		});
		return {
			done: () => lines.filter(l => l.includes('phase B2 (contentHash preflight) done')),
			restore: () => spy.mockRestore(),
		};
	}

	const ids = (points: any[]) => points.map(p => String(p.id));

	test('1. a head whose hash exists under ANOTHER id (a twin) is kept by B2 and upserted under its own id', async () => {
		const { indexTask } = await freshModule();
		const b2 = await captureB2DoneLines();
		const restore = silenceConsole();
		try {
			qdrantHolds([{ id: 'a-1', hash: SHARED_HASH }]); // message A's head, indexed long ago

			const written = await indexTask(TASK, '/nowhere', 'roo', undefined, {});

			// Before: the head was skipped on its hash (a twin carries it) and only
			// the tail was written — parts 2..n indexed, part 1 never.
			expect(ids(written)).toEqual(['b-1', 'b-2']);
			expect(mockUpsert.mock.calls.some(c => ids(c[1].points).includes('b-1'))).toBe(true);
			expect(written[0].payload).toMatchObject({
				original_chunk_id: 'orig-b', chunk_index: 1, total_chunks: 2, contentHash: SHARED_HASH,
			});

			expect(b2.done()).toHaveLength(1);
			expect(b2.done()[0]).toMatch(/ledgerHits=0,/);
			expect(b2.done()[0]).toMatch(/headsRescued=1\)/);
			// Learned at the upsert: the next pass will not scan this head's hash.
			const lines = await ledgerLines();
			expect(lines).toContain('head b-1');
			expect(lines).toContain(SHARED_HASH);
			expect(lines).toContain(OWN_TAIL_HASH);
		} finally {
			b2.restore();
			restore();
		}
	});

	test('2. the #1985 post-embed dedup keeps a head that a twin got indexed for after B2 answered', async () => {
		const { indexTask } = await freshModule();
		const restore = silenceConsole();
		try {
			// B2's scroll answers "nothing" for both hashes; the twin lands before
			// the post-embed dedup scrolls for the same hashes.
			mockScroll.mockResolvedValueOnce({ points: [], next_page_offset: null });
			qdrantHolds([{ id: 'a-1', hash: SHARED_HASH }]);

			const written = await indexTask(TASK, '/nowhere', 'roo', undefined, {});

			expect(mockScroll).toHaveBeenCalledTimes(2); // B2, then the post-embed dedup
			// Before: the dedup dropped the head on its hash — embedded, never written.
			expect(ids(written)).toEqual(['b-1', 'b-2']);
			expect(await ledgerLines()).toContain('head b-1');
		} finally {
			restore();
		}
	});

	test('3a. a head returned under its OWN id is skipped without an embed, and the scroll teaches its id to the ledger — the next pass scans nothing', async () => {
		const { indexTask } = await freshModule();
		const b2 = await captureB2DoneLines();
		const restore = silenceConsole();
		try {
			qdrantHolds([{ id: 'b-1', hash: SHARED_HASH }, { id: 'b-2', hash: OWN_TAIL_HASH }]);

			const written1 = await indexTask(TASK, '/nowhere', 'roo', undefined, {});
			expect(written1).toHaveLength(0);
			expect(mockEmbeddingsCreate).not.toHaveBeenCalled();
			const lines = await ledgerLines();
			expect(lines).toContain('head b-1');
			expect(lines).toContain(SHARED_HASH);

			// Pass 2: same session. Without the `head` line the head's hash would be
			// scanned again (one batch per pass, for good) although it is listed present.
			mockScroll.mockClear();
			const written2 = await indexTask(TASK, '/nowhere', 'roo', undefined, {});
			expect(written2).toHaveLength(0);
			expect(mockScroll).not.toHaveBeenCalled();
			expect(mockEmbeddingsCreate).not.toHaveBeenCalled();
			expect(b2.done()[1]).toMatch(/ledgerHits=2,/);
			expect(b2.done()[1]).toMatch(/scrollBatches=0,/);
		} finally {
			b2.restore();
			restore();
		}
	});

	test('3b. a head written by an upsert is learned from the upsert — the next pass scans nothing', async () => {
		const { indexTask } = await freshModule();
		const restore = silenceConsole();
		try {
			qdrantHolds([{ id: 'a-1', hash: SHARED_HASH }]);
			const written1 = await indexTask(TASK, '/nowhere', 'roo', undefined, {});
			expect(ids(written1)).toEqual(['b-1', 'b-2']);
			expect(await ledgerLines()).toContain('head b-1');

			// From now on Qdrant holds B's parts under their own ids as well.
			qdrantHolds([
				{ id: 'a-1', hash: SHARED_HASH },
				{ id: 'b-1', hash: SHARED_HASH },
				{ id: 'b-2', hash: OWN_TAIL_HASH },
			]);
			mockScroll.mockClear();
			mockEmbeddingsCreate.mockClear(); // drop pass 1's call — the assertions below are pass 2 only
			const written2 = await indexTask(TASK, '/nowhere', 'roo', undefined, {});
			expect(written2).toHaveLength(0);
			// Mutant: drop the upsert-time head append → the head has no `head` line,
			// its hash is scanned again (1 batch) although it is listed present.
			expect(mockScroll).not.toHaveBeenCalled();
			expect(mockEmbeddingsCreate).not.toHaveBeenCalled();
		} finally {
			restore();
		}
	});

	test('4. a pre-v1.3 ledger (the head\'s hash listed present, no head line) does not skip a head — scanned once, rescued, learned', async () => {
		const { indexTask } = await freshModule();
		const b2 = await captureB2DoneLines();
		const restore = silenceConsole();
		try {
			// What the legacy passes left on a seat that indexed the session before
			// this fix: the twin's hash and B's tail as PRESENT, no head line.
			await fsp.writeFile(path.join(ledgerTmpDir, ledgerFileName(TASK)), `${SHARED_HASH}\n${OWN_TAIL_HASH}\n`, 'utf8');
			qdrantHolds([{ id: 'a-1', hash: SHARED_HASH }, { id: 'b-2', hash: OWN_TAIL_HASH }]);

			const written = await indexTask(TASK, '/nowhere', 'roo', undefined, {});

			// Before: both parts skipped on the ledger, the head stayed missing for good.
			expect(ids(written)).toEqual(['b-1']);
			// One B2 batch (the head's hash only) + the post-embed dedup's batch.
			expect(mockScroll).toHaveBeenCalledTimes(2);
			expect(b2.done()).toHaveLength(1);
			expect(b2.done()[0]).toMatch(/ledgerHits=1,/); // the tail: a true ledger hit
			expect(b2.done()[0]).toMatch(/scanned=1,/);
			expect(b2.done()[0]).toMatch(/headsRescued=1\)/);
			const lines = await ledgerLines();
			expect(lines).toContain('head b-1');
		} finally {
			b2.restore();
			restore();
		}
	});

	test('5. the rule is for heads only — a part 2..n whose hash exists under another id is still skipped', async () => {
		const { indexTask } = await freshModule();
		const b2 = await captureB2DoneLines();
		const restore = silenceConsole();
		try {
			// A twin of B's part 2; nothing for B's head.
			qdrantHolds([{ id: 'a-2', hash: OWN_TAIL_HASH }]);

			const written = await indexTask(TASK, '/nowhere', 'roo', undefined, {});

			expect(ids(written)).toEqual(['b-1']);
			// The head was not rescued from a hash hit: its hash was simply absent.
			expect(b2.done()[0]).toMatch(/headsRescued=0\)/);
		} finally {
			b2.restore();
			restore();
		}
	});
});
