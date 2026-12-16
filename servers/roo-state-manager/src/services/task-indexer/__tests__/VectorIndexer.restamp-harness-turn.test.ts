/**
 * #5367 — a pass re-stamps `harness_turn_kind` on the points an earlier pass wrote.
 *
 * The kind is stamped on the MESSAGE at extraction, so every point written from
 * now on carries it. The points written before carry nothing, and nothing
 * rewrites them: both dedups skip a sub-chunk whose content is already present
 * for its task, and `repair:"headless"` only bypasses the decision-level skips.
 * Without a catch-up, the best passage of the #2609 q2 bench (the `/coordinate`
 * expansion of 20/10 10:53Z) would rank as human prose for good.
 *
 * This file pins:
 *   1. a re-pass that writes nothing still re-stamps — one filter per kind,
 *      scoped to the task and to the harness turns' own `message_index` values,
 *      counted first and written only when something is pending;
 *   2. an already-stamped task issues no write;
 *   3. a task with no harness turn issues no re-stamp query at all;
 *   4. a failed re-stamp leaves the pass successful (the next pass retries);
 *   5. a point written by a pass carries the kind in its payload;
 *   6. a failing count — and a failing setPayload — is a failed group.
 *
 * #5442 — the `count` of that gate read the whole task (60 s timeout on a
 * 338 920-point task). The suite now also pins:
 *   8–9. the size comes from the planner, once per task; a task up to the wide
 *      limit keeps the #5367 request, byte for byte;
 *  10–11. above the limit nothing walks the task: the count is served by the
 *      `contentHash` index, in batches, and the write carries its filter;
 *  12–14. a group that MEASURED ZERO is silent for the re-verify delay — armed by
 *      that zero only, never by a stamped or a failed group;
 *  15. a failing size probe is a failed group: no gate is sent blind.
 *
 * File-backed ledger, real timers (like the sibling split-head suite).
 */
import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import * as crypto from 'crypto';
import * as os from 'os';
import * as path from 'path';
import * as fsp from 'fs/promises';

// Same pacer pin as the sibling suites: read ONCE at module load.
process.env.EMBEDDING_OPS_PER_MINUTE = '0';

const {
	mockGetCollections, mockCreateCollection, mockCreatePayloadIndex,
	mockUpsert, mockCount, mockRetrieve, mockScroll, mockSetPayload,
} = vi.hoisted(() => ({
	mockGetCollections: vi.fn(),
	mockCreateCollection: vi.fn(),
	mockCreatePayloadIndex: vi.fn(),
	mockUpsert: vi.fn(),
	mockCount: vi.fn(),
	mockRetrieve: vi.fn(),
	mockScroll: vi.fn(),
	mockSetPayload: vi.fn(),
}));
const { mockEmbeddingsCreate } = vi.hoisted(() => ({ mockEmbeddingsCreate: vi.fn() }));
const { mockExtractTask, mockExtractClaude } = vi.hoisted(() => ({
	mockExtractTask: vi.fn(),
	mockExtractClaude: vi.fn(),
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
		setPayload: mockSetPayload,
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
	extractChunksFromClaudeSession: mockExtractClaude,
	splitChunk: (c: any) => [c],
	MAX_CHUNKS_PER_TASK: 50000,
	workspaceBasename: (w: string) => String(w).split(/[\\/]/).pop(),
	computeChunkId: vi.fn(() => 'mock-deterministic-uuid'),
}));

vi.mock('../QdrantHealthMonitor.js', () => ({
	networkMetrics: { qdrantCalls: 0, bytesTransferred: 0 },
}));

const COLLECTION = process.env.QDRANT_COLLECTION_NAME || 'roo_tasks_semantic_index';
const TASK = 'claude-d--roo-extensions--d5be00ef';

/** A Claude Code `user` message as the extractor of #5367 hands it to the indexer. */
function message(sequenceOrder: number, messageIndex: number, content: string, kind?: string): any {
	return {
		chunk_id: `msg-${sequenceOrder}`,
		content,
		indexed: true,
		task_id: TASK,
		sequence_order: sequenceOrder,
		chunk_type: 'message_exchange',
		role: 'user',
		total_chunks: 1,
		chunk_index: 1,
		message_index: messageIndex,
		...(kind ? { harness_turn_kind: kind } : {}),
	};
}

/** Message 2401 of the bench task: the body of `/coordinate`, right after its invocation record. */
const EXPANSION = message(1, 2401, '# Coordination Multi-Agent RooSync\nLe corps de la commande /coordinate.', 'command_expansion');
const NOTICE = message(2, 2402, '<system-reminder>\nUne issue est ouverte.\n</system-reminder>', 'meta_turn');
const HUMAN = message(3, 2403, 'Peux-tu coordonner la flotte ce matin ?');

const hashOf = (content: string) => crypto.createHash('sha256').update(content).digest('hex');

/** Make the mocked Qdrant hold `stored` for the task: the scroll answers each requested hash with its point. */
function qdrantHolds(stored: Array<{ id: string; content: string }>) {
	mockScroll.mockImplementation((_collection: string, params: any) => {
		const requested: string[] = (params?.filter?.should ?? [])
			.map((m: any) => m?.match?.value)
			.filter(Boolean);
		return Promise.resolve({
			points: stored
				.filter(p => requested.includes(hashOf(p.content)))
				.map(p => ({ id: p.id, payload: { contentHash: hashOf(p.content), chunk_id: p.id } })),
			next_page_offset: null,
		});
	});
}

/** `pending` points still lack a kind; the collection itself stays small (the chunk_id preflight proceeds). */
function restampPending(pending: number) {
	mockCount.mockImplementation((_collection: string, params: any) =>
		Promise.resolve({ count: params?.filter ? pending : 100 }));
}

/** The `count` calls of the re-stamp (those carrying the `harness_turn_kind` condition). */
const restampCountParams = () => mockCount.mock.calls
	.map(c => c[1])
	.filter(p => JSON.stringify(p?.filter ?? null).includes('harness_turn_kind'));

/** #5442: the size probe — `exact: false` on `task_id` alone. */
const isSizeProbe = (p: any) =>
	p?.exact === false && p?.filter?.must?.length === 1 && p?.filter?.must[0]?.key === 'task_id';

/** #5442: a re-stamp `count` served by the `contentHash` index. */
const isIndexServed = (p: any) => p?.filter?.must?.some((m: any) => m?.key === 'contentHash') === true;

/** The planner's answer to the size probe of #5442; every other `count` keeps its answer. */
function taskSize(points: number) {
	const previous = mockCount.getMockImplementation();
	mockCount.mockImplementation((_collection: string, params: any) =>
		isSizeProbe(params) ? Promise.resolve({ count: points }) : previous?.(_collection, params) ?? Promise.resolve({ count: 100 })
	);
}

/** A harness turn split into `n` sub-chunks — what `indexTask` hands over (chunk + contentHash). */
function expansion(n: number): Array<{ chunk: any; contentHash: string }> {
	return Array.from({ length: n }, (_, i) => ({
		chunk: { ...EXPANSION, chunk_id: `msg-1-${i + 1}`, chunk_index: i + 1, total_chunks: n },
		contentHash: `hash-${String(i + 1).padStart(5, '0')}`,
	}));
}
const hashesOf = (subChunks: Array<{ contentHash: string }>) => subChunks.map(x => x.contentHash);

let ledgerTmpDir: string;

describe('VectorIndexer — #5367 a pass re-stamps the harness kind on earlier points', () => {
	beforeEach(async () => {
		vi.clearAllMocks();
		ledgerTmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'rsm-ledger-5367-'));
		process.env.INDEX_HASH_LEDGER_DIR = ledgerTmpDir;
		mockGetCollections.mockResolvedValue({ collections: [{ name: COLLECTION }] });
		mockCreateCollection.mockResolvedValue(undefined);
		mockCreatePayloadIndex.mockResolvedValue({ result: { status: 'acknowledged' } });
		mockUpsert.mockResolvedValue(undefined);
		mockCount.mockResolvedValue({ count: 100 });
		mockRetrieve.mockResolvedValue([]);
		mockScroll.mockResolvedValue({ points: [], next_page_offset: null });
		mockSetPayload.mockResolvedValue(undefined);
		mockValidateVector.mockReset().mockImplementation(() => {});
		mockSanitizePayload.mockReset().mockImplementation((p: any) => p || {});
		mockExtractTask.mockReset().mockResolvedValue([]);
		mockExtractClaude.mockReset().mockResolvedValue([EXPANSION, NOTICE, HUMAN]);
		mockEmbeddingsCreate.mockReset().mockImplementation((req: any) => {
			const n = Array.isArray(req.input) ? req.input.length : 1;
			return Promise.resolve({
				data: Array.from({ length: n }, () => ({ embedding: new Array(1536).fill(0.1) })),
			});
		});
	});

	afterEach(async () => {
		delete process.env.INDEX_HASH_LEDGER_DIR;
		if (ledgerTmpDir) {
			await fsp.rm(ledgerTmpDir, { recursive: true, force: true }).catch(() => {});
		}
	});

	async function freshModule() {
		vi.resetModules();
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

	test('1. a re-pass that writes nothing re-stamps the points an earlier pass wrote', async () => {
		const { indexTask } = await freshModule();
		const restore = silenceConsole();
		try {
			qdrantHolds([EXPANSION, NOTICE, HUMAN]); // indexed long ago, without a kind
			restampPending(2);

			const written = await indexTask(TASK, '/nowhere', 'claude-code', undefined, {});

			// Both dedups skipped everything: nothing embedded, nothing written.
			expect(written).toHaveLength(0);
			expect(mockEmbeddingsCreate).not.toHaveBeenCalled();

			const stamped = mockSetPayload.mock.calls.map(c => c[1]);
			expect(stamped.map(p => p.payload)).toEqual([
				{ harness_turn_kind: 'command_expansion' },
				{ harness_turn_kind: 'meta_turn' },
			]);
			expect(stamped[0].filter).toEqual({
				must: [
					{ key: 'task_id', match: { value: TASK } },
					{ key: 'message_index', match: { any: [2401] } },
				],
				should: [{ key: 'harness_turn_kind', is_empty: true }],
			});
			expect(stamped[1].filter.must[1]).toEqual({ key: 'message_index', match: { any: [2402] } });
			expect(stamped.every(p => p.wait === true)).toBe(true);
			expect(mockSetPayload.mock.calls.every(c => c[0] === COLLECTION)).toBe(true);
			// The human message is in no re-stamp filter.
			expect(JSON.stringify(stamped)).not.toContain('2403');
			// Counted first, exactly, with the filter that is then written.
			const counted = restampCountParams();
			expect(counted).toHaveLength(2);
			expect(counted.map(p => p.filter)).toEqual(stamped.map(p => p.filter));
			expect(counted.every(p => p.exact === true)).toBe(true);
		} finally {
			restore();
		}
	});

	test('2. an already-stamped task issues no write', async () => {
		const { indexTask } = await freshModule();
		const restore = silenceConsole();
		try {
			qdrantHolds([EXPANSION, NOTICE, HUMAN]);
			restampPending(0);

			const written = await indexTask(TASK, '/nowhere', 'claude-code', undefined, {});

			expect(written).toHaveLength(0);
			expect(restampCountParams()).toHaveLength(2);
			expect(mockSetPayload).not.toHaveBeenCalled();
		} finally {
			restore();
		}
	});

	test('3. a task with no harness turn issues no re-stamp query at all', async () => {
		const { indexTask } = await freshModule();
		const restore = silenceConsole();
		try {
			mockExtractClaude.mockResolvedValue([HUMAN]);
			qdrantHolds([HUMAN]);

			const written = await indexTask(TASK, '/nowhere', 'claude-code', undefined, {});

			expect(written).toHaveLength(0);
			expect(restampCountParams()).toHaveLength(0);
			expect(mockSetPayload).not.toHaveBeenCalled();
		} finally {
			restore();
		}
	});

	test('4. a failed re-stamp leaves the pass successful', async () => {
		const { indexTask } = await freshModule();
		const restore = silenceConsole();
		try {
			qdrantHolds([EXPANSION, NOTICE, HUMAN]);
			restampPending(2);
			mockSetPayload.mockRejectedValue(new Error('qdrant unavailable'));

			const written = await indexTask(TASK, '/nowhere', 'claude-code', undefined, {});

			expect(written).toHaveLength(0);
			expect(mockSetPayload).toHaveBeenCalledTimes(2);
			expect(vi.mocked(console.warn).mock.calls.map(c => String(c[0]).split(' ').slice(0, 2).join(' ')))
				.toContain('⚠️ [#5367]');
		} finally {
			restore();
		}
	});

	test('5. a point written by a pass carries the kind in its payload — a human message carries none', async () => {
		const { indexTask } = await freshModule();
		const restore = silenceConsole();
		try {
			restampPending(0); // a fresh task: nothing older to catch up

			const written = await indexTask(TASK, '/nowhere', 'claude-code', undefined, {});

			const byId = new Map(written.map(p => [String(p.id), p.payload]));
			expect(byId.get('msg-1')?.harness_turn_kind).toBe('command_expansion');
			expect(byId.get('msg-2')?.harness_turn_kind).toBe('meta_turn');
			expect(byId.get('msg-3')).not.toHaveProperty('harness_turn_kind');
			expect(mockSetPayload).not.toHaveBeenCalled();
		} finally {
			restore();
		}
	});

	test('6. a failing count is returned as a failed group — the sweep can exit non-zero', async () => {
		const { restampHarnessTurnKinds } = await freshModule();
		const restore = silenceConsole();
		try {
			mockCount.mockRejectedValue(new Error('qdrant unavailable'));

			const result = await restampHarnessTurnKinds([{ chunk: EXPANSION }]);

			expect(result).toEqual({ messages: 1, stamped: 0, failed: 1 });
			expect(mockSetPayload).not.toHaveBeenCalled();
		} finally {
			restore();
		}
	});

	test('7. a failing setPayload is returned as a failed group too', async () => {
		const { restampHarnessTurnKinds } = await freshModule();
		const restore = silenceConsole();
		try {
			restampPending(2);
			mockSetPayload.mockRejectedValue(new Error('qdrant unavailable'));

			const result = await restampHarnessTurnKinds([{ chunk: EXPANSION }]);

			expect(result).toEqual({ messages: 1, stamped: 0, failed: 1 });
			expect(mockSetPayload).toHaveBeenCalledTimes(1);
		} finally {
			restore();
		}
	});

	test('8. #5442 the size comes from the planner — a task up to the wide limit keeps the #5367 request', async () => {
		const { restampHarnessTurnKinds, RESTAMP_WIDE_MAX_POINTS, RESTAMP_HASH_BATCH, RESTAMP_REVERIFY_MS } = await freshModule();
		const restore = silenceConsole();
		try {
			restampPending(2);
			taskSize(RESTAMP_WIDE_MAX_POINTS); // the limit itself is still a small task

			const result = await restampHarnessTurnKinds(expansion(3));

			expect(result).toEqual({ messages: 1, stamped: 2, failed: 0 });
			// The three numbers are measured decisions (see the function): a change is a new measure.
			expect([RESTAMP_WIDE_MAX_POINTS, RESTAMP_HASH_BATCH, RESTAMP_REVERIFY_MS]).toEqual([2_000, 1_000, 24 * 60 * 60 * 1000]);
			// The probe: the planner's estimate on the indexed task_id.
			expect(mockCount.mock.calls.map(c => c[1]).filter(isSizeProbe))
				.toEqual([{ filter: { must: [{ key: 'task_id', match: { value: TASK } }] }, exact: false }]);
			// The gate, byte for byte: no contentHash clause.
			expect(restampCountParams()).toEqual([{
				filter: {
					must: [
						{ key: 'task_id', match: { value: TASK } },
						{ key: 'message_index', match: { any: [2401] } },
					],
					should: [{ key: 'harness_turn_kind', is_empty: true }],
				},
				exact: true,
			}]);
			expect(mockSetPayload.mock.calls[0][1].filter).toEqual(restampCountParams()[0].filter);
		} finally {
			restore();
		}
	});

	test('9. #5442 one probe for a task, however many kinds it carries', async () => {
		const { restampHarnessTurnKinds } = await freshModule();
		const restore = silenceConsole();
		try {
			restampPending(0);
			taskSize(12);

			const result = await restampHarnessTurnKinds([{ chunk: EXPANSION, contentHash: 'h-1' }, { chunk: NOTICE, contentHash: 'h-2' }]);

			expect(result).toEqual({ messages: 2, stamped: 0, failed: 0 });
			expect(mockCount.mock.calls.map(c => c[1]).filter(isSizeProbe)).toHaveLength(1);
			expect(restampCountParams()).toHaveLength(2);
			expect(restampCountParams().some(isIndexServed)).toBe(false);
		} finally {
			restore();
		}
	});

	test('10. #5442 a task above the wide limit is never scanned — the count is served by contentHash, in batches', async () => {
		const { restampHarnessTurnKinds, RESTAMP_WIDE_MAX_POINTS, RESTAMP_HASH_BATCH } = await freshModule();
		const restore = silenceConsole();
		try {
			restampPending(500);
			taskSize(RESTAMP_WIDE_MAX_POINTS + 1); // the first size above the limit
			const input = expansion(RESTAMP_HASH_BATCH * 2 + 5);

			const result = await restampHarnessTurnKinds(input);

			expect(result).toEqual({ messages: 1, stamped: 500 * 3, failed: 0 });
			const counted = restampCountParams();
			// Three requests — 1 000 hashes, 1 000, 5 — in the sub-chunks' order.
			expect(counted.map(p => p.filter.must.find((m: any) => m.key === 'contentHash').match.any))
				.toEqual([hashesOf(input).slice(0, 1000), hashesOf(input).slice(1000, 2000), hashesOf(input).slice(2000)]);
			expect(counted[0]).toEqual({
				filter: {
					must: [
						{ key: 'task_id', match: { value: TASK } },
						{ key: 'contentHash', match: { any: hashesOf(input).slice(0, 1000) } },
						{ key: 'message_index', match: { any: [2401] } },
					],
					should: [{ key: 'harness_turn_kind', is_empty: true }],
				},
				exact: true,
			});
			// No request walks the task, and each write carries the filter its count used.
			expect(counted.every(isIndexServed)).toBe(true);
			expect(mockSetPayload.mock.calls.map(c => c[1].filter)).toEqual(counted.map(p => p.filter));
		} finally {
			restore();
		}
	});

	test('11. #5442 a sub-chunk handed without its hash is hashed the way phase A stores it (the sweep)', async () => {
		const { restampHarnessTurnKinds, RESTAMP_WIDE_MAX_POINTS } = await freshModule();
		const restore = silenceConsole();
		try {
			restampPending(1);
			taskSize(RESTAMP_WIDE_MAX_POINTS + 1);

			const result = await restampHarnessTurnKinds([{ chunk: EXPANSION }]);

			expect(result).toEqual({ messages: 1, stamped: 1, failed: 0 });
			expect(restampCountParams()[0].filter.must[1]).toEqual({ key: 'contentHash', match: { any: [hashOf(EXPANSION.content)] } });
		} finally {
			restore();
		}
	});

	test('12. #5442 a group that measured zero is not asked again before the re-verify delay', async () => {
		const { restampHarnessTurnKinds, RESTAMP_REVERIFY_MS } = await freshModule();
		const restore = silenceConsole();
		const clock = vi.spyOn(Date, 'now');
		try {
			const startedAt = Date.now();
			// The module stamps its zero with its own Date.now(): it reads this test's clock from
			// the first pass on. Left to call through, one real millisecond under load puts the
			// stamp past `startedAt`, and the "at the delay" pass below is skipped (seen 16/12 in
			// the full suite: the stamp at startedAt + 1 ms makes startedAt + delay fall short).
			clock.mockReturnValue(startedAt);
			restampPending(0);
			taskSize(12);
			const input = expansion(2);
			const quiet = { messages: 1, stamped: 0, failed: 0 };

			expect(await restampHarnessTurnKinds(input)).toEqual(quiet);
			expect(restampCountParams()).toHaveLength(1);
			mockCount.mockClear();

			// Next pass: not one request.
			expect(await restampHarnessTurnKinds(input)).toEqual(quiet);
			expect(mockCount).not.toHaveBeenCalled();
			expect(mockSetPayload).not.toHaveBeenCalled();

			// One ms before the delay: still silent. At the delay: asked again.
			clock.mockReturnValue(startedAt + RESTAMP_REVERIFY_MS - 1);
			expect(await restampHarnessTurnKinds(input)).toEqual(quiet);
			expect(mockCount).not.toHaveBeenCalled();
			clock.mockReturnValue(startedAt + RESTAMP_REVERIFY_MS);
			expect(await restampHarnessTurnKinds(input)).toEqual(quiet);
			expect(restampCountParams()).toHaveLength(1);
		} finally {
			clock.mockRestore();
			restore();
		}
	});

	test('13. #5442 the silence is armed by a measured zero only — a stamped group is asked again', async () => {
		const { restampHarnessTurnKinds } = await freshModule();
		const restore = silenceConsole();
		try {
			restampPending(2);
			taskSize(12);
			const input = expansion(2);

			// 2 pending: written. Nothing is armed.
			expect(await restampHarnessTurnKinds(input)).toEqual({ messages: 1, stamped: 2, failed: 0 });
			expect(mockSetPayload).toHaveBeenCalledTimes(1);
			mockCount.mockClear();

			// Next pass: asked again — and this one measures zero.
			restampPending(0);
			expect(await restampHarnessTurnKinds(input)).toEqual({ messages: 1, stamped: 0, failed: 0 });
			expect(restampCountParams()).toHaveLength(1);
			mockCount.mockClear();

			// From there: silent.
			await restampHarnessTurnKinds(input);
			expect(mockCount).not.toHaveBeenCalled();
		} finally {
			restore();
		}
	});

	test('14. #5442 a failed group arms nothing — the next pass asks again', async () => {
		const { restampHarnessTurnKinds } = await freshModule();
		const restore = silenceConsole();
		try {
			restampPending(0);
			taskSize(12);
			const input = expansion(2);
			const answering = mockCount.getMockImplementation()!;
			// The probe answers; the gate itself times out — the 338 920-point case.
			mockCount.mockImplementation((_collection: string, params: any) =>
				JSON.stringify(params?.filter ?? null).includes('harness_turn_kind')
					? Promise.reject(new Error("Timeout error: Operation 'count' timed out after 60s"))
					: answering(_collection, params)
			);

			expect(await restampHarnessTurnKinds(input)).toEqual({ messages: 1, stamped: 0, failed: 1 });
			expect(mockSetPayload).not.toHaveBeenCalled();
			mockCount.mockClear();

			restampPending(0);
			expect(await restampHarnessTurnKinds(input)).toEqual({ messages: 1, stamped: 0, failed: 0 });
			expect(restampCountParams()).toHaveLength(1);
		} finally {
			restore();
		}
	});

	test('15. #5442 a failing size probe is a failed group — no gate is sent blind', async () => {
		const { restampHarnessTurnKinds } = await freshModule();
		const restore = silenceConsole();
		try {
			const answering = mockCount.getMockImplementation()!;
			mockCount.mockImplementation((_collection: string, params: any) =>
				isSizeProbe(params) ? Promise.reject(new Error('qdrant unavailable')) : answering(_collection, params)
			);

			expect(await restampHarnessTurnKinds(expansion(2))).toEqual({ messages: 1, stamped: 0, failed: 1 });
			expect(restampCountParams()).toHaveLength(0);
			expect(mockSetPayload).not.toHaveBeenCalled();
		} finally {
			restore();
		}
	});
});
