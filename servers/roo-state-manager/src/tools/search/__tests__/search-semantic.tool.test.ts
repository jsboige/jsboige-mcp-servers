/**
 * Tests for search-semantic.tool.ts
 * Issue #564 - Audit MCP tool coverage
 *
 * Covers:
 * - Helper functions: truncateMessage, extractSnippet, interpretScore, formatRelativeTime
 * - groupResultsByTask: deduplication and sorting
 * - searchTasksByContentTool.handler: semantic search, diagnose, fallback
 * - Tool definition validation
 *
 * @module tools/search/__tests__/search-semantic.tool.test
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

// ─────────────────── hoisted mocks ───────────────────

const { mockQdrantClient, mockOpenAIClient, mockGetEmbeddingModel } = vi.hoisted(() => ({
	mockQdrantClient: {
		// #4808: client 1.20 removed search(); query() returns { points } — bare-array mocks still pass via the tool normalizer
		query: vi.fn(),
		getCollection: vi.fn(),
		// #2609 V3: context expansion scrolls adjacent turns
		scroll: vi.fn(),
		retrieve: vi.fn().mockResolvedValue([])
	},
	mockOpenAIClient: {
		embeddings: {
			create: vi.fn()
		}
	},
	mockGetEmbeddingModel: vi.fn().mockReturnValue('test-model')
}));

const { mockFallbackHandler } = vi.hoisted(() => ({
	mockFallbackHandler: vi.fn()
}));

const { mockGetHostIdentifier } = vi.hoisted(() => ({
	mockGetHostIdentifier: vi.fn().mockReturnValue('test-host-01')
}));

// #2426 follow-up: the unified-store reader was NEVER mocked, so every test ran
// with Postgres OFF (NullUnifiedStoreReader) — the opposite of production, where
// dual-write is ON and the JOIN executes. We mock it here so the deployed code
// path can actually be exercised. Default = OFF (matches prior test behavior).
const { mockUnifiedStoreReader } = vi.hoisted(() => ({
	mockUnifiedStoreReader: {
		isNull: vi.fn().mockReturnValue(true),
		joinFromQdrant: vi.fn(async () => [] as Array<{ task_id: string; score: number }>),
		// rx#6061: the header read of `announceStoredMessageCount` (never reached while isNull()).
		init: vi.fn(async () => undefined),
		getConversation: vi.fn()
	}
}));

vi.mock('../../../services/qdrant.js', () => ({
	getQdrantClient: () => mockQdrantClient,
	resetQdrantClient: vi.fn(),
	isLargeCollection: vi.fn(async () => false),
	getCollectionSize: vi.fn(async () => 1000)
}));

vi.mock('../../../services/openai.js', () => ({
	default: () => mockOpenAIClient,
	// #4352 (a5): the semantic query reads through the interactive (query) client.
	getEmbeddingQueryClient: () => mockOpenAIClient,
	getEmbeddingModel: () => mockGetEmbeddingModel()
}));

vi.mock('../../../services/task-indexer.js', () => ({
	TaskIndexer: class {},
	getHostIdentifier: () => mockGetHostIdentifier()
}));

vi.mock('../../../services/task-indexer/ChunkExtractor.js', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../services/task-indexer/ChunkExtractor.js')>()),
	getHostIdentifier: () => mockGetHostIdentifier()
}));

vi.mock('../search-fallback.tool.js', () => ({
	handleSearchTasksSemanticFallback: mockFallbackHandler
}));

vi.mock('../../../services/unified-store/reader-factory.js', () => ({
	getUnifiedStoreReader: () => mockUnifiedStoreReader
}));

import { searchTasksByContentTool, SearchTasksByContentArgs, _resetEmbeddingCircuitBreaker, dedupGroupedChunksByContent, applyDiversifyCap, countGroupsKeptByPage, isCutAfterDedupEnabled, classifyMachineOutput, classifyHarnessTurn, effectiveHarnessTurnKindOf, classifyAgentReport, classifyAssistantTurn, effectiveAssistantTurnKind, effectiveAssistantTurnKindOf, isAssistantTurnProvenanceEnabled, classifyHumanPassageExclusion, classifyAuthorshipBin, effectiveAuthorshipBin, isAuthorshipBinsEnabled, passageQualityFactor, requestFormFactor, composePassageSlots, isPassageGroup, collectAdjacentPassageCandidates, PASSAGE_SLOT_FLOOR_CHARS, buildDroppedLeadRerun, buildDroppedLeadAdvisory, isDroppedLeadAdvisoryEnabled } from '../search-semantic.tool.js';
// roo-extensions#6076: the public tool an agent calls (the call to run again is a roosync_search).
import { handleRooSyncSearch, roosyncSearchTool, RooSyncSearchArgs } from '../roosync-search.tool.js';
import type { StoredConversation } from '../../../services/unified-store/types.js';
import { indexIdsOf } from '../../../utils/conversation-part-id.js';
import { splitChunkId } from '../../../services/task-indexer/ChunkExtractor.js';

// ─────────────────── helpers ───────────────────

function getTextContent(result: any): string {
	return result.content?.[0]?.text || '';
}

/**
 * #4880: the degradation banner leads the response (#4287), so the structured
 * payload is no longer always content[0]. Return the first block that parses
 * as JSON.
 */
function getJsonPayload(result: any): any {
	for (const item of result.content ?? []) {
		if (item && typeof item.text === 'string') {
			try { return JSON.parse(item.text); } catch { /* banner or prose block */ }
		}
	}
	throw new Error('No JSON payload block found in result');
}

function makeCache(): Map<string, StoredConversation> {
	return new Map();
}

const mockEnsureCache = vi.fn(async () => true);
const defaultFallback = vi.fn(async () => ({
	content: [{ type: 'text', text: JSON.stringify({ mode: 'fallback_text_search', results: [] }) }],
	isError: false
}));

// ─────────────────── setup ───────────────────

beforeEach(() => {
	vi.clearAllMocks();
	vi.useRealTimers();
	_resetEmbeddingCircuitBreaker();
	mockGetEmbeddingModel.mockReturnValue('test-model');
	mockGetHostIdentifier.mockReturnValue('test-host-01');
	// #2426 follow-up: default unified store OFF every test; the regression
	// describe-block below flips it ON explicitly. clearAllMocks() does not reset
	// return values, so reassert defaults here to prevent cross-test leakage.
	mockUnifiedStoreReader.isNull.mockReturnValue(true);
	mockUnifiedStoreReader.joinFromQdrant.mockResolvedValue([]);
	mockQdrantClient.retrieve.mockResolvedValue([]);
	delete process.env.QDRANT_COLLECTION_NAME;
});

// ─────────────────── tests ───────────────────

describe('searchTasksByContentTool', () => {

	// ============================================================
	// Tool definition
	// ============================================================

	describe('definition', () => {
		test('name is search_tasks_by_content', () => {
			expect(searchTasksByContentTool.definition.name).toBe('search_tasks_by_content');
		});

		test('has required search_query field', () => {
			expect(searchTasksByContentTool.definition.inputSchema.required).toContain('search_query');
		});

		test('has workspace property', () => {
			const props = searchTasksByContentTool.definition.inputSchema.properties as Record<string, any>;
			expect(props).toHaveProperty('workspace');
		});

		test('has diagnose_index property', () => {
			const props = searchTasksByContentTool.definition.inputSchema.properties as Record<string, any>;
			expect(props).toHaveProperty('diagnose_index');
		});
	});

	// ============================================================
	// Diagnose mode
	// ============================================================

	describe('diagnose mode', () => {
		test('delegates to diagnoseHandler when provided', async () => {
			const diagnoseHandler = vi.fn(async () => ({
				content: [{ type: 'text', text: 'custom diagnose' }]
			}));

			const result = await searchTasksByContentTool.handler(
				{ search_query: 'test', diagnose_index: true },
				makeCache(),
				mockEnsureCache,
				defaultFallback,
				diagnoseHandler
			);

			expect(diagnoseHandler).toHaveBeenCalled();
			expect(getTextContent(result)).toBe('custom diagnose');
		});

		test('falls back to qdrant diagnostic when no handler', async () => {
			mockQdrantClient.getCollection.mockResolvedValue({
				status: 'green',
				points_count: 500,
				segments_count: 2,
				indexed_vectors_count: 500,
				optimizer_status: 'ok'
			});

			const result = await searchTasksByContentTool.handler(
				{ search_query: 'test', diagnose_index: true },
				makeCache(),
				mockEnsureCache,
				defaultFallback
			);

			expect(getTextContent(result)).toContain('500');
			expect(getTextContent(result)).toContain('Diagnostic');
		});

		test('handles qdrant connection error gracefully in diagnose', async () => {
			mockQdrantClient.getCollection.mockRejectedValue(new Error('Connection refused'));

			const result = await searchTasksByContentTool.handler(
				{ search_query: 'test', diagnose_index: true },
				makeCache(),
				mockEnsureCache,
				defaultFallback
			);

			expect(result.isError).toBe(false);
			expect(getTextContent(result)).toContain('Connection refused');
		});

		test('#883: semantic search does NOT call ensureCacheFreshCallback (perf fix)', async () => {
			const diagnoseHandler = vi.fn(async () => ({
				content: [{ type: 'text', text: 'ok' }]
			}));

			await searchTasksByContentTool.handler(
				{ search_query: 'test', diagnose_index: true, workspace: 'ws1' },
				makeCache(),
				mockEnsureCache,
				defaultFallback,
				diagnoseHandler
			);

			// #883: Cache refresh was removed from semantic search path because
			// it caused ~70s I/O scan latency. The cache is not needed for Qdrant search.
			expect(mockEnsureCache).not.toHaveBeenCalled();
		});
	});

	// ============================================================
	// Semantic search (happy path)
	// ============================================================

	describe('semantic search', () => {
		beforeEach(() => {
			mockOpenAIClient.embeddings.create.mockResolvedValue({
				data: [{ embedding: [0.1, 0.2, 0.3] }]
			});
		});

		test('creates embedding from search query', async () => {
			mockQdrantClient.query.mockResolvedValue([]);

			await searchTasksByContentTool.handler(
				{ search_query: 'rate limiting' },
				makeCache(),
				mockEnsureCache,
				defaultFallback
			);

			expect(mockOpenAIClient.embeddings.create).toHaveBeenCalledWith({
				model: 'test-model',
				input: 'rate limiting'
			});
		});

		test('uses default collection name', async () => {
			mockQdrantClient.query.mockResolvedValue([]);

			await searchTasksByContentTool.handler(
				{ search_query: 'test' },
				makeCache(),
				mockEnsureCache,
				defaultFallback
			);

			expect(mockQdrantClient.query).toHaveBeenCalledWith(
				'roo_tasks_semantic_index',
				expect.any(Object)
			);
		});

		test('uses custom collection name from env', async () => {
			process.env.QDRANT_COLLECTION_NAME = 'custom_collection';
			mockQdrantClient.query.mockResolvedValue([]);

			await searchTasksByContentTool.handler(
				{ search_query: 'test' },
				makeCache(),
				mockEnsureCache,
				defaultFallback
			);

			expect(mockQdrantClient.query).toHaveBeenCalledWith(
				'custom_collection',
				expect.any(Object)
			);
		});

		test('applies conversation_id filter', async () => {
			mockQdrantClient.query.mockResolvedValue([]);

			await searchTasksByContentTool.handler(
				{ search_query: 'test', conversation_id: 'conv-123' },
				makeCache(),
				mockEnsureCache,
				defaultFallback
			);

			const searchCall = mockQdrantClient.query.mock.calls[0][1];
			expect(searchCall.filter).toEqual({
				must: [{ key: 'task_id', match: { any: indexIdsOf('conv-123') } }]
			});
		});

		test('applies workspace filter', async () => {
			mockQdrantClient.query.mockResolvedValue([]);

			await searchTasksByContentTool.handler(
				{ search_query: 'test', workspace: 'd:\\roo-extensions' },
				makeCache(),
				mockEnsureCache,
				defaultFallback
			);

			const searchCall = mockQdrantClient.query.mock.calls[0][1];
			expect(searchCall.filter).toEqual({
				must: [{ key: 'workspace', match: { value: 'd:\\roo-extensions' } }]
			});
		});

		test('#6058: applies the tool_name filter in the index, its only filter', async () => {
			mockQdrantClient.query.mockResolvedValue([]);

			await searchTasksByContentTool.handler(
				{ search_query: 'test', tool_name: 'Bash' },
				makeCache(),
				mockEnsureCache,
				defaultFallback
			);

			const searchCall = mockQdrantClient.query.mock.calls[0][1];
			expect(searchCall.filter).toEqual({
				must: [{ key: 'tool_name', match: { value: 'Bash' } }]
			});
		});

		test('combines conversation_id and workspace filters', async () => {
			mockQdrantClient.query.mockResolvedValue([]);

			await searchTasksByContentTool.handler(
				{ search_query: 'test', conversation_id: 'conv-1', workspace: 'ws' },
				makeCache(),
				mockEnsureCache,
				defaultFallback
			);

			const searchCall = mockQdrantClient.query.mock.calls[0][1];
			expect(searchCall.filter.must).toHaveLength(2);
		});

		test('no filter when no conversation_id or workspace', async () => {
			mockQdrantClient.query.mockResolvedValue([]);

			await searchTasksByContentTool.handler(
				{ search_query: 'test' },
				makeCache(),
				mockEnsureCache,
				defaultFallback
			);

			const searchCall = mockQdrantClient.query.mock.calls[0][1];
			expect(searchCall.filter).toBeUndefined();
		});

		test('ignores conversation_id="undefined"', async () => {
			mockQdrantClient.query.mockResolvedValue([]);

			await searchTasksByContentTool.handler(
				{ search_query: 'test', conversation_id: 'undefined' },
				makeCache(),
				mockEnsureCache,
				defaultFallback
			);

			const searchCall = mockQdrantClient.query.mock.calls[0][1];
			expect(searchCall.filter).toBeUndefined();
		});

		test('applies has_errors filter', async () => {
			mockQdrantClient.query.mockResolvedValue([]);

			await searchTasksByContentTool.handler(
				{ search_query: 'test', has_errors: true },
				makeCache(),
				mockEnsureCache,
				defaultFallback
			);

			const searchCall = mockQdrantClient.query.mock.calls[0][1];
			expect(searchCall.filter).toEqual({
				must: [{ key: 'has_error', match: { value: true } }]
			});
		});

		test('applies model filter', async () => {
			mockQdrantClient.query.mockResolvedValue([]);

			await searchTasksByContentTool.handler(
				{ search_query: 'test', model: 'opus' },
				makeCache(),
				mockEnsureCache,
				defaultFallback
			);

			const searchCall = mockQdrantClient.query.mock.calls[0][1];
			expect(searchCall.filter).toEqual({
				must: [{ key: 'model', match: { value: 'opus' } }]
			});
		});

		test('combines has_errors and model filters', async () => {
			mockQdrantClient.query.mockResolvedValue([]);

			await searchTasksByContentTool.handler(
				{ search_query: 'test', has_errors: true, model: 'sonnet' },
				makeCache(),
				mockEnsureCache,
				defaultFallback
			);

			const searchCall = mockQdrantClient.query.mock.calls[0][1];
			expect(searchCall.filter.must).toHaveLength(2);
			expect(searchCall.filter.must).toContainEqual({ key: 'has_error', match: { value: true } });
			expect(searchCall.filter.must).toContainEqual({ key: 'model', match: { value: 'sonnet' } });
		});

		test('includes message_position when message_index and total_messages are in payload', async () => {
			mockQdrantClient.query.mockResolvedValue([{
				score: 0.8,
				payload: {
					task_id: 'task-1',
					content: 'some content',
					task_title: 'Test task',
					host_os: 'machine-a',
					message_index: 3,
					total_messages: 10
				}
			}]);

			const result = await searchTasksByContentTool.handler(
				{ search_query: 'test' },
				makeCache(),
				mockEnsureCache,
				defaultFallback
			);

			const parsed = JSON.parse(getTextContent(result));
			const chunk = parsed.results[0].chunks[0];
			expect(chunk.message_position).toBe('3/10');
		});

		test('uses max_results or default 10', async () => {
			mockQdrantClient.query.mockResolvedValue([]);

			await searchTasksByContentTool.handler(
				{ search_query: 'test', max_results: 5 },
				makeCache(),
				mockEnsureCache,
				defaultFallback
			);

// #3043 (SDDD #2766): diversify-by-task — over-fetch by DIVERSIFY_OVERFETCH so
			// grouping can find additional tasks even when one task dominates the Qdrant ranking.
			expect(mockQdrantClient.query.mock.calls[0][1].limit).toBe(5 * 3);
		});

		test('defaults to 10 results', async () => {
			mockQdrantClient.query.mockResolvedValue([]);

			await searchTasksByContentTool.handler(
				{ search_query: 'test' },
				makeCache(),
				mockEnsureCache,
				defaultFallback
			);

// #3043 (SDDD #2766): diversify-by-task — over-fetch by DIVERSIFY_OVERFETCH so
			// grouping can find additional tasks even when one task dominates the Qdrant ranking.
			expect(mockQdrantClient.query.mock.calls[0][1].limit).toBe(10 * 3);
		});

		test('returns grouped results with cross-machine analysis', async () => {
			mockQdrantClient.query.mockResolvedValue([
				{
					score: 0.85,
					payload: {
						task_id: 'task-1',
						// #2609 q4/V3 : contenu >= PASSAGE_MIN_WORDS (10 mots) — ce test
						// cible le groupement cross-machine, pas le fragment de-rank,
						// donc la fixture doit être un passage et non un titre.
						content: 'Rate limiting implementation decisions for the coordinator dashboard and its dispatch loop',
						task_title: 'Fix rate limiter',
						workspace: 'ws1',
						host_os: 'machine-a',
						chunk_type: 'user',
						role: 'user'
					}
				},
				{
					score: 0.70,
					payload: {
						task_id: 'task-2',
						content: 'Another substantive result describing the rate limiting choices made on this machine',
						task_title: 'Other task',
						workspace: 'ws1',
						host_os: 'machine-b',
						chunk_type: 'assistant'
					}
				}
			]);

			const result = await searchTasksByContentTool.handler(
				{ search_query: 'rate limiting' },
				makeCache(),
				mockEnsureCache,
				defaultFallback
			);

			const parsed = JSON.parse(getTextContent(result));
			expect(parsed.current_machine.host_id).toBe('test-host-01');
			expect(parsed.current_machine.results_count).toBe(2);
			expect(parsed.current_machine.unique_tasks).toBe(2);
			expect(parsed.cross_machine_analysis.machines_found).toContain('machine-a');
			expect(parsed.cross_machine_analysis.machines_found).toContain('machine-b');
			expect(parsed.results).toHaveLength(2);
			expect(parsed.results[0].best_score).toBe(0.85);
		});

		test('deduplicates multiple chunks from same task', async () => {
			mockQdrantClient.query.mockResolvedValue([
				{
					// #2609 V3 : contenu >= PASSAGE_MIN_WORDS (fragment de-rank, describe dédié)
					score: 0.9,
					payload: { task_id: 'task-1', content: 'First chunk of the rate limiting decision passage, kept whole for dedup', task_title: 'Task', host_os: 'h1' }
				},
				{
					score: 0.7,
					payload: { task_id: 'task-1', content: 'Second chunk carrying different substantive content used by the dedup fixture', task_title: 'Task', host_os: 'h1' }
				}
			]);

			const result = await searchTasksByContentTool.handler(
				{ search_query: 'test' },
				makeCache(),
				mockEnsureCache,
				defaultFallback
			);

			const parsed = JSON.parse(getTextContent(result));
			expect(parsed.results).toHaveLength(1);
			expect(parsed.results[0].chunks).toHaveLength(2);
			expect(parsed.results[0].best_score).toBe(0.9);
		});

		// ========================================================
		// #1244 Couche 1.3 — Push date filters into Qdrant directly
		// ========================================================
		test('[#1244 1.3] pushes start_date and end_date as Qdrant range filter on timestamp', async () => {
			mockQdrantClient.query.mockResolvedValue([]);

			await searchTasksByContentTool.handler(
				{
					search_query: 'work',
					start_date: '2026-04-07',
					end_date: '2026-04-08',
				} as any,
				makeCache(),
				mockEnsureCache,
				defaultFallback
			);

			const searchCall = mockQdrantClient.query.mock.calls[0][1];
			expect(searchCall.filter).toBeDefined();
			expect(searchCall.filter.must).toBeDefined();

			// Should contain a range filter on the `timestamp` key.
			const timestampFilter = searchCall.filter.must.find(
				(c: any) => c && c.key === 'timestamp' && c.range
			);
			expect(timestampFilter).toBeDefined();

			// gte must use start-of-day at UTC
			expect(timestampFilter.range.gte).toBe('2026-04-07T00:00:00.000Z');
			// lte must be expanded to end-of-day at UTC (pure date → 23:59:59.999)
			expect(timestampFilter.range.lte).toBe('2026-04-08T23:59:59.999Z');
		});

		test('[#1244 1.3] pushes start_date only as Qdrant range filter (no lte)', async () => {
			mockQdrantClient.query.mockResolvedValue([]);

			await searchTasksByContentTool.handler(
				{
					search_query: 'work',
					start_date: '2026-04-07',
				} as any,
				makeCache(),
				mockEnsureCache,
				defaultFallback
			);

			const searchCall = mockQdrantClient.query.mock.calls[0][1];
			const timestampFilter = searchCall.filter.must.find(
				(c: any) => c && c.key === 'timestamp' && c.range
			);
			expect(timestampFilter).toBeDefined();
			expect(timestampFilter.range.gte).toBe('2026-04-07T00:00:00.000Z');
			expect(timestampFilter.range.lte).toBeUndefined();
		});

		// ========================================================
		// #936 — offset pagination cursor
		// ========================================================
		test('[#936] pushes offset to Qdrant search options', async () => {
			mockQdrantClient.query.mockResolvedValue([]);

			await searchTasksByContentTool.handler(
				{
					search_query: 'work',
					offset: 25,
				} as any,
				makeCache(),
				mockEnsureCache,
				defaultFallback
			);

			const searchCall = mockQdrantClient.query.mock.calls[0][1];
			expect(searchCall.offset).toBe(25);
		});

		test('[#936] omits offset from Qdrant search options when not provided (historical shape)', async () => {
			mockQdrantClient.query.mockResolvedValue([]);

			await searchTasksByContentTool.handler(
				{
					search_query: 'work',
				} as any,
				makeCache(),
				mockEnsureCache,
				defaultFallback
			);

			const searchCall = mockQdrantClient.query.mock.calls[0][1];
			expect(searchCall.offset).toBeUndefined();
		});

		test('[#936] clamps offset above 10000', async () => {
			mockQdrantClient.query.mockResolvedValue([]);

			await searchTasksByContentTool.handler(
				{
					search_query: 'work',
					offset: 99999,
				} as any,
				makeCache(),
				mockEnsureCache,
				defaultFallback
			);

			const searchCall = mockQdrantClient.query.mock.calls[0][1];
			expect(searchCall.offset).toBe(10000);
		});
	});

	// ============================================================
	// Fallback on semantic error
	// ============================================================

	describe('fallback on semantic error', () => {
		test('falls back to text search when qdrant fails', async () => {
			mockOpenAIClient.embeddings.create.mockRejectedValue(new Error('API down'));
			defaultFallback.mockResolvedValue({
				content: [{ type: 'text', text: 'fallback results here' }]
			});

			const result = await searchTasksByContentTool.handler(
				{ search_query: 'test query', workspace: 'ws1' },
				makeCache(),
				mockEnsureCache,
				defaultFallback
			);

			// #5707: without max_results the answer is still bounded (10).
			expect(defaultFallback).toHaveBeenCalledWith(
				expect.objectContaining({ query: 'test query', workspace: 'ws1', max_results: 10 }),
				expect.any(Map)
			);
			expect(getTextContent(result)).toBe('fallback results here');
		});

		test('maps search_query to query for fallback', async () => {
			mockOpenAIClient.embeddings.create.mockRejectedValue(new Error('fail'));
			defaultFallback.mockResolvedValue({
				content: [{ type: 'text', text: 'ok' }]
			});

			await searchTasksByContentTool.handler(
				{ search_query: 'my specific query' },
				makeCache(),
				mockEnsureCache,
				defaultFallback
			);

			expect(defaultFallback).toHaveBeenCalledWith(
				expect.objectContaining({ query: 'my specific query' }),
				expect.any(Map)
			);
		});

		test('handles fallback error gracefully', async () => {
			mockOpenAIClient.embeddings.create.mockRejectedValue(new Error('API down'));
			defaultFallback.mockRejectedValue(new Error('Fallback also failed'));

			const result = await searchTasksByContentTool.handler(
				{ search_query: 'test' },
				makeCache(),
				mockEnsureCache,
				defaultFallback
			);

			expect(result.isError).toBe(false);
			expect(getTextContent(result)).toContain('Fallback also failed');
		});
	});

	// ============================================================
	// Qdrant response normalization
	// ============================================================

	describe('qdrant response normalization', () => {
		beforeEach(() => {
			mockOpenAIClient.embeddings.create.mockResolvedValue({
				data: [{ embedding: [0.1] }]
			});
		});

		test('handles array response', async () => {
			mockQdrantClient.query.mockResolvedValue([
				{ score: 0.8, payload: { task_id: 't1', content: 'c1', host_os: 'h1' } }
			]);

			const result = await searchTasksByContentTool.handler(
				{ search_query: 'test' },
				makeCache(),
				mockEnsureCache,
				defaultFallback
			);

			const parsed = JSON.parse(getTextContent(result));
			expect(parsed.results).toHaveLength(1);
		});

		test('handles object with result field', async () => {
			mockQdrantClient.query.mockResolvedValue({
				result: [
					{ score: 0.8, payload: { task_id: 't1', content: 'c1', host_os: 'h1' } }
				]
			});

			const result = await searchTasksByContentTool.handler(
				{ search_query: 'test' },
				makeCache(),
				mockEnsureCache,
				defaultFallback
			);

			const parsed = JSON.parse(getTextContent(result));
			expect(parsed.results).toHaveLength(1);
		});

		test('handles empty results', async () => {
			mockQdrantClient.query.mockResolvedValue([]);

			const result = await searchTasksByContentTool.handler(
				{ search_query: 'no results expected' },
				makeCache(),
				mockEnsureCache,
				defaultFallback
			);

			const parsed = JSON.parse(getTextContent(result));
			expect(parsed.results).toHaveLength(0);
			expect(parsed.current_machine.results_count).toBe(0);
		});
	});
});

// ============================================================
// Helper functions (tested via module internals exposure)
// We test them indirectly through the handler results
// ============================================================

describe('helper functions (indirect via handler)', () => {
	beforeEach(() => {
		mockOpenAIClient.embeddings.create.mockResolvedValue({
			data: [{ embedding: [0.1] }]
		});
	});

	test('interpretScore: excellent for score >= 0.9', async () => {
		mockQdrantClient.query.mockResolvedValue([
			{ score: 0.95, payload: { task_id: 't1', content: 'A substantive passage of content used to pin the relevance label mapping', host_os: 'h1' } }
		]);

		const result = await searchTasksByContentTool.handler(
			{ search_query: 'test' },
			makeCache(),
			mockEnsureCache,
			defaultFallback
		);

		const parsed = JSON.parse(getTextContent(result));
		expect(parsed.results[0].relevance).toBe('excellent');
	});

	test('interpretScore: good for score >= 0.75', async () => {
		mockQdrantClient.query.mockResolvedValue([
			{ score: 0.78, payload: { task_id: 't1', content: 'A substantive passage of content used to pin the relevance label mapping', host_os: 'h1' } }
		]);

		const result = await searchTasksByContentTool.handler(
			{ search_query: 'test' },
			makeCache(),
			mockEnsureCache,
			defaultFallback
		);

		const parsed = JSON.parse(getTextContent(result));
		expect(parsed.results[0].relevance).toBe('good');
	});

	test('interpretScore: moderate for score >= 0.6', async () => {
		mockQdrantClient.query.mockResolvedValue([
			{ score: 0.65, payload: { task_id: 't1', content: 'A substantive passage of content used to pin the relevance label mapping', host_os: 'h1' } }
		]);

		const result = await searchTasksByContentTool.handler(
			{ search_query: 'test' },
			makeCache(),
			mockEnsureCache,
			defaultFallback
		);

		const parsed = JSON.parse(getTextContent(result));
		expect(parsed.results[0].relevance).toBe('moderate');
	});

	test('interpretScore: weak for score >= 0.4', async () => {
		mockQdrantClient.query.mockResolvedValue([
			{ score: 0.45, payload: { task_id: 't1', content: 'A substantive passage of content used to pin the relevance label mapping', host_os: 'h1' } }
		]);

		const result = await searchTasksByContentTool.handler(
			{ search_query: 'test' },
			makeCache(),
			mockEnsureCache,
			defaultFallback
		);

		const parsed = JSON.parse(getTextContent(result));
		expect(parsed.results[0].relevance).toBe('weak');
	});

	test('extractSnippet: centers around query match', async () => {
		const longContent = 'A'.repeat(400) + ' rate limiting implementation here ' + 'B'.repeat(400);
		mockQdrantClient.query.mockResolvedValue([
			{ score: 0.8, payload: { task_id: 't1', content: longContent, host_os: 'h1' } }
		]);

		const result = await searchTasksByContentTool.handler(
			{ search_query: 'rate limiting' },
			makeCache(),
			mockEnsureCache,
			defaultFallback
		);

		const parsed = JSON.parse(getTextContent(result));
		const snippet = parsed.results[0].chunks[0].snippet;
		expect(snippet).toContain('rate');
		expect(snippet.length).toBeLessThan(longContent.length);
	});

	test('groupResultsByTask: groups and sorts by best score', async () => {
		mockQdrantClient.query.mockResolvedValue([
			// #2766: content DISTINCT per task — identical cross-task content is now
			// collapsed by dedupGroupedChunksByContent (covered in its own describe block).
			{ score: 0.6, payload: { task_id: 'task-b', content: 'grouping fixture chunk b1 substantive content used to pin the sort order', host_os: 'h1' } },
			{ score: 0.9, payload: { task_id: 'task-a', content: 'grouping fixture chunk a1 substantive content used to pin the sort order', host_os: 'h1' } },
			{ score: 0.7, payload: { task_id: 'task-b', content: 'grouping fixture chunk b2 substantive content used to pin the sort order', host_os: 'h1' } },
		]);

		const result = await searchTasksByContentTool.handler(
			{ search_query: 'test' },
			makeCache(),
			mockEnsureCache,
			defaultFallback
		);

		const parsed = JSON.parse(getTextContent(result));
		// task-a should be first (score 0.9 > task-b's best 0.7)
		expect(parsed.results[0].taskId).toBe('task-a');
		expect(parsed.results[1].taskId).toBe('task-b');
		expect(parsed.results[1].chunks).toHaveLength(2);
		expect(parsed.results[1].best_score).toBe(0.7);
		expect(parsed.results[1].chunks[0].snippet).toContain('b2 substantive');
	});

	// ============================================================
	// #3043 (SDDD #2766): diversify-by-task — one task must not monopolize
	// the top-K. Pre-fix: 5 chunks all from the same task produced
	// unique_tasks: 1. Post-fix: over-fetch + per-task cap surface >=3 tasks.
	// ============================================================
	describe('#3043 diversify-by-task', () => {
		beforeEach(() => {
			mockOpenAIClient.embeddings.create.mockResolvedValue({ data: [{ embedding: [0.1] }] });
			mockUnifiedStoreReader.isNull.mockReturnValue(true); // bypass Postgres path
		});

		test('one task with 5 chunks + 2 other tasks => unique_tasks >= 3', async () => {
			mockQdrantClient.query.mockResolvedValue([
				{ score: 0.827, payload: { task_id: 'task-dominant', content: 'newTask broadcast 1', host_os: 'h1' } },
				{ score: 0.826, payload: { task_id: 'task-dominant', content: 'newTask broadcast 2', host_os: 'h1' } },
				{ score: 0.826, payload: { task_id: 'task-dominant', content: 'newTask broadcast 3', host_os: 'h1' } },
				{ score: 0.826, payload: { task_id: 'task-dominant', content: 'newTask broadcast 4', host_os: 'h1' } },
				{ score: 0.826, payload: { task_id: 'task-dominant', content: 'newTask broadcast 5', host_os: 'h1' } },
				{ score: 0.71, payload: { task_id: 'task-other-1', content: 'real match', host_os: 'h1' } },
				// #2766: distinct content — 'real match' x2 across tasks would be deduped.
				{ score: 0.68, payload: { task_id: 'task-other-2', content: 'other real match', host_os: 'h1' } },
			]);

			const result = await searchTasksByContentTool.handler(
				{ search_query: 'worker claim', max_results: 5 },
				makeCache(),
				mockEnsureCache,
				defaultFallback
			);

			const parsed = JSON.parse(getTextContent(result));
			// AC: >= 3 unique_tasks for 5 results (with diversify-by-task)
			expect(parsed.current_machine.unique_tasks).toBeGreaterThanOrEqual(3);
			// Qdrant over-fetched limit (5 * 3 = 15) so all 7 returned points are processed
			expect(parsed.results.length).toBe(3);
			// Per-task cap (2 chunks/task) — dominant task kept at most 2 chunks
			const dominant = parsed.results.find((r: any) => r.taskId === 'task-dominant');
			expect(dominant).toBeDefined();
			expect(dominant.chunks).toHaveLength(2);
		});

		test('per-task cap of 2 chunks holds across many chunks', async () => {
			mockQdrantClient.query.mockResolvedValue([
				{ score: 0.9, payload: { task_id: 'task-mega', content: 'c1', host_os: 'h1' } },
				{ score: 0.89, payload: { task_id: 'task-mega', content: 'c2', host_os: 'h1' } },
				{ score: 0.88, payload: { task_id: 'task-mega', content: 'c3', host_os: 'h1' } },
				{ score: 0.87, payload: { task_id: 'task-mega', content: 'c4', host_os: 'h1' } },
				{ score: 0.86, payload: { task_id: 'task-mega', content: 'c5', host_os: 'h1' } },
				{ score: 0.85, payload: { task_id: 'task-mega', content: 'c6', host_os: 'h1' } },
				{ score: 0.7, payload: { task_id: 'task-x', content: 'x', host_os: 'h1' } },
			]);

			const result = await searchTasksByContentTool.handler(
				{ search_query: 'mega', max_results: 5 },
				makeCache(),
				mockEnsureCache,
				defaultFallback
			);

			const parsed = JSON.parse(getTextContent(result));
			const mega = parsed.results.find((r: any) => r.taskId === 'task-mega');
			expect(mega).toBeDefined();
			expect(mega.chunks).toHaveLength(2);
			expect(mega.chunks[0].score).toBeGreaterThanOrEqual(mega.chunks[1].score);
		});

		test('default max_results=10 returns at most 10 unique tasks', async () => {
			const hits = [];
			for (let i = 0; i < 30; i++) {
				hits.push({
					score: 0.9 - i * 0.01,
					payload: { task_id: `task-${i}`, content: `c${i}`, host_os: 'h1' },
				});
			}
			mockQdrantClient.query.mockResolvedValue(hits);

			const result = await searchTasksByContentTool.handler(
				{ search_query: 'diverse' }, // no max_results → default 10
				makeCache(),
				mockEnsureCache,
				defaultFallback
			);

			const parsed = JSON.parse(getTextContent(result));
			expect(parsed.results.length).toBe(10);
			expect(parsed.current_machine.unique_tasks).toBe(10);
		});
	});

	// ============================================================
	// #2766 (SDDD echo pollution): cross-task exact-duplicate dedup.
	// groupResultsByTask keys by taskId, so byte-identical chunks in DIFFERENT
	// tasks survive as distinct groups (measured ~16% of returned chunks, 19/40
	// cross-task). These tests prove the collapse + duplicate_count signal.
	// ============================================================
	describe('#2766 cross-task content dedup', () => {
		beforeEach(() => {
			mockOpenAIClient.embeddings.create.mockResolvedValue({ data: [{ embedding: [0.1] }] });
			mockUnifiedStoreReader.isNull.mockReturnValue(true); // bypass Postgres path
		});

		test('collapses identical cross-task chunks, keeps the best-scored, exposes duplicate_count', async () => {
			// task-a and task-b carry IDENTICAL content → identical snippet under one
			// query → deduped. task-c is distinct → survives.
			mockQdrantClient.query.mockResolvedValue([
				{ score: 0.90, payload: { task_id: 'task-a', content: 'rate limiter bug here', host_os: 'h1' } },
				{ score: 0.75, payload: { task_id: 'task-b', content: 'rate limiter bug here', host_os: 'h1' } },
				{ score: 0.60, payload: { task_id: 'task-c', content: 'completely different content', host_os: 'h1' } },
			]);

			const result = await searchTasksByContentTool.handler(
				{ search_query: 'rate limiter bug', max_results: 5 },
				makeCache(), mockEnsureCache, defaultFallback,
			);

			const parsed = JSON.parse(getTextContent(result));
			// The two 'rate limiter bug' tasks collapse to ONE representative (task-a,
			// best-scored at 0.90); task-b is pruned (its only chunk was a duplicate).
			expect(parsed.results.map((r: any) => r.taskId)).toEqual(['task-a', 'task-c']);
			expect(parsed.results.find((r: any) => r.taskId === 'task-b')).toBeUndefined();
			// Pollution signal preserved on the representative.
			expect(parsed.results[0].chunks[0].duplicate_count).toBe(1);
			// Observability block.
			expect(parsed.current_machine.dedup).toBeDefined();
			expect(parsed.current_machine.dedup.duplicates_removed).toBe(1);
			expect(parsed.current_machine.dedup.groups_pruned).toBe(1);
			expect(parsed.current_machine.dedup.mode).toBe('exact');
		});

		test('keeps distinct content from different tasks (no false dedup)', async () => {
			mockQdrantClient.query.mockResolvedValue([
				{ score: 0.9, payload: { task_id: 'task-a', content: 'alpha implementation', host_os: 'h1' } },
				{ score: 0.8, payload: { task_id: 'task-b', content: 'beta implementation', host_os: 'h1' } },
			]);

			const result = await searchTasksByContentTool.handler(
				{ search_query: 'implementation' },
				makeCache(), mockEnsureCache, defaultFallback,
			);

			const parsed = JSON.parse(getTextContent(result));
			expect(parsed.results).toHaveLength(2);
			// No duplicates → no duplicate_count, no dedup block (quiet path).
			expect(parsed.results[0].chunks[0].duplicate_count).toBeUndefined();
			expect(parsed.current_machine.dedup).toBeUndefined();
		});

		test('intra-task identical chunks collapse too (same task, dup content)', async () => {
			// Two identical chunks in the SAME task both survive the per-task cap (2),
			// then dedup collapses them within the group.
			mockQdrantClient.query.mockResolvedValue([
				{ score: 0.9, payload: { task_id: 'task-a', content: 'echo payload', host_os: 'h1' } },
				{ score: 0.8, payload: { task_id: 'task-a', content: 'echo payload', host_os: 'h1' } },
				{ score: 0.7, payload: { task_id: 'task-b', content: 'solo payload', host_os: 'h1' } },
			]);

			const result = await searchTasksByContentTool.handler(
				{ search_query: 'payload' },
				makeCache(), mockEnsureCache, defaultFallback,
			);

			const parsed = JSON.parse(getTextContent(result));
			expect(parsed.results.map((r: any) => r.taskId)).toEqual(['task-a', 'task-b']);
			// The intra-task duplicate collapsed → task-a keeps 1 chunk.
			expect(parsed.results[0].chunks).toHaveLength(1);
			expect(parsed.results[0].chunks[0].duplicate_count).toBe(1);
			expect(parsed.current_machine.dedup.duplicates_removed).toBe(1);
			expect(parsed.current_machine.dedup.groups_pruned).toBe(0); // task-a still has a chunk
		});

		test('SEARCH_DEDUP_ENABLED=0 disables dedup (rollback / A-B)', async () => {
			process.env.SEARCH_DEDUP_ENABLED = '0';
			mockQdrantClient.query.mockResolvedValue([
				{ score: 0.9, payload: { task_id: 'task-a', content: 'twin content', host_os: 'h1' } },
				{ score: 0.8, payload: { task_id: 'task-b', content: 'twin content', host_os: 'h1' } },
			]);

			const result = await searchTasksByContentTool.handler(
				{ search_query: 'twin' },
				makeCache(), mockEnsureCache, defaultFallback,
			);

			delete process.env.SEARCH_DEDUP_ENABLED;
			const parsed = JSON.parse(getTextContent(result));
			// Disabled → both tasks survive (no collapse, no prune).
			expect(parsed.results.map((r: any) => r.taskId)).toEqual(['task-a', 'task-b']);
			// Dedup block still emitted when disabled (rollback visibility).
			expect(parsed.current_machine.dedup.enabled).toBe(false);
			expect(parsed.current_machine.dedup.duplicates_removed).toBe(0);
		});

		test('SEARCH_DEDUP_NORMALIZE=1 catches case/whitespace variants', async () => {
			process.env.SEARCH_DEDUP_NORMALIZE = '1';
			mockQdrantClient.query.mockResolvedValue([
				{ score: 0.9, payload: { task_id: 'task-a', content: 'Rate Limiter', host_os: 'h1' } },
				{ score: 0.8, payload: { task_id: 'task-b', content: 'rate  limiter', host_os: 'h1' } },
				{ score: 0.7, payload: { task_id: 'task-c', content: 'totally other thing', host_os: 'h1' } },
			]);

			const result = await searchTasksByContentTool.handler(
				{ search_query: 'rate', max_results: 5 },
				makeCache(), mockEnsureCache, defaultFallback,
			);

			delete process.env.SEARCH_DEDUP_NORMALIZE;
			const parsed = JSON.parse(getTextContent(result));
			expect(parsed.current_machine.dedup.mode).toBe('normalized');
			// 'Rate Limiter' and 'rate  limiter' normalize equal → collapsed; task-c survives.
			const survivors = parsed.results.map((r: any) => r.taskId);
			expect(survivors).toContain('task-c');
			expect(survivors).not.toContain('task-b');
			expect(parsed.current_machine.dedup.duplicates_removed).toBeGreaterThanOrEqual(1);
		});
	});

	// ============================================================
	// #2766 hardening (ai-01 c.156): dedup must index the chunk REFERENCE, not
	// {groupIdx, chunkIdx}. The first iteration stored chunkIdx as an index into
	// `surviving`, but the lookup read `groups[gi].chunks` — still the ORIGINAL
	// array mid-loop for intra-group duplicates — so when a chunk before the
	// representative was itself a dropped duplicate, duplicate_count landed on the
	// wrong chunk. Unreachable via the handler while DIVERSIFY_MAX_CHUNKS_PER_TASK=2
	// (the cap truncates to ≤2 chunks/group before dedup), so this test exercises
	// the exported function directly with a 3-chunk group — the exact shape that
	// would resurface (and lie as a measurement) the day the cap rises.
	// ============================================================
	describe('#2766 dedup hardening (reference, not indices)', () => {
		// Minimal GroupedTask/chunk builders — dedup only touches .snippet + .duplicate_count.
		const mkChunk = (snippet: string, score: number) => ({
			score, relevance: 'good', snippet, chunk_type: 'message_exchange' as const,
			role: 'user' as const, relative_time: 'now', message_position: undefined,
			tool_name: undefined, has_error: undefined,
		});
		const mkGroup = (taskId: string, snippets: Array<{ s: string; score: number }>) => ({
			taskId, task_title: taskId, workspace: undefined, host_os: 'h1',
			best_score: Math.max(...snippets.map(x => x.score)), relevance: 'good',
			source: undefined, model: undefined,
			chunks: snippets.map(x => mkChunk(x.s, x.score)),
		});

		beforeEach(() => { delete process.env.SEARCH_DEDUP_ENABLED; delete process.env.SEARCH_DEDUP_NORMALIZE; });

		test('intra-group dup after a dropped chunk increments the RIGHT representative', () => {
			// group-0 holds the earlier 'shared echo' representative.
			// group-1: c0='shared echo' (dup of group-0 → dropped), c1='real' (rep,
			//   surviving[0]), c2='real' (intra-group dup of c1 → must bump c1, not c0).
			const groups = [
				mkGroup('task-earlier', [{ s: 'shared echo', score: 0.95 }]),
				mkGroup('task-g', [
					{ s: 'shared echo', score: 0.80 }, // dropped (dup of group-0's rep)
					{ s: 'real content', score: 0.75 }, // rep at surviving[0]
					{ s: 'real content', score: 0.70 }, // intra-dup of c1
				]),
			] as any;

			const stats = dedupGroupedChunksByContent(groups);

			// Both echoes removed: c0 (cross-group) + c2 (intra-group).
			expect(stats.duplicates_removed).toBe(2);
			expect(stats.groups_pruned).toBe(0); // both groups still carry a chunk
			// group-0 rep absorbed c0.
			expect(groups[0].chunks[0].duplicate_count).toBe(1);
			// group-1 surviving = [c1] only (c0 and c2 dropped).
			expect(groups[1].chunks).toHaveLength(1);
			// THE REGRESSION: the surviving rep for 'real content' (c1) must carry the
			// intra-group duplicate. Pre-fix this was undefined — the count landed on c0
			// (index 0 of the original array, not the surviving array) which is dropped
			// and never output, so the tool reported a false duplicate_count of 0.
			expect(groups[1].chunks[0].duplicate_count).toBe(1);
			expect(groups[1].chunks[0].snippet).toBe('real content');
		});

		test('reference approach stays correct when the dropped-first-chunk shape recurs at scale', () => {
			// 3 groups. Each group-1/2 starts with an ECHO chunk (dup of group-0's ECHO,
			// dropped) THEN its OWN unique content repeated twice (intra-group dup).
			// Distinct unique content per group (A1/A2) so intra-dups don't collapse cross-group.
			const groups = [
				mkGroup('t0', [{ s: 'ECHO', score: 0.9 }, { s: 'A0', score: 0.8 }]),
				mkGroup('t1', [{ s: 'ECHO', score: 0.7 }, { s: 'A1', score: 0.6 }, { s: 'A1', score: 0.5 }]),
				mkGroup('t2', [{ s: 'ECHO', score: 0.4 }, { s: 'A2', score: 0.3 }, { s: 'A2', score: 0.2 }]),
			] as any;

			const stats = dedupGroupedChunksByContent(groups);
			// ECHO dups: t1.c0 + t2.c0 (2). Intra-dups: t1.c2(A1) + t2.c2(A2) (2). = 4 removed.
			expect(stats.duplicates_removed).toBe(4);
			expect(stats.groups_pruned).toBe(0); // every group keeps a chunk
			// t0's ECHO rep absorbed t1.c0 + t2.c0.
			expect(groups[0].chunks[0].duplicate_count).toBe(2);
			// Each group's surviving rep absorbed its own intra-group duplicate.
			expect(groups[1].chunks[0].duplicate_count).toBe(1);
			expect(groups[1].chunks[0].snippet).toBe('A1');
			expect(groups[2].chunks[0].duplicate_count).toBe(1);
			expect(groups[2].chunks[0].snippet).toBe('A2');
		});
	});

	// ============================================================
	// #956 résiduel (ai-01 c.160 Item 4 — "durcir la dédup AVANT toute hausse
	// de DIVERSIFY_MAX_CHUNKS_PER_TASK"). The dedup function's index-mixing bug was
	// structurally eliminated by #957 (direct chunk reference). This block hardens
	// the SIBLING concern — the per-task diversify cap (the slice) — which is the
	// logic that actually changes the day the cap rises. Extracted to the exported
	// applyDiversifyCap() helper so it is unit-testable at ANY cap value without
	// driving the full Qdrant-backed handler, and to surface the baseline
	// (how often the cap binds → recall left on the table) before any cap raise.
	// ============================================================
	describe('#956 diversify-cap hardening + baseline observability', () => {
		const mkChunk = (snippet: string, score: number) => ({
			score, relevance: 'good', snippet, chunk_type: 'message_exchange' as const,
			role: 'user' as const, relative_time: 'now', message_position: undefined,
			tool_name: undefined, has_error: undefined,
		});
		const mkGroup = (taskId: string, snippets: Array<{ s: string; score: number }>) => ({
			taskId, task_title: taskId, workspace: undefined, host_os: 'h1',
			best_score: Math.max(...snippets.map(x => x.score)), relevance: 'good',
			source: undefined, model: undefined,
			chunks: snippets.map(x => mkChunk(x.s, x.score)),
		});

		test('cap never binds → returns zeros and does not mutate (common query, quiet report)', () => {
			const groups = [
				mkGroup('t0', [{ s: 'a', score: 0.9 }, { s: 'b', score: 0.8 }]),
				mkGroup('t1', [{ s: 'c', score: 0.7 }]),
			] as any;
			const before = groups.map(g => g.chunks.length);
			const stats = applyDiversifyCap(groups, 2);
			expect(stats.truncated_groups).toBe(0);
			expect(stats.chunks_capped).toBe(0);
			expect(groups.map(g => g.chunks.length)).toEqual(before);
		});

		test('cap binds on one over-represented task → counts the group + the dropped chunks', () => {
			// t0 monopolizes with 5 chunks; cap=2 keeps the 2 best-scored, drops 3.
			const groups = [
				mkGroup('t0', [
					{ s: 'a', score: 0.9 }, { s: 'b', score: 0.8 }, { s: 'c', score: 0.7 },
					{ s: 'd', score: 0.6 }, { s: 'e', score: 0.5 },
				]),
				mkGroup('t1', [{ s: 'z', score: 0.4 }]),
			] as any;
			const stats = applyDiversifyCap(groups, 2);
			expect(stats.truncated_groups).toBe(1); // only t0 exceeded
			expect(stats.chunks_capped).toBe(3);    // 5 − 2
			// group[0] is sliced to the cap, preserving the BEST-ranked head.
			expect(groups[0].chunks).toHaveLength(2);
			expect(groups[0].chunks.map((c: any) => c.snippet)).toEqual(['a', 'b']);
			// group[1] untouched.
			expect(groups[1].chunks).toHaveLength(1);
		});

		test('HIGHER cap (the raise ai-01 is evaluating) stays correct — no index artifact', () => {
			// The exact regression shape ai-01 flagged: behavior at a raised cap.
			// cap=4 on a 6-chunk group → truncates to 4, counts 2 dropped. No mutation
			// of the wrong array, no miscount — the helper indexes its own loop variable.
			const groups = [
				mkGroup('t0', Array.from({ length: 6 }, (_, i) => ({ s: `c${i}`, score: 1 - i * 0.1 }))),
				mkGroup('t1', Array.from({ length: 3 }, (_, i) => ({ s: `d${i}`, score: 0.3 - i * 0.05 }))),
			] as any;
			const stats = applyDiversifyCap(groups, 4);
			expect(stats.truncated_groups).toBe(1); // only t0 (6) exceeded 4; t1 (3) did not
			expect(stats.chunks_capped).toBe(2);    // 6 − 4
			expect(groups[0].chunks).toHaveLength(4);
			expect(groups[0].chunks.map((c: any) => c.snippet)).toEqual(['c0', 'c1', 'c2', 'c3']);
			expect(groups[1].chunks).toHaveLength(3); // untouched
		});

		test('multiple tasks over the cap each counted independently', () => {
			const groups = [
				mkGroup('t0', Array.from({ length: 4 }, (_, i) => ({ s: `a${i}`, score: 0.9 - i * 0.1 }))),
				mkGroup('t1', Array.from({ length: 5 }, (_, i) => ({ s: `b${i}`, score: 0.5 - i * 0.05 }))),
			] as any;
			const stats = applyDiversifyCap(groups, 2);
			expect(stats.truncated_groups).toBe(2); // both exceeded
			expect(stats.chunks_capped).toBe(5);    // (4−2) + (5−2)
			expect(groups[0].chunks).toHaveLength(2);
			expect(groups[1].chunks).toHaveLength(2);
		});
	});

	// ============================================================
	// #2609 q4 — passage-slot reservation (composition lever, GO ai-01
	// 2026-11-02). The head of the page must contain >=2 groups whose
	// representative chunk is a passage BY FORM (>=100 chars, human-authored,
	// certified provenance), when the ranked pool has any to offer. Reorder
	// only: no score rewrite, no group added or dropped.
	// ============================================================
	describe('#2609 q4 passage-slot reservation', () => {
		const PASSAGE = 'Décision arbitrage encore ouverte cette semaine, contexte complet de la lane et du registre des questions.';
		const SHORT = '_cond-20261101 artifact';
		const mkPSChunk = (snippet: string, score: number, over: Partial<{ chunk_type: string; machine_output_kind: string | null; tool_continuation_status: string }> = {}) => ({
			score, relevance: 'good', snippet,
			chunk_type: (over.chunk_type ?? 'message_exchange') as any,
			role: 'user' as const, relative_time: 'now', message_position: undefined,
			tool_name: undefined, has_error: undefined,
			...(over.machine_output_kind !== undefined ? { machine_output_kind: over.machine_output_kind } : {}),
			...(over.tool_continuation_status !== undefined ? { tool_continuation_status: over.tool_continuation_status } : {}),
		});
		const mkPSGroup = (taskId: string, snippet: string, score: number, over: Parameters<typeof mkPSChunk>[2] = {}) => ({
			taskId, task_title: taskId, workspace: undefined, host_os: 'h1',
			best_score: score, relevance: 'good', source: undefined, model: undefined,
			chunks: [mkPSChunk(snippet, score, over)],
		} as any);

		afterEach(() => { delete process.env.SEMANTIC_PASSAGE_SLOTS; });

		test('SEMANTIC_PASSAGE_SLOTS=0 → disabled: order untouched, enabled:false (rollback restores legacy composition)', () => {
			process.env.SEMANTIC_PASSAGE_SLOTS = '0';
			const groups = [
				mkPSGroup('f1', SHORT, 0.90), mkPSGroup('f2', SHORT, 0.85), mkPSGroup('f3', SHORT, 0.80),
				mkPSGroup('p1', PASSAGE, 0.75), mkPSGroup('p2', PASSAGE, 0.70),
			];
			const stats = composePassageSlots(groups);
			expect(stats.enabled).toBe(false);
			expect(stats.groups_promoted).toBe(0);
			expect(groups.map(g => g.taskId)).toEqual(['f1', 'f2', 'f3', 'p1', 'p2']);
		});

		test('window fully composed (3 passages) → no-op (common already-composed query sees zero difference)', () => {
			const groups = [
				mkPSGroup('p1', PASSAGE, 0.90), mkPSGroup('p2', PASSAGE, 0.85), mkPSGroup('p3', PASSAGE, 0.80),
				mkPSGroup('f1', SHORT, 0.75), mkPSGroup('f2', SHORT, 0.70),
			];
			const stats = composePassageSlots(groups);
			expect(stats.groups_promoted).toBe(0);
			expect(groups.map(g => g.taskId)).toEqual(['p1', 'p2', 'p3', 'f1', 'f2']);
		});

		test('window 2-of-3 composed → promotes the third (the measured english fix: a form-passing non-decision chunk must not hold a reserved slot)', () => {
			const groups = [
				mkPSGroup('f1', SHORT, 0.90), mkPSGroup('p1', PASSAGE, 0.85), mkPSGroup('p2', PASSAGE, 0.80),
				mkPSGroup('p3', PASSAGE, 0.75), mkPSGroup('f2', SHORT, 0.70),
			];
			const stats = composePassageSlots(groups);
			expect(stats.groups_promoted).toBe(1);
			expect(stats.groups_demoted).toBe(1);
			expect(groups.slice(0, 3).map(g => g.taskId)).toEqual(['p1', 'p2', 'p3']);
			expect(groups.slice(3).map(g => g.taskId)).toEqual(['f1', 'f2']);
		});

		test('the measured failure shape: fragment head, passages below → 2 promoted, 2 lowest frags demoted, both sides score-ordered', () => {
			// c.673 live shape: _cond- fragments occupy ranks 1-3, the decision
			// passages sit at ranks 4-5 of the same page.
			const groups = [
				mkPSGroup('f1', SHORT, 0.90), mkPSGroup('f2', SHORT, 0.85), mkPSGroup('f3', SHORT, 0.80),
				mkPSGroup('p1', PASSAGE, 0.75), mkPSGroup('p2', PASSAGE, 0.70), mkPSGroup('f4', SHORT, 0.65),
			];
			const stats = composePassageSlots(groups);
			expect(stats.groups_promoted).toBe(2);
			expect(stats.groups_demoted).toBe(2);
			// Window: the best fragment stays, the two passages join it, score-ordered.
			expect(groups.slice(0, 3).map(g => g.taskId)).toEqual(['f1', 'p1', 'p2']);
			// Tail: the demoted fragments keep competing, score-ordered above f4.
			expect(groups.slice(3).map(g => g.taskId)).toEqual(['f2', 'f3', 'f4']);
			// Membership and count unchanged — reorder only.
			expect(groups).toHaveLength(6);
			expect(new Set(groups.map(g => g.taskId))).toEqual(new Set(['f1', 'f2', 'f3', 'p1', 'p2', 'f4']));
		});

		test('pool short of the reservation → partial promotion, never fabricates and never drops', () => {
			const groups = [
				mkPSGroup('f1', SHORT, 0.90), mkPSGroup('f2', SHORT, 0.85), mkPSGroup('f3', SHORT, 0.80),
				mkPSGroup('p1', PASSAGE, 0.75), mkPSGroup('f4', SHORT, 0.70),
			];
			const stats = composePassageSlots(groups);
			expect(stats.groups_promoted).toBe(1);
			expect(groups.slice(0, 3).map(g => g.taskId)).toEqual(['f1', 'f2', 'p1']);
			expect(groups.slice(3).map(g => g.taskId)).toEqual(['f3', 'f4']);
			expect(groups).toHaveLength(5);
		});

		test('page no longer than the window → no-op (drill-down pages are not synthesis scaffolds)', () => {
			const groups = [mkPSGroup('f1', SHORT, 0.9), mkPSGroup('f2', SHORT, 0.8), mkPSGroup('f3', SHORT, 0.7)];
			const stats = composePassageSlots(groups);
			expect(stats.groups_promoted).toBe(0);
			expect(groups.map(g => g.taskId)).toEqual(['f1', 'f2', 'f3']);
		});

		test('a machine-output representative is not a passage — reservation skips it (form rule, RX133)', () => {
			// 100+ chars of JSON tool output at rank 4 must NOT be promotable.
			const longToolJson = JSON.stringify({ status: 'ok', data: Array.from({ length: 12 }, (_, i) => ({ row: i, value: 'x'.repeat(9) })) });
			const groups = [
				mkPSGroup('f1', SHORT, 0.90), mkPSGroup('f2', SHORT, 0.85), mkPSGroup('f3', SHORT, 0.80),
				mkPSGroup('t1', longToolJson, 0.75, { machine_output_kind: 'json' }),
			];
			const stats = composePassageSlots(groups);
			expect(stats.groups_promoted).toBe(0); // nothing eligible below the window
			expect(groups.map(g => g.taskId)).toEqual(['f1', 'f2', 'f3', 't1']);
		});

		test('unverified provenance (tool_continuation_status=unknown) is not a certified passage', () => {
			const groups = [
				mkPSGroup('f1', SHORT, 0.90), mkPSGroup('f2', SHORT, 0.85), mkPSGroup('f3', SHORT, 0.80),
				mkPSGroup('u1', PASSAGE, 0.75, { tool_continuation_status: 'unknown' }),
			];
			const stats = composePassageSlots(groups);
			expect(stats.groups_promoted).toBe(0);
			expect(groups.map(g => g.taskId)).toEqual(['f1', 'f2', 'f3', 'u1']);
		});

		test('floor is form, not substring: a <100c chunk quoting decision vocabulary stays a fragment', () => {
			// RX133 mirrored: floor-minus-one chars of on-topic prose must not take a reserved slot.
			const justUnder = 'Décision arbitrage en attente: '.padEnd(PASSAGE_SLOT_FLOOR_CHARS - 1, 'x');
			expect(justUnder.length).toBe(PASSAGE_SLOT_FLOOR_CHARS - 1);
			const groups = [
				mkPSGroup('f1', SHORT, 0.90), mkPSGroup('f2', SHORT, 0.85), mkPSGroup('f3', SHORT, 0.80),
				mkPSGroup('s1', justUnder, 0.75),
			];
			const stats = composePassageSlots(groups);
			expect(stats.groups_promoted).toBe(0);
		});

		test('pool promotion (the measured registre shape): 0/8 passages in the page, passages under the cut → pulled up from the pool', () => {
			// c.671 live shape: the whole 8-group page carries no qualifying
			// chunks[0]; the passages sit BELOW the max_results cut.
			const groups = Array.from({ length: 8 }, (_, i) => mkPSGroup(`f${i + 1}`, SHORT, 0.90 - i * 0.02));
			const pool = [mkPSGroup('p1', PASSAGE, 0.60), mkPSGroup('p2', PASSAGE, 0.55)];
			const stats = composePassageSlots(groups, 3, 2, pool);
			expect(stats.groups_promoted).toBe(2);
			expect(stats.groups_promoted_from_pool).toBe(2);
			expect(stats.groups_demoted).toBe(2);
			// Window: best frag + the two pool passages, score-ordered.
			expect(groups.slice(0, 3).map(g => g.taskId)).toEqual(['f1', 'p1', 'p2']);
			// Tail keeps every demoted frag, score-ordered (the caller re-truncates).
			expect(groups.slice(3).map(g => g.taskId)).toEqual(['f2', 'f3', 'f4', 'f5', 'f6', 'f7', 'f8']);
			expect(groups).toHaveLength(10);
		});

		test('page candidates outrank pool candidates: the in-page passage fills the first of two slots, the pool the second', () => {
			const groups = [
				mkPSGroup('f1', SHORT, 0.90), mkPSGroup('f2', SHORT, 0.85), mkPSGroup('f3', SHORT, 0.80),
				mkPSGroup('pPage', PASSAGE, 0.75), mkPSGroup('f4', SHORT, 0.70),
			];
			const pool = [mkPSGroup('pPool', PASSAGE, 0.68)];
			const stats = composePassageSlots(groups, 3, 2, pool);
			expect(stats.groups_promoted).toBe(2);
			expect(stats.groups_promoted_from_pool).toBe(1);
			expect(groups.slice(0, 3).map(g => g.taskId)).toEqual(['f1', 'pPage', 'pPool']);
			expect(groups.slice(3).map(g => g.taskId)).toEqual(['f2', 'f3', 'f4']);
		});

		test('pool already present in the page is never double-promoted', () => {
			const groups = [
				mkPSGroup('f1', SHORT, 0.90), mkPSGroup('f2', SHORT, 0.85), mkPSGroup('f3', SHORT, 0.80),
				mkPSGroup('p1', PASSAGE, 0.75),
			];
			const pool = [groups[3]]; // same reference — a mis-wired pool must not clone it into the window
			const stats = composePassageSlots(groups, 3, 2, pool);
			expect(stats.groups_promoted).toBe(1);
			expect(groups).toHaveLength(4);
			expect(groups.slice(0, 3).map(g => g.taskId)).toEqual(['f1', 'f2', 'p1']);
		});

		// ---- (B) adjacent-turn promotion (2026-11-08) -------------------
		// The measured registre shape has passages NOWHERE in page or pool: the
		// substantive turn sits at message_index +/-1 of a sub-floor
		// representative, so it is never a chunk candidate. The pre-pass stashes
		// that turn keyed by its group; here the stash is the contract.

		test('an adjacent stash makes a sub-floor group slot-eligible and it fills a reserved slot like a passage', () => {
			const groups = [
				mkPSGroup('f1', SHORT, 0.90), mkPSGroup('f2', SHORT, 0.85), mkPSGroup('f3', SHORT, 0.80),
				mkPSGroup('f4', SHORT, 0.75), mkPSGroup('p1', PASSAGE, 0.60),
			];
			const adjacent = new Map<any, any>([[groups[3], mkPSChunk(PASSAGE, 0.75)]]);
			const stats = composePassageSlots(groups, 3, 3, [], adjacent);
			expect(stats.groups_promoted).toBe(2);
			expect(stats.groups_promoted_adjacent).toBe(1); // f4 promoted BY THE STASH, not by its own chunk
			expect(stats.groups_promoted_from_pool).toBe(0);
			expect(stats.groups_demoted).toBe(2);
			// Window: best frag + the stashed frag + the real passage, score-ordered.
			expect(groups.slice(0, 3).map(g => g.taskId)).toEqual(['f1', 'f4', 'p1']);
			expect(groups.slice(3).map(g => g.taskId)).toEqual(['f2', 'f3']);
			// Reorder only: same groups, same count.
			expect(groups).toHaveLength(5);
			expect(new Set(groups.map(g => g.taskId))).toEqual(new Set(['f1', 'f2', 'f3', 'f4', 'p1']));
		});

		test('negative control: without the stash the very same page promotes one slot fewer', () => {
			// Same inputs as above, no adjacent map: only the real passage is
			// eligible, so the reservation is composed one slot short. This is what
			// makes the adjacent test above evidence and not tautology.
			const groups = [
				mkPSGroup('f1', SHORT, 0.90), mkPSGroup('f2', SHORT, 0.85), mkPSGroup('f3', SHORT, 0.80),
				mkPSGroup('f4', SHORT, 0.75), mkPSGroup('p1', PASSAGE, 0.60),
			];
			const stats = composePassageSlots(groups, 3, 3);
			expect(stats.groups_promoted).toBe(1);
			expect(stats.groups_promoted_adjacent).toBe(0);
			expect(groups.slice(0, 3).map(g => g.taskId)).toEqual(['f1', 'f2', 'p1']);
		});

		test('a stashed group already in the window counts as a reserved slot (no promotion, no demotion of it)', () => {
			const groups = [
				mkPSGroup('f1', SHORT, 0.90), mkPSGroup('p1', PASSAGE, 0.85), mkPSGroup('f2', SHORT, 0.80),
				mkPSGroup('p2', PASSAGE, 0.70),
			];
			const adjacent = new Map<any, any>([[groups[0], mkPSChunk(PASSAGE, 0.90)]]);
			const stats = composePassageSlots(groups, 3, 3, [], adjacent);
			// 2 of 3 slots composed (f1 by stash, p1 by chunk) → one more needed.
			expect(stats.groups_promoted).toBe(1);
			expect(stats.groups_promoted_adjacent).toBe(0);
			expect(stats.groups_demoted).toBe(1);
			expect(groups.slice(0, 3).map(g => g.taskId)).toEqual(['f1', 'p1', 'p2']);
		});

		test('demotion immunity: a window full of stashed groups is already composed, nothing moves', () => {
			// Starvation shape with the stash covering the whole window: the lever
			// must return a no-op instead of demoting groups that now qualify.
			const groups = [
				mkPSGroup('f1', SHORT, 0.90), mkPSGroup('f2', SHORT, 0.85), mkPSGroup('f3', SHORT, 0.80),
				mkPSGroup('f4', SHORT, 0.75),
			];
			const adjacent = new Map<any, any>([
				[groups[0], mkPSChunk(PASSAGE, 0.90)],
				[groups[1], mkPSChunk(PASSAGE, 0.85)],
				[groups[2], mkPSChunk(PASSAGE, 0.80)],
			]);
			const stats = composePassageSlots(groups, 3, 3, [], adjacent);
			expect(stats.groups_promoted).toBe(0);
			expect(stats.groups_demoted).toBe(0);
			expect(groups.map(g => g.taskId)).toEqual(['f1', 'f2', 'f3', 'f4']);
		});

		test('kill-switch: SEMANTIC_PASSAGE_SLOTS=0 ignores the stash entirely (rollback is complete)', () => {
			process.env.SEMANTIC_PASSAGE_SLOTS = '0';
			const groups = [
				mkPSGroup('f1', SHORT, 0.90), mkPSGroup('f2', SHORT, 0.85), mkPSGroup('f3', SHORT, 0.80),
				mkPSGroup('f4', SHORT, 0.75), mkPSGroup('p1', PASSAGE, 0.60),
			];
			const adjacent = new Map<any, any>([[groups[3], mkPSChunk(PASSAGE, 0.75)]]);
			const stats = composePassageSlots(groups, 3, 3, [], adjacent);
			expect(stats.enabled).toBe(false);
			expect(stats.groups_promoted).toBe(0);
			expect(groups.map(g => g.taskId)).toEqual(['f1', 'f2', 'f3', 'f4', 'p1']);
		});

		test('isPassageGroup is form-only: floor, machine output and provenance, in that order', () => {
			const longToolJson = JSON.stringify({ status: 'ok', data: Array.from({ length: 12 }, (_, i) => ({ row: i, value: 'x'.repeat(9) })) });
			expect(isPassageGroup(mkPSGroup('ok', PASSAGE, 0.9))).toBe(true);
			expect(isPassageGroup(mkPSGroup('short', SHORT, 0.9))).toBe(false);
			expect(isPassageGroup(mkPSGroup('machine', longToolJson, 0.9, { machine_output_kind: 'json' }))).toBe(false);
			expect(isPassageGroup(mkPSGroup('unverified', PASSAGE, 0.9, { tool_continuation_status: 'unknown' }))).toBe(false);
		});
	});

	// ============================================================
	// #2426 follow-up: unified-store Postgres JOIN must ENRICH, not GATE.
	// These tests exercise the DEPLOYED config (dual-write ON), which the rest of
	// the suite never did. The first one fails on the pre-fix code (results: []),
	// which is exactly the fleet-wide "semantic search returns nothing" symptom.
	// ============================================================

	describe('#2426 unified-store JOIN (production config)', () => {
		beforeEach(() => {
			mockOpenAIClient.embeddings.create.mockResolvedValue({ data: [{ embedding: [0.1] }] });
		});

		test('keeps Qdrant results when the store is active but empty (backfill gap)', async () => {
			// Reader active (dual-write ON) but Postgres returns no rows.
			mockUnifiedStoreReader.isNull.mockReturnValue(false);
			mockUnifiedStoreReader.joinFromQdrant.mockResolvedValue([]);
			mockQdrantClient.query.mockResolvedValue([
				{ score: 0.82, payload: { task_id: 'task-1', content: 'yesterday debrief', host_os: 'win32' } },
				{ score: 0.71, payload: { task_id: 'task-2', content: 'coordination notes', host_os: 'win32' } },
			]);

			const result = await searchTasksByContentTool.handler(
				{ search_query: 'debrief' },
				makeCache(),
				mockEnsureCache,
				defaultFallback
			);

			const parsed = JSON.parse(getTextContent(result));
			// Before #2426's follow-up: results: [] and unique_tasks: 0.
			expect(parsed.results.length).toBe(2);
			expect(parsed.current_machine.unique_tasks).toBe(2);
			expect(parsed.results.map((r: any) => r.taskId)).toEqual(['task-1', 'task-2']);
		});

		test('#6058: a store that knows only some conversations removes nothing, parts included', async () => {
			// Live 01/01/2027: 110 groups of 190 removed on six searches, 93 of them parts
			// of long conversations (`…#unit-N`), which no store row can carry.
			mockUnifiedStoreReader.isNull.mockReturnValue(false);
			mockUnifiedStoreReader.joinFromQdrant.mockImplementation(async (hits: Array<{ task_id: string; score: number }>) =>
				hits.filter(h => h.task_id === 'known'));
			mockQdrantClient.query.mockResolvedValue([
				{ score: 0.9, payload: { task_id: 'known#unit-3', content: 'the third part of a long conversation, about the release of the fleet', host_os: 'h1', timestamp: '2026-11-15T00:00:21.964Z' } },
				{ score: 0.8, payload: { task_id: 'known', content: 'the first part of the same conversation, about the plan of the release', host_os: 'h1' } },
				{ score: 0.7, payload: { task_id: 'never-ingested', content: 'a conversation the store has never ingested, about the release as well', host_os: 'h1' } },
			]);

			const result = await searchTasksByContentTool.handler(
				{ search_query: 'release' },
				makeCache(),
				mockEnsureCache,
				defaultFallback
			);

			const parsed = JSON.parse(getTextContent(result));
			expect(parsed.results.map((r: any) => r.taskId)).toEqual(['known#unit-3', 'known', 'never-ingested']);
			// The handle opens the conversation: no tool resolves a part's identifier.
			expect(parsed.results[0].chunks[0].drill_down).toMatchObject({
				task_id: 'known', messageTimestamp: '2026-11-15T00:00:21.964Z',
			});
		});

		test('the page keeps the content-adjusted order', async () => {
			// A raw-ranked fragment falls behind the longer prose passage after the
			// fragment malus.
			mockQdrantClient.query.mockResolvedValue([
				{ score: 0.82, payload: { task_id: 'task-1', content: 'a', host_os: 'win32' } },
				{ score: 0.71, payload: { task_id: 'task-2', content: 'a complete prose passage with enough context to remain useful', host_os: 'win32' } },
			]);

			const result = await searchTasksByContentTool.handler(
				{ search_query: 'x' },
				makeCache(),
				mockEnsureCache,
				defaultFallback
			);

			const parsed = JSON.parse(getTextContent(result));
			expect(parsed.results.map((r: any) => r.taskId)).toEqual(['task-2', 'task-1']);
		});

		test('requests host_os in the Qdrant payload include (machines_found populated)', async () => {
			// Real Qdrant honours the include whitelist; omitting host_os made
			// machines_found always ['unknown']. Assert the field is requested.
			mockQdrantClient.query.mockResolvedValue([
				{ score: 0.8, payload: { task_id: 't1', content: 'x', host_os: 'win32' } },
			]);

			await searchTasksByContentTool.handler(
				{ search_query: 'x' },
				makeCache(),
				mockEnsureCache,
				defaultFallback
			);

			const searchCall = mockQdrantClient.query.mock.calls[0][1] as any;
			expect(searchCall.with_payload.include).toContain('host_os');
		});
	});

	// ============================================================
	// #636 Phase 2: Temporal filters
	// ============================================================

	describe('#636 Phase 2: temporal filters', () => {
		const setupSearchWithTimestamps = () => {
			mockOpenAIClient.embeddings.create.mockResolvedValue({
				data: [{ embedding: [0.1, 0.2, 0.3] }]
			});
			mockQdrantClient.query.mockResolvedValue([
				{ score: 0.9, payload: { task_id: 'task-recent', content: 'recent work', host_os: 'h1', timestamp: '2026-03-10T12:00:00Z' } },
				{ score: 0.8, payload: { task_id: 'task-mid', content: 'mid work', host_os: 'h1', timestamp: '2026-03-05T12:00:00Z' } },
				{ score: 0.7, payload: { task_id: 'task-old', content: 'old work', host_os: 'h1', timestamp: '2026-02-20T12:00:00Z' } },
			]);
		};

		test('filters results by start_date', async () => {
			setupSearchWithTimestamps();

			const result = await searchTasksByContentTool.handler(
				{ search_query: 'work', start_date: '2026-03-01' },
				makeCache(),
				mockEnsureCache,
				defaultFallback
			);

			const parsed = JSON.parse(getTextContent(result));
			expect(parsed.current_machine.results_count).toBe(2);
			expect(parsed.current_machine.temporal_filter).toBeDefined();
			expect(parsed.current_machine.temporal_filter.pre_filter_count).toBe(3);
			expect(parsed.current_machine.temporal_filter.post_filter_count).toBe(2);
			// task-old (Feb 20) should be filtered out
			const taskIds = parsed.results.map((r: any) => r.taskId);
			expect(taskIds).not.toContain('task-old');
			expect(taskIds).toContain('task-recent');
			expect(taskIds).toContain('task-mid');
		});

		test('filters results by end_date', async () => {
			setupSearchWithTimestamps();

			const result = await searchTasksByContentTool.handler(
				{ search_query: 'work', end_date: '2026-03-01' },
				makeCache(),
				mockEnsureCache,
				defaultFallback
			);

			const parsed = JSON.parse(getTextContent(result));
			expect(parsed.current_machine.results_count).toBe(1);
			// Only task-old should remain
			expect(parsed.results[0].taskId).toBe('task-old');
		});

		test('filters results by both start_date and end_date', async () => {
			setupSearchWithTimestamps();

			const result = await searchTasksByContentTool.handler(
				{ search_query: 'work', start_date: '2026-03-01', end_date: '2026-03-08' },
				makeCache(),
				mockEnsureCache,
				defaultFallback
			);

			const parsed = JSON.parse(getTextContent(result));
			expect(parsed.current_machine.results_count).toBe(1);
			expect(parsed.results[0].taskId).toBe('task-mid');
		});

		test('no temporal filter when dates not provided', async () => {
			setupSearchWithTimestamps();

			const result = await searchTasksByContentTool.handler(
				{ search_query: 'work' },
				makeCache(),
				mockEnsureCache,
				defaultFallback
			);

			const parsed = JSON.parse(getTextContent(result));
			expect(parsed.current_machine.results_count).toBe(3);
			expect(parsed.current_machine.temporal_filter).toBeUndefined();
		});

		test('handles ISO 8601 date format for start_date', async () => {
			setupSearchWithTimestamps();

			const result = await searchTasksByContentTool.handler(
				{ search_query: 'work', start_date: '2026-03-06T00:00:00Z' },
				makeCache(),
				mockEnsureCache,
				defaultFallback
			);

			const parsed = JSON.parse(getTextContent(result));
			expect(parsed.current_machine.results_count).toBe(1);
			expect(parsed.results[0].taskId).toBe('task-recent');
		});

		test('handles results with no timestamp gracefully', async () => {
			mockOpenAIClient.embeddings.create.mockResolvedValue({
				data: [{ embedding: [0.1, 0.2, 0.3] }]
			});
			mockQdrantClient.query.mockResolvedValue([
				{ score: 0.9, payload: { task_id: 'task-no-ts', content: 'no timestamp', host_os: 'h1' } },
				{ score: 0.8, payload: { task_id: 'task-with-ts', content: 'has ts', host_os: 'h1', timestamp: '2026-03-10T12:00:00Z' } },
			]);

			const result = await searchTasksByContentTool.handler(
				{ search_query: 'test', start_date: '2026-03-01' },
				makeCache(),
				mockEnsureCache,
				defaultFallback
			);

			const parsed = JSON.parse(getTextContent(result));
			// Only the result with a valid timestamp in range should remain
			expect(parsed.current_machine.results_count).toBe(1);
			expect(parsed.results[0].taskId).toBe('task-with-ts');
		});

		test('invalid date string is ignored (no filtering)', async () => {
			setupSearchWithTimestamps();

			const result = await searchTasksByContentTool.handler(
				{ search_query: 'work', start_date: 'not-a-date' },
				makeCache(),
				mockEnsureCache,
				defaultFallback
			);

			const parsed = JSON.parse(getTextContent(result));
			// Invalid date should be parsed as null, no filtering applied
			expect(parsed.current_machine.results_count).toBe(3);
		});
	});

	// ============================================================
	// #636 Phase 2: Conversation stats enrichment
	// ============================================================

	describe('#636 Phase 2: conversation stats', () => {
		test('enriches results with conversation stats from cache', async () => {
			mockOpenAIClient.embeddings.create.mockResolvedValue({
				data: [{ embedding: [0.1, 0.2, 0.3] }]
			});
			mockQdrantClient.query.mockResolvedValue([
				{ score: 0.9, payload: { task_id: 'task-cached', content: 'test content', host_os: 'h1' } },
			]);

			const cache = makeCache();
			cache.set('task-cached', {
				taskId: 'task-cached',
				metadata: {
					messageCount: 42,
					actionCount: 10,
					totalSize: 5000,
					lastActivity: '2026-03-10T15:00:00Z',
					createdAt: '2026-03-10T10:00:00Z',
					workspace: 'd:\\dev\\roo-extensions',
				},
				sequence: [],
			} as any);

			const result = await searchTasksByContentTool.handler(
				{ search_query: 'test' },
				cache,
				mockEnsureCache,
				defaultFallback
			);

			const parsed = JSON.parse(getTextContent(result));
			expect(parsed.results[0].conversation_stats).toBeDefined();
			expect(parsed.results[0].conversation_stats.total_messages).toBe(42);
			expect(parsed.results[0].conversation_stats.workspace).toBe('d:\\dev\\roo-extensions');
			expect(parsed.results[0].conversation_stats.last_activity).toBe('2026-03-10T15:00:00Z');
		});

		test('results without cache entry have no conversation_stats', async () => {
			mockOpenAIClient.embeddings.create.mockResolvedValue({
				data: [{ embedding: [0.1, 0.2, 0.3] }]
			});
			mockQdrantClient.query.mockResolvedValue([
				{ score: 0.9, payload: { task_id: 'task-uncached', content: 'test', host_os: 'h1' } },
			]);

			const result = await searchTasksByContentTool.handler(
				{ search_query: 'test' },
				makeCache(), // empty cache
				mockEnsureCache,
				defaultFallback
			);

			const parsed = JSON.parse(getTextContent(result));
			expect(parsed.results[0].conversation_stats).toBeUndefined();
		});

		// rx#6061 — a skeleton read through a window (#4352 g9) counts the entries
		// it read: 2 162 announced for a session of 46 099 (ai-01, 01/01). The
		// store holds the whole session; on a partial read its count is the one
		// announced, read by primary key — never a count of the rows.
		describe('rx#6061 — the stats of a windowed skeleton come from the store', () => {
			const ORIGINAL_ENV = { ...process.env };

			afterEach(() => {
				process.env.UNIFIED_STORE_PG_URL = ORIGINAL_ENV.UNIFIED_STORE_PG_URL;
				if (ORIGINAL_ENV.UNIFIED_STORE_CONVERSATION_READ_PG === undefined) {
					delete process.env.UNIFIED_STORE_CONVERSATION_READ_PG;
				} else {
					process.env.UNIFIED_STORE_CONVERSATION_READ_PG = ORIGINAL_ENV.UNIFIED_STORE_CONVERSATION_READ_PG;
				}
			});

			function armStoreGate() {
				// Default-ON regime (#4131): a postgres:// URL arms the gate.
				process.env.UNIFIED_STORE_PG_URL = 'postgres://test:test@localhost:5432/test';
				delete process.env.UNIFIED_STORE_CONVERSATION_READ_PG;
				mockUnifiedStoreReader.isNull.mockReturnValue(false);
			}

			test('a windowed skeleton announces the count the store holds', async () => {
				mockOpenAIClient.embeddings.create.mockResolvedValue({
					data: [{ embedding: [0.1, 0.2, 0.3] }]
				});
				mockQdrantClient.query.mockResolvedValue([
					{ score: 0.9, payload: { task_id: 'task-windowed', content: 'test content', host_os: 'h1' } },
				]);
				armStoreGate();
				mockUnifiedStoreReader.getConversation.mockResolvedValue({
					task_id: 'task-windowed',
					machine_id: 'myia-po-2023',
					harness: 'claude',
					workspace: 'd:\\dev\\roo-extensions',
					parent_task_id: null,
					title: 'A long session',
					first_ts: '2026-11-01T00:00:00.000Z',
					last_ts: '2026-12-05T01:25:30.136Z',
					msg_count: 46_099,
					metadata: { messageCount: 2_162, partialRead: true },
				});

				const cache = makeCache();
				cache.set('task-windowed', {
					taskId: 'task-windowed',
					metadata: {
						messageCount: 2_162,
						actionCount: 0,
						totalSize: 574_000_000,
						lastActivity: '2026-12-05T01:25:30Z',
						createdAt: '2026-11-01T00:00:00Z',
						workspace: 'd:\\dev\\roo-extensions',
						partialRead: true,
					},
					sequence: [],
				} as any);

				const result = await searchTasksByContentTool.handler(
					{ search_query: 'test' },
					cache,
					mockEnsureCache,
					defaultFallback
				);

				const parsed = JSON.parse(getTextContent(result));
				expect(parsed.results[0].conversation_stats.total_messages).toBe(46_099);
				// One header read, by key.
				expect(mockUnifiedStoreReader.getConversation).toHaveBeenCalledTimes(1);
				expect(mockUnifiedStoreReader.getConversation).toHaveBeenCalledWith('task-windowed');
			});

			test('a complete skeleton keeps its own count and reads nothing', async () => {
				mockOpenAIClient.embeddings.create.mockResolvedValue({
					data: [{ embedding: [0.1, 0.2, 0.3] }]
				});
				mockQdrantClient.query.mockResolvedValue([
					{ score: 0.9, payload: { task_id: 'task-complete', content: 'test content', host_os: 'h1' } },
				]);
				armStoreGate();
				mockUnifiedStoreReader.getConversation.mockResolvedValue(null);

				const cache = makeCache();
				cache.set('task-complete', {
					taskId: 'task-complete',
					metadata: {
						messageCount: 42,
						actionCount: 10,
						totalSize: 5000,
						lastActivity: '2026-03-10T15:00:00Z',
						createdAt: '2026-03-10T10:00:00Z',
						workspace: 'd:\\dev\\roo-extensions',
					},
					sequence: [],
				} as any);

				const result = await searchTasksByContentTool.handler(
					{ search_query: 'test' },
					cache,
					mockEnsureCache,
					defaultFallback
				);

				const parsed = JSON.parse(getTextContent(result));
				expect(parsed.results[0].conversation_stats.total_messages).toBe(42);
				expect(mockUnifiedStoreReader.getConversation).not.toHaveBeenCalled();
			});
		});
	});

	// ============================================================
	// #636 Phase 3: exclude_tool_results filter
	// ============================================================

	describe('#636 Phase 3: exclude_tool_results', () => {
		beforeEach(() => {
			mockOpenAIClient.embeddings.create.mockResolvedValue({
				data: [{ embedding: [0.1, 0.2, 0.3] }]
			});
			delete process.env.SEMANTIC_MACHINE_OUTPUT_MALUS;
		});

		test('exclude_tool_results=true adds a must_not on chunk_type=tool_interaction, NOT an equality', async () => {
			// ms#1568 review, item 1: the flag means "drop tool outputs", not "keep only
			// message exchanges". As an equality it also dropped every `code_citation` and
			// `task_summary` chunk — content the caller never asked to exclude.
			mockQdrantClient.query.mockResolvedValue([]);

			await searchTasksByContentTool.handler(
				{ search_query: 'test', exclude_tool_results: true },
				makeCache(),
				mockEnsureCache,
				defaultFallback
			);

			const callArgs: any = (mockQdrantClient.query as any).mock.calls[0][1];
			expect(callArgs.filter.must_not).toEqual([
				{ key: 'chunk_type', match: { value: 'tool_interaction' } }
			]);
			// The bug was an equality in `must`: assert its ABSENCE, so a revert to
			// `chunk_type = message_exchange` cannot pass this test again.
			const mustKeys = (callArgs.filter.must || []).map((c: any) => c.key);
			expect(mustKeys).not.toContain('chunk_type');
		});

		test('an explicit chunk_type still wins as an equality, and the must_not is not added', async () => {
			// The other side of the same boundary: an explicit value selects one chunk type
			// (that is what `chunk_type` means), so `exclude_tool_results` must not also
			// negate a type the caller explicitly asked for.
			mockQdrantClient.query.mockResolvedValue([]);

			await searchTasksByContentTool.handler(
				{ search_query: 'test', chunk_type: 'code_citation', exclude_tool_results: true },
				makeCache(),
				mockEnsureCache,
				defaultFallback
			);

			const callArgs: any = (mockQdrantClient.query as any).mock.calls[0][1];
			expect(callArgs.filter.must).toEqual(
				expect.arrayContaining([{ key: 'chunk_type', match: { value: 'code_citation' } }])
			);
			expect(callArgs.filter.must_not).toBeUndefined();
		});

		test('exclude_tool_results=false does not add chunk_type filter', async () => {
			mockQdrantClient.query.mockResolvedValue([]);

			await searchTasksByContentTool.handler(
				{ search_query: 'test', exclude_tool_results: false },
				makeCache(),
				mockEnsureCache,
				defaultFallback
			);

			const callArgs = mockQdrantClient.query.mock.calls[0][1];
			// No filter, or filter without chunk_type
			if (callArgs.filter) {
				const must = callArgs.filter.must || [];
				expect(must.some((c: any) => c.key === 'chunk_type')).toBe(false);
			} else {
				expect(callArgs.filter).toBeUndefined();
			}
		});

		test('explicit chunk_type takes precedence over exclude_tool_results', async () => {
			mockQdrantClient.query.mockResolvedValue([]);

			await searchTasksByContentTool.handler(
				{ search_query: 'test', chunk_type: 'tool_interaction', exclude_tool_results: true },
				makeCache(),
				mockEnsureCache,
				defaultFallback
			);

			// chunk_type is set explicitly → effectiveChunkType = 'tool_interaction' (not overridden)
			expect(mockQdrantClient.query).toHaveBeenCalledWith(
				expect.any(String),
				expect.objectContaining({
					filter: expect.objectContaining({
						must: expect.arrayContaining([
							{ key: 'chunk_type', match: { value: 'tool_interaction' } }
						])
					})
				})
			);
		});

		test('exclude_tool_results=true returns only message_exchange chunks from results', async () => {
			mockQdrantClient.query.mockResolvedValue([
				{ score: 0.9, payload: { task_id: 'task-1', content: 'user message', host_os: 'h1', chunk_type: 'message_exchange' } },
				{ score: 0.8, payload: { task_id: 'task-2', content: 'tool response', host_os: 'h1', chunk_type: 'tool_interaction' } },
			]);

			// Note: Qdrant filter is applied at DB level. In this test mock returns both,
			// so the result reflects what Qdrant would return (filter passed correctly to it).
			const result = await searchTasksByContentTool.handler(
				{ search_query: 'test', exclude_tool_results: true },
				makeCache(),
				mockEnsureCache,
				defaultFallback
			);

			// The filter was sent to Qdrant correctly (verified in separate test)
			// Result structure should still be valid
			const parsed = JSON.parse(getTextContent(result));
			expect(parsed.results.map((r: any) => r.taskId)).toEqual(['task-1']);
		});

		test('exclude_tool_results=true filters tool output even when its ranking malus is disabled', async () => {
			process.env.SEMANTIC_MACHINE_OUTPUT_MALUS = '0';
			mockQdrantClient.query.mockResolvedValue([
				{ score: 0.9, payload: { task_id: 'task-tool', content: '[tool_result] Result: {"ok":true}', host_os: 'h1', chunk_type: 'message_exchange' } },
				{ score: 0.8, payload: { task_id: 'task-prose', content: 'La décision et son contexte restent disponibles.', host_os: 'h1', chunk_type: 'message_exchange' } },
			]);

			const result = await searchTasksByContentTool.handler(
				{ search_query: 'décision', exclude_tool_results: true },
				makeCache(),
				mockEnsureCache,
				defaultFallback
			);

			const parsed = JSON.parse(getTextContent(result));
			expect(parsed.results.map((r: any) => r.taskId)).toEqual(['task-prose']);
			expect(parsed.current_machine.machine_output_malus?.enabled ?? true).toBe(false);
		});

		test('exclude_tool_results=true overfetches so filtered output does not consume the result budget', async () => {
			mockQdrantClient.query.mockResolvedValue([]);
			await searchTasksByContentTool.handler(
				{ search_query: 'décision', max_results: 4, exclude_tool_results: true },
				makeCache(),
				mockEnsureCache,
				defaultFallback
			);
			// #2609 q4: the decision-content over-fetch is 12× (was 5×) — measured
			// attrition of the ANN window is ~82% once machine output and tool
			// continuations are filtered, so 5× under-filled the requested page.
			expect(mockQdrantClient.query.mock.calls[0][1].limit).toBe(48);
		});

		test('exclude_tool_results=true rejects tool output stored as message_exchange', async () => {
			mockQdrantClient.query.mockResolvedValue([
				{ score: 0.9, payload: { task_id: 'task-tool', content: '[tool_result] Result: {"ok":true}', host_os: 'h1', chunk_type: 'message_exchange' } },
				{ score: 0.8, payload: { task_id: 'task-prose', content: 'La décision et son contexte restent disponibles.', host_os: 'h1', chunk_type: 'message_exchange' } },
			]);

			const result = await searchTasksByContentTool.handler(
				{ search_query: 'décision', exclude_tool_results: true },
				makeCache(),
				mockEnsureCache,
				defaultFallback
			);

			const parsed = JSON.parse(getTextContent(result));
			expect(parsed.results.map((r: any) => r.taskId)).toEqual(['task-prose']);
			expect(parsed.results[0].chunks[0].snippet).toContain('La décision');
		});

		test('exclude_tool_results=true excludes a continuation whose parent is proven tool output', async () => {
			mockQdrantClient.query.mockResolvedValue([
				{ score: 0.9, payload: { task_id: 'task-tool', chunk_id: 'tool-part-2', original_chunk_id: 'tool-original', chunk_index: 2, chunk_type: 'message_exchange', content: 'La décision est détaillée dans ce passage de sortie outil apparemment rédigé.', host_os: 'h1' } },
				{ score: 0.8, payload: { task_id: 'task-prose', content: 'La décision humaine et son contexte restent disponibles pour la synthèse.', host_os: 'h1', chunk_type: 'message_exchange' } },
			]);
			mockQdrantClient.retrieve.mockResolvedValue([
				{ id: splitChunkId('tool-original', 1), payload: { chunk_index: 1, content: '[tool_result] Result: long command output' } },
			]);
			const result = await searchTasksByContentTool.handler(
				{ search_query: 'décision', exclude_tool_results: true },
				makeCache(), mockEnsureCache, defaultFallback
			);
			const parsed = JSON.parse(getTextContent(result));
			expect(parsed.results.map((r: any) => r.taskId)).toEqual(['task-prose']);
			expect(mockQdrantClient.retrieve).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ ids: [splitChunkId('tool-original', 1)], with_vector: false }));
		});

		test('a split human message is preserved and distinguished from tool output', async () => {
			mockQdrantClient.query.mockResolvedValue([
				{ score: 0.9, payload: { task_id: 'task-human', original_chunk_id: 'human-original', chunk_index: 2, chunk_type: 'message_exchange', content: 'La cadence reste à trois heures parce que cette décision réduit la charge de coordination.', host_os: 'h1' } },
				{ score: 0.8, payload: { task_id: 'task-tool', original_chunk_id: 'tool-original', chunk_index: 2, chunk_type: 'message_exchange', content: 'La cadence est détaillée dans ce résultat de commande.', host_os: 'h1' } },
			]);
			mockQdrantClient.retrieve.mockImplementation(async (_collection: string, args: any) => args.ids.map((id: string) => ({
				id,
				payload: {
					chunk_index: 1,
					content: id === splitChunkId('tool-original', 1)
						? '[tool_result] Result: output'
						: 'Décision humaine sur la cadence, avec le raisonnement complet.',
				},
			})));
			const result = await searchTasksByContentTool.handler(
				{ search_query: 'cadence', exclude_tool_results: true },
				makeCache(), mockEnsureCache, defaultFallback
			);
			const parsed = JSON.parse(getTextContent(result));
			expect(parsed.results.map((r: any) => r.taskId)).toEqual(['task-human']);
			expect(parsed.results[0].chunks[0].tool_continuation_status).toBe('not_tool_result');
		});

		test('unresolved continuation provenance stays visible instead of being called prose', async () => {
			mockQdrantClient.query.mockResolvedValue([
				{ score: 0.9, payload: { task_id: 'task-unknown', original_chunk_id: 'missing-original', chunk_index: 2, chunk_type: 'message_exchange', content: 'Un fragment de provenance inconnue reste consultable mais non certifié.', host_os: 'h1' } },
			]);
			mockQdrantClient.retrieve.mockResolvedValue([]);
			const result = await searchTasksByContentTool.handler(
				{ search_query: 'fragment', exclude_tool_results: true },
				makeCache(), mockEnsureCache, defaultFallback
			);
			const parsed = JSON.parse(getTextContent(result));
			expect(parsed.results[0].chunks[0].tool_continuation_status).toBe('unknown');
			expect(parsed.current_machine.tool_continuations.unresolved_count).toBe(1);
		});

		test('a self-classified tool fragment is de-ranked once, not twice, when provenance confirms it', async () => {
			const toolContent = '[tool_result] Result: ' + 'ligne de sortie de commande volumineuse et repetitive '.repeat(5);
			mockQdrantClient.query.mockResolvedValue([
				{ score: 0.9, payload: { task_id: 'task-both', original_chunk_id: 'both-original', chunk_index: 2, chunk_type: 'message_exchange', content: toolContent, host_os: 'h1' } },
			]);
			mockQdrantClient.retrieve.mockResolvedValue([
				{ id: splitChunkId('both-original', 1), payload: { chunk_index: 1, content: '[tool_result] Result: ' + toolContent } },
			]);
			const result = await searchTasksByContentTool.handler(
				{ search_query: 'commande' },
				makeCache(), mockEnsureCache, defaultFallback
			);
			const parsed = JSON.parse(getTextContent(result));
			const chunk = parsed.results[0].chunks[0];
			expect(chunk.machine_output_kind).toBe('tool_result');
			expect(chunk.score).toBeCloseTo(0.9 * 0.85, 6);
			expect(parsed.current_machine.machine_output_malus.applied).toBe(1);
		});

		test('maximum filtered overfetch also widens the ANN candidate budget', async () => {
			mockQdrantClient.query.mockResolvedValue([]);
			await searchTasksByContentTool.handler(
				{ search_query: 'décision', max_results: 100, exclude_tool_results: true },
				makeCache(), mockEnsureCache, defaultFallback
			);
			const args = mockQdrantClient.query.mock.calls[0][1];
			expect(args.limit).toBe(1200);
			expect(args.params.hnsw_ef).toBe(1200);
		});

		// ============================================================
		// #2609 review (REQUEST CHANGES): continuation provenance,
		// recall budget after filtering, first-seen field propagation
		// ============================================================

		// Dense machine output used as a PARENT chunk: the classifier must see it
		// as machine output even though the continuation itself reads like prose.
		const DENSE_JSON_PARENT = JSON.stringify({ alpha: 1, beta: 2, gamma: 3, delta: 4 });
		const ENV_DETAILS_PARENT = 'Context follows. <environment_details> # VSCode Open Tabs </environment_details>';

		test('a continuation whose parent is a JSON blob is excluded, never certified human', async () => {
			// The ranking malus is OFF: the exclusion must not depend on it.
			process.env.SEMANTIC_MACHINE_OUTPUT_MALUS = '0';
			mockQdrantClient.query.mockResolvedValue([
				{ score: 0.9, payload: { task_id: 'task-json', chunk_id: 'json-part-2', original_chunk_id: 'json-original', chunk_index: 2, chunk_type: 'message_exchange', content: 'The coordinator cadence stays at three hours because this decision lowers the coordination load.', host_os: 'h1' } },
				{ score: 0.8, payload: { task_id: 'task-prose', chunk_type: 'message_exchange', content: 'The human decision and its context stay available for the synthesis.', host_os: 'h1' } },
			]);
			mockQdrantClient.retrieve.mockResolvedValue([
				{ id: splitChunkId('json-original', 1), payload: { chunk_index: 1, chunk_type: 'message_exchange', content: DENSE_JSON_PARENT } },
			]);
			const result = await searchTasksByContentTool.handler(
				{ search_query: 'cadence', exclude_tool_results: true },
				makeCache(), mockEnsureCache, defaultFallback
			);
			const parsed = JSON.parse(getTextContent(result));
			// A dense-JSON parent IS machine output: the continuation is excluded.
			expect(parsed.results.map((r: any) => r.taskId)).toEqual(['task-prose']);
			// Nothing in the answer may be certified human out of a machine parent.
			for (const r of parsed.results) {
				expect(r.chunks[0].tool_continuation_status).not.toBe('not_tool_result');
			}
		});

		test('a continuation of a JSON parent carries the parent machine-output kind', async () => {
			mockQdrantClient.query.mockResolvedValue([
				{ score: 0.9, payload: { task_id: 'task-json', chunk_id: 'json-part-2', original_chunk_id: 'json-original', chunk_index: 2, chunk_type: 'message_exchange', content: 'The coordinator cadence stays at three hours because this decision lowers the coordination load.', host_os: 'h1' } },
			]);
			mockQdrantClient.retrieve.mockResolvedValue([
				{ id: splitChunkId('json-original', 1), payload: { chunk_index: 1, chunk_type: 'message_exchange', content: DENSE_JSON_PARENT } },
			]);
			const result = await searchTasksByContentTool.handler(
				{ search_query: 'cadence', exclude_tool_results: false },
				makeCache(), mockEnsureCache, defaultFallback
			);
			const parsed = JSON.parse(getTextContent(result));
			const chunk = parsed.results[0].chunks[0];
			// The parent's exact kind travels with the continuation...
			expect(chunk.machine_output_kind).toBe('json');
			// ...and the continuation is never certified human.
			expect(chunk.tool_continuation_status).toBe('tool_result');
		});

		test('a continuation whose parent is an environment_details block is excluded', async () => {
			process.env.SEMANTIC_MACHINE_OUTPUT_MALUS = '0';
			mockQdrantClient.query.mockResolvedValue([
				{ score: 0.9, payload: { task_id: 'task-env', chunk_id: 'env-part-2', original_chunk_id: 'env-original', chunk_index: 2, chunk_type: 'message_exchange', content: 'The coordinator cadence stays at three hours because this decision lowers the coordination load.', host_os: 'h1' } },
				{ score: 0.8, payload: { task_id: 'task-prose', chunk_type: 'message_exchange', content: 'The human decision and its context stay available for the synthesis.', host_os: 'h1' } },
			]);
			mockQdrantClient.retrieve.mockResolvedValue([
				{ id: splitChunkId('env-original', 1), payload: { chunk_index: 1, chunk_type: 'message_exchange', content: ENV_DETAILS_PARENT } },
			]);
			const result = await searchTasksByContentTool.handler(
				{ search_query: 'cadence', exclude_tool_results: true },
				makeCache(), mockEnsureCache, defaultFallback
			);
			const parsed = JSON.parse(getTextContent(result));
			expect(parsed.results.map((r: any) => r.taskId)).toEqual(['task-prose']);
			for (const r of parsed.results) {
				expect(r.chunks[0].tool_continuation_status).not.toBe('not_tool_result');
			}
		});

		test('a continuation of an environment_details parent carries the parent machine-output kind', async () => {
			mockQdrantClient.query.mockResolvedValue([
				{ score: 0.9, payload: { task_id: 'task-env', chunk_id: 'env-part-2', original_chunk_id: 'env-original', chunk_index: 2, chunk_type: 'message_exchange', content: 'The coordinator cadence stays at three hours because this decision lowers the coordination load.', host_os: 'h1' } },
			]);
			mockQdrantClient.retrieve.mockResolvedValue([
				{ id: splitChunkId('env-original', 1), payload: { chunk_index: 1, chunk_type: 'message_exchange', content: ENV_DETAILS_PARENT } },
			]);
			const result = await searchTasksByContentTool.handler(
				{ search_query: 'cadence', exclude_tool_results: false },
				makeCache(), mockEnsureCache, defaultFallback
			);
			const parsed = JSON.parse(getTextContent(result));
			const chunk = parsed.results[0].chunks[0];
			expect(chunk.machine_output_kind).toBe('env_details');
			expect(chunk.tool_continuation_status).toBe('tool_result');
		});

		test('the first chunk of a group carries both machine_output_kind and tool_continuation_status', async () => {
			mockQdrantClient.query.mockResolvedValue([
				{ score: 0.9, payload: { task_id: 'task-first', chunk_id: 'first-part-2', original_chunk_id: 'first-original', chunk_index: 2, chunk_type: 'message_exchange', content: 'The coordinator cadence stays at three hours because this decision lowers the coordination load.', host_os: 'h1' } },
			]);
			mockQdrantClient.retrieve.mockResolvedValue([
				{ id: splitChunkId('first-original', 1), payload: { chunk_index: 1, chunk_type: 'message_exchange', content: '[tool_result] Result: long command output' } },
			]);
			const result = await searchTasksByContentTool.handler(
				{ search_query: 'cadence', exclude_tool_results: false },
				makeCache(), mockEnsureCache, defaultFallback
			);
			const parsed = JSON.parse(getTextContent(result));
			const chunk = parsed.results[0].chunks[0];
			// The FIRST-seen branch of groupResultsByTask must propagate BOTH fields.
			expect(chunk.machine_output_kind).toBe('tool_result');
			expect(chunk.tool_continuation_status).toBe('tool_result');
		});

		test('a window exhausted by machine output is repaired by one bounded refill window', async () => {
			const toolOutputSample = '[tool_result] Result: ' + JSON.stringify({ ok: true });
			// #2609 q4: the fixture must fill the CURRENT window (2 × 12 = 24), not the
			// old 5× one — otherwise it no longer exercises an exhausted window at all.
			const machineOutput = Array.from({ length: 24 }, (_unused, i) => ({
				score: 0.9 - i * 0.001,
				payload: { task_id: 'task-tool-' + i, chunk_type: 'message_exchange', content: toolOutputSample, host_os: 'h1' },
			}));
			const prose = [
				// #2609 q4: real passages (>= the 100-char floor the depth rule measures),
				// otherwise the fixture no longer represents what the rule counts.
				{ score: 0.5, payload: { task_id: 'task-prose-a', chunk_type: 'message_exchange', content: 'The human decision about the coordination cadence stays available for the synthesis, with its rationale and the interval that was rejected.', host_os: 'h1' } },
				{ score: 0.49, payload: { task_id: 'task-prose-b', chunk_type: 'message_exchange', content: 'Another human decision about the coordination load is recorded in this passage, including the alternatives that were weighed and dropped.', host_os: 'h1' } },
			];
			mockQdrantClient.query
				.mockResolvedValueOnce(machineOutput)
				.mockResolvedValueOnce(prose)
				.mockResolvedValue([]);
			const result = await searchTasksByContentTool.handler(
				{ search_query: 'cadence', max_results: 2, exclude_tool_results: true },
				makeCache(), mockEnsureCache, defaultFallback
			);
			const parsed = JSON.parse(getTextContent(result));
			// The first window was exhausted by filtered candidates: ONE bounded refill
			// window pulled the eligible prose in.
			expect(mockQdrantClient.query).toHaveBeenCalledTimes(2);
			expect(mockQdrantClient.query.mock.calls[1][1].offset).toBe(24);
			expect(parsed.results.map((r: any) => r.taskId).sort()).toEqual(['task-prose-a', 'task-prose-b']);
			expect(parsed.current_machine.recall_budget.refill_windows).toBe(1);
		});

		test('#2609 q4 audit — refill hnsw_ef stays capped at the ANN candidate budget', async () => {
			// max_results 100 → the 12× window saturates the 1200 candidate budget.
			// The first window comes back entirely machine output, so the refill
			// fires at offset 1200: ef was 1200 + 1200 = 2400 (audit 01/11), a
			// latency-only growth — it must never exceed the budget `limit` obeys.
			const toolOutputSample = '[tool_result] Result: ' + JSON.stringify({ ok: true });
			const machineOutput = Array.from({ length: 1200 }, (_unused, i) => ({
				score: 0.9 - i * 0.0001,
				payload: { task_id: 'task-tool-' + i, chunk_type: 'message_exchange', content: toolOutputSample, host_os: 'h1' },
			}));
			mockQdrantClient.query
				.mockResolvedValueOnce(machineOutput)
				.mockResolvedValueOnce([]);
			await searchTasksByContentTool.handler(
				{ search_query: 'décision', max_results: 100, exclude_tool_results: true },
				makeCache(), mockEnsureCache, defaultFallback
			);
			const refillArgs = mockQdrantClient.query.mock.calls[1][1];
			expect(refillArgs.offset).toBe(1200);
			expect(refillArgs.limit).toBe(1200);
			expect(refillArgs.params.hnsw_ef).toBe(1200);
		});

		test('the refill window is mandatory when the filter leaves the budget short', async () => {
			const toolOutputSample = '[tool_result] Result: ' + JSON.stringify({ ok: true });
			// Same calibration as above: 24 fills the current 2 × 12 window.
			const machineOutput = Array.from({ length: 24 }, (_unused, i) => ({
				score: 0.9 - i * 0.001,
				payload: { task_id: 'task-tool-' + i, chunk_type: 'message_exchange', content: toolOutputSample, host_os: 'h1' },
			}));
			const prose = [
				// #2609 q4: real passages (>= the 100-char floor the depth rule measures),
				// otherwise the fixture no longer represents what the rule counts.
				{ score: 0.5, payload: { task_id: 'task-prose-a', chunk_type: 'message_exchange', content: 'The human decision about the coordination cadence stays available for the synthesis, with its rationale and the interval that was rejected.', host_os: 'h1' } },
				{ score: 0.49, payload: { task_id: 'task-prose-b', chunk_type: 'message_exchange', content: 'Another human decision about the coordination load is recorded in this passage, including the alternatives that were weighed and dropped.', host_os: 'h1' } },
			];
			mockQdrantClient.query
				.mockResolvedValueOnce(machineOutput)
				.mockResolvedValueOnce(prose)
				.mockResolvedValue([]);
			const result = await searchTasksByContentTool.handler(
				{ search_query: 'cadence', max_results: 2, exclude_tool_results: true },
				makeCache(), mockEnsureCache, defaultFallback
			);
			const parsed = JSON.parse(getTextContent(result));
			const budget = parsed.current_machine.recall_budget;
			// The measured residual is what makes the refill MANDATORY: 10 candidates
			// fetched, all 10 consumed by the machine-output filter, 0 groups left, so
			// the budget (2) can only be filled by one extra window.
			expect(budget.candidates_fetched).toBe(26);
			expect(budget.excluded_by_machine_output).toBe(24);
			expect(budget.refill_windows).toBe(1);
			expect(budget.budget_filled).toBe(true);
			expect(budget.returned_groups).toBe(2);
			expect(parsed.results).toHaveLength(2);
		});

		test('#5791 — continuations of tool output do not count as survivors: the refill still runs', async () => {
			// Measured live 25/12: 48 candidates, 24 fragments of tool output and 24
			// continuations whose part 1 is tool output. The pre-pass counted the 24
			// continuations, no refill was spent, and the final filter emptied the page.
			const continuations = Array.from({ length: 24 }, (_unused, i) => ({
				score: 0.9 - i * 0.001,
				payload: {
					task_id: 'task-cont-' + i, chunk_type: 'message_exchange', host_os: 'h1',
					original_chunk_id: 'split-' + i, chunk_index: 2,
					content: 'The arbitration table goes on here with its rows, and nothing in this fragment alone says that a tool printed it for the agent.',
				},
			}));
			const parentById = new Map(continuations.map(c => [splitChunkId(c.payload.original_chunk_id, 1), c]));
			mockQdrantClient.retrieve.mockImplementation(async (_collection: string, args: any) => args.ids
				.filter((id: string) => parentById.has(id))
				.map((id: string) => ({ id, payload: { chunk_index: 1, chunk_type: 'message_exchange', role: 'user', content: '[tool_result] Result: ' + JSON.stringify({ ok: true }) } })));
			const prose = [
				{ score: 0.5, payload: { task_id: 'task-prose-a', chunk_type: 'message_exchange', content: 'The human decision about the coordination cadence stays available for the synthesis, with its rationale and the interval that was rejected.', host_os: 'h1' } },
				{ score: 0.49, payload: { task_id: 'task-prose-b', chunk_type: 'message_exchange', content: 'Another human decision about the coordination load is recorded in this passage, including the alternatives that were weighed and dropped.', host_os: 'h1' } },
			];
			mockQdrantClient.query
				.mockResolvedValueOnce(continuations)
				.mockResolvedValueOnce(prose)
				.mockResolvedValue([]);
			const result = await searchTasksByContentTool.handler(
				{ search_query: 'cadence', max_results: 2, exclude_tool_results: true },
				makeCache(), mockEnsureCache, defaultFallback
			);
			const parsed = JSON.parse(getTextContent(result));
			expect(mockQdrantClient.query.mock.calls[1]?.[1]?.offset).toBe(24);
			// The refill is wider than the window that kept nothing (24 x 4).
			expect(mockQdrantClient.query.mock.calls[1]?.[1]?.limit).toBe(96);
			expect(parsed.results.map((r: any) => r.taskId).sort()).toEqual(['task-prose-a', 'task-prose-b']);
			expect(parsed.current_machine.recall_budget.refill_windows).toBe(1);
			expect(parsed.current_machine.recall_budget.excluded_by_provenance).toBe(24);
			// Part 1 of each split message is read once, then reused by the final filter.
			const requestedIds = mockQdrantClient.retrieve.mock.calls.flatMap((c: any[]) => c[1].ids);
			expect(requestedIds).toHaveLength(24);
			expect(new Set(requestedIds).size).toBe(24);
		});

		test('#5791 — continuations of prose still count: no refill is spent for them', async () => {
			const continuations = Array.from({ length: 24 }, (_unused, i) => ({
				score: 0.9 - i * 0.001,
				payload: {
					task_id: 'task-cont-' + i, chunk_type: 'message_exchange', host_os: 'h1',
					original_chunk_id: 'split-' + i, chunk_index: 2,
					content: 'Decision number ' + i + ' goes on in the second part of a long human message, with its rationale and the alternatives that were weighed and dropped.',
				},
			}));
			mockQdrantClient.retrieve.mockImplementation(async (_collection: string, args: any) => args.ids
				.map((id: string) => ({ id, payload: { chunk_index: 1, chunk_type: 'message_exchange', role: 'user', content: 'We decided to keep the cadence as it is, for the reasons listed below in this long message.' } })));
			mockQdrantClient.query.mockResolvedValue(continuations);
			const result = await searchTasksByContentTool.handler(
				{ search_query: 'cadence', max_results: 2, exclude_tool_results: true },
				makeCache(), mockEnsureCache, defaultFallback
			);
			const parsed = JSON.parse(getTextContent(result));
			expect(mockQdrantClient.query).toHaveBeenCalledTimes(1);
			expect(parsed.results).toHaveLength(2);
		});

		test('no refill window is spent when the first window was not exhausted', async () => {
			const toolOutputSample = '[tool_result] Result: ' + JSON.stringify({ ok: true });
			mockQdrantClient.query.mockResolvedValue([
				{ score: 0.9, payload: { task_id: 'task-tool-1', chunk_type: 'message_exchange', content: toolOutputSample, host_os: 'h1' } },
				{ score: 0.8, payload: { task_id: 'task-tool-2', chunk_type: 'message_exchange', content: toolOutputSample, host_os: 'h1' } },
				{ score: 0.7, payload: { task_id: 'task-prose', chunk_type: 'message_exchange', content: 'The human decision about the coordination cadence stays available for the synthesis.', host_os: 'h1' } },
			]);
			const result = await searchTasksByContentTool.handler(
				{ search_query: 'cadence', max_results: 2, exclude_tool_results: true },
				makeCache(), mockEnsureCache, defaultFallback
			);
			const parsed = JSON.parse(getTextContent(result));
			// The window was NOT exhausted (3 < 10): the collection holds no more
			// candidates, so no extra ANN window is spent.
			expect(mockQdrantClient.query).toHaveBeenCalledTimes(1);
			expect(parsed.results.map((r: any) => r.taskId)).toEqual(['task-prose']);
			expect(parsed.current_machine.recall_budget.refill_windows).toBe(0);
		});

		// #5853: a call that spent refill window(s) says what it read and where the
		// reading stopped — with or without a human passage on the page.
		const TOOL_OUTPUT_OPENING = '[tool_result] Result: ' + JSON.stringify({ ok: true });
		const toolOnly = (prefix: string) => Array.from({ length: 24 }, (_unused, i) => ({
			score: 0.9 - i * 0.001,
			payload: { task_id: `${prefix}-${i}`, chunk_type: 'message_exchange', role: 'user', content: TOOL_OUTPUT_OPENING, host_os: 'h1' },
		}));
		// `detail` differs from passage to passage: the exact dedup would fold two
		// identical passages into one group.
		const humanPassage = (taskId: string, score: number, detail = 'the recommendation stands, the notebooks go through the papermill fallback, and nothing else changes for this seat') => ({
			score,
			payload: {
				task_id: taskId, chunk_type: 'message_exchange', role: 'user', source: 'claude-code', host_os: 'h1',
				content: 'The arbitration is closed: ' + detail + '.',
			},
		});

		test('#5853 — a page filled after a refill window says what was read, human passages on it or not', async () => {
			mockQdrantClient.query
				.mockResolvedValueOnce(toolOnly('tool-a'))
				.mockResolvedValueOnce([
					humanPassage('task-human-a', 0.5),
					humanPassage('task-human-b', 0.49, 'the weekly review is kept, the daily one is dropped, and the two lanes keep their own cadence'),
				])
				.mockResolvedValue([]);
			const result = await searchTasksByContentTool.handler(
				{ search_query: 'arbitration', max_results: 2, exclude_tool_results: true },
				makeCache(), mockEnsureCache, defaultFallback
			);
			const parsed = JSON.parse(getTextContent(result));
			expect(parsed.results.map((r: any) => r.taskId).sort()).toEqual(['task-human-a', 'task-human-b']);
			// The page holds certified human passages, so the #5822 advisory stays quiet...
			expect(parsed.results.every((r: any) => r.chunks[0].authorship_bin === 'human_passages')).toBe(true);
			expect(parsed.current_machine.human_passage_advisory).toBeUndefined();
			// ...but the reading is still told: both exclusion stages, where reading stopped.
			const budget = parsed.current_machine.recall_budget;
			expect(budget.refill_windows).toBe(1);
			expect(budget.excluded_by_machine_output).toBe(24);
			expect(budget.excluded_by_provenance).toBe(0);
			expect(budget.first_unread_rank).toBe(26);
			expect(budget.message).toBe('Reading: 26 candidate(s) in 2 window(s) (first window 24, then 1 refill window(s)); 24 dropped as tool output (24 by their opening, 0 as continuations of a split tool output); 2 of 2 group(s) filled. Reading stopped at rank 26: a passage ranked lower was never read.');
		});

		test('#5853 — three refill windows spent on a page that stays short: the answer says the budget was spent and where reading stopped', async () => {
			mockQdrantClient.query
				.mockResolvedValueOnce(toolOnly('tool-a'))
				.mockResolvedValueOnce(toolOnly('tool-b'))
				.mockResolvedValueOnce(toolOnly('tool-c'))
				.mockResolvedValueOnce([humanPassage('task-human-a', 0.5)])
				.mockResolvedValue([]);
			const result = await searchTasksByContentTool.handler(
				{ search_query: 'arbitration', max_results: 2, exclude_tool_results: true },
				makeCache(), mockEnsureCache, defaultFallback
			);
			const parsed = JSON.parse(getTextContent(result));
			expect(mockQdrantClient.query).toHaveBeenCalledTimes(4);
			expect(parsed.results.map((r: any) => r.taskId)).toEqual(['task-human-a']);
			// One certified human passage on the page: no advisory, and the sentence is there anyway.
			expect(parsed.current_machine.human_passage_advisory).toBeUndefined();
			const budget = parsed.current_machine.recall_budget;
			expect(budget.refill_windows).toBe(3);
			expect(budget.candidates_fetched).toBe(73);
			expect(budget.budget_filled).toBe(false);
			expect(budget.first_unread_rank).toBe(73);
			expect(budget.message).toBe('Reading budget spent: 73 candidate(s) in 4 window(s) (first window 24, then 3 refill window(s)); 72 dropped as tool output (72 by their opening, 0 as continuations of a split tool output); 1 of 2 group(s) filled. Reading stopped at rank 73: a passage ranked lower was never read.');
		});

		test('#5853 — a refill window that comes back empty is said too: no complement was added, reading stopped there', async () => {
			mockQdrantClient.query
				.mockResolvedValueOnce([...toolOnly('tool-a'), humanPassage('task-human-a', 0.5)])
				.mockResolvedValueOnce([]);
			const result = await searchTasksByContentTool.handler(
				{ search_query: 'arbitration', max_results: 2, exclude_tool_results: true },
				makeCache(), mockEnsureCache, defaultFallback
			);
			const parsed = JSON.parse(getTextContent(result));
			expect(mockQdrantClient.query).toHaveBeenCalledTimes(2);
			expect(parsed.results.map((r: any) => r.taskId)).toEqual(['task-human-a']);
			const budget = parsed.current_machine.recall_budget;
			expect(budget.refill_windows).toBe(0);
			expect(budget.budget_filled).toBe(false);
			expect(budget.first_unread_rank).toBe(25);
			// The engine asked for lower ranks and got none: it says that, and invents no unread passage.
			expect(budget.message).toBe('Reading budget spent: 25 candidate(s) in the first window; 24 dropped as tool output (24 by their opening, 0 as continuations of a split tool output); 1 of 2 group(s) filled. Reading stopped at rank 25: the refill window came back empty.');
		});

		test('#5853 — no refill window spent: recall_budget carries no sentence and no rank', async () => {
			mockQdrantClient.query.mockResolvedValue([toolOnly('tool-a')[0], humanPassage('task-human-a', 0.8)]);
			const result = await searchTasksByContentTool.handler(
				{ search_query: 'arbitration', max_results: 1, exclude_tool_results: true },
				makeCache(), mockEnsureCache, defaultFallback
			);
			const parsed = JSON.parse(getTextContent(result));
			expect(parsed.results.map((r: any) => r.taskId)).toEqual(['task-human-a']);
			const budget = parsed.current_machine.recall_budget;
			expect(budget.refill_windows).toBe(0);
			expect(budget.excluded_by_machine_output).toBe(1);
			expect(budget.message).toBeUndefined();
			expect(budget.first_unread_rank).toBeUndefined();
		});
	});

	// ============================================================
	// #883: Performance parameter verification
	// ============================================================

	describe('#883: Qdrant performance parameters', () => {
		beforeEach(() => {
			mockOpenAIClient.embeddings.create.mockResolvedValue({
				data: [{ embedding: [0.1, 0.2, 0.3] }]
			});
			mockQdrantClient.query.mockResolvedValue([]);
		});

		test('passes hnsw_ef=128 to Qdrant search', async () => {
			await searchTasksByContentTool.handler(
				{ search_query: 'test perf', workspace: 'd:\\test' },
				makeCache(),
				mockEnsureCache,
				defaultFallback
			);

			const searchCall = mockQdrantClient.query.mock.calls[0][1];
			expect(searchCall.params).toBeDefined();
			expect(searchCall.params.hnsw_ef).toBe(128);
		});

		test('passes exact=false to Qdrant search', async () => {
			await searchTasksByContentTool.handler(
				{ search_query: 'test perf', workspace: 'd:\\test' },
				makeCache(),
				mockEnsureCache,
				defaultFallback
			);

			const searchCall = mockQdrantClient.query.mock.calls[0][1];
			expect(searchCall.params.exact).toBe(false);
		});

		test('passes quantization.rescore=true to Qdrant search', async () => {
			await searchTasksByContentTool.handler(
				{ search_query: 'test perf', workspace: 'd:\\test' },
				makeCache(),
				mockEnsureCache,
				defaultFallback
			);

			const searchCall = mockQdrantClient.query.mock.calls[0][1];
			expect(searchCall.params.quantization).toBeDefined();
			expect(searchCall.params.quantization.rescore).toBe(true);
		});

		test('uses selective with_payload (include list, not true)', async () => {
			await searchTasksByContentTool.handler(
				{ search_query: 'test perf', workspace: 'd:\\test' },
				makeCache(),
				mockEnsureCache,
				defaultFallback
			);

			const searchCall = mockQdrantClient.query.mock.calls[0][1];
			// Must NOT be `true` (fetches all fields including large content)
			expect(searchCall.with_payload).not.toBe(true);
			// Must be an object with `include` array
			expect(searchCall.with_payload).toHaveProperty('include');
			expect(Array.isArray(searchCall.with_payload.include)).toBe(true);
			// Must include essential fields
			expect(searchCall.with_payload.include).toContain('task_id');
			expect(searchCall.with_payload.include).toContain('timestamp');
			expect(searchCall.with_payload.include).toContain('workspace');
			expect(searchCall.with_payload.include).toContain('source');
		});

		test('does NOT call ensureCacheFreshCallback for semantic search', async () => {
			await searchTasksByContentTool.handler(
				{ search_query: 'test perf', workspace: 'd:\\test' },
				makeCache(),
				mockEnsureCache,
				defaultFallback
			);

			// #883: Cache refresh was removed from semantic path (root cause of ~70s latency)
			expect(mockEnsureCache).not.toHaveBeenCalled();
		});

		test('respects QDRANT_SEARCH_TIMEOUT_MS env var', async () => {
			// The timeout is implemented via Promise.race in the handler
			// We verify it reads from env by checking no error when env is set
			process.env.QDRANT_SEARCH_TIMEOUT_MS = '5000';

			await searchTasksByContentTool.handler(
				{ search_query: 'test timeout', workspace: 'd:\\test' },
				makeCache(),
				mockEnsureCache,
				defaultFallback
			);

			// If we get here without error, the timeout wrapper accepted the env var
			expect(mockQdrantClient.query).toHaveBeenCalled();
			delete process.env.QDRANT_SEARCH_TIMEOUT_MS;
		});

		test('no debug console.log in search results path', async () => {
			// #883 P1: Verify no JSON.stringify debug logging on results
			const consoleSpy = vi.spyOn(console, 'log');

			mockQdrantClient.query.mockResolvedValue([{
				id: 'p1',
				score: 0.9,
				payload: {
					task_id: 't1', timestamp: '2026-01-01', chunk_type: 'message_exchange',
					content_summary: 'test', workspace: 'd:\\test', source: 'roo',
					chunk_id: 'c1', task_title: 'Test Task', role: 'user', model: 'opus'
				}
			}]);

			await searchTasksByContentTool.handler(
				{ search_query: 'test no debug', workspace: 'd:\\test' },
				makeCache(),
				mockEnsureCache,
				defaultFallback
			);

			// Verify no DEBUG log calls with searchResults serialization
			const debugCalls = consoleSpy.mock.calls.filter(
				call => typeof call[0] === 'string' && call[0].includes('[DEBUG] searchResults')
			);
			expect(debugCalls).toHaveLength(0);

			consoleSpy.mockRestore();
		});

	describe('Circuit Breaker Functionality', () => {
		test('activates on HTTP 502 Bad Gateway', async () => {
			vi.useRealTimers();
			_resetEmbeddingCircuitBreaker();
			const mockError = Object.assign(new Error('Bad Gateway'), {
				response: { status: 502, statusText: 'Bad Gateway', data: {} }
			});
			mockOpenAIClient.embeddings.create.mockRejectedValueOnce(mockError);
			// #249/#2167: Mock enough failures to exhaust withRetry (1 initial + 2 retries)
			mockOpenAIClient.embeddings.create.mockRejectedValueOnce(mockError);
			mockOpenAIClient.embeddings.create.mockRejectedValueOnce(mockError);

			const result = await searchTasksByContentTool.handler({
				search_query: 'test circuit breaker 502',
				workspace: 'd:	est'
			}, makeCache(), mockEnsureCache, defaultFallback);

			expect(result.isError).toBe(false);
			expect(result.content[0].text).toContain('fallback_text_search');
		});

		test('activates on HTTP 503 Service Unavailable', async () => {
			vi.useRealTimers();
			_resetEmbeddingCircuitBreaker();
			const mockError = Object.assign(new Error('Service Unavailable'), {
				response: { status: 503, statusText: 'Service Unavailable', data: {} }
			});
			mockOpenAIClient.embeddings.create.mockRejectedValueOnce(mockError);
			// #249/#2167: Mock enough failures to exhaust withRetry (1 initial + 2 retries)
			mockOpenAIClient.embeddings.create.mockRejectedValueOnce(mockError);
			mockOpenAIClient.embeddings.create.mockRejectedValueOnce(mockError);

			const result = await searchTasksByContentTool.handler({
				search_query: 'test circuit breaker 503',
				workspace: 'd:	est'
			}, makeCache(), mockEnsureCache, defaultFallback);

			expect(result.isError).toBe(false);
			expect(result.content[0].text).toContain('fallback_text_search');
		});

		test('activates on HTTP 504 Gateway Timeout', async () => {
			vi.useRealTimers();
			_resetEmbeddingCircuitBreaker();
			const mockError = Object.assign(new Error('Gateway Timeout'), {
				response: { status: 504, statusText: 'Gateway Timeout', data: {} }
			});
			mockOpenAIClient.embeddings.create.mockRejectedValueOnce(mockError);
			// #249/#2167: Mock enough failures to exhaust withRetry (1 initial + 2 retries)
			mockOpenAIClient.embeddings.create.mockRejectedValueOnce(mockError);
			mockOpenAIClient.embeddings.create.mockRejectedValueOnce(mockError);

			const result = await searchTasksByContentTool.handler({
				search_query: 'test circuit breaker 504',
				workspace: 'd:	est'
			}, makeCache(), mockEnsureCache, defaultFallback);

			expect(result.isError).toBe(false);
			expect(result.content[0].text).toContain('fallback_text_search');
		});

		test('does NOT activate on HTTP 400 Bad Request', async () => {
			vi.useRealTimers();
			_resetEmbeddingCircuitBreaker();

			const { searchTasksByContentTool } = await import('../search-semantic.tool.js');

			const mockError = Object.assign(new Error('Bad Request'), {
				response: { status: 400, statusText: 'Bad Request', data: {} }
			});
			mockOpenAIClient.embeddings.create.mockRejectedValueOnce(mockError);

			// First call — 400 error triggers fallback but should NOT activate circuit breaker
			const result = await searchTasksByContentTool.handler({
				search_query: 'test circuit breaker 400',
				workspace: 'd:\\test'
			}, makeCache(), mockEnsureCache, defaultFallback);

			// Fallback still works (isError: false) — 400 is handled gracefully
			expect(result.isError).toBe(false);

			// Verify circuit breaker NOT activated: second call should still hit the API
			mockOpenAIClient.embeddings.create.mockResolvedValueOnce({
				data: [{ embedding: new Array(1536).fill(0.1) }]
			});
			mockQdrantClient.query.mockResolvedValueOnce([]);

			await searchTasksByContentTool.handler({
				search_query: 'test after 400',
				workspace: 'd:\\test'
			}, makeCache(), mockEnsureCache, defaultFallback);

			// API was called twice (not blocked by circuit breaker)
			expect(mockOpenAIClient.embeddings.create).toHaveBeenCalledTimes(2);
		});

		test('prevents repeated calls when circuit breaker active', async () => {
			vi.useRealTimers();
			_resetEmbeddingCircuitBreaker();
			const mockError = Object.assign(new Error('Service Unavailable'), {
				response: { status: 503, statusText: 'Service Unavailable', data: {} }
			});
			mockOpenAIClient.embeddings.create.mockRejectedValueOnce(mockError);
			// #249/#2167: Mock enough failures to exhaust withRetry (1 initial + 2 retries)
			mockOpenAIClient.embeddings.create.mockRejectedValueOnce(mockError);
			mockOpenAIClient.embeddings.create.mockRejectedValueOnce(mockError);

			// First call - triggers circuit breaker
			await searchTasksByContentTool.handler({
				search_query: 'trigger breaker',
				workspace: 'd:	est'
			}, makeCache(), mockEnsureCache, defaultFallback);

			// Second call - should use fallback without calling API
			const result = await searchTasksByContentTool.handler({
				search_query: 'use fallback',
				workspace: 'd:	est'
			}, makeCache(), mockEnsureCache, defaultFallback);

			expect(result.isError).toBe(false);
			expect(mockOpenAIClient.embeddings.create).toHaveBeenCalledTimes(3);
		});

		test('resets after TTL expires', async () => {
			vi.useFakeTimers();
			_resetEmbeddingCircuitBreaker();
			const mockError = Object.assign(new Error('Service Unavailable'), {
				response: { status: 503, statusText: 'Service Unavailable', data: {} }
			});
			// #249/#2167: Mock enough failures to exhaust withRetry (1 initial + 2 retries)
			mockOpenAIClient.embeddings.create.mockRejectedValueOnce(mockError);
			mockOpenAIClient.embeddings.create.mockRejectedValueOnce(mockError);
			mockOpenAIClient.embeddings.create.mockRejectedValueOnce(mockError);

			// Trigger circuit breaker - withRetry setTimeout backoff needs fake timer advance
			const handlerPromise = searchTasksByContentTool.handler({
				search_query: 'trigger',
				workspace: 'd:	test'
			}, makeCache(), mockEnsureCache, defaultFallback);
			// Run all pending timers (withRetry backoff + nested async)
			await vi.runAllTimersAsync();
			await handlerPromise;

			// Advance past TTL (default 300000ms)
			vi.advanceTimersByTime(310000);

			// Mock success for post-TTL call
			mockOpenAIClient.embeddings.create.mockResolvedValueOnce({
				data: [{ embedding: new Array(1536).fill(0.1) }]
			});
			mockQdrantClient.query.mockResolvedValueOnce([]);

			// Should attempt API call again
			const result = await searchTasksByContentTool.handler({
				search_query: 'retry after TTL',
				workspace: 'd:	test'
			}, makeCache(), mockEnsureCache, defaultFallback);

			// 3 failures (exhausted retry) + 1 success (post-TTL)
			expect(mockOpenAIClient.embeddings.create).toHaveBeenCalledTimes(4);
		});
		test('logs warning when circuit breaker active', async () => {
			vi.useRealTimers();
			_resetEmbeddingCircuitBreaker();

			const consoleSpy = vi.spyOn(console, 'warn');

			const mockError = Object.assign(new Error('Service Unavailable'), {
				response: { status: 503, statusText: 'Service Unavailable', data: {} }
			});
			mockOpenAIClient.embeddings.create.mockRejectedValueOnce(mockError);

			// #249/#2167: Mock enough failures to exhaust withRetry (1 initial + 2 retries)
			mockOpenAIClient.embeddings.create.mockRejectedValueOnce(mockError);
			mockOpenAIClient.embeddings.create.mockRejectedValueOnce(mockError);
			// Trigger circuit breaker
			await searchTasksByContentTool.handler({
				search_query: 'trigger',
				workspace: 'd:	est'
			}, makeCache(), mockEnsureCache, defaultFallback);

			// Make second call - should log warning
			await searchTasksByContentTool.handler({
				search_query: 'check warning',
				workspace: 'd:	est'
			}, makeCache(), mockEnsureCache, defaultFallback);

			const logCalls = consoleSpy.mock.calls.filter(
				call => typeof call[0] === 'string' && call[0].includes('circuit breaker active')
			);
			expect(logCalls.length).toBeGreaterThan(0);

			consoleSpy.mockRestore();
		});

		describe('#1496: Fallback observability metadata', () => {
			test('circuit breaker fallback includes fallback_used + fallback_reason', async () => {
				vi.useRealTimers();
				_resetEmbeddingCircuitBreaker();
				// Trigger circuit breaker with 503
				const mockError = Object.assign(new Error('Service Unavailable'), {
					response: { status: 503, statusText: 'Service Unavailable', data: {} }
				});
				mockOpenAIClient.embeddings.create.mockRejectedValueOnce(mockError);
				mockOpenAIClient.embeddings.create.mockRejectedValueOnce(mockError);
				mockOpenAIClient.embeddings.create.mockRejectedValueOnce(mockError);

				// First call: triggers circuit breaker -> fallback with embedding_api_error
				const result = await searchTasksByContentTool.handler({
					search_query: 'trigger breaker for metadata',
					workspace: 'd:	est',
				}, makeCache(), mockEnsureCache, defaultFallback);

				const parsed = JSON.parse(getTextContent(result));
				expect(parsed.fallback_used).toBe(true);
				expect(parsed.fallback_reason).toBe('embedding_api_error');
				expect(parsed.original_search_mode).toBe('semantic');
				expect(parsed.actual_search_mode).toBe('text');

				// Second call: circuit breaker active -> embedding_circuit_breaker_active
				const result2 = await searchTasksByContentTool.handler({
					search_query: 'breaker active fallback',
					workspace: 'd:	est',
				}, makeCache(), mockEnsureCache, defaultFallback);

				// #5823: the short-circuit leads with the readable banner, so the payload
				// is located as a JSON block, not assumed to be content[0].
				expect(getTextContent(result2)).toMatch(/SEMANTIC DEGRADED/);
				const parsed2 = getJsonPayload(result2);
				expect(parsed2.fallback_used).toBe(true);
				expect(parsed2.fallback_reason).toBe('embedding_circuit_breaker_active');
				expect(parsed2.original_search_mode).toBe('semantic');
				expect(parsed2.actual_search_mode).toBe('text');
				expect(parsed2.semantic_degraded).toBe(true);
			});

			test('timeout error sets fallback_reason to embedding_timeout', async () => {
				vi.useRealTimers();
				_resetEmbeddingCircuitBreaker();

				const { searchTasksByContentTool } = await import('../search-semantic.tool.js');

				const timeoutError = Object.assign(new Error('This operation was aborted'), {
					code: 'UND_ERR_CONNECT_TIMEOUT'
				});
				mockOpenAIClient.embeddings.create.mockRejectedValueOnce(timeoutError);
				mockOpenAIClient.embeddings.create.mockRejectedValueOnce(timeoutError);
				mockOpenAIClient.embeddings.create.mockRejectedValueOnce(timeoutError);

				const result = await searchTasksByContentTool.handler({
					search_query: 'timeout test',
					workspace: 'd:	est',
				}, makeCache(), mockEnsureCache, defaultFallback);

				const parsed = JSON.parse(getTextContent(result));
				expect(parsed.fallback_used).toBe(true);
				expect(parsed.fallback_reason).toBe('embedding_timeout');
				expect(parsed.actual_search_mode).toBe('text');
			});

			test('enriches a fallback payload that is not the first block, without erasing the warning', async () => {
				vi.useRealTimers();
				_resetEmbeddingCircuitBreaker();
				const warningFirstFallback = vi.fn().mockResolvedValue({
					content: [
						{ type: 'text', text: 'Filters chunk_type are NOT APPLIED in text fallback mode.' },
						{ type: 'text', text: JSON.stringify({ results: [], searchType: 'text' }) },
					],
				});
				const err = Object.assign(new Error('Service Unavailable'), {
					response: { status: 503, statusText: 'Service Unavailable', data: {} }
				});
				mockOpenAIClient.embeddings.create.mockRejectedValueOnce(err);
				mockOpenAIClient.embeddings.create.mockRejectedValueOnce(err);
				mockOpenAIClient.embeddings.create.mockRejectedValueOnce(err);

				const result = await searchTasksByContentTool.handler({
					search_query: 'warning then payload',
				}, makeCache(), mockEnsureCache, warningFirstFallback);

				expect(result.content).toHaveLength(2);
				expect((result.content[0] as any).text).toContain('NOT APPLIED');
				const parsed = JSON.parse((result.content[1] as any).text);
				expect(parsed.fallback_used).toBe(true);
				expect(parsed.actual_search_mode).toBe('text');
			});

			test('successful semantic search has fallback_used=false', async () => {
				mockOpenAIClient.embeddings.create.mockResolvedValueOnce({
					data: [{ embedding: new Array(1536).fill(0.1) }]
				});
				mockQdrantClient.query.mockResolvedValueOnce([]);

				const result = await searchTasksByContentTool.handler({
					search_query: 'semantic success test',
					workspace: 'd:	est',
				}, makeCache(), mockEnsureCache, defaultFallback);

				expect(result.isError).toBe(false);
				const parsed = JSON.parse(getTextContent(result));
				expect(parsed.fallback_used).toBe(false);
				expect(parsed.original_search_mode).toBe('semantic');
				expect(parsed.actual_search_mode).toBe('semantic');
				expect(parsed).not.toHaveProperty('fallback_reason');
			});
		});

		// ============================================================
		// #5823: a semantic search that degrades to text says so FIRST.
		// Measured on 4 calls (roo-extensions#5564): `fallback_used: true`
		// buried in a JSON block whose results were [] — the caller read
		// "0 results" as an answer. The Qdrant breaker short-circuit led
		// with its banner (#4880); the embedding one returned the bare
		// payload, and the roosync_search dispatcher passes a non-error
		// result through untouched.
		// ============================================================

		describe('#5823: the embedding-breaker short-circuit leads with the readable banner', () => {
			const unavailable = () => Object.assign(new Error('Service Unavailable'), {
				response: { status: 503, statusText: 'Service Unavailable', data: {} }
			});
			const emptyTextPage = {
				success: true, results: [] as unknown[], searchType: 'text', totalFound: 0,
				metadata: { tasks_examined: 1200, content_searched_tasks: 0 }
			};

			/** Arms the embedding breaker through three 503s (exhausts withRetry). */
			const armEmbeddingBreaker = async () => {
				_resetEmbeddingCircuitBreaker();
				mockOpenAIClient.embeddings.create.mockRejectedValueOnce(unavailable());
				mockOpenAIClient.embeddings.create.mockRejectedValueOnce(unavailable());
				mockOpenAIClient.embeddings.create.mockRejectedValueOnce(unavailable());
				await searchTasksByContentTool.handler(
					{ search_query: 'arm the embedding breaker' },
					makeCache(), mockEnsureCache, defaultFallback
				);
				mockOpenAIClient.embeddings.create.mockClear();
			};

			beforeEach(() => {
				vi.useRealTimers();
				// The classifier may probe the backend on some shapes: keep hermetic.
				vi.stubGlobal('fetch', vi.fn(async () => ({
					ok: true, status: 200, json: async () => ({ result: { collections: [{ name: 'c' }] } })
				})));
			});

			afterEach(() => {
				vi.unstubAllGlobals();
			});

			test('unit: banner first, then a payload that says degraded — never a bare 0-result text page', async () => {
				await armEmbeddingBreaker();
				const emptyFallback = vi.fn(async () => ({
					content: [{ type: 'text', text: JSON.stringify(emptyTextPage) }]
				}));

				const result = await searchTasksByContentTool.handler(
					{ search_query: 'inbox cache empty degraded pg failure silent messages' },
					makeCache(), mockEnsureCache, emptyFallback
				);

				// The search was NOT attempted: no embedding call on the short-circuit.
				expect(mockOpenAIClient.embeddings.create).not.toHaveBeenCalled();
				expect(result.isError).toBeFalsy();

				const first = getTextContent(result);
				expect(first).toMatch(/⚠️ SEMANTIC DEGRADED/);
				expect(first).toMatch(/embedding backend/);
				expect(first).toMatch(/NOT attempted/);
				expect(first).toMatch(/\d+s remaining/);
				// 0 results from text mode is not absence — said in the banner, not inferred.
				expect(first).toMatch(/NOT evidence of absence/);
				expect(first).not.toMatch(/qdrant/i);

				const payload = getJsonPayload(result);
				expect(payload.results).toEqual([]);
				expect(payload.totalFound).toBe(0);
				expect(payload.fallback_used).toBe(true);
				expect(payload.fallback_reason).toBe('embedding_circuit_breaker_active');
				expect(payload.semantic_degraded).toBe(true);
				expect(payload.circuit_open).toBe(true);
				expect(payload.circuit_component).toBe('embedding');
				expect(typeof payload.circuit_remaining_ms).toBe('number');
				expect(payload.circuit_remaining_ms).toBeGreaterThan(0);
			});

			test('end to end: roosync_search(action:"semantic") is never a silent text fallback', async () => {
				const { handleRooSyncSearch } = await import('../roosync-search.tool.js');
				mockFallbackHandler.mockResolvedValue({
					content: [{ type: 'text', text: JSON.stringify(emptyTextPage) }]
				});

				// First agent-facing call: the backend fails after retry — the
				// dispatcher's own fallback (banner + payload) and the breaker arms.
				mockOpenAIClient.embeddings.create.mockRejectedValueOnce(unavailable());
				mockOpenAIClient.embeddings.create.mockRejectedValueOnce(unavailable());
				mockOpenAIClient.embeddings.create.mockRejectedValueOnce(unavailable());
				const failing = await handleRooSyncSearch(
					{ action: 'semantic', search_query: 'arm the breaker', workspace: '*' },
					makeCache(), mockEnsureCache, mockFallbackHandler, async () => ({ content: [] })
				);
				expect(getTextContent(failing)).toMatch(/SEMANTIC DEGRADED/);
				mockOpenAIClient.embeddings.create.mockClear();

				// Second call, the shape of the 4 MISS of roo-extensions#5564: a
				// semantic-style query, narrow filters, and a text cache that holds
				// no message content. Before the fix this returned ONE block — the
				// bare `{ results: [], fallback_used: true }` JSON.
				const result = await handleRooSyncSearch(
					{
						action: 'semantic',
						search_query: 'inbox cache empty degraded pg failure silent messages',
						workspace: '*',
						source: 'claude-code',
						chunk_type: 'message_exchange',
						role: 'assistant',
						start_date: '2026-11-24',
						exclude_tool_results: true,
						max_results: 8
					},
					makeCache(), mockEnsureCache, mockFallbackHandler, async () => ({ content: [] })
				);

				expect(mockOpenAIClient.embeddings.create).not.toHaveBeenCalled();
				expect(result.isError).toBeFalsy();
				const first = getTextContent(result);
				expect(first).toMatch(/⚠️ SEMANTIC DEGRADED/);
				expect(first).toMatch(/embedding backend/);
				expect(first).toMatch(/NOT attempted/);
				expect(first).toMatch(/NOT evidence of absence/);

				const payload = getJsonPayload(result);
				expect(payload.results).toEqual([]);
				expect(payload.searchType).toBe('text');
				expect(payload.fallback_used).toBe(true);
				expect(payload.fallback_reason).toBe('embedding_circuit_breaker_active');
				expect(payload.semantic_degraded).toBe(true);
				expect(payload.original_search_mode).toBe('semantic');
				expect(payload.actual_search_mode).toBe('text');
			});
		});

		// ============================================================
		// #2634: Circuit breaker reset mechanism
		// ============================================================

		describe('#2634: circuit breaker reset', () => {
			test('reset_circuit_breaker=true resets the breaker and returns success', async () => {
				// First, arm the circuit breaker by simulating a failure
				mockOpenAIClient.embeddings.create.mockRejectedValueOnce(
					new Error('Service Unavailable')
				);
				mockOpenAIClient.embeddings.create.mockRejectedValueOnce(
					new Error('Service Unavailable')
				);
				mockOpenAIClient.embeddings.create.mockRejectedValueOnce(
					new Error('Service Unavailable')
				);

				// Normal search should hit the breaker (exhausts retries)
				await searchTasksByContentTool.handler(
					{ search_query: 'test', workspace: 'test' },
					makeCache(),
					mockEnsureCache,
					defaultFallback
				);

				// Now reset the breaker
				const resetResult = await searchTasksByContentTool.handler(
					{ search_query: 'test', reset_circuit_breaker: true },
					makeCache(),
					mockEnsureCache,
					defaultFallback
				);

				expect(resetResult.isError).toBe(false);
				const parsed = JSON.parse(getTextContent(resetResult));
				expect(parsed.circuit_breaker_reset).toBe(true);
				expect(parsed.was_armed).toBe(true);
				expect(parsed.message).toContain('reset');
			});

			test('reset_circuit_breaker=true when breaker is not armed returns was_armed=false', async () => {
				_resetEmbeddingCircuitBreaker();

				const resetResult = await searchTasksByContentTool.handler(
					{ search_query: 'test', reset_circuit_breaker: true },
					makeCache(),
					mockEnsureCache,
					defaultFallback
				);

				expect(resetResult.isError).toBe(false);
				const parsed = JSON.parse(getTextContent(resetResult));
				expect(parsed.circuit_breaker_reset).toBe(true);
				expect(parsed.was_armed).toBe(false);
				expect(parsed.message).toContain('reset');
			});

			test('reset_circuit_breaker=true clears query embedding cache', async () => {
				// Populate the cache with an embedding
				mockOpenAIClient.embeddings.create.mockResolvedValueOnce({
					data: [{ embedding: [0.1, 0.2] }]
				});

				// Make a normal search to populate the cache
				mockQdrantClient.query.mockResolvedValueOnce([]);
				await searchTasksByContentTool.handler(
					{ search_query: 'cached query' },
					makeCache(),
					mockEnsureCache,
					defaultFallback
				);

				// Cache should be used on next call with same query
				mockQdrantClient.query.mockResolvedValueOnce([]);
				mockOpenAIClient.embeddings.create.mockClear();
				await searchTasksByContentTool.handler(
					{ search_query: 'cached query' },
					makeCache(),
					mockEnsureCache,
					defaultFallback
				);

				// Embedding API should not be called (cache hit)
				expect(mockOpenAIClient.embeddings.create).not.toHaveBeenCalled();

				// Reset the breaker (and cache)
				await searchTasksByContentTool.handler(
					{ search_query: 'test', reset_circuit_breaker: true },
					makeCache(),
					mockEnsureCache,
					defaultFallback
				);

				// Now the cache should be cleared, so next search should re-embed
				mockOpenAIClient.embeddings.create.mockResolvedValueOnce({
					data: [{ embedding: [0.1, 0.2] }]
				});
				mockQdrantClient.query.mockResolvedValueOnce([]);
				await searchTasksByContentTool.handler(
					{ search_query: 'cached query' },
					makeCache(),
					mockEnsureCache,
					defaultFallback
				);

				// Embedding API should be called (cache was cleared)
				expect(mockOpenAIClient.embeddings.create).toHaveBeenCalled();
			});

			test('reset_circuit_breaker=true returns response without attempting search', async () => {
				// Set up mocks for a normal search
				mockOpenAIClient.embeddings.create.mockResolvedValueOnce({
					data: [{ embedding: [0.1, 0.2] }]
				});

				// Call with reset_circuit_breaker=true
				const resetResult = await searchTasksByContentTool.handler(
					{ search_query: 'test query', reset_circuit_breaker: true },
					makeCache(),
					mockEnsureCache,
					defaultFallback
				);

				// Should return reset response
				const parsed = JSON.parse(getTextContent(resetResult));
				expect(parsed.circuit_breaker_reset).toBe(true);

				// Should NOT attempt to embed or search
				expect(mockOpenAIClient.embeddings.create).not.toHaveBeenCalled();
				expect(mockQdrantClient.query).not.toHaveBeenCalled();
			});

			test('reset_circuit_breaker=true also resets the Qdrant write breaker (dual recovery surface)', async () => {
				_resetEmbeddingCircuitBreaker();

				const resetResult = await searchTasksByContentTool.handler(
					{ search_query: 'test', reset_circuit_breaker: true },
					makeCache(),
					mockEnsureCache,
					defaultFallback
				);

				expect(resetResult.isError).toBe(false);
				const parsed = JSON.parse(getTextContent(resetResult));
				// #2634: the response reports BOTH recovery surfaces — the embedding-API breaker
				// (search) and the VectorIndexer write breaker (indexing). This proves the second
				// surface is actually wired (not just the search breaker from the original PR).
				expect(parsed.embedding_api_breaker).toBeDefined();
				expect(typeof parsed.embedding_api_breaker.was_armed).toBe('boolean');
				expect(parsed.write_breaker).toBeDefined();
				expect(typeof parsed.write_breaker.was_armed).toBe('boolean');
				expect(parsed.write_breaker.previous_state).toBeDefined();
			});
		});

		// ============================================================
		// #4880: per-component circuit breaker
		// A Qdrant 5xx/timeout used to arm the EMBEDDING breaker, so a stalled
		// vector store made every semantic search answer `embedding_circuit_breaker_active`
		// for 5 minutes — the wrong component named. The load shedding stays; the
		// breaker (and its reason) now names the component that actually failed.
		// ============================================================

		describe('#4880: per-component search circuit breaker', () => {
			// The error classifier probes Qdrant's /healthz (and sometimes a light
			// POST) on a search-stage timeout: keep every test hermetic.
			const mockFetchHealth = vi.fn(async () => ({
				ok: true,
				status: 200,
				json: async () => ({ result: { collections: [{ name: 'c' }] } })
			}));

			const runSearch = (query: string) => searchTasksByContentTool.handler(
				{ search_query: query, workspace: 'roo-extensions' },
				makeCache(),
				mockEnsureCache,
				defaultFallback
			);

			// #1892: with the aligned client, a timed-out vector query is NOT retried
			// (no backoff timers), which keeps these tests fast and deterministic.
			const qdrantTimeout = () => new Error('This operation was aborted');

			beforeEach(() => {
				vi.stubGlobal('fetch', mockFetchHealth);
			});

			afterEach(() => {
				vi.unstubAllGlobals();
				delete process.env.SEARCH_BREAKER_PER_COMPONENT;
			});

			test('a Qdrant timeout arms the QDRANT breaker: second call not attempted, names qdrant', async () => {
				vi.useRealTimers();
				_resetEmbeddingCircuitBreaker();
				mockOpenAIClient.embeddings.create.mockResolvedValueOnce({
					data: [{ embedding: new Array(1536).fill(0.1) }]
				});
				mockQdrantClient.query.mockRejectedValueOnce(qdrantTimeout());

				// First call: the Qdrant search times out -> text fallback.
				await runSearch('qdrant timeout trigger');

				// Second call: load shedding — the search is not attempted at all.
				const result = await runSearch('qdrant timeout repeat');
				const payload = getJsonPayload(result);

				expect(payload.fallback_reason).toBe('qdrant_circuit_breaker_active');
				expect(payload.fallback_reason).not.toContain('embedding');
				expect(payload.circuit_open).toBe(true);
				expect(payload.circuit_component).toBe('qdrant');
				expect(typeof payload.circuit_remaining_ms).toBe('number');
				expect(payload.circuit_remaining_ms).toBeGreaterThan(0);
				// The readable banner leads (#4287) and says the search was NOT attempted.
				expect(getTextContent(result)).toContain('qdrant');
				expect(getTextContent(result)).toContain('NOT attempted');
				expect(getTextContent(result)).toMatch(/\d+s remaining/);
				// The Qdrant query ran once only (first call).
				expect(mockQdrantClient.query).toHaveBeenCalledTimes(1);
			});

			test('the FIRST failing call names qdrant too (qdrant_timeout, not embedding_timeout)', async () => {
				vi.useRealTimers();
				_resetEmbeddingCircuitBreaker();
				mockOpenAIClient.embeddings.create.mockResolvedValueOnce({
					data: [{ embedding: new Array(1536).fill(0.1) }]
				});
				mockQdrantClient.query.mockRejectedValueOnce(qdrantTimeout());

				const payload = getJsonPayload(await runSearch('qdrant first failure label'));

				expect(payload.fallback_reason).toBe('qdrant_timeout');
				expect(payload).not.toHaveProperty('circuit_open');
			});

			test('kill switch =0 keeps the legacy first-call label (embedding_timeout)', async () => {
				vi.useRealTimers();
				_resetEmbeddingCircuitBreaker();
				process.env.SEARCH_BREAKER_PER_COMPONENT = '0';
				mockOpenAIClient.embeddings.create.mockResolvedValueOnce({
					data: [{ embedding: new Array(1536).fill(0.1) }]
				});
				mockQdrantClient.query.mockRejectedValueOnce(qdrantTimeout());

				const payload = getJsonPayload(await runSearch('qdrant first failure legacy label'));

				expect(payload.fallback_reason).toBe('embedding_timeout');
			});

			// #4880: the PRODUCTION shape since ms#1892 — the server budget (30 s) fires
			// before the client abort (35 s), so the JS client throws a bare
			// "Internal Server Error" with status 500 and the reason only in
			// data.status.error (same shape as search-error-classifier.test.ts).
			const qdrantServerError = (reason: string) => Object.assign(new Error('Internal Server Error'), {
				status: 500,
				data: { status: { error: reason } }
			});
			const SERVER_TIMEOUT_REASON = "Service internal error: 1 of 1 read operations failed:\n  Timeout error: Operation 'Search' timed out";

			test('a SERVER-side Qdrant timeout (500, reason in data.status.error) arms the qdrant breaker as qdrant_timeout', async () => {
				vi.useRealTimers();
				_resetEmbeddingCircuitBreaker();
				mockOpenAIClient.embeddings.create.mockResolvedValueOnce({
					data: [{ embedding: new Array(1536).fill(0.1) }]
				});
				mockQdrantClient.query.mockRejectedValueOnce(qdrantServerError(SERVER_TIMEOUT_REASON));

				const first = getJsonPayload(await runSearch('qdrant server timeout first'));
				expect(first.fallback_reason).toBe('qdrant_timeout');

				const second = getJsonPayload(await runSearch('qdrant server timeout repeat'));
				expect(second.fallback_reason).toBe('qdrant_circuit_breaker_active');
				expect(second.circuit_component).toBe('qdrant');
				// Not retried (the budget was spent) and not re-attempted while open.
				expect(mockQdrantClient.query).toHaveBeenCalledTimes(1);
			});

			test('a Qdrant 500 that is NOT a timeout arms the qdrant breaker as qdrant_api_error', async () => {
				vi.useRealTimers();
				_resetEmbeddingCircuitBreaker();
				mockOpenAIClient.embeddings.create.mockResolvedValueOnce({
					data: [{ embedding: new Array(1536).fill(0.1) }]
				});
				mockQdrantClient.query.mockRejectedValueOnce(qdrantServerError('Service internal error: segment is not ready'));

				const first = getJsonPayload(await runSearch('qdrant server error first'));
				expect(first.fallback_reason).toBe('qdrant_api_error');

				const second = getJsonPayload(await runSearch('qdrant server error repeat'));
				expect(second.fallback_reason).toBe('qdrant_circuit_breaker_active');
				expect(mockQdrantClient.query).toHaveBeenCalledTimes(1);
			});

			test('kill switch =0 keeps the pre-#4880 message-only reading of the server-timeout shape', async () => {
				vi.useRealTimers();
				_resetEmbeddingCircuitBreaker();
				process.env.SEARCH_BREAKER_PER_COMPONENT = '0';
				mockOpenAIClient.embeddings.create
					.mockResolvedValueOnce({ data: [{ embedding: new Array(1536).fill(0.1) }] })
					.mockResolvedValueOnce({ data: [{ embedding: new Array(1536).fill(0.1) }] });
				mockQdrantClient.query.mockRejectedValueOnce(qdrantServerError(SERVER_TIMEOUT_REASON));

				const first = getJsonPayload(await runSearch('legacy server timeout first'));
				expect(first.fallback_reason).toBe('embedding_api_error');

				// Legacy: the bare message trips no breaker, so the next call searches again.
				await runSearch('legacy server timeout repeat');
				expect(mockQdrantClient.query).toHaveBeenCalledTimes(2);
			});

			test('an embedding failure still arms the EMBEDDING breaker, reason unchanged', async () => {
				vi.useFakeTimers();
				_resetEmbeddingCircuitBreaker();
				const mockError = Object.assign(new Error('Service Unavailable'), {
					response: { status: 503, statusText: 'Service Unavailable', data: {} }
				});
				// #249/#2167: exhaust withRetry (1 initial + 2 retries).
				mockOpenAIClient.embeddings.create.mockRejectedValueOnce(mockError);
				mockOpenAIClient.embeddings.create.mockRejectedValueOnce(mockError);
				mockOpenAIClient.embeddings.create.mockRejectedValueOnce(mockError);

				const first = runSearch('embedding breaker trigger');
				await vi.runAllTimersAsync();
				await first;

				const result = await runSearch('embedding breaker repeat');
				const payload = getJsonPayload(result);

				expect(payload.fallback_reason).toBe('embedding_circuit_breaker_active');
				expect(payload.circuit_open).toBe(true);
				expect(payload.circuit_component).toBe('embedding');
				// The Qdrant search was never reached in either call.
				expect(mockQdrantClient.query).not.toHaveBeenCalled();
			});

			// #5707: with a breaker open, `max_results: 3` came back as 216 results (102 KB):
			// the short-circuit passed the query and the workspace only.
			const fullArgs = {
				search_query: 'bounded query', workspace: 'roo-extensions', max_results: 3, offset: 6,
				source: 'claude-code' as const, start_date: '2026-12-01', end_date: '2026-12-23',
				has_errors: true, role: 'user' as const
			};
			const textModeArgs = {
				query: 'bounded query', workspace: 'roo-extensions', max_results: 3, offset: 6,
				source: 'claude-code', start_date: '2026-12-01', end_date: '2026-12-23',
				has_errors: true, filters_requested: true
			};
			const runFull = () => searchTasksByContentTool.handler(fullArgs, makeCache(), mockEnsureCache, defaultFallback);

			test('#5707: an open QDRANT breaker keeps every argument of the caller', async () => {
				vi.useRealTimers();
				_resetEmbeddingCircuitBreaker();
				mockOpenAIClient.embeddings.create.mockResolvedValueOnce({
					data: [{ embedding: new Array(1536).fill(0.1) }]
				});
				mockQdrantClient.query.mockRejectedValueOnce(qdrantTimeout());

				// First call: the search fails. Second call: it is not attempted.
				await runFull();
				expect(defaultFallback).toHaveBeenLastCalledWith(textModeArgs, expect.any(Map));
				const payload = getJsonPayload(await runFull());
				expect(payload.fallback_reason).toBe('qdrant_circuit_breaker_active');
				expect(defaultFallback).toHaveBeenCalledTimes(2);
				expect(defaultFallback).toHaveBeenLastCalledWith(textModeArgs, expect.any(Map));
			});

			test('#5707: an open EMBEDDING breaker keeps every argument of the caller', async () => {
				vi.useFakeTimers();
				_resetEmbeddingCircuitBreaker();
				mockOpenAIClient.embeddings.create.mockRejectedValue(Object.assign(new Error('Service Unavailable'), {
					response: { status: 503, statusText: 'Service Unavailable', data: {} }
				}));

				const first = runFull();
				await vi.runAllTimersAsync();
				await first;
				const payload = getJsonPayload(await runFull());
				expect(payload.fallback_reason).toBe('embedding_circuit_breaker_active');
				expect(defaultFallback).toHaveBeenLastCalledWith(textModeArgs, expect.any(Map));
			});

			test('the Qdrant breaker stops blocking after its TTL', async () => {
				vi.useFakeTimers();
				_resetEmbeddingCircuitBreaker();
				mockOpenAIClient.embeddings.create.mockResolvedValue({
					data: [{ embedding: new Array(1536).fill(0.1) }]
				});
				mockQdrantClient.query.mockRejectedValueOnce(qdrantTimeout());

				const first = runSearch('qdrant ttl trigger');
				await vi.runAllTimersAsync();
				await first;

				// Default TTL is 300 s — advance past it.
				vi.advanceTimersByTime(310000);

				mockQdrantClient.query.mockResolvedValueOnce({ points: [] });
				const result = await runSearch('qdrant ttl expired');

				// The search was attempted again and succeeded semantically.
				expect(mockQdrantClient.query).toHaveBeenCalledTimes(2);
				const payload = getJsonPayload(result);
				expect(payload.fallback_used).toBe(false);
				expect(payload).not.toHaveProperty('circuit_open');
			});

			test('reset_circuit_breaker clears the QDRANT breaker too', async () => {
				vi.useRealTimers();
				_resetEmbeddingCircuitBreaker();
				mockOpenAIClient.embeddings.create.mockResolvedValueOnce({
					data: [{ embedding: new Array(1536).fill(0.1) }]
				});
				mockQdrantClient.query.mockRejectedValueOnce(qdrantTimeout());

				// Arm the Qdrant breaker.
				await runSearch('reset trigger');

				const resetResult = await searchTasksByContentTool.handler(
					{ search_query: 'test', reset_circuit_breaker: true },
					makeCache(),
					mockEnsureCache,
					defaultFallback
				);
				const parsedReset = JSON.parse(getTextContent(resetResult));
				expect(parsedReset.qdrant_search_breaker).toBeDefined();
				expect(parsedReset.qdrant_search_breaker.was_armed).toBe(true);
				expect(parsedReset.was_armed).toBe(true);

				// The next search reaches Qdrant again.
				mockOpenAIClient.embeddings.create.mockResolvedValueOnce({
					data: [{ embedding: new Array(1536).fill(0.1) }]
				});
				mockQdrantClient.query.mockResolvedValueOnce({ points: [] });
				await runSearch('after reset');

				expect(mockQdrantClient.query).toHaveBeenCalledTimes(2);
			});

			test('kill switch SEARCH_BREAKER_PER_COMPONENT=0 restores the legacy embedding-breaker arming', async () => {
				vi.useRealTimers();
				process.env.SEARCH_BREAKER_PER_COMPONENT = '0';
				_resetEmbeddingCircuitBreaker();
				mockOpenAIClient.embeddings.create.mockResolvedValueOnce({
					data: [{ embedding: new Array(1536).fill(0.1) }]
				});
				mockQdrantClient.query.mockRejectedValueOnce(qdrantTimeout());

				// First call: a QDRANT timeout, legacy arming.
				await runSearch('legacy trigger');

				const result = await runSearch('legacy repeat');
				const payload = getJsonPayload(result);

				// Today's behaviour exactly: the EMBEDDING breaker is armed.
				expect(payload.fallback_reason).toBe('embedding_circuit_breaker_active');
				expect(payload.circuit_component).toBe('embedding');
				expect(mockQdrantClient.query).toHaveBeenCalledTimes(1);
			});
		});
	});
});
});

// ============================================================
// #2609 V3 — result quality: coherent passage (rubric (a)),
// drill-down handle (b), adjacent-turn context (c).
// The Epic's target: "the result is exploitable without
// re-opening a grep".
// ============================================================
describe('#2609 V3 result quality', () => {
	beforeEach(() => {
		mockOpenAIClient.embeddings.create.mockResolvedValue({ data: [{ embedding: [0.1] }] });
		mockUnifiedStoreReader.isNull.mockReturnValue(true);
		mockQdrantClient.scroll.mockReset();
		delete process.env.SEARCH_CONTEXT_EXPANSION;
	});

	test('extractSnippet: window boundaries snap to sentence ends (rubric (a))', async () => {
		// Leading/trailing fillers are made of short sentences; the raw 300-char
		// half-window around the match would cut mid-sentence in both directions.
		// The snap must land the snippet on sentence boundaries while keeping the
		// query match inside the window.
		const sentence = 'The coordinator cadence decision was to keep the cron at three hours. ';
		const leading = 'Unrelated filler sentence that keeps going and going. '.repeat(12); // ends '. '
		const trailing = 'Post match filler sentence continues here. '.repeat(8);
		const content = leading + sentence + trailing;
		mockQdrantClient.query.mockResolvedValue([
			{ score: 0.8, payload: { task_id: 't1', content, host_os: 'h1' } }
		]);

		const result = await searchTasksByContentTool.handler(
			{ search_query: 'coordinator cadence decision' },
			makeCache(),
			mockEnsureCache,
			defaultFallback
		);

		const parsed = JSON.parse(getTextContent(result));
		const snippet: string = parsed.results[0].chunks[0].snippet;
		expect(snippet).toContain('coordinator cadence decision');
		// Outer truncation markers present (window smaller than content)
		expect(snippet.startsWith('...')).toBe(true);
		expect(snippet.endsWith('...')).toBe(true);
		// Body must start at a sentence start and end on a sentence end —
		// pre-#2609 the raw substring cut mid-word in both directions.
		const body = snippet.replace(/^\.\.\./, '').replace(/\.\.\.$/, '');
		expect(body).toMatch(/^[A-Z]/);
		expect(body).toMatch(/[.!?]\s*$/);
	});

	// #5998 — le pointeur est l'HORODATAGE du message cité, pas un indice :
	// l'index de recherche et l'index de la vue sont deux numerotations
	// distinctes (mesure 30/12 : le pointeur ouvrait un autre passage).
	test('drill_down: ancre par horodatage (rubric (b))', async () => {
		mockQdrantClient.query.mockResolvedValue([
			{ score: 0.85, payload: { task_id: 'task-x', content: 'decision passage', host_os: 'h1', message_index: 5, total_messages: 10, timestamp: '2026-09-27T18:12:24.662Z' } }
		]);
		mockQdrantClient.scroll.mockResolvedValue({ points: [] });

		const result = await searchTasksByContentTool.handler(
			{ search_query: 'decision' },
			makeCache(),
			mockEnsureCache,
			defaultFallback
		);

		const parsed = JSON.parse(getTextContent(result));
		const chunk = parsed.results[0].chunks[0];
		expect(chunk.drill_down).toEqual({
			tool: 'conversation_browser',
			action: 'view',
			task_id: 'task-x',
			// #5998 — l'ancre : l'horodatage que la vue sait resoudre
			messageTimestamp: '2026-09-27T18:12:24.662Z',
			window: 3
		});
		expect(chunk.message_index).toBe(5);
		expect(chunk.message_position).toBe('5/10');
	});

	// #5998 — un seul pointeur : pas d'indice dans le handle. Deux indices
	// laisseraient l'appelant choisir le mauvais (arbitrage ai-01 du 30/12).
	test('drill_down: aucun indice dans le pointeur (un seul pointeur)', async () => {
		mockQdrantClient.query.mockResolvedValue([
			{ score: 0.85, payload: { task_id: 'task-x', content: 'decision passage', host_os: 'h1', message_index: 5, total_messages: 10, timestamp: '2026-09-27T18:12:24.662Z' } }
		]);
		mockQdrantClient.scroll.mockResolvedValue({ points: [] });

		const result = await searchTasksByContentTool.handler(
			{ search_query: 'decision' },
			makeCache(),
			mockEnsureCache,
			defaultFallback
		);

		const parsed = JSON.parse(getTextContent(result));
		const chunk = parsed.results[0].chunks[0];
		expect(chunk.drill_down.messageStart).toBeUndefined();
		expect(chunk.drill_down.messageEnd).toBeUndefined();
		expect(chunk.drill_down.messageTimestamp).toBe('2026-09-27T18:12:24.662Z');
	});

	// #5998 — sans horodatage dans le payload, le pointeur degrade au niveau
	// tache : mieux vaut une poignee qui ouvre la conversation qu'une poignee
	// qui ouvre le mauvais message.
	test('drill_down: absent timestamp degrades to task-level handle', async () => {
		mockQdrantClient.query.mockResolvedValue([
			{ score: 0.85, payload: { task_id: 'task-edge', content: 'early decision', host_os: 'h1', message_index: 2, total_messages: 3 } }
		]);
		mockQdrantClient.scroll.mockResolvedValue({ points: [] });

		const result = await searchTasksByContentTool.handler(
			{ search_query: 'decision' },
			makeCache(),
			mockEnsureCache,
			defaultFallback
		);

		const parsed = JSON.parse(getTextContent(result));
		const chunk = parsed.results[0].chunks[0];
		expect(chunk.drill_down).toEqual({
			tool: 'conversation_browser',
			action: 'view',
			task_id: 'task-edge'
		});
	});

	test('drill_down: absent message_index degrades to task-level handle', async () => {
		mockQdrantClient.query.mockResolvedValue([
			{ score: 0.8, payload: { task_id: 'task-old', content: 'legacy point', host_os: 'h1' } }
		]);

		const result = await searchTasksByContentTool.handler(
			{ search_query: 'legacy' },
			makeCache(),
			mockEnsureCache,
			defaultFallback
		);

		const parsed = JSON.parse(getTextContent(result));
		const chunk = parsed.results[0].chunks[0];
		expect(chunk.drill_down).toEqual({
			tool: 'conversation_browser',
			action: 'view',
			task_id: 'task-old'
		});
		expect(chunk.message_index).toBeUndefined();
		expect(chunk.message_position).toBeUndefined();
	});

	test('Qdrant payload include list retrieves message_index/total_messages', async () => {
		// Regression guard: the fields existed in the payload but were absent from
		// the with_payload whitelist, so message_position was ALWAYS undefined on
		// live results (#2609 V3, found while implementing the handle).
		mockQdrantClient.query.mockResolvedValue([
			{ score: 0.8, payload: { task_id: 't1', content: 'x', host_os: 'h1' } }
		]);

		await searchTasksByContentTool.handler(
			{ search_query: 'x' },
			makeCache(),
			mockEnsureCache,
			defaultFallback
		);

		expect(mockQdrantClient.query).toHaveBeenCalled();
		const call = mockQdrantClient.query.mock.calls[0];
		const include: string[] = call[1].with_payload.include;
		expect(include).toContain('message_index');
		expect(include).toContain('total_messages');
		// #2609 continuation provenance: without these two the split-part link is
		// invisible on live results and every continuation reads as a whole chunk.
		expect(include).toContain('original_chunk_id');
		expect(include).toContain('chunk_index');
	});

	test('conversation_context: adjacent turns attached, same-message pages collapsed (rubric (c))', async () => {
		mockQdrantClient.query.mockResolvedValue([
			{ score: 0.85, payload: { task_id: 'task-ctx', content: 'the cadence decision passage', host_os: 'h1', message_index: 5, total_messages: 9 } }
		]);
		mockQdrantClient.scroll.mockResolvedValue({ points: [
			{ payload: { message_index: 4, role: 'user', content: 'Pour quelle cadence avons-nous tranche ?', timestamp: '2026-09-20T10:00:00Z', chunk_index: 1 } },
			// Same message as the anchor (5) — must never become turn context
			{ payload: { message_index: 5, role: 'assistant', content: 'same-message other page', chunk_index: 2 } },
			// message 6 paginated: chunk 2 must lose to chunk 1
			{ payload: { message_index: 6, role: 'user', content: 'second page of follow-up turn', chunk_index: 2 } },
			{ payload: { message_index: 6, role: 'user', content: 'Suivi de la decision sur la cadence du cron coordinateur.', timestamp: '2026-09-20T10:05:00Z', chunk_index: 1 } }
		] });

		const result = await searchTasksByContentTool.handler(
			{ search_query: 'cadence decision' },
			makeCache(),
			mockEnsureCache,
			defaultFallback
		);

		const parsed = JSON.parse(getTextContent(result));
		const ctx = parsed.results[0].conversation_context;
		expect(ctx).toBeDefined();
		expect(ctx.before_turn).toMatchObject({ role: 'user', message_index: 4 });
		expect(ctx.before_turn.excerpt).toContain('cadence');
		expect(ctx.after_turn).toMatchObject({ role: 'user', message_index: 6 });
		expect(ctx.after_turn.excerpt).toContain('Suivi de la decision');
		expect(ctx.after_turn.excerpt).not.toContain('second page');
		// Observability follows the quiet convention: present when it attached
		expect(parsed.current_machine.context_expansion).toMatchObject({ attached_groups: 1, enabled: true });
	});

	test('conversation_context: scroll matches the two neighbors exactly, never a range window (regression #2609)', async () => {
		// A range over [anchor-1, anchor+1] with a page limit saturates on the
		// anchor itself when the anchor message is heavily chunked (measured:
		// 63 anchor chunks, first 12-point page 12/12 at the anchor, both
		// neighbors invisible). The filter must therefore match the neighbors
		// EXACTLY via should, and must not carry any message_index range.
		mockQdrantClient.query.mockResolvedValue([
			{ score: 0.85, payload: { task_id: 'task-sat', content: 'the cadence decision passage', host_os: 'h1', message_index: 2, total_messages: 9 } }
		]);
		mockQdrantClient.scroll.mockResolvedValue({ points: [
			{ payload: { message_index: 1, role: 'user', content: 'turn before', timestamp: '2026-10-23T08:17:00Z', chunk_index: 1 } },
			{ payload: { message_index: 3, role: 'assistant', content: 'turn after', timestamp: '2026-10-23T08:17:02Z', chunk_index: 1 } }
		] });

		await searchTasksByContentTool.handler(
			{ search_query: 'cadence decision' },
			makeCache(),
			mockEnsureCache,
			defaultFallback
		);

		expect(mockQdrantClient.scroll).toHaveBeenCalled();
		const scrollFilter = mockQdrantClient.scroll.mock.calls[0][1].filter;
		expect(scrollFilter.must).toEqual([
			{ key: 'task_id', match: { value: 'task-sat' } }
		]);
		const indexFilters = [...(scrollFilter.must ?? []), ...(scrollFilter.should ?? [])]
			.filter((c: any) => c.key === 'message_index');
		expect(indexFilters).toHaveLength(2);
		for (const c of indexFilters) {
			expect(c.match).toEqual({ value: expect.any(Number) });
			expect(c.range).toBeUndefined();
		}
		const matched = indexFilters.map((c: any) => c.match.value).sort();
		expect(matched).toEqual([1, 3]);
	});

	test('conversation_context: heavily chunked anchor cannot starve the neighbors (live shape #2609)', async () => {
		// Simulates Qdrant honoring the filter shape: whatever the request, a
		// range window would return anchor chunks first (12/12 at anchor, page
		// exhausted) while an exact should-match returns only the neighbors.
		// The scroll mock replays the measured live behavior for BOTH shapes
		// and asserts the handler still attaches context under the fixed one.
		mockQdrantClient.query.mockResolvedValue([
			{ score: 0.85, payload: { task_id: 'task-live', content: 'the cadence decision passage', host_os: 'h1', message_index: 2, total_messages: 4210 } }
		]);
		mockQdrantClient.scroll.mockImplementation(async (_col: string, opts: any) => {
			const f = opts.filter;
			const hasRange = JSON.stringify(f).includes('"range"');
			if (hasRange) {
				// Range window over [1,3]: 65 candidate points (63 anchor chunks
				// + 2 neighbors); the first page of 12 comes back all-anchor,
				// next_page_offset never followed — the pre-fix live failure.
				return { points: Array.from({ length: 12 }, (_, i) => ({
					payload: { message_index: 2, role: 'user', content: `anchor chunk ${i}`, chunk_index: i + 1 }
				})) };
			}
			// Exact should-match: only the neighbors match the filter.
			return { points: [
				{ payload: { message_index: 1, role: 'user', content: 'Pour quelle cadence avons-nous tranche ?', timestamp: '2026-10-23T08:17:00Z', chunk_index: 1 } },
				{ payload: { message_index: 3, role: 'assistant', content: 'Je lis la fiche de passation, puis j\'arme le cron.', timestamp: '2026-10-23T08:17:02Z', chunk_index: 1 } }
			] };
		});

		const result = await searchTasksByContentTool.handler(
			{ search_query: 'cadence decision' },
			makeCache(),
			mockEnsureCache,
			defaultFallback
		);

		const parsed = JSON.parse(getTextContent(result));
		const ctx = parsed.results[0].conversation_context;
		expect(ctx).toBeDefined();
		expect(ctx.before_turn).toMatchObject({ role: 'user', message_index: 1 });
		expect(ctx.after_turn).toMatchObject({ role: 'assistant', message_index: 3 });
	});

	test('scroll failure is non-blocking: results survive without context', async () => {
		mockQdrantClient.query.mockResolvedValue([
			{ score: 0.8, payload: { task_id: 't1', content: 'passage', host_os: 'h1', message_index: 3 } }
		]);
		mockQdrantClient.scroll.mockRejectedValue(new Error('qdrant scroll down'));

		const result = await searchTasksByContentTool.handler(
			{ search_query: 'passage' },
			makeCache(),
			mockEnsureCache,
			defaultFallback
		);

		expect(result.isError).toBeFalsy();
		const parsed = JSON.parse(getTextContent(result));
		expect(parsed.results).toHaveLength(1);
		expect(parsed.results[0].conversation_context).toBeUndefined();
	});

	test('SEARCH_CONTEXT_EXPANSION=0 disables the scroll (rollback flag)', async () => {
		process.env.SEARCH_CONTEXT_EXPANSION = '0';
		try {
			mockQdrantClient.query.mockResolvedValue([
				{ score: 0.8, payload: { task_id: 't1', content: 'p', host_os: 'h1', message_index: 3 } }
			]);

			const result = await searchTasksByContentTool.handler(
				{ search_query: 'p' },
				makeCache(),
				mockEnsureCache,
				defaultFallback
			);

			expect(mockQdrantClient.scroll).not.toHaveBeenCalled();
			const parsed = JSON.parse(getTextContent(result));
			expect(parsed.current_machine.context_expansion).toEqual({ attached_groups: 0, enabled: false });
			expect(parsed.results[0].conversation_context).toBeUndefined();
		} finally {
			delete process.env.SEARCH_CONTEXT_EXPANSION;
		}
	});

	test('anchor without message_index skips context expansion entirely (legacy points)', async () => {
		mockQdrantClient.query.mockResolvedValue([
			{ score: 0.8, payload: { task_id: 'old', content: 'legacy point without message_index', host_os: 'h1' } }
		]);

		await searchTasksByContentTool.handler(
			{ search_query: 'legacy' },
			makeCache(),
			mockEnsureCache,
			defaultFallback
		);

		expect(mockQdrantClient.scroll).not.toHaveBeenCalled();
	});
});

// ============================================================
// #5801 — adjacent turns read in time windows around the anchor.
// The scroll double evaluates the filter it receives over in-memory
// points, in the order given (Qdrant pages in id order, unrelated to
// time): each test asserts WHICH turn comes back, not the request shape.
// ============================================================
describe('#5801 adjacent turns read around the anchor timestamp', () => {
	const T0 = Date.parse('2026-08-07T10:00:00.000Z');
	const at = (seconds: number) => new Date(T0 + seconds * 1000).toISOString();
	const DAY = 86_400;

	// must / should / must_not, match.value, range on numbers and ISO dates, nested filters.
	const matchesFilter = (payload: any, cond: any): boolean => {
		if (cond.must || cond.should || cond.must_not) {
			return (cond.must ?? []).every((c: any) => matchesFilter(payload, c))
				&& (!cond.should?.length || cond.should.some((c: any) => matchesFilter(payload, c)))
				&& !(cond.must_not ?? []).some((c: any) => matchesFilter(payload, c));
		}
		const value = payload[cond.key];
		if (cond.match) return value === cond.match.value;
		if (!cond.range || value === undefined) return false;
		const n = (x: any) => (typeof x === 'string' ? Date.parse(x) : x);
		const v = n(value);
		const r = cond.range;
		return (r.gt === undefined || v > n(r.gt)) && (r.gte === undefined || v >= n(r.gte))
			&& (r.lt === undefined || v < n(r.lt)) && (r.lte === undefined || v <= n(r.lte));
	};
	const scrollOver = (points: any[]) => async (_collection: string, opts: any) => ({
		points: points.filter(p => matchesFilter(p, opts.filter)).slice(0, opts.limit).map(p => ({ payload: p })),
	});
	const turn = (task_id: string, message_index: number, seconds: number, content: string, extra: any = {}) =>
		({ task_id, message_index, role: 'user', chunk_index: 1, timestamp: at(seconds), content, ...extra });
	const anchorHit = (task_id: string, message_index: number, score = 0.85) =>
		({ score, payload: { task_id, content: `the cadence decision passage of ${task_id}`, host_os: 'h1', message_index, total_messages: 900, timestamp: at(0) } });

	const search = async (args: Partial<SearchTasksByContentArgs> = {}) => {
		const result = await searchTasksByContentTool.handler(
			{ search_query: 'cadence decision', ...args },
			makeCache(),
			mockEnsureCache,
			defaultFallback
		);
		return JSON.parse(getTextContent(result));
	};

	beforeEach(() => {
		mockOpenAIClient.embeddings.create.mockResolvedValue({ data: [{ embedding: [0.1] }] });
		mockUnifiedStoreReader.isNull.mockReturnValue(true);
		mockQdrantClient.scroll.mockReset();
		delete process.env.SEARCH_CONTEXT_EXPANSION;
		delete process.env.SEARCH_ADJACENT_TIME_WINDOW;
	});

	afterEach(() => {
		delete process.env.SEARCH_ADJACENT_TIME_WINDOW;
	});

	// A task id pooled by folder holds several sessions, each numbering its
	// messages from 1 (measured: message 3406 twice in one task, 88 days apart).
	const POOLED = [
		turn('pooled', 4, 88 * DAY, 'before, from the session of November'),
		turn('pooled', 6, -100 * DAY, 'after, from the session of April'),
		turn('pooled', 4, -60, 'before, from the session of the anchor'),
		turn('pooled', 6, 30, 'after, from the session of the anchor'),
		// Numbered like a neighbour, closer in time, on the wrong side of the anchor.
		turn('pooled', 4, 20, 'numbered 4, written after the anchor'),
		turn('pooled', 6, -20, 'numbered 6, written before the anchor'),
	];

	test('a turn of another session numbered alike is not returned', async () => {
		mockQdrantClient.query.mockResolvedValue([anchorHit('pooled', 5)]);
		mockQdrantClient.scroll.mockImplementation(scrollOver(POOLED));

		const ctx = (await search()).results[0].conversation_context;
		expect(ctx.before_turn).toMatchObject({ message_index: 4, timestamp: at(-60), excerpt: 'before, from the session of the anchor' });
		expect(ctx.after_turn).toMatchObject({ message_index: 6, timestamp: at(30), excerpt: 'after, from the session of the anchor' });
		// One request when both neighbours carry their first part close by.
		expect(mockQdrantClient.scroll).toHaveBeenCalledTimes(1);
	});

	test('SEARCH_ADJACENT_TIME_WINDOW=0 reads by index alone, as before (rollback flag)', async () => {
		process.env.SEARCH_ADJACENT_TIME_WINDOW = '0';
		mockQdrantClient.query.mockResolvedValue([anchorHit('pooled', 5)]);
		mockQdrantClient.scroll.mockImplementation(scrollOver(POOLED));

		const ctx = (await search()).results[0].conversation_context;
		// The defect the window removes: the first point seen wins, whatever its session.
		expect(ctx.before_turn.excerpt).toBe('before, from the session of November');
		expect(ctx.after_turn.excerpt).toBe('after, from the session of April');
		expect(JSON.stringify(mockQdrantClient.scroll.mock.calls[0][1].filter)).not.toContain('timestamp');
	});

	test('an anchor without a timestamp keeps the request of before', async () => {
		// Nothing to bound the read with: one request by index, and its result.
		const { timestamp: _dropped, ...payload } = anchorHit('pooled', 5).payload;
		mockQdrantClient.query.mockResolvedValue([{ score: 0.85, payload }]);
		mockQdrantClient.scroll.mockImplementation(scrollOver(POOLED));

		const ctx = (await search()).results[0].conversation_context;
		expect(ctx.before_turn.excerpt).toBe('before, from the session of November');
		expect(ctx.after_turn.excerpt).toBe('after, from the session of April');
		expect(mockQdrantClient.scroll).toHaveBeenCalledTimes(1);
		expect(JSON.stringify(mockQdrantClient.scroll.mock.calls[0][1].filter)).not.toContain('timestamp');
	});

	test('a neighbour is not lost when the other one fills the page', async () => {
		// 15 parts of the turn before, last part first: by index alone the
		// 12-point page is all "before" and the turn after never shows.
		const parts = Array.from({ length: 15 }, (_, i) => turn('split', 4, -20, `before, part ${15 - i}`, { chunk_index: 15 - i }));
		mockQdrantClient.query.mockResolvedValue([anchorHit('split', 5)]);
		mockQdrantClient.scroll.mockImplementation(scrollOver([...parts, turn('split', 6, 5, 'the turn after')]));

		const ctx = (await search()).results[0].conversation_context;
		expect(ctx.after_turn).toMatchObject({ message_index: 6, excerpt: 'the turn after' });
		expect(ctx.before_turn.excerpt).toBe('before, part 1');
	});

	test('a neighbour indexed without its first parts is still returned', async () => {
		// Measured: a message of 23 parts with parts 3 to 23 only in the index.
		const parts = [5, 4, 3].map(part => turn('gap', 6, 112, `after, part ${part}`, { chunk_index: part }));
		mockQdrantClient.query.mockResolvedValue([anchorHit('gap', 5)]);
		mockQdrantClient.scroll.mockImplementation(scrollOver([turn('gap', 4, -2, 'the turn before'), ...parts]));

		const ctx = (await search()).results[0].conversation_context;
		expect(ctx.before_turn.excerpt).toBe('the turn before');
		expect(ctx.after_turn).toMatchObject({ message_index: 6, excerpt: 'after, part 3' });
	});

	test('a neighbour that follows a pause is found further away', async () => {
		mockQdrantClient.query.mockResolvedValue([anchorHit('pause', 5)]);
		mockQdrantClient.scroll.mockImplementation(scrollOver([
			turn('pause', 4, -3, 'the turn before'),
			turn('pause', 6, 8 * 3600, 'the turn after, eight hours later'),
			turn('pause', 7, 8 * 3600 + 20, 'the conversation goes on'),
		]));

		const ctx = (await search()).results[0].conversation_context;
		expect(ctx.after_turn).toMatchObject({ message_index: 6, timestamp: at(8 * 3600), excerpt: 'the turn after, eight hours later' });
	});

	test('the last turn of a task is found after a pause, with nothing behind it', async () => {
		mockQdrantClient.query.mockResolvedValue([anchorHit('tail', 5)]);
		mockQdrantClient.scroll.mockImplementation(scrollOver([
			turn('tail', 4, -3, 'the turn before'),
			turn('tail', 6, 30 * 3600, 'the last turn, thirty hours later'),
		]));

		const ctx = (await search()).results[0].conversation_context;
		expect(ctx.after_turn).toMatchObject({ message_index: 6, excerpt: 'the last turn, thirty hours later' });
	});

	test('a request that fails does not lose the turns the others found', async () => {
		// The turn after has no first part: its side is read again, beside a look
		// further along the conversation, which fails here.
		const parts = [4, 3].map(part => turn('flaky', 6, 30, `after, part ${part}`, { chunk_index: part }));
		const over = scrollOver([turn('flaky', 4, -2, 'the turn before'), ...parts]);
		mockQdrantClient.query.mockResolvedValue([anchorHit('flaky', 5)]);
		mockQdrantClient.scroll.mockImplementation(async (collection: string, opts: any) => {
			if (opts.with_payload === false) throw new Error('timeout');
			return over(collection, opts);
		});

		const ctx = (await search()).results[0].conversation_context;
		expect(ctx.before_turn.excerpt).toBe('the turn before');
		expect(ctx.after_turn.excerpt).toBe('after, part 3');
	});

	test('a side that cannot be read leaves the other side as read', async () => {
		const over = scrollOver([turn('half', 4, -2, 'the turn before'), turn('half', 6, 3600, 'the turn after, an hour later')]);
		mockQdrantClient.query.mockResolvedValue([anchorHit('half', 5)]);
		let calls = 0;
		mockQdrantClient.scroll.mockImplementation(async (collection: string, opts: any) => {
			if (calls++ > 0) throw new Error('timeout');
			return over(collection, opts);
		});

		const ctx = (await search()).results[0].conversation_context;
		expect(ctx.before_turn.excerpt).toBe('the turn before');
		expect(ctx.after_turn).toBeUndefined();
	});

	test('a hole stops the search: the conversation goes on past a turn that was never indexed', async () => {
		mockQdrantClient.query.mockResolvedValue([anchorHit('hole', 5)]);
		mockQdrantClient.scroll.mockImplementation(scrollOver([
			turn('hole', 4, -3, 'the turn before'),
			turn('hole', 7, 40, 'two turns after the anchor'),
			// Another session of the pooled id, a day later: not this anchor's neighbour.
			turn('hole', 6, DAY, 'a turn numbered 6, a day later'),
		]));

		const ctx = (await search()).results[0].conversation_context;
		expect(ctx.before_turn.excerpt).toBe('the turn before');
		expect(ctx.after_turn).toBeUndefined();
		// First parts, then any part and the look further along: no wider window.
		expect(mockQdrantClient.scroll).toHaveBeenCalledTimes(3);
	});

	test('the end of a task is concluded without walking every window', async () => {
		mockQdrantClient.query.mockResolvedValue([anchorHit('last', 5)]);
		mockQdrantClient.scroll.mockImplementation(scrollOver([turn('last', 4, -3, 'the turn before')]));

		const ctx = (await search()).results[0].conversation_context;
		expect(ctx.before_turn.excerpt).toBe('the turn before');
		expect(ctx.after_turn).toBeUndefined();
		expect(mockQdrantClient.scroll).toHaveBeenCalledTimes(4);
		// No request is left without a time range: none walks the whole task.
		for (const [, opts] of mockQdrantClient.scroll.mock.calls) {
			expect(JSON.stringify(opts.filter)).toContain('"timestamp"');
		}
	});

	test('the groups are read together, each keeps its own turns and the page its order', async () => {
		const tasks = ['g1', 'g2', 'g3', 'g4', 'g5', 'g6'];
		mockQdrantClient.query.mockResolvedValue(tasks.map((task, i) => anchorHit(task, 5, 0.9 - i * 0.05)));
		const points = tasks.flatMap(task => [turn(task, 4, -10, `before of ${task}`), turn(task, 6, 10, `after of ${task}`)]);
		let inFlight = 0;
		let mostInFlight = 0;
		mockQdrantClient.scroll.mockImplementation(async (collection: string, opts: any) => {
			mostInFlight = Math.max(mostInFlight, ++inFlight);
			await new Promise(resolve => setTimeout(resolve, 5));
			inFlight--;
			return scrollOver(points)(collection, opts);
		});

		const parsed = await search({ max_results: 6 });
		expect(parsed.results.map((r: any) => r.taskId)).toEqual(tasks);
		for (const r of parsed.results) {
			expect(r.conversation_context.before_turn.excerpt).toBe(`before of ${r.taskId}`);
			expect(r.conversation_context.after_turn.excerpt).toBe(`after of ${r.taskId}`);
		}
		expect(mostInFlight).toBeGreaterThan(1);
		expect(mostInFlight).toBeLessThanOrEqual(4);
	});

	describe('promotion pre-pass', () => {
		const PASSAGE = 'Arbitrage : option (b) — run apparié, GO budget. Cap 15 dollars, seuil limit_remaining < 60 dollars, triplet avant/après à poster sur le dashboard global.';
		const target = (taskId: string) => ({
			taskId, task_title: taskId, workspace: undefined, host_os: 'h1',
			best_score: 0.5, relevance: 'good', source: undefined, model: undefined,
			chunks: [{
				score: 0.5, relevance: 'weak', snippet: 'Demande courte.',
				chunk_type: 'message_exchange' as any, role: 'user' as const, relative_time: 'now',
				message_position: undefined, message_index: 1, tool_name: undefined, has_error: undefined,
			}],
		} as any);
		const countingQdrant = (passageFor: (taskId: string) => boolean) => {
			const seen = { reads: [] as string[], inFlight: 0, mostInFlight: 0 };
			return {
				seen,
				scroll: async (_collection: string, opts: any) => {
					const taskId = opts.filter.must[0].match.value;
					seen.reads.push(taskId);
					seen.mostInFlight = Math.max(seen.mostInFlight, ++seen.inFlight);
					await new Promise(resolve => setTimeout(resolve, 5));
					seen.inFlight--;
					return { points: [{ payload: { message_index: 2, role: 'user', chunk_index: 1, content: passageFor(taskId) ? PASSAGE : 'court' } }] };
				},
			};
		};

		test('reads no group the walk one by one would not read', async () => {
			const qdrant = countingQdrant(() => true);
			const stash = new Map<any, any>();
			const promoted = await collectAdjacentPassageCandidates([target('a'), target('b'), target('c')], 1, qdrant as any, 'coll', stash);
			expect(promoted).toBe(1);
			expect(qdrant.seen.reads).toEqual(['a']);
		});

		test('reads together the groups it needs, in order, within the fetch budget', async () => {
			// Shortfall 2: a and b together; b yields nothing, so c follows; d is not needed.
			const qdrant = countingQdrant(taskId => taskId !== 'b');
			const targets = [target('a'), target('b'), target('c'), target('d')];
			const stash = new Map<any, any>();
			const promoted = await collectAdjacentPassageCandidates(targets, 2, qdrant as any, 'coll', stash);
			expect(promoted).toBe(2);
			expect([...stash.keys()].map((g: any) => g.taskId)).toEqual(['a', 'c']);
			expect(qdrant.seen.reads).toEqual(['a', 'b', 'c']);
			expect(qdrant.seen.mostInFlight).toBe(2);
		});

		test('stops at the fetch budget when no group yields a passage', async () => {
			const qdrant = countingQdrant(() => false);
			const targets = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map(target);
			const promoted = await collectAdjacentPassageCandidates(targets, 2, qdrant as any, 'coll', new Map());
			expect(promoted).toBe(0);
			// shortfall + 3 reads, two at a time, then one.
			expect(qdrant.seen.reads).toEqual(['a', 'b', 'c', 'd', 'e']);
			expect(qdrant.seen.mostInFlight).toBe(2);
		});

		test('a shortfall that is not a whole number still reads, as the walk one by one did', async () => {
			const qdrant = countingQdrant(() => true);
			expect(await collectAdjacentPassageCandidates([target('a'), target('b')], 0.5, qdrant as any, 'coll', new Map())).toBe(1);
			expect(qdrant.seen.reads).toEqual(['a']);
		});

		test('a read already made in the search is not made again', async () => {
			const qdrant = countingQdrant(() => false);
			const memo = new Map();
			await collectAdjacentPassageCandidates([target('a')], 1, qdrant as any, 'coll', new Map(), memo);
			await collectAdjacentPassageCandidates([target('a')], 1, qdrant as any, 'coll', new Map(), memo);
			expect(qdrant.seen.reads).toEqual(['a']);
		});

		test('a read that failed is not kept: the next one reads again', async () => {
			const qdrant = countingQdrant(() => true);
			const scroll = qdrant.scroll;
			let failures = 1;
			qdrant.scroll = async (collection: string, opts: any) => {
				if (failures-- > 0) throw new Error('qdrant away');
				return scroll(collection, opts);
			};
			const memo = new Map();
			expect(await collectAdjacentPassageCandidates([target('a')], 1, qdrant as any, 'coll', new Map(), memo)).toBe(0);
			expect(await collectAdjacentPassageCandidates([target('a')], 1, qdrant as any, 'coll', new Map(), memo)).toBe(1);
		});
	});
});

describe('#2609 V3 cross-conversation quality — graded passage de-rank', () => {
	const PASSAGE = 'Arbitrage : option (b) — run apparié, GO budget. Cap 15 dollars, seuil limit_remaining < 60 dollars, triplet avant/après à poster sur le dashboard global.';

	beforeEach(() => {
		mockOpenAIClient.embeddings.create.mockResolvedValue({ data: [{ embedding: [0.1] }] });
		mockUnifiedStoreReader.isNull.mockReturnValue(true);
		mockQdrantClient.scroll.mockReset();
		delete process.env.SEMANTIC_FRAGMENT_MALUS;
	});

	test('calibration: the factor is graded by words, not switched by a char constant', () => {
		// The whole point of V3: the penalty is a function of how thin the chunk
		// is. A 2-word fragment pays 0.88 — near the floor but graded (only an
		// empty chunk reaches 0.85, the price of a scale instead of a constant);
		// a 6-word one pays less; a 9-word one pays almost nothing; a passage
		// pays nothing at all.
		expect(passageQualityFactor(' est close.').factor).toBeCloseTo(0.85 + 0.15 * (2 / 10), 8);
		expect(passageQualityFactor('a one two three four five').factor).toBeCloseTo(0.85 + 0.15 * (6 / 10), 8);
		expect(passageQualityFactor('one two three four five six seven eight nine').factor).toBeCloseTo(0.85 + 0.15 * (9 / 10), 8);
		expect(passageQualityFactor(PASSAGE)).toEqual({ factor: 1, applied: false });
		// Monotonic in thinness — a longer chunk is never punished harder.
		const ramp = [0, 2, 4, 6, 8, 9, 10].map((w) => passageQualityFactor('w '.repeat(w).trim()).factor);
		expect([...ramp].sort((a, b) => a - b)).toEqual(ramp);
	});

	test('r2 — BOTH bars: word-count spam cannot dodge the malus the legacy rule taxed', () => {
		// Review pt 4, second hole: `1 2 3 … 11` is 11 "words" in 23 chars.
		// The word bar alone exempted it; the legacy rule (< 40 chars) taxed it
		// at the full floor. The factor now ramps on the missed char bar.
		const digits = '1 2 3 4 5 6 7 8 9 10 11';
		expect(digits.trim().length).toBeLessThan(40);
		const q = passageQualityFactor(digits);
		expect(q.applied).toBe(true);
		expect(q.factor).toBeCloseTo(0.85 + 0.15 * (23 / 40), 3);
	});

	test('r2 — CJK code points count as words: a Han passage is not a fragment', () => {
		// Review pt 4, first hole: the Latin regex saw a 200-char Han passage
		// as 1-2 "words" and taxed it at 0.88 where legacy left >= 40 chars
		// alone. Each CJK code point is a word now.
		const cjkPassage = 'モデルが期待どおりに推論を完了したことが、この会話の決定事項として記録されています。';
		const long = cjkPassage.repeat(2); // ~56 CJK chars — a real passage
		expect(passageQualityFactor(long)).toEqual({ factor: 1, applied: false });
		// A genuinely short CJK snippet still pays, graded on its thinnest bar.
		const snippet = '推論を開始'; // 5 CJK chars → 5 "words", 5 chars
		const q = passageQualityFactor(snippet);
		expect(q.applied).toBe(true);
		expect(q.factor).toBeGreaterThan(0.85);
		expect(q.factor).toBeLessThan(0.9);
	});

	test('thin chunk de-ranked below a substantive passage', async () => {
		// Raw ANN order: the fragment OUTSCORES the passage on token overlap —
		// exactly the live q4 measurement (" est close." at rank 4, 0.705, above
		// substantive passages). The malus must flip the task order.
		mockQdrantClient.query.mockResolvedValue([
			{ score: 0.83, payload: { task_id: 'task-fragment', content: ' est close.', host_os: 'h1' } },
			{ score: 0.78, payload: { task_id: 'task-passage', content: PASSAGE, host_os: 'h1' } }
		]);

		const result = await searchTasksByContentTool.handler(
			{ search_query: 'arbitrage decision' },
			makeCache(),
			mockEnsureCache,
			defaultFallback
		);

		const parsed = JSON.parse(getTextContent(result));
		expect(parsed.results[0].taskId).toBe('task-passage');
		expect(parsed.results[1].taskId).toBe('task-fragment');
		// One helper feeds ranking AND rendered score — no divergence (#1180 contract)
		expect(parsed.results[1].best_score).toBeCloseTo(0.83 * passageQualityFactor(' est close.').factor, 8);
		expect(parsed.results[0].best_score).toBe(0.78);
		expect(parsed.current_machine.fragment_malus).toEqual({
			applied: 1,
			signal: 'passage-quality',
			// r2: no single `factor` on the default arm — the chunks that paid
			// each paid their own, so the block reports min/mean of what was
			// actually applied (here one chunk at 0.88).
			min_words: 10,
			min_factor: 0.88,
			mean_factor: 0.88,
			enabled: true
		});
	});

	test('a passage at/above PASSAGE_MIN_WORDS words is untouched and observability stays quiet', async () => {
		// Ten words is the floor; this chunk is exactly at it.
		const tenWords = 'one two three four five six seven eight nine ten';
		expect(passageQualityFactor(tenWords).applied).toBe(false);
		mockQdrantClient.query.mockResolvedValue([
			{ score: 0.8, payload: { task_id: 'task-ok', content: tenWords, host_os: 'h1' } }
		]);

		const result = await searchTasksByContentTool.handler(
			{ search_query: 'decision' },
			makeCache(),
			mockEnsureCache,
			defaultFallback
		);

		const parsed = JSON.parse(getTextContent(result));
		expect(parsed.results[0].best_score).toBe(0.8);
		expect(parsed.current_machine.fragment_malus).toBeUndefined();
	});

	test('word count is measured on trimmed content (padding cannot dodge the malus)', async () => {
		// The text is a 2-word fragment padded with whitespace — trimming is what
		// keeps the measurement about the passage, not about the padding.
		mockQdrantClient.query.mockResolvedValue([
			{ score: 0.8, payload: { task_id: 'task-pad', content: ' est close.'.padEnd(50, ' '), host_os: 'h1' } }
		]);

		const result = await searchTasksByContentTool.handler(
			{ search_query: 'decision' },
			makeCache(),
			mockEnsureCache,
			defaultFallback
		);

		const parsed = JSON.parse(getTextContent(result));
		expect(parsed.results[0].best_score).toBeCloseTo(0.8 * passageQualityFactor(' est close.').factor, 8);
		expect(parsed.current_machine.fragment_malus.applied).toBe(1);
	});

	test('rollback SEMANTIC_FRAGMENT_MALUS=0 restores raw score and reports disabled', async () => {
		process.env.SEMANTIC_FRAGMENT_MALUS = '0';
		mockQdrantClient.query.mockResolvedValue([
			{ score: 0.83, payload: { task_id: 'task-fragment', content: ' est close.', host_os: 'h1' } }
		]);

		const result = await searchTasksByContentTool.handler(
			{ search_query: 'decision' },
			makeCache(),
			mockEnsureCache,
			defaultFallback
		);

		const parsed = JSON.parse(getTextContent(result));
		expect(parsed.results[0].best_score).toBe(0.83);
		// Rollback visibility: the block is emitted with enabled=false
		expect(parsed.current_machine.fragment_malus).toMatchObject({ applied: 0, enabled: false });
	});

	test('A/B arm: SEMANTIC_FRAGMENT_MALUS=legacy restores the pre-V3 binary 40-char rule verbatim', async () => {
		// The arm the A/B measured against must stay reproducible, otherwise the
		// comparison dies with the code it compared to. Binary rule: ANY trimmed
		// content below 40 chars pays the full 0.85, whatever its word count.
		process.env.SEMANTIC_FRAGMENT_MALUS = 'legacy';
		const fortyChars = 'x'.repeat(40); // one "word", but 40 chars → untouched by legacy
		const cjkLong = 'モデルが期待どおりに推論を完了したことが、この会話の決定事項として記録されています。'.repeat(2);
		mockQdrantClient.query.mockResolvedValue([
			{ score: 0.9, payload: { task_id: 'task-under', content: 'a one two three four five', host_os: 'h1' } },
			{ score: 0.9, payload: { task_id: 'task-over', content: fortyChars, host_os: 'h1' } },
			// r2: the CJK word counting must not shift the legacy arm — a
			// >= 40-char Han passage was untouched before and stays untouched.
			{ score: 0.9, payload: { task_id: 'task-cjk', content: cjkLong, host_os: 'h1' } },
		]);

		const result = await searchTasksByContentTool.handler(
			{ search_query: 'decision' },
			makeCache(),
			mockEnsureCache,
			defaultFallback
		);

		const parsed = JSON.parse(getTextContent(result));
		const under = parsed.results.find((r: any) => r.taskId === 'task-under');
		const over = parsed.results.find((r: any) => r.taskId === 'task-over');
		const cjk = parsed.results.find((r: any) => r.taskId === 'task-cjk');
		expect(under.best_score).toBeCloseTo(0.9 * 0.85, 8); // 26 chars → floor
		expect(over.best_score).toBe(0.9);                    // 40 chars → untouched
		expect(cjk.best_score).toBe(0.9);                     // >= 40 chars → untouched, arm unshifted
		expect(parsed.current_machine.fragment_malus).toMatchObject({
			signal: 'legacy',
			min_chars: 40,
			factor: 0.85,
			enabled: true,
		});
		// Proof the arms really differ: V3 (default) leaves the 40-char run alone
		// too, but taxes the 6-word phrase only partially.
		expect(passageQualityFactor('a one two three four five').factor).toBeLessThan(1);
		expect(passageQualityFactor('a one two three four five').factor).toBeGreaterThan(0.85);
	});

	test('fragment is de-ranked, never hidden — sole hit still returned', async () => {
		mockQdrantClient.query.mockResolvedValue([
			{ score: 0.9, payload: { task_id: 'task-only', content: ' oui.', host_os: 'h1' } }
		]);

		const result = await searchTasksByContentTool.handler(
			{ search_query: 'confirmation' },
			makeCache(),
			mockEnsureCache,
			defaultFallback
		);

		const parsed = JSON.parse(getTextContent(result));
		expect(parsed.results).toHaveLength(1);
		expect(parsed.results[0].best_score).toBeCloseTo(0.9 * passageQualityFactor(' oui.').factor, 8);
		// Relevance is reinterpreted from the adjusted score (label follows the
		// rendered score, never the raw ANN one).
		expect(parsed.results[0].relevance).toBe('good');
	});
});

describe('#4352 machine-output de-rank', () => {
	const PROSE = 'Le cycle s\'est arrêté avant tout travail : le disque D était sous les cinq pour cent libres, la règle flotte impose l\'arrêt.';
	const CLAUDE_TOOL_RESULT = '[tool_result] Result: {"ok":true,"disk":"D:","free_pct":4.97,"total_gb":1863}';

	beforeEach(() => {
		mockOpenAIClient.embeddings.create.mockResolvedValue({ data: [{ embedding: [0.1] }] });
		mockUnifiedStoreReader.isNull.mockReturnValue(true);
		mockQdrantClient.scroll.mockReset();
		delete process.env.SEMANTIC_MACHINE_OUTPUT_MALUS;
		delete process.env.SEMANTIC_FRAGMENT_MALUS;
	});

	test('classifies each machine-output shape and leaves prose alone', () => {
		expect(classifyMachineOutput('tool_interaction', 'Bash: git status')).toBe('tool_call');
		// #5853: a tool OUTPUT carries the same type; it keeps its own kind.
		expect(classifyMachineOutput('tool_interaction', '[tool_result] Result:\nTests: 10 passed')).toBe('tool_result');
		expect(classifyMachineOutput('message_exchange', CLAUDE_TOOL_RESULT)).toBe('tool_result');
		expect(classifyMachineOutput('message_exchange', "[read_file for 'src/a.ts'] Result: export const a = 1;")).toBe('tool_result');
		expect(classifyMachineOutput('message_exchange', 'Voici le contexte.\n<environment_details>\n# VSCode Open Tabs\n</environment_details>')).toBe('env_details');
		expect(classifyMachineOutput('message_exchange', '{\\"a\\":1,\\"b\\":2,\\"c\\":3}')).toBe('json_escaped');
		expect(classifyMachineOutput('message_exchange', '{"task_id": "x", "score": 0.8, "workspace": "d:/dev"}')).toBe('json');
		expect(classifyMachineOutput('message_exchange', PROSE)).toBeNull();
		// A sentence quoting one key stays prose (density, not presence)
		expect(classifyMachineOutput('message_exchange', 'Le champ "workspace": il manque sur un tiers des points, d\'où le filtre aveugle sur ces conversations anciennes.')).toBeNull();
	});

	test('#2609 q4: a terminal-rendered table is machine output — an authored table is NOT', () => {
		// Positive, measured live 2026-11-08 (registry wording, top-3 rank 3): a
		// 394-char aligned listing, column padding + one hanging continuation line,
		// holding a reserved passage slot as if it were prose.
		const RENDERED = "mati                                    \r\n03-30 23:12 code-simple          019d4094   14 REGLE ABSOLUE: JAMAIS demander a l'utilisateur, JAMAIS poser de         \r\n                                               question, JAMAIS demander confirmati                                    \r\n03-30 23:10 code-simple          019d4091    6 REGLE ABSOLUE: JAMAIS demander a l'utilisateur, JAMAIS poser de";
		expect(RENDERED.length).toBeGreaterThan(100);
		expect(classifyMachineOutput('message_exchange', RENDERED)).toBe('table_render');

		// Negative controls (ai-01, 08/11: the rule must not free a slot by
		// emptying another) — the authored shapes a lane actually writes.
		// 1. a markdown arbitration table keeps its pipes;
		expect(classifyMachineOutput('message_exchange', [
			'| Question | Statut | Lane |',
			'|---|---|---|',
			'| Q37 fil narratif #17978 | ouverte | po-2023 |',
			'| Q38 suppression du registre | repondue | po-2026 |',
		].join('\n'))).toBeNull();
		// 2. an aligned plain-text table: every row starts at column 0, no hanging
		//    continuation under a column — that is authorship, not a render;
		expect(classifyMachineOutput('message_exchange', [
			'Question                       Statut     Lane',
			'Q37 fil narratif #17978        ouverte    po-2023',
			'Q38 suppression du registre    repondue   po-2026',
		].join('\n'))).toBeNull();
		// 3. wrapped prose with one indented line is still prose (no column gaps).
		expect(classifyMachineOutput('message_exchange', [
			'Le cycle s\'est arrete avant tout travail : le disque D etait sous les cinq pour cent libres.',
			'    La regle flotte impose l\'arret, et la lane a rendu la main sans rien produire.',
			'Le lendemain, le disque a ete nettoye et le meme grain est reparti.',
		].join('\n'))).toBeNull();
	});

	// ---------------------------------------------------------------
	// #2609 (measured 2026-11-03): mode prompts are indexed as ordinary
	// message_exchange text and competed with human passages.
	// ---------------------------------------------------------------
	const MODE_BLOCK = 'Current Mode\n<slug>code-simple</slug>\n<name>💻 Code Simple</name>\n<model>glm-4.7</model>\n<tool_format>native</tool_format>';
	// The exact residual the broad predicates were rejected for: escaped
	// custom-instruction text with no mode envelope does NOT classify.
	const ESCAPED_INSTRUCTIONS = '...PERSISTANCE DES DÉCISIONS:\\n   - Documente les décisions prises dans un format standardisé\\n   - Format: [DÉCISION] Description: Justification [/DÉCISION]\\n   - Réfère-toi à ces décisions avant de poser de nouvelles questions';

	test('a mode prompt envelope classifies as mode_prompt, its environment listing stays env_details', () => {
		expect(classifyMachineOutput('message_exchange', MODE_BLOCK)).toBe('mode_prompt');
		// Serialized copy (json-escaped too): the more specific kind wins.
		expect(classifyMachineOutput('message_exchange', ' "snippet": " Current Mode\\n<slug>code</slug>\\n<name>💻 Code</name>\\n<model>glm-4.7</model>')).toBe('mode_prompt');
		// The workspace listing is an environment block, not a prompt envelope:
		// env_details already owns it and keeps precedence.
		expect(classifyMachineOutput('message_exchange', '/slug>\n<name>❓ Ask</name>\n<model>glm-4.7</model>\n# Current Workspace Directory (g:/x) Files\n.env\ndocker-compose.yml')).toBe('env_details');
		expect(classifyMachineOutput('message_exchange', 'Contexte.\n# Current Workspace Directory (g:/x) Files\n.env')).toBe('env_details');
	});

	test('a tool result that quotes a mode prompt stays a tool result', () => {
		expect(classifyMachineOutput('message_exchange', '[tool_result] Result: ' + MODE_BLOCK)).toBe('tool_result');
	});

	// Review f6ab8548 (myia-ai-01, 03/11): decision prose that QUOTES a complete
	// slug pair must stay prose — under exclude_tool_results a match here is a
	// pure removal, and it also costs passage-slot eligibility, two paths the
	// malus rollback does not cover. Both sentences are the coordinator's
	// measured examples: red on the head that matched them.
	test('#2609 decision prose quoting a complete slug pair stays prose', () => {
		expect(classifyMachineOutput('message_exchange', 'Le champ <slug>code-simple</slug> du fichier .roomodes ne doit pas etre modifie : c est la source.')).toBeNull();
		expect(classifyMachineOutput('message_exchange', 'On a decide de renommer le mode <slug>debug-complex</slug> en debug-deep, voir #3766.')).toBeNull();
	});

	// Follow-up (merge 786c84d6, ai-01 03/11): the SAME prose trap on the other
	// alternative — a sentence quoting BOTH tags in-line matched the unanchored
	// name+model pair. The anchor: in every measured envelope `<name>` starts a
	// line (raw break, or literal \n / \r\n in a serialized copy), so prose that
	// cites the tags mid-sentence has no break before `<name>` and stays prose.
	test('#2609 decision prose quoting both name and model tags stays prose', () => {
		expect(classifyMachineOutput('message_exchange', 'Le prompt declare <name>Code Simple</name> et <model>glm-4.7</model> : a garder tel quel.')).toBeNull();
		expect(classifyMachineOutput('message_exchange', 'On garde le couple <name>Code Simple</name> avec <model>glm-4.7</model>, inchangé pour cette lane.')).toBeNull();
	});

	// Next grain (review on 095228a5, ai-01 03/11): the line-break anchor has an
	// index-0 blind spot — a content whose FIRST characters are the envelope has
	// no break before `<name>`, so it fell back to prose. `^` closes it, at no
	// cost: such a text quotes a whole envelope line, the residual already named
	// above (indistinguishable from an envelope).
	test('#2609 an envelope that starts at index 0 is still a mode prompt', () => {
		expect(classifyMachineOutput('message_exchange', '<name>💻 Code Simple</name>\n<model>glm-4.7</model>')).toBe('mode_prompt');
		expect(classifyMachineOutput('message_exchange', '<name>Code Simple</name><model>glm-4.7</model>')).toBe('mode_prompt');
	});

	test('#2609 rejects the broad predicates: escaped instructions and padded listings stay prose', () => {
		// 1.5 escaped newlines per 100 chars — the measured shape that the
		// rejected predicate dropped along with a real decision passage.
		expect(classifyMachineOutput('message_exchange', ESCAPED_INSTRUCTIONS)).toBeNull();
		// Column-padded code blob (the other rejected candidate): it is NOT a
		// mode prompt — the JSON density rule already owns it.
		expect(classifyMachineOutput('message_exchange', 'return { 235 | "name": self.name, 236 | "logic_type": self.logic_type, 237 | "description": value }')).not.toBe('mode_prompt');
		// The padded session listing (measured shape) stays the documented
		// residual: no envelope, so it remains unclassified on purpose.
		expect(classifyMachineOutput('message_exchange', 'code-simple          019d4094   14 REGLE ABSOLUE: JAMAIS demander a l\'utilisateur, JAMAIS poser de\n                question, JAMAIS demander confirmation')).toBeNull();
		// Prose that merely NAMES a mode or a tag is still prose.
		expect(classifyMachineOutput('message_exchange', 'Le mode code-simple a été choisi pour cette tâche, avec <name> et <model> mentionnés en clair dans la décision.')).toBeNull();
		expect(classifyMachineOutput('message_exchange', PROSE)).toBeNull();
	});

	test('a mode prompt is de-ranked and reported under its own kind', async () => {
		mockQdrantClient.query.mockResolvedValue([
			{ score: 0.84, payload: { task_id: 'task-mode', chunk_type: 'message_exchange', role: 'system', content: MODE_BLOCK, host_os: 'h1' } },
			{ score: 0.78, payload: { task_id: 'task-prose', chunk_type: 'message_exchange', role: 'assistant', content: PROSE, host_os: 'h1' } }
		]);

		const result = await searchTasksByContentTool.handler(
			{ search_query: 'décision de cycle' },
			makeCache(),
			mockEnsureCache,
			defaultFallback
		);

		const parsed = JSON.parse(getTextContent(result));
		expect(parsed.results[0].taskId).toBe('task-prose');
		expect(parsed.results[1].best_score).toBeCloseTo(0.84 * 0.85, 8);
		expect(parsed.current_machine.machine_output_malus.by_kind).toEqual({ mode_prompt: 1 });
	});

	test('a mode prompt leaves the page under exclude_tool_results', async () => {
		mockQdrantClient.query.mockResolvedValue([
			{ score: 0.9, payload: { task_id: 'task-mode', chunk_type: 'message_exchange', content: MODE_BLOCK + ' padding to stay above the passage floor of one hundred characters.' }, host_os: 'h1' },
			{ score: 0.8, payload: { task_id: 'task-prose', chunk_type: 'message_exchange', content: PROSE, host_os: 'h1' } }
		]);

		const result = await searchTasksByContentTool.handler(
			{ search_query: 'décision de cycle', exclude_tool_results: true },
			makeCache(),
			mockEnsureCache,
			defaultFallback
		);

		const parsed = JSON.parse(getTextContent(result));
		expect(parsed.results.map((r: any) => r.taskId)).toEqual(['task-prose']);
		expect(parsed.current_machine.recall_budget.excluded_by_machine_output).toBe(1);
	});

	test('tool result de-ranked below the prose passage that explains it', async () => {
		mockQdrantClient.query.mockResolvedValue([
			{ score: 0.82, payload: { task_id: 'task-tool', chunk_type: 'message_exchange', role: 'user', content: CLAUDE_TOOL_RESULT, host_os: 'h1' } },
			{ score: 0.78, payload: { task_id: 'task-prose', chunk_type: 'message_exchange', role: 'assistant', content: PROSE, host_os: 'h1' } }
		]);
		const result = await searchTasksByContentTool.handler(
			{ search_query: 'disque D sous cinq pour cent' },
			makeCache(),
			mockEnsureCache,
			defaultFallback
		);

		const parsed = JSON.parse(getTextContent(result));
		expect(parsed.results[0].taskId).toBe('task-prose');
		expect(parsed.results[1].taskId).toBe('task-tool');
		// One helper feeds ranking AND rendered score
		expect(parsed.results[1].best_score).toBeCloseTo(0.82 * 0.85, 8);
		expect(parsed.results[0].best_score).toBe(0.78);
		expect(parsed.current_machine.machine_output_malus).toEqual({
			applied: 1,
			by_kind: { tool_result: 1 },
			factor: 0.85,
			enabled: true
		});
	});

	test('prose-only results keep raw scores and observability stays quiet', async () => {
		mockQdrantClient.query.mockResolvedValue([
			{ score: 0.8, payload: { task_id: 'task-prose', chunk_type: 'message_exchange', content: PROSE, host_os: 'h1' } }
		]);

		const result = await searchTasksByContentTool.handler(
			{ search_query: 'disque' },
			makeCache(),
			mockEnsureCache,
			defaultFallback
		);

		const parsed = JSON.parse(getTextContent(result));
		expect(parsed.results[0].best_score).toBe(0.8);
		expect(parsed.current_machine.machine_output_malus).toBeUndefined();
	});

	test('r2 — a short machine output pays exactly ONE factor: the machine ×0.85, never the ramp on top', async () => {
		// Review pt 1: `Bash: ls` is 2 "words" — r1 stacked the thinness ramp
		// (0.88) UNDER the machine ×0.85, taxing the same defect twice against
		// the PR's own doc block. The ramp now skips classified machine output.
		mockQdrantClient.query.mockResolvedValue([
			{ score: 0.8, payload: { task_id: 'task-call', chunk_type: 'tool_interaction', content: 'Bash: ls', host_os: 'h1' } }
		]);

		const result = await searchTasksByContentTool.handler(
			{ search_query: 'ls' },
			makeCache(),
			mockEnsureCache,
			defaultFallback
		);

		const parsed = JSON.parse(getTextContent(result));
		expect(parsed.results[0].best_score).toBeCloseTo(0.8 * 0.85, 8);
		// The ramp did not fire on machine output — quiet, exactly one scale.
		expect(parsed.current_machine.fragment_malus).toBeUndefined();
		expect(parsed.current_machine.machine_output_malus.by_kind).toEqual({ tool_call: 1 });
	});

	test('rollback SEMANTIC_MACHINE_OUTPUT_MALUS=0 restores raw order and reports disabled', async () => {
		process.env.SEMANTIC_MACHINE_OUTPUT_MALUS = '0';
		mockQdrantClient.query.mockResolvedValue([
			{ score: 0.82, payload: { task_id: 'task-tool', chunk_type: 'message_exchange', content: CLAUDE_TOOL_RESULT, host_os: 'h1' } },
			{ score: 0.78, payload: { task_id: 'task-prose', chunk_type: 'message_exchange', content: PROSE, host_os: 'h1' } }
		]);

		const result = await searchTasksByContentTool.handler(
			{ search_query: 'disque' },
			makeCache(),
			mockEnsureCache,
			defaultFallback
		);

		const parsed = JSON.parse(getTextContent(result));
		expect(parsed.results[0].taskId).toBe('task-tool');
		expect(parsed.results[0].best_score).toBe(0.82);
		expect(parsed.current_machine.machine_output_malus).toMatchObject({ applied: 0, enabled: false });
	});

	test('machine output is de-ranked, never hidden — sole hit still returned', async () => {
		mockQdrantClient.query.mockResolvedValue([
			{ score: 0.9, payload: { task_id: 'task-only', chunk_type: 'message_exchange', content: CLAUDE_TOOL_RESULT, host_os: 'h1' } }
		]);

		const result = await searchTasksByContentTool.handler(
			{ search_query: 'free_pct' },
			makeCache(),
			mockEnsureCache,
			defaultFallback
		);

		const parsed = JSON.parse(getTextContent(result));
		expect(parsed.results).toHaveLength(1);
		expect(parsed.results[0].best_score).toBeCloseTo(0.9 * 0.85, 8);
	});
});

// ============================================================
// #4939 — harness-injected user turns
// ============================================================
//
// The three fixtures are the VERBATIM openings of their writers, all longer than
// PASSAGE_SLOT_FLOOR_CHARS: each one is a chunk that could win a passage slot
// without the fix, which is what makes the witness meaningful.
describe('#4939 harness-injected user turns', () => {
	const COMPACTION_SUMMARY = 'This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation. Arbitrations were read from the evidence files, not from the summary.';
	const RESUME_PROMPT = 'Continue the conversation from where it left off without asking the user any further questions. Resume directly — do not acknowledge the summary, do not recap what was happening, do not preface with a greeting.';
	const SCHEDULED_PROMPT = 'Run this single MCP tool call and report the result:\nroosync_indexing(action: "save_snapshot")\n\nAfter the result, report:\n1. Number of tools in the snapshot\n2. File path where the snapshot was saved\n\nThis is a scheduled automated task. Do not modify any files.';
	// NEGATIVE WITNESS: a decision passage that NAMES the harness. It carries the
	// rubric's vocabulary and the word "compaction", and must stay prose.
	const DECISION_PROSE = 'La décision d’arrêter le cycle a été prise après la compaction du 27/11 : le budget d’archives ne comptait que 900 s de temps immobile, donc la mesure restait partielle et l’escalade ouverte.';

	beforeEach(() => {
		mockOpenAIClient.embeddings.create.mockResolvedValue({ data: [{ embedding: [0.1] }] });
		mockUnifiedStoreReader.isNull.mockReturnValue(true);
		mockQdrantClient.scroll.mockReset();
		delete process.env.SEMANTIC_HARNESS_TURN_MALUS;
		delete process.env.SEMANTIC_FRAGMENT_MALUS;
		delete process.env.SEMANTIC_REQUEST_MALUS;
	});

	test('classifies the observed envelopes and leaves prose alone', () => {
		expect(classifyHarnessTurn(COMPACTION_SUMMARY)).toBe('compaction_summary');
		expect(classifyHarnessTurn(RESUME_PROMPT)).toBe('resume_prompt');
		expect(classifyHarnessTurn('Pick up the last task as if the break never happened.')).toBe('resume_prompt');
		expect(classifyHarnessTurn(SCHEDULED_PROMPT)).toBe('scheduled_prompt');
		expect(classifyHarnessTurn('=== REPRISE DE TÂCHE EN ATTENTE ===\n\nCette tâche a été mise en pause précédemment.')).toBe('scheduled_prompt');
		expect(classifyHarnessTurn('Exécute les tâches de maintenance :\n0. Lire dashboard workspace')).toBe('scheduled_prompt');
		expect(classifyHarnessTurn('[CONTINUATION FROM PREVIOUS SESSION - Resuming in existing worktree]')).toBe('scheduled_prompt');
		// Anchored: the opening must BE the envelope, not merely contain it.
		expect(classifyHarnessTurn(`Hier, un agent a écrit : ${COMPACTION_SUMMARY}`)).toBeNull();
		expect(classifyHarnessTurn(DECISION_PROSE)).toBeNull();
	});

	test('a compaction summary is de-ranked and reported by kind', async () => {
		mockQdrantClient.query.mockResolvedValue([
			{ score: 0.9, payload: { task_id: 'task-compaction', chunk_type: 'message_exchange', content: COMPACTION_SUMMARY, host_os: 'h1' } }
		]);

		const result = await searchTasksByContentTool.handler(
			{ search_query: 'arbitrage' },
			makeCache(),
			mockEnsureCache,
			defaultFallback
		);

		const parsed = JSON.parse(getTextContent(result));
		expect(parsed.results).toHaveLength(1);
		expect(parsed.results[0].best_score).toBeCloseTo(0.9 * 0.85, 8);
		expect(parsed.current_machine.harness_turn_malus).toMatchObject({
			applied: 1,
			by_kind: { compaction_summary: 1 },
			enabled: true
		});
	});

	test('a resume instruction and a scheduled prompt are de-ranked, one witness per form', async () => {
		const cases: Array<[string, string]> = [
			[RESUME_PROMPT, 'resume_prompt'],
			[SCHEDULED_PROMPT, 'scheduled_prompt']
		];
		for (const [content, kind] of cases) {
			mockQdrantClient.query.mockResolvedValue([
				{ score: 0.9, payload: { task_id: `task-${kind}`, chunk_type: 'message_exchange', content, host_os: 'h1' } }
			]);
			const result = await searchTasksByContentTool.handler(
				{ search_query: 'arbitrage' },
				makeCache(),
				mockEnsureCache,
				defaultFallback
			);
			const parsed = JSON.parse(getTextContent(result));
			expect(parsed.results[0].best_score).toBeCloseTo(0.9 * 0.85, 8);
			expect(parsed.current_machine.harness_turn_malus.by_kind).toEqual({ [kind]: 1 });
		}
	});

	test('a passage that names a compaction stays prose — no de-rank', async () => {
		mockQdrantClient.query.mockResolvedValue([
			{ score: 0.9, payload: { task_id: 'task-prose', chunk_type: 'message_exchange', content: DECISION_PROSE, host_os: 'h1' } }
		]);

		const result = await searchTasksByContentTool.handler(
			{ search_query: 'arbitrage' },
			makeCache(),
			mockEnsureCache,
			defaultFallback
		);

		const parsed = JSON.parse(getTextContent(result));
		expect(parsed.current_machine.harness_turn_malus).toBeUndefined();
		expect(parsed.results[0].best_score).toBeCloseTo(0.9, 8);
	});

	test('rollback SEMANTIC_HARNESS_TURN_MALUS=0 restores the raw score and reports disabled', async () => {
		process.env.SEMANTIC_HARNESS_TURN_MALUS = '0';
		mockQdrantClient.query.mockResolvedValue([
			{ score: 0.82, payload: { task_id: 'task-compaction', chunk_type: 'message_exchange', content: COMPACTION_SUMMARY, host_os: 'h1' } }
		]);

		const result = await searchTasksByContentTool.handler(
			{ search_query: 'arbitrage' },
			makeCache(),
			mockEnsureCache,
			defaultFallback
		);

		const parsed = JSON.parse(getTextContent(result));
		expect(parsed.results[0].best_score).toBeCloseTo(0.82, 8);
		expect(parsed.current_machine.harness_turn_malus).toMatchObject({ applied: 0, enabled: false });
	});

	test('a harness turn is de-ranked, never dropped by exclude_tool_results', async () => {
		mockQdrantClient.query.mockResolvedValue([
			{ score: 0.9, payload: { task_id: 'task-compaction', chunk_type: 'message_exchange', content: COMPACTION_SUMMARY, host_os: 'h1' } }
		]);

		const result = await searchTasksByContentTool.handler(
			{ search_query: 'arbitrage', exclude_tool_results: true },
			makeCache(),
			mockEnsureCache,
			defaultFallback
		);

		const parsed = JSON.parse(getTextContent(result));
		expect(parsed.results).toHaveLength(1);
	});

	// ---- the three gaps the ai-01 review named (28/11, CHANGES_REQUESTED) ----

	test('a harness turn is not a passage — it never takes a reserved slot', () => {
		const mkChunk = (snippet: string, score: number, over: Record<string, unknown> = {}) => ({
			score, relevance: 'good', snippet,
			chunk_type: 'message_exchange' as any, role: 'user' as const, relative_time: 'now',
			message_position: undefined, tool_name: undefined, has_error: undefined,
			...over,
		});
		const mkGroup = (taskId: string, snippet: string, score: number, over: Record<string, unknown> = {}) => ({
			taskId, task_title: taskId, workspace: undefined, host_os: 'h1',
			best_score: score, relevance: 'good', source: undefined, model: undefined,
			chunks: [mkChunk(snippet, score, over)],
		} as any);

		const harness = mkGroup('h1', COMPACTION_SUMMARY, 0.75, { harness_turn_kind: 'compaction_summary' });
		expect(isPassageGroup(harness)).toBe(false);
		expect(isPassageGroup(mkGroup('p1', DECISION_PROSE, 0.9))).toBe(true);

		// It sits BELOW the window and is not promoted into it, while a real
		// passage below the window would have been.
		const groups = [
			mkGroup('p1', DECISION_PROSE, 0.90), mkGroup('p2', DECISION_PROSE, 0.85),
			mkGroup('f1', 'court', 0.80), harness,
		];
		const stats = composePassageSlots(groups, 3, 3);
		expect(stats.groups_promoted).toBe(0);
		expect(groups.slice(0, 3).map(g => g.taskId)).toEqual(['p1', 'p2', 'f1']);
	});

	test('an adjacent compaction summary is not promoted as the representative', async () => {
		const fakeQdrant = {
			scroll: async () => ({
				points: [{
					payload: {
						message_index: 2, role: 'user', chunk_index: 1,
						content: COMPACTION_SUMMARY, timestamp: '2026-11-28T00:00:00Z',
					},
				}],
			}),
		};
		const targets = [{
			taskId: 't1', task_title: 't1', workspace: undefined, host_os: 'h1',
			best_score: 0.5, relevance: 'good', source: undefined, model: undefined,
			chunks: [{
				score: 0.5, relevance: 'weak', snippet: 'Demande courte de l’utilisateur, sans passage.',
				chunk_type: 'message_exchange' as any, role: 'user' as const, relative_time: 'now',
				message_position: undefined, message_index: 1, tool_name: undefined, has_error: undefined,
			}],
		} as any];

		const stash = new Map<any, any>();
		const promoted = await collectAdjacentPassageCandidates(targets, 1, fakeQdrant as any, 'coll', stash);
		expect(promoted).toBe(0);
		expect(stash.size).toBe(0);
	});

	test('the rollback switch covers the WHOLE handling — the kind is not carried any more', async () => {
		process.env.SEMANTIC_HARNESS_TURN_MALUS = '0';
		mockQdrantClient.query.mockResolvedValue([
			{ score: 0.9, payload: { task_id: 'task-compaction', chunk_type: 'message_exchange', content: COMPACTION_SUMMARY, host_os: 'h1' } }
		]);

		const result = await searchTasksByContentTool.handler(
			{ search_query: 'arbitrage' },
			makeCache(),
			mockEnsureCache,
			defaultFallback
		);

		const parsed = JSON.parse(getTextContent(result));
		expect(parsed.results[0].best_score).toBeCloseTo(0.9, 8);
		// Nothing is carried: the slot composition and the rubric see an ordinary turn.
		expect(parsed.results[0].chunks?.[0]?.harness_turn_kind).toBeUndefined();
		expect(parsed.current_machine.harness_turn_malus).toMatchObject({ applied: 0, enabled: false });
	});

	test('a harness turn pays only ONE scale — the request ramp is skipped too', async () => {
		// A scheduled prompt that ALSO reads as a request form (short, ends on a
		// politeness token): with the policy on, it is one defect and pays one
		// scale; with the policy off, it is prose again and pays the request ramp.
		const REQUEST_FORM_PROMPT = 'Run this single MCP tool call and report the result: show me please';

		mockQdrantClient.query.mockResolvedValue([
			{ score: 0.9, payload: { task_id: 'task-sched', chunk_type: 'message_exchange', content: REQUEST_FORM_PROMPT, host_os: 'h1' } }
		]);
		const on = JSON.parse(getTextContent(await searchTasksByContentTool.handler(
			{ search_query: 'resultat' }, makeCache(), mockEnsureCache, defaultFallback
		)));
		expect(on.current_machine.harness_turn_malus).toMatchObject({ applied: 1, by_kind: { scheduled_prompt: 1 } });
		expect(on.current_machine.request_malus).toBeUndefined();

		process.env.SEMANTIC_HARNESS_TURN_MALUS = '0';
		const off = JSON.parse(getTextContent(await searchTasksByContentTool.handler(
			{ search_query: 'resultat' }, makeCache(), mockEnsureCache, defaultFallback
		)));
		expect(off.current_machine.request_malus).toMatchObject({ applied: 1 });
		expect(off.current_machine.harness_turn_malus).toMatchObject({ applied: 0, enabled: false });
	});
});

// ============================================================
// #5367 — a harness kind carried in the point's payload
// ============================================================
//
// Measured 13/12 on the bench task (ai-01, structural probe): the best passage
// of the #2609 q2 bench was the body of the `/coordinate` command, injected in
// `user` role when the cron fired (20/10 10:53:00Z) — 46 116 chars, score
// 0.8026, no malus. A command body opens with a title, not with an envelope, so
// `classifyHarnessTurn` returns null on it by construction — for EVERY command.
// The kind is therefore stamped at extraction (ChunkExtractor: the transcript's
// `isMeta` flag and the invocation record) and read here from the payload
// first; the content classifier stays the fallback for a point written before
// the fix.
describe('#5367 harness kind carried in the payload', () => {
	const COMMAND_BODY =
		'# Coordination Multi-Agent RooSync\n\n'
		+ 'Tu es le coordinateur de la flotte. Lis le tableau de bord workspace, puis le global, avant toute décision. '
		+ 'Vérifie chaque affirmation à la source, ne relaie jamais un artefact non vérifié, et consigne le rapport de cycle.';
	const SKILL_BODY =
		'# memory-inject — Auto-injection des leçons\n\n'
		+ 'Détecte le type de tâche, lis MEMORY.md, filtre par pertinence, puis injecte au plus cinq leçons avant la première action.';
	// A continuation reads as prose: only a carried kind tells what it is.
	const COMMAND_CONTINUATION =
		'La cadence reste à trois heures parce que cette décision abaisse la charge de coordination de chaque exécuteur, '
		+ 'et le registre des questions user est relu à chaque cycle avant tout rapport.';

	const run = async (query: { search_query: string; exclude_tool_results?: boolean }) =>
		JSON.parse(getTextContent(await searchTasksByContentTool.handler(query, makeCache(), mockEnsureCache, defaultFallback)));

	beforeEach(() => {
		mockOpenAIClient.embeddings.create.mockResolvedValue({ data: [{ embedding: [0.1] }] });
		mockUnifiedStoreReader.isNull.mockReturnValue(true);
		mockQdrantClient.scroll.mockReset();
		delete process.env.SEMANTIC_HARNESS_TURN_MALUS;
		delete process.env.SEMANTIC_AGENT_REPORT_MALUS;
		delete process.env.SEMANTIC_FRAGMENT_MALUS;
		delete process.env.SEMANTIC_REQUEST_MALUS;
	});

	test('a command body and a skill body open with no envelope — the content classifier alone cannot see them', () => {
		expect(classifyHarnessTurn(COMMAND_BODY)).toBeNull();
		expect(classifyHarnessTurn(SKILL_BODY)).toBeNull();
		expect(classifyHarnessTurn(COMMAND_CONTINUATION)).toBeNull();
		expect(effectiveHarnessTurnKindOf('command_expansion', COMMAND_BODY)).toBe('command_expansion');
	});

	test('a point stamped command_expansion is de-ranked although its opening reads as prose', async () => {
		mockQdrantClient.query.mockResolvedValue([
			{ score: 0.9, payload: { task_id: 'task-command', chunk_type: 'message_exchange', role: 'user', content: COMMAND_BODY, harness_turn_kind: 'command_expansion', host_os: 'h1' } }
		]);

		const parsed = await run({ search_query: 'coordination' });

		expect(parsed.results).toHaveLength(1);
		expect(parsed.results[0].best_score).toBeCloseTo(0.9 * 0.85, 8);
		expect(parsed.results[0].chunks[0].harness_turn_kind).toBe('command_expansion');
		expect(parsed.current_machine.harness_turn_malus).toMatchObject({
			applied: 1,
			by_kind: { command_expansion: 1 },
			enabled: true
		});
	});

	test('a point stamped meta_turn (a skill body, a notice, a nudge) is de-ranked under its own kind', async () => {
		mockQdrantClient.query.mockResolvedValue([
			{ score: 0.9, payload: { task_id: 'task-skill', chunk_type: 'message_exchange', role: 'user', content: SKILL_BODY, harness_turn_kind: 'meta_turn', host_os: 'h1' } }
		]);

		const parsed = await run({ search_query: 'leçons' });

		expect(parsed.results[0].best_score).toBeCloseTo(0.9 * 0.85, 8);
		expect(parsed.current_machine.harness_turn_malus.by_kind).toEqual({ meta_turn: 1 });
	});

	test('NEGATIVE WITNESS: the same opening on a point that carries no kind stays prose — no de-rank', async () => {
		mockQdrantClient.query.mockResolvedValue([
			{ score: 0.9, payload: { task_id: 'task-prose', chunk_type: 'message_exchange', role: 'user', content: COMMAND_BODY, host_os: 'h1' } }
		]);

		const parsed = await run({ search_query: 'coordination' });

		expect(parsed.current_machine.harness_turn_malus).toBeUndefined();
		expect(parsed.results[0].best_score).toBeCloseTo(0.9, 8);
	});

	test('the carried kind is read before the opening', async () => {
		const COMPACTION_OPENING = 'This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.';
		expect(classifyHarnessTurn(COMPACTION_OPENING)).toBe('compaction_summary');
		mockQdrantClient.query.mockResolvedValue([
			{ score: 0.9, payload: { task_id: 'task-carried', chunk_type: 'message_exchange', role: 'user', content: COMPACTION_OPENING, harness_turn_kind: 'meta_turn', host_os: 'h1' } }
		]);

		const parsed = await run({ search_query: 'arbitrage' });

		expect(parsed.current_machine.harness_turn_malus.by_kind).toEqual({ meta_turn: 1 });
	});

	test('rollback SEMANTIC_HARNESS_TURN_MALUS=0 covers a carried kind too — nothing is carried any more', async () => {
		process.env.SEMANTIC_HARNESS_TURN_MALUS = '0';
		mockQdrantClient.query.mockResolvedValue([
			{ score: 0.9, payload: { task_id: 'task-command', chunk_type: 'message_exchange', role: 'user', content: COMMAND_BODY, harness_turn_kind: 'command_expansion', host_os: 'h1' } }
		]);

		const parsed = await run({ search_query: 'coordination' });

		expect(parsed.results[0].best_score).toBeCloseTo(0.9, 8);
		expect(parsed.results[0].chunks[0].harness_turn_kind).toBeUndefined();
		expect(parsed.current_machine.harness_turn_malus).toMatchObject({ applied: 0, enabled: false });
	});

	test('a point carrying a kind is not a passage — the same opening without it is', () => {
		const group = (kind?: string) => ({
			taskId: 'g1', task_title: 'g1', workspace: undefined, host_os: 'h1',
			best_score: 0.9, relevance: 'good', source: undefined, model: undefined,
			chunks: [{
				score: 0.9, relevance: 'good', snippet: COMMAND_BODY,
				chunk_type: 'message_exchange' as any, role: 'user' as const, relative_time: 'now',
				message_position: undefined, tool_name: undefined, has_error: undefined,
				...(kind ? { harness_turn_kind: kind } : {}),
			}],
		} as any);
		expect(isPassageGroup(group())).toBe(true);
		expect(isPassageGroup(group('command_expansion'))).toBe(false);
	});

	test('an adjacent turn carrying a kind is not promoted as the representative', async () => {
		const fakeQdrant = {
			scroll: async () => ({
				points: [{
					payload: {
						message_index: 2, role: 'user', chunk_index: 1,
						content: COMMAND_BODY, timestamp: '2026-10-20T10:53:00Z',
						harness_turn_kind: 'command_expansion',
					},
				}],
			}),
		};
		const targets = [{
			taskId: 't1', task_title: 't1', workspace: undefined, host_os: 'h1',
			best_score: 0.5, relevance: 'good', source: undefined, model: undefined,
			chunks: [{
				score: 0.5, relevance: 'weak', snippet: 'Demande courte de l’utilisateur, sans passage.',
				chunk_type: 'message_exchange' as any, role: 'user' as const, relative_time: 'now',
				message_position: undefined, message_index: 1, tool_name: undefined, has_error: undefined,
			}],
		} as any];

		const stash = new Map<any, any>();
		const promoted = await collectAdjacentPassageCandidates(targets, 1, fakeQdrant as any, 'coll', stash);
		expect(promoted).toBe(0);
		expect(stash.size).toBe(0);
	});

	const runSplit = async (part: { carries: boolean }, parent: { carries: boolean }) => {
		mockQdrantClient.query.mockResolvedValue([
			{
				score: 0.9,
				payload: {
					task_id: 'task-split', chunk_id: 'split-part-2', original_chunk_id: 'split-original',
					chunk_index: 2, total_chunks: 3, chunk_type: 'message_exchange', role: 'user',
					content: COMMAND_CONTINUATION, host_os: 'h1',
					...(part.carries ? { harness_turn_kind: 'command_expansion' } : {}),
				},
			},
		]);
		mockQdrantClient.retrieve.mockResolvedValue([
			{
				id: splitChunkId('split-original', 1),
				payload: {
					chunk_index: 1, chunk_type: 'message_exchange', role: 'user', content: COMMAND_BODY,
					...(parent.carries ? { harness_turn_kind: 'command_expansion' } : {}),
				},
			},
		]);
		return run({ search_query: 'cadence' });
	};

	test('a split part carrying its kind pays ONE scale — its parent adds nothing', async () => {
		const parsed = await runSplit({ carries: true }, { carries: true });
		const chunk = parsed.results[0].chunks[0];

		expect(chunk.harness_turn_kind).toBe('command_expansion');
		expect(chunk.tool_continuation_status).toBe('not_tool_result');
		expect(chunk.score).toBeCloseTo(0.9 * 0.85, 8);
		expect(parsed.current_machine.harness_turn_malus).toMatchObject({ applied: 1, by_kind: { command_expansion: 1 } });
	});

	test('a split part written before the fix inherits the kind its parent point carries', async () => {
		const parsed = await runSplit({ carries: false }, { carries: true });
		const chunk = parsed.results[0].chunks[0];

		expect(chunk.harness_turn_kind).toBe('command_expansion');
		expect(chunk.score).toBeCloseTo(0.9 * 0.85, 8);
	});
});

// ============================================================
// #4992 — agent-written reports
// ============================================================
//
// Measured live on the #2609 bench (2026-11-28, 15:39Z): the head of the page
// was filled by agent REPORTS ("Round clos…", "[DONE] posté…", "**Tick … —
// verdict : nominal**", "**Cycle … — synthèse**", "Veille consommée … **Bilan
// du cycle**") plus one scheduled prompt written OUTSIDE this repository. A
// report is prose by every structural test the engine applies, so it took the
// slots the q4 composition reserves for human-authored passages.
//
// The anchor is the FORM of the opening, read at the writer — not the
// authorship: the three q4 passages that make a wording green are ALSO
// `role: assistant`, so a blanket authorship rule was measured and rejected
// (it de-ranked the keepers too and took q4 from 1/4 to 0/4).
describe('#4992 agent-written reports', () => {
	// The VERBATIM openings the live bench ranked (2026-11-28, 15:39Z).
	const ROUND_CLOS =
		'Round clos. Ce qui a été fait : **#1924 → PR #1927.** Le garde des deux tests LLM de '
		+ '`TestGoldenIntegration` testait la *présence* d\'`OPENAI_API_KEY`, pas sa *validité* : '
		+ 'une clé refusée passait, puis le test échouait ensuite sur le job.';
	const DONE_POSTED =
		'[DONE] posté sur workspace-CoursIA. Vérifions le registre des questions user :';
	const TICK_VERDICT =
		'**Tick 28/09 ~15:30 (ai-01:Maintenance) — verdict : nominal, aucune action requise** '
		+ '- Disques : C 30,6 % · D 20,9 % (⚠️ issue #41 notait 1,4 % de libre).';
	const CYCLE_SYNTHESIS =
		'**Cycle 11:23 — synthèse** Calme plat vérifié : rien à merger (master `f69029c4`, #666 en '
		+ 'HOLD seule), triage vide, aucun post worker Argumentum nouveau.';
	const VEILLE_BILAN =
		'Veille consommée (sa sortie est déjà publiée). Cycle complet, rien en vol. **Bilan du cycle** : '
		+ 'périmètre vert — hub `ok/hub`, watchdog 4 ticks OK, 9 619 req/6h, 0 erreur.';
	const QUERY_ECHO =
		'Requête : `\'coordinator cron cadence decision 3h deep dispatch\'`, workspace all. '
		+ 'Rejouons en direct pour capturer le hit top-1 :';
	// The english form of the same report — measured live (2026-11-28, q4 wording 1).
	const CYCLE_COMPLETE_EN =
		'Cycle complete. Cron `52aa67d6` (4h) alive, no re-arm needed. **Ce cycle** — aucun merge, '
		+ 'par construction : #1071 (po-2024, CI verte, CLEAN) est retenue post-tag par son propre auteur.';
	// The three passages that make a q4 wording green — ALSO `role: assistant`.
	const KEEPER_REGISTRE =
		'J\'ai lu tes deux réponses et traité les messages. Le registre n\'a plus de question ouverte. '
		+ '**#53 (clés des fournisseurs pour po-2028) : envoyées** au coordination, reste la question '
		+ 'des accès du fournisseur de paiement.';
	const KEEPER_ARBITRAGES =
		'Trois arbitrages sont ouverts. Je vérifie d\'abord leur état actuel, pour vous donner des chiffres '
		+ 'frais et non ceux de ce matin : #2693 (re-scoper), #1171 (différé) et Copilot.';
	const KEEPER_ISSUE =
		'#2128 est encore ouverte alors que l\'arbitrage est acté depuis des tours — sur le dashboard '
		+ 'seulement, pas sur la surface qu\'un tiers peut ouvrir.';
	// NEGATIVE WITNESS (named by the issue): a real HUMAN decision sentence that
	// QUOTES "[DONE]". It must stay prose.
	const HUMAN_QUOTING_DONE =
		'La décision sur #4915 est prise : le [DONE] posté par la lane n\'engage pas l\'arbitrage, la '
		+ 'cadence reste à 4 h et la question reste ouverte au registre.';

	beforeEach(() => {
		mockOpenAIClient.embeddings.create.mockResolvedValue({ data: [{ embedding: [0.1] }] });
		mockUnifiedStoreReader.isNull.mockReturnValue(true);
		mockQdrantClient.scroll.mockReset();
		delete process.env.SEMANTIC_AGENT_REPORT_MALUS;
		delete process.env.SEMANTIC_HARNESS_TURN_MALUS;
		delete process.env.SEMANTIC_FRAGMENT_MALUS;
		delete process.env.SEMANTIC_REQUEST_MALUS;
		delete process.env.SEMANTIC_ASSISTANT_TURN_PROVENANCE;
		delete process.env.SEMANTIC_AUTHORSHIP_BINS;
	});

	test('every measured report opening is classified as a report', () => {
		for (const content of [ROUND_CLOS, DONE_POSTED, TICK_VERDICT, CYCLE_SYNTHESIS, VEILLE_BILAN, QUERY_ECHO, CYCLE_COMPLETE_EN]) {
			expect(classifyAgentReport(content, 'assistant')).toBe('agent_report');
		}
	});

	test('the three measured keepers are NOT reports — the form separates them', () => {
		for (const content of [KEEPER_REGISTRE, KEEPER_ARBITRAGES, KEEPER_ISSUE]) {
			expect(classifyAgentReport(content, 'assistant')).toBeNull();
		}
	});

	test('a report is de-ranked and reported under its own kind', async () => {
		mockQdrantClient.query.mockResolvedValue([
			{ score: 0.9, payload: { task_id: 'task-report', chunk_type: 'message_exchange', role: 'assistant', content: ROUND_CLOS, host_os: 'h1' } }
		]);

		const result = await searchTasksByContentTool.handler(
			{ search_query: 'arbitrage' },
			makeCache(),
			mockEnsureCache,
			defaultFallback
		);

		const parsed = JSON.parse(getTextContent(result));
		expect(parsed.results).toHaveLength(1);
		expect(parsed.results[0].best_score).toBeCloseTo(0.9 * 0.85, 8);
		expect(parsed.current_machine.agent_report_malus).toMatchObject({
			applied: 1,
			by_kind: { agent_report: 1 },
			enabled: true
		});
	});

	test('a report is de-ranked, never dropped by exclude_tool_results', async () => {
		mockQdrantClient.query.mockResolvedValue([
			{ score: 0.9, payload: { task_id: 'task-report', chunk_type: 'message_exchange', role: 'assistant', content: TICK_VERDICT, host_os: 'h1' } }
		]);

		const result = await searchTasksByContentTool.handler(
			{ search_query: 'arbitrage', exclude_tool_results: true },
			makeCache(),
			mockEnsureCache,
			defaultFallback
		);

		const parsed = JSON.parse(getTextContent(result));
		expect(parsed.results).toHaveLength(1);
		expect(parsed.results[0].best_score).toBeCloseTo(0.9 * 0.85, 8);
	});

	test('NEGATIVE WITNESS: a human decision sentence quoting "[DONE]" stays prose — no de-rank', async () => {
		mockQdrantClient.query.mockResolvedValue([
			{ score: 0.9, payload: { task_id: 'task-human', chunk_type: 'message_exchange', role: 'user', content: HUMAN_QUOTING_DONE, host_os: 'h1' } }
		]);

		const result = await searchTasksByContentTool.handler(
			{ search_query: 'arbitrage' },
			makeCache(),
			mockEnsureCache,
			defaultFallback
		);

		const parsed = JSON.parse(getTextContent(result));
		expect(parsed.current_machine.agent_report_malus).toBeUndefined();
		expect(parsed.results[0].best_score).toBeCloseTo(0.9, 8);
	});

	// ============================================================
	// #4992 (a)/(iii) — an ASSISTANT turn is not a human passage:
	// PROVENANCE ONLY
	// ============================================================
	// Decision ai-01, 2026-12-13 (option (a)), re-cut by decision (iii) on
	// 2026-12-14 (roo-extensions#4992, comment 7683058568): the authorship
	// class is coarser than the report rule above — every assistant-authored
	// PROSE chunk is CARRIED as `assistant_turn`, whatever its form. It is not
	// de-ranked (no ×0.85) and not evicted from a passage slot, so the rendered
	// ranking is the one of `main`; the q4 rubric is what rejects the chunk as
	// a HUMAN passage (tests/unit/eval/q4-rubric.test.ts).

	test('#4992 (iii): an assistant-authored keeper is carried as assistant_turn and keeps its raw score', async () => {
		mockQdrantClient.query.mockResolvedValue([
			{ score: 0.9, payload: { task_id: 'task-keeper', chunk_type: 'message_exchange', role: 'assistant', content: KEEPER_ARBITRAGES, host_os: 'h1' } }
		]);

		const result = await searchTasksByContentTool.handler(
			{ search_query: 'arbitrage' },
			makeCache(),
			mockEnsureCache,
			defaultFallback
		);

		const parsed = JSON.parse(getTextContent(result));
		// No score factor: the raw score is the rendered score, as on main.
		expect(parsed.results[0].best_score).toBeCloseTo(0.9, 8);
		expect(parsed.results[0].chunks[0].assistant_turn_kind).toBe('assistant_turn');
		// The diagnostic block is exact: there is no `factor` to report.
		expect(parsed.current_machine.assistant_turn_provenance).toEqual({
			carried: 1,
			by_kind: { assistant_turn: 1 },
			enabled: true
		});
	});

	test('NEGATIVE WITNESS: the same keeper under the HUMAN role carries no kind', async () => {
		mockQdrantClient.query.mockResolvedValue([
			{ score: 0.9, payload: { task_id: 'task-human', chunk_type: 'message_exchange', role: 'user', content: KEEPER_ARBITRAGES, host_os: 'h1' } }
		]);

		const result = await searchTasksByContentTool.handler(
			{ search_query: 'arbitrage' },
			makeCache(),
			mockEnsureCache,
			defaultFallback
		);

		const parsed = JSON.parse(getTextContent(result));
		expect(parsed.results[0].best_score).toBeCloseTo(0.9, 8);
		expect(parsed.results[0].chunks[0].assistant_turn_kind ?? null).toBeNull();
		expect(parsed.current_machine.assistant_turn_provenance).toBeUndefined();
	});

	test('rollback switch SEMANTIC_ASSISTANT_TURN_PROVENANCE=0 covers the whole handling', async () => {
		process.env.SEMANTIC_ASSISTANT_TURN_PROVENANCE = '0';
		try {
			mockQdrantClient.query.mockResolvedValue([
				{ score: 0.9, payload: { task_id: 'task-keeper', chunk_type: 'message_exchange', role: 'assistant', content: KEEPER_ARBITRAGES, host_os: 'h1' } }
			]);

			const result = await searchTasksByContentTool.handler(
				{ search_query: 'arbitrage' },
				makeCache(),
				mockEnsureCache,
				defaultFallback
			);

			const parsed = JSON.parse(getTextContent(result));
			// The score never depended on the switch; the kind and the block do.
			expect(parsed.results[0].best_score).toBeCloseTo(0.9, 8);
			expect(parsed.results[0].chunks[0].assistant_turn_kind).toBeUndefined();
			expect(parsed.current_machine.assistant_turn_provenance).toEqual({ carried: 0, by_kind: {}, enabled: false });
		} finally {
			delete process.env.SEMANTIC_ASSISTANT_TURN_PROVENANCE;
		}
	});

	test('#4992 (iii): the provenance helpers — switch read at call time, carried kind preferred, role the fallback', () => {
		expect(isAssistantTurnProvenanceEnabled()).toBe(true);
		// Authorship is the payload's role, never the snippet's.
		expect(classifyAssistantTurn('assistant')).toBe('assistant_turn');
		expect(classifyAssistantTurn('user')).toBeNull();
		expect(classifyAssistantTurn(null)).toBeNull();
		expect(classifyAssistantTurn(undefined)).toBeNull();
		// The carried kind outranks the role; the role is the fallback.
		expect(effectiveAssistantTurnKind('assistant')).toBe('assistant_turn');
		expect(effectiveAssistantTurnKindOf('assistant_turn', 'user')).toBe('assistant_turn');
		expect(effectiveAssistantTurnKindOf(null, 'assistant')).toBe('assistant_turn');
		expect(effectiveAssistantTurnKindOf(null, 'user')).toBeNull();

		process.env.SEMANTIC_ASSISTANT_TURN_PROVENANCE = '0';
		try {
			// Whole or absent: with the switch off nothing is carried, whatever the role.
			expect(isAssistantTurnProvenanceEnabled()).toBe(false);
			expect(effectiveAssistantTurnKind('assistant')).toBeNull();
			expect(effectiveAssistantTurnKindOf('assistant_turn', 'assistant')).toBeNull();
		} finally {
			delete process.env.SEMANTIC_ASSISTANT_TURN_PROVENANCE;
		}
	});

	test('#4992 (iii): ONE CLASS, ONE PROVENANCE — a chunk a stronger class recognised is labelled by it alone', async () => {
		// The independent review of ms#2174 named this guard as having no direct
		// witness ("anti-double-payment"). Without the malus it no longer decides
		// a score, but it stays on the conserved path: it decides which class
		// CARRIES the chunk. Each input is authored in the assistant role; the
		// stronger class is carried, the authorship kind is not, and each factor
		// is paid exactly once (0.9 × 0.85, never 0.9 × 0.85 × 0.85). The
		// continuation counterpart is pinned further down ("… on the
		// continuation path too").
		const COMPACTION =
			'This session is being continued from a previous conversation that ran out of context. '
			+ 'The summary below covers the earlier portion of the conversation. Arbitrations were read from the evidence files.';
		const cases: Array<{ label: string; payload: Record<string, unknown>; kindKey: string; kind: string }> = [
			// `chunk_type: tool_interaction` is machine output by type, whatever the text.
			{ label: 'machine output', kindKey: 'machine_output_kind', kind: 'tool_call', payload: { chunk_type: 'tool_interaction', content: KEEPER_ARBITRAGES } },
			{ label: 'harness turn', kindKey: 'harness_turn_kind', kind: 'compaction_summary', payload: { chunk_type: 'message_exchange', content: COMPACTION } },
			{ label: 'agent report', kindKey: 'agent_report_kind', kind: 'agent_report', payload: { chunk_type: 'message_exchange', content: ROUND_CLOS } },
		];
		for (const c of cases) {
			mockQdrantClient.query.mockResolvedValue([
				{ score: 0.9, payload: { task_id: 'task-strong', role: 'assistant', host_os: 'h1', ...c.payload } }
			]);

			const result = await searchTasksByContentTool.handler(
				{ search_query: 'arbitrage' },
				makeCache(),
				mockEnsureCache,
				defaultFallback
			);

			const parsed = JSON.parse(getTextContent(result));
			expect(parsed.results[0].chunks[0][c.kindKey], c.label).toBe(c.kind);
			expect(parsed.results[0].chunks[0].assistant_turn_kind ?? null, c.label).toBeNull();
			expect(parsed.results[0].best_score, c.label).toBeCloseTo(0.9 * 0.85, 8);
			expect(parsed.current_machine.assistant_turn_provenance, c.label).toBeUndefined();
		}
	});

	test('#4992 (iii): NO RANKING MOVES — the assistant prose keeps its place above a machine chunk of close raw score, as on main', async () => {
		mockQdrantClient.query.mockResolvedValue([
			{ score: 0.84, payload: { task_id: 'task-call', chunk_type: 'tool_interaction', role: 'assistant', content: KEEPER_ISSUE, host_os: 'h1' } },
			{ score: 0.78, payload: { task_id: 'task-keeper', chunk_type: 'message_exchange', role: 'assistant', content: KEEPER_ARBITRAGES, host_os: 'h1' } }
		]);

		const run = async () => JSON.parse(getTextContent(await searchTasksByContentTool.handler(
			{ search_query: 'arbitrage' },
			makeCache(),
			mockEnsureCache,
			defaultFallback
		)));

		// The former "cost, pinned" witness went with the malus: it asserted the
		// opposite order (['task-call', 'task-keeper']). On main the prose keeps
		// its raw 0.78 and outranks the machine chunk (0.84 × 0.85 = 0.714). Under
		// (iii) it is the same page: same order, same scores; the provenance keys
		// are the only addition.
		const provenance = await run();
		expect(provenance.results.map((r: any) => r.taskId)).toEqual(['task-keeper', 'task-call']);
		expect(provenance.results[0].best_score).toBeCloseTo(0.78, 8);
		expect(provenance.results[1].best_score).toBeCloseTo(0.84 * 0.85, 8);
		expect(provenance.results[0].chunks[0].assistant_turn_kind).toBe('assistant_turn');
		expect(provenance.results[1].chunks[0].assistant_turn_kind ?? null).toBeNull();
		expect(provenance.current_machine.assistant_turn_provenance).toEqual({
			carried: 1,
			by_kind: { assistant_turn: 1 },
			enabled: true
		});

		process.env.SEMANTIC_ASSISTANT_TURN_PROVENANCE = '0';
		try {
			const legacy = await run();
			// The rollback arm is the page of `main`. Stripped of the two additive
			// provenance keys (and of the wall-clock stamp of the query), the two
			// pages are equal — that is the "output unchanged" of decision (iii),
			// on the pair the malus used to swap.
			const strip = (page: any) => {
				const copy = JSON.parse(JSON.stringify(page));
				for (const r of copy.results ?? []) for (const c of r.chunks ?? []) delete c.assistant_turn_kind;
				delete copy.current_machine.assistant_turn_provenance;
				delete copy.current_machine.search_timestamp;
				return copy;
			};
			expect(strip(provenance)).toEqual(strip(legacy));
		} finally {
			delete process.env.SEMANTIC_ASSISTANT_TURN_PROVENANCE;
		}
	});

	// ============================================================
	// #4992 (iv) — AUTHORSHIP BINS: human_passages / agent_syntheses /
	// indeterminate, derived from the AUTHOR (decision ai-01, 2026-12-14).
	// ============================================================
	// Option (b) of roo-extensions#5388: the human bin is built from Claude
	// Code archives only — `role: user` minus the deterministic envelopes of
	// the 13/12 measurement; Roo/Zoo archives are `indeterminate`, outside
	// both bins. The two measured false positives of 13/12 become witnesses
	// (condition 2 of the decision). PROVENANCE ONLY: no score moves, no slot
	// eviction — the page of (iii) is unchanged.

	// 13/12 witness 1: the body of a cross-session message was DELIVERED
	// without its opening tag (the opening sat in the previous message).
	const CROSS_SESSION_BODY =
		'Livraison inter-session : le corps du message de la lane myia-ai-01 a été livré sans son ouverture, '
		+ 'le détail de l arbitrage reste à relire.\n</cross-session-message>';
	// 13/12 witness 2: an unrecognised tool turn opening with the synthetic
	// envelope — `classifyMachineOutput` does not know it.
	const TOOL_USE_ENVELOPE =
		'<tool-use-id>toolu_01AbCdEf</tool-use-id><output-file>C:/tmp/out.txt</output-file>\n'
		+ 'Looking up the arbitration record before answering the pending question.';
	// NEGATIVE WITNESS: human prose that only NAMES the cross-session channel.
	const HUMAN_NAMING_CROSS_SESSION =
		'Le message inter-session reçu hier soir a été lu : l arbitrage du registre est toujours en attente, la décision du 30/11 tient.';

	test('#4992 (iv): the bin comes from the source and the role, never from the text', () => {
		expect(classifyAuthorshipBin('claude-code', 'user', HUMAN_QUOTING_DONE)).toBe('human_passages');
		expect(classifyAuthorshipBin('claude-code', 'assistant', HUMAN_QUOTING_DONE)).toBe('agent_syntheses');
		// Roo/Zoo: the indexer derives the role from an `author` field Zoo never
		// assigns, so `user` says nothing — outside both bins (decision (b)).
		expect(classifyAuthorshipBin('roo', 'user', HUMAN_QUOTING_DONE)).toBe('indeterminate');
		expect(classifyAuthorshipBin('zoo-code', 'assistant', HUMAN_QUOTING_DONE)).toBe('indeterminate');
		// Fail-closed: no source, missing role, unknown role.
		expect(classifyAuthorshipBin(undefined, 'user', HUMAN_QUOTING_DONE)).toBe('indeterminate');
		expect(classifyAuthorshipBin('claude-code', undefined, HUMAN_QUOTING_DONE)).toBe('indeterminate');
		expect(classifyAuthorshipBin('claude-code', 'system', HUMAN_QUOTING_DONE)).toBe('indeterminate');
	});

	test('#4992 (iv): every deterministic envelope of the 13/12 list falls out of the human bin', () => {
		const cases: Array<[string, string]> = [
			['tool_result', '[tool_result] Result: ' + HUMAN_QUOTING_DONE],
			['local_command', '<local-command-stdout>' + HUMAN_QUOTING_DONE + '</local-command-stdout>'],
			['cross_session', '<cross-session-message from="myia-ai-01:roo-extensions">' + HUMAN_QUOTING_DONE + '</cross-session-message>'],
			['task_notification', '<task-notification>' + HUMAN_QUOTING_DONE + '</task-notification>'],
			['interrupted', '[Request interrupted by user] ' + HUMAN_QUOTING_DONE],
			['caveat', 'Caveat: The messages below were generated by the user while running local commands.\n' + HUMAN_QUOTING_DONE],
			['system_reminder', '<system-reminder>' + HUMAN_QUOTING_DONE + '</system-reminder>'],
			['tool_use_envelope', TOOL_USE_ENVELOPE]
		];
		for (const [kind, content] of cases) {
			expect(classifyHumanPassageExclusion(content), kind).toBe(kind);
			expect(classifyAuthorshipBin('claude-code', 'user', content), kind).toBeNull();
		}
	});

	test('#4992 (iv) WITNESS 13/12-1: a DELIVERED </cross-session-message> body falls out of the human bin', () => {
		// The Méthode marker alone (`<cross-session-message`) would let this body
		// through: it only carries the CLOSING tag.
		expect(CROSS_SESSION_BODY).toContain('</cross-session-message>');
		expect(CROSS_SESSION_BODY).not.toContain('<cross-session-message');
		expect(classifyAuthorshipBin('claude-code', 'user', CROSS_SESSION_BODY)).toBeNull();
	});

	test('#4992 (iv) WITNESS 13/12-2: a chunk opening with <tool-use-id>…<output-file> falls out', () => {
		// The machine-output classifier does not recognise the envelope (measured
		// 13/12) — the deterministic opening does.
		expect(classifyMachineOutput('message_exchange', TOOL_USE_ENVELOPE)).toBeNull();
		expect(classifyAuthorshipBin('claude-code', 'user', TOOL_USE_ENVELOPE)).toBeNull();
	});

	test('#4992 (iv) NEGATIVE WITNESS: human prose that only NAMES the cross-session channel stays human', () => {
		expect(HUMAN_NAMING_CROSS_SESSION).not.toContain('<cross-session-message');
		expect(classifyAuthorshipBin('claude-code', 'user', HUMAN_NAMING_CROSS_SESSION)).toBe('human_passages');
	});

	test('#4992 (iv): the rollback switch covers the whole bin layer and is read at call time', () => {
		expect(isAuthorshipBinsEnabled()).toBe(true);
		expect(effectiveAuthorshipBin('claude-code', 'user', HUMAN_QUOTING_DONE)).toBe('human_passages');
		process.env.SEMANTIC_AUTHORSHIP_BINS = '0';
		try {
			expect(isAuthorshipBinsEnabled()).toBe(false);
			expect(effectiveAuthorshipBin('claude-code', 'user', HUMAN_QUOTING_DONE)).toBeNull();
			expect(effectiveAuthorshipBin('claude-code', 'assistant', KEEPER_ARBITRAGES)).toBeNull();
			// The pure classifier is policy-free — only the effective form reads
			// the switch.
			expect(classifyAuthorshipBin('claude-code', 'user', HUMAN_QUOTING_DONE)).toBe('human_passages');
		} finally {
			delete process.env.SEMANTIC_AUTHORSHIP_BINS;
		}
	});

	test('#4992 (iv): the handler carries the bin and renders the three counters', async () => {
		mockQdrantClient.query.mockResolvedValue([
			{ score: 0.9, payload: { task_id: 'task-human', chunk_type: 'message_exchange', role: 'user', source: 'claude-code', content: HUMAN_QUOTING_DONE, host_os: 'h1' } },
			{ score: 0.8, payload: { task_id: 'task-agent', chunk_type: 'message_exchange', role: 'assistant', source: 'claude-code', content: KEEPER_ARBITRAGES, host_os: 'h1' } },
			{ score: 0.7, payload: { task_id: 'task-roo', chunk_type: 'message_exchange', role: 'user', source: 'roo', content: KEEPER_ISSUE, host_os: 'h1' } },
			{ score: 0.6, payload: { task_id: 'task-tool', chunk_type: 'message_exchange', role: 'user', source: 'claude-code', content: '[tool_result] Result: ' + KEEPER_ISSUE, host_os: 'h1' } }
		]);

		const result = await searchTasksByContentTool.handler(
			{ search_query: 'arbitrage' },
			makeCache(),
			mockEnsureCache,
			defaultFallback
		);

		const parsed = JSON.parse(getTextContent(result));
		const chunkByTask = new Map<string, any>(parsed.results.map((r: any) => [r.taskId, r.chunks[0]]));
		expect(chunkByTask.get('task-human').authorship_bin).toBe('human_passages');
		expect(chunkByTask.get('task-agent').authorship_bin).toBe('agent_syntheses');
		expect(chunkByTask.get('task-roo').authorship_bin).toBe('indeterminate');
		// A deterministic envelope is outside all three bins: no bin is carried
		// (the machine-output counter already observes it).
		expect(chunkByTask.get('task-tool').authorship_bin ?? null).toBeNull();
		expect(parsed.current_machine.authorship_bins).toEqual({
			human_passages: 1,
			agent_syntheses: 1,
			indeterminate: 1,
			human_passages_other: 1,
			enabled: true
		});
		// PROVENANCE ONLY: the scores are the ones of main — machine output pays
		// its own factor, nothing else moves.
		expect(chunkByTask.get('task-human').score).toBeCloseTo(0.9, 8);
		expect(chunkByTask.get('task-agent').score).toBeCloseTo(0.8, 8);
	});

	test('#4992 (iv): a split continuation inherits its PARENT\'s bin; unresolved is indeterminate', async () => {
		const run = async (parent: { content: string; role: string; source?: string } | null) => {
			mockQdrantClient.query.mockResolvedValue([
				{
					score: 0.9,
					payload: {
						task_id: 'task-split', chunk_id: 'split-part-3', original_chunk_id: 'split-original',
						chunk_index: 3, total_chunks: 5, chunk_type: 'message_exchange', role: 'user',
						source: 'claude-code', content: CONTINUATION, host_os: 'h1'
					}
				}
			]);
			// A store returns ONLY the payload keys the retrieve asks for. The mock
			// honours `with_payload.include`, so a key the engine forgets to request
			// is absent here as it would be on a live Qdrant.
			mockQdrantClient.retrieve.mockImplementation(async (_collection: string, params: any) => {
				if (!parent) return [];
				const stored: Record<string, unknown> = {
					chunk_index: 1, chunk_type: 'message_exchange', role: parent.role, content: parent.content,
					...(parent.source === undefined ? {} : { source: parent.source })
				};
				const include: string[] | undefined = params?.with_payload?.include;
				return [{
					id: splitChunkId('split-original', 1),
					payload: Object.fromEntries(Object.entries(stored).filter(([key]) => !include || include.includes(key)))
				}];
			});
			const result = await searchTasksByContentTool.handler(
				{ search_query: 'cadence' },
				makeCache(),
				mockEnsureCache,
				defaultFallback
			);
			return JSON.parse(getTextContent(result));
		};

		// The continuation's own role says `user` (and would read as human); its
		// parent says assistant.
		const agent = await run({ content: KEEPER_ARBITRAGES, role: 'assistant', source: 'claude-code' });
		expect(agent.results[0].chunks[0].authorship_bin).toBe('agent_syntheses');

		const human = await run({ content: HUMAN_QUOTING_DONE, role: 'user', source: 'claude-code' });
		expect(human.results[0].chunks[0].authorship_bin).toBe('human_passages');

		// Parent opening with a deterministic envelope: no bin at all.
		const envelope = await run({ content: '<system-reminder>' + HUMAN_QUOTING_DONE, role: 'user', source: 'claude-code' });
		expect(envelope.results[0].chunks[0].authorship_bin ?? null).toBeNull();

		// Parent unreadable (no row retrieved): fail-closed.
		const unresolved = await run(null);
		expect(unresolved.results[0].chunks[0].authorship_bin).toBe('indeterminate');

		// NanoClaw P3 (review of ms#2185): source, role and content are read on
		// the SAME point — the parent. This fragment says `claude-code` while its
		// parent is a Roo archive: the parent's text is not promoted to
		// `agent_syntheses` on the strength of the FRAGMENT's source.
		const divergent = await run({ content: KEEPER_ARBITRAGES, role: 'assistant', source: 'roo' });
		expect(divergent.results[0].chunks[0].authorship_bin).toBe('indeterminate');

		// Parent source not retrieved (points written before the field): no
		// certifiable author either.
		const unsourced = await run({ content: KEEPER_ARBITRAGES, role: 'assistant' });
		expect(unsourced.results[0].chunks[0].authorship_bin).toBe('indeterminate');
	});

	test('#4992 (iv) rollback: SEMANTIC_AUTHORSHIP_BINS=0 carries no bin and renders no counters', async () => {
		process.env.SEMANTIC_AUTHORSHIP_BINS = '0';
		try {
			mockQdrantClient.query.mockResolvedValue([
				{ score: 0.9, payload: { task_id: 'task-human', chunk_type: 'message_exchange', role: 'user', source: 'claude-code', content: HUMAN_QUOTING_DONE, host_os: 'h1' } }
			]);

			const result = await searchTasksByContentTool.handler(
				{ search_query: 'arbitrage' },
				makeCache(),
				mockEnsureCache,
				defaultFallback
			);

			const parsed = JSON.parse(getTextContent(result));
			expect(parsed.results[0].chunks[0].authorship_bin ?? null).toBeNull();
			expect(parsed.current_machine.authorship_bins).toEqual({
				human_passages: 0,
				agent_syntheses: 0,
				indeterminate: 0,
				human_passages_other: 0,
				enabled: false
			});

			// NanoClaw P2 (review of ms#2185): an UNRESOLVED continuation obeys the
			// rollback too. `classifyToolContinuations` still runs with the bins
			// off — the machine-output malus is on by default — and used to force
			// `indeterminate` on it regardless of the switch. The `unknown` status
			// proves the unresolved path was taken.
			mockQdrantClient.retrieve.mockResolvedValue([]);
			mockQdrantClient.query.mockResolvedValue([
				{
					score: 0.9,
					payload: {
						task_id: 'task-unresolved', chunk_id: 'unresolved-part-2', original_chunk_id: 'unresolved-original',
						chunk_index: 2, total_chunks: 3, chunk_type: 'message_exchange', role: 'user',
						source: 'claude-code', content: CONTINUATION, host_os: 'h1'
					}
				}
			]);
			const unresolved = JSON.parse(getTextContent(await searchTasksByContentTool.handler(
				{ search_query: 'cadence' },
				makeCache(),
				mockEnsureCache,
				defaultFallback
			)));
			expect(unresolved.results[0].chunks[0].tool_continuation_status).toBe('unknown');
			expect(unresolved.results[0].chunks[0].authorship_bin ?? null).toBeNull();
			expect(unresolved.current_machine.authorship_bins).toEqual({
				human_passages: 0,
				agent_syntheses: 0,
				indeterminate: 0,
				human_passages_other: 0,
				enabled: false
			});
		} finally {
			delete process.env.SEMANTIC_AUTHORSHIP_BINS;
		}
	});

	// ============================================================
	// #4992 (residual, po-2024 07/12) — a continuation inherits its
	// parent's KIND, not only its machine-output verdict.
	// ============================================================
	// Measured live (2026-12-07, task d5be00ef message 692): part 3 of a
	// compaction summary came back as the TOP passage with
	// `tool_continuation_status: "not_tool_result"` and no kind at all. Provenance
	// had resolved the parent as "not machine output" and stopped there.
	const COMPACTION_PARENT =
		'This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.';
	// A continuation reads as prose by every structural test: only the opening of
	// its parent tells what it is.
	const CONTINUATION =
		'The coordinator cadence stays at three hours because this decision lowers the coordination load on every executor.';
	const HUMAN_PARENT =
		'La cadence reste à trois heures : la décision a été prise ce matin, après lecture des mesures de charge des exécuteurs.';

	const runContinuation = async (parent: { content: string; role?: string }, excludeToolResults = false) => {
		const role = parent.role ?? 'user';
		mockQdrantClient.query.mockResolvedValue([
			{
				score: 0.9,
				payload: {
					task_id: 'task-split', chunk_id: 'split-part-3', original_chunk_id: 'split-original',
					chunk_index: 3, total_chunks: 5, chunk_type: 'message_exchange', role,
					content: CONTINUATION, host_os: 'h1',
				},
			},
		]);
		mockQdrantClient.retrieve.mockResolvedValue([
			{ id: splitChunkId('split-original', 1), payload: { chunk_index: 1, chunk_type: 'message_exchange', role, content: parent.content } },
		]);
		const result = await searchTasksByContentTool.handler(
			{ search_query: 'cadence', exclude_tool_results: excludeToolResults },
			makeCache(),
			mockEnsureCache,
			defaultFallback
		);
		return JSON.parse(getTextContent(result));
	};

	test('a continuation of a compaction summary inherits the harness kind — never certified human prose', async () => {
		const parsed = await runContinuation({ content: COMPACTION_PARENT });
		const chunk = parsed.results[0].chunks[0];
		// The machine-output verdict is unchanged (the parent is not machine output)…
		expect(chunk.tool_continuation_status).toBe('not_tool_result');
		// …but the continuation now carries what its parent was recognised by.
		expect(chunk.harness_turn_kind).toBe('compaction_summary');
		expect(parsed.current_machine.harness_turn_malus).toMatchObject({
			applied: 1,
			by_kind: { compaction_summary: 1 },
		});
	});

	test('the carried kind pays the same de-rank as a kind read on the opening', async () => {
		const prose = await runContinuation({ content: HUMAN_PARENT });
		const carried = await runContinuation({ content: COMPACTION_PARENT });
		expect(carried.results[0].chunks[0].score).toBeCloseTo(prose.results[0].chunks[0].score * 0.85, 8);
	});

	test('NEGATIVE WITNESS: a continuation of a human message stays prose, un-malused', async () => {
		const parsed = await runContinuation({ content: HUMAN_PARENT });
		const chunk = parsed.results[0].chunks[0];
		expect(chunk.tool_continuation_status).toBe('not_tool_result');
		expect(chunk.harness_turn_kind ?? null).toBeNull();
		expect(chunk.agent_report_kind ?? null).toBeNull();
		expect(parsed.current_machine.harness_turn_malus).toBeUndefined();
		expect(parsed.current_machine.agent_report_malus).toBeUndefined();
	});

	test('a carried harness kind is de-ranked, never dropped by exclude_tool_results', async () => {
		const parsed = await runContinuation({ content: COMPACTION_PARENT }, true);
		expect(parsed.results).toHaveLength(1);
		expect(parsed.results[0].chunks[0].harness_turn_kind).toBe('compaction_summary');
	});

	test('a continuation of an agent REPORT inherits the report kind — the parent role is read', async () => {
		const parsed = await runContinuation({ content: ROUND_CLOS, role: 'assistant' });
		const chunk = parsed.results[0].chunks[0];
		expect(chunk.agent_report_kind).toBe('agent_report');
		expect(parsed.current_machine.agent_report_malus).toMatchObject({
			applied: 1,
			by_kind: { agent_report: 1 },
		});
	});

	test('NEGATIVE WITNESS: a report opening under the HUMAN role carries nothing', async () => {
		const parsed = await runContinuation({ content: DONE_POSTED, role: 'user' });
		expect(parsed.results[0].chunks[0].agent_report_kind ?? null).toBeNull();
		expect(parsed.results[0].chunks[0].tool_continuation_status).toBe('not_tool_result');
	});

	test('#4992 (iii): a continuation without its own role inherits the parent authorship — the kind travels, the score does not', async () => {
		mockQdrantClient.query.mockResolvedValue([
			{
				score: 0.9,
				payload: {
					task_id: 'task-split', chunk_id: 'split-part-2', original_chunk_id: 'split-original',
					chunk_index: 2, total_chunks: 5, chunk_type: 'message_exchange',
					content: CONTINUATION, host_os: 'h1',
				},
			},
		]);
		mockQdrantClient.retrieve.mockResolvedValue([
			{ id: splitChunkId('split-original', 1), payload: { chunk_index: 1, chunk_type: 'message_exchange', role: 'assistant', content: KEEPER_ARBITRAGES } },
		]);

		const result = await searchTasksByContentTool.handler(
			{ search_query: 'cadence' },
			makeCache(),
			mockEnsureCache,
			defaultFallback
		);

		const parsed = JSON.parse(getTextContent(result));
		expect(parsed.results[0].chunks[0].assistant_turn_kind).toBe('assistant_turn');
		// Provenance only: the continuation keeps the score it was measured at.
		expect(parsed.results[0].best_score).toBeCloseTo(0.9, 8);
		expect(parsed.current_machine.assistant_turn_provenance).toEqual({
			carried: 1,
			by_kind: { assistant_turn: 1 },
			enabled: true
		});
	});

	test('#4992 (iii): ONE CLASS, ONE PROVENANCE on the continuation path too — a prose continuation of an agent REPORT is labelled by the report alone', async () => {
		// Part 2 of a split cycle report: its own opening is plain prose written in
		// the assistant role, so read alone it earns the authorship kind. Its
		// parent opens as a report — a stronger class. The continuation inherits
		// the report kind and RELEASES the authorship kind: one chunk, one
		// non-human origin, counted once. (On the malus head this chunk carried
		// both kinds and paid ×0.85 twice.)
		mockQdrantClient.query.mockResolvedValue([
			{
				score: 0.9,
				payload: {
					task_id: 'task-split', chunk_id: 'split-part-2', original_chunk_id: 'split-original',
					chunk_index: 2, total_chunks: 5, chunk_type: 'message_exchange', role: 'assistant',
					content: CONTINUATION, host_os: 'h1',
				},
			},
		]);
		mockQdrantClient.retrieve.mockResolvedValue([
			{ id: splitChunkId('split-original', 1), payload: { chunk_index: 1, chunk_type: 'message_exchange', role: 'assistant', content: ROUND_CLOS } },
		]);

		const parsed = JSON.parse(getTextContent(await searchTasksByContentTool.handler(
			{ search_query: 'cadence' },
			makeCache(),
			mockEnsureCache,
			defaultFallback
		)));

		const chunk = parsed.results[0].chunks[0];
		expect(chunk.agent_report_kind).toBe('agent_report');
		expect(chunk.assistant_turn_kind ?? null).toBeNull();
		// The report class pays its factor once; the authorship class pays nothing.
		expect(parsed.results[0].best_score).toBeCloseTo(0.9 * 0.85, 8);
		expect(parsed.current_machine.assistant_turn_provenance).toBeUndefined();
		expect(parsed.current_machine.agent_report_malus).toMatchObject({
			applied: 1,
			by_kind: { agent_report: 1 },
		});
	});

	test('#4992 (iii) P2: a continuation that earned its OWN stronger class is labelled by that class alone — the parent authorship does NOT pile up', async () => {
		// Mirror of the test above, on the other sense of ONE CLASS, ONE PROVENANCE.
		// The parent is plain prose written in the assistant role (KEEPER_ARBITRAGES),
		// so `parentAssistantKind` is set. The continuation's own opening reads as an
		// agent REPORT (ROUND_CLOS), so at the mapping it earned `agentReportKind` of
		// its own. The inheritance branch must NOT also grant it `assistantTurnKind`:
		// one chunk, one non-human origin, counted once. (On the reviewed head of
		// ms#2174 the branch only checked `!result.assistantTurnKind`, so the chunk
		// carried both classes and `assistant_turn_provenance.carried` was inflated
		// even though the score was unaffected — the diagnostic lied.)
		mockQdrantClient.query.mockResolvedValue([
			{
				score: 0.9,
				payload: {
					task_id: 'task-split-p2', chunk_id: 'split-p2-part-2', original_chunk_id: 'split-p2-original',
					chunk_index: 2, total_chunks: 5, chunk_type: 'message_exchange', role: 'assistant',
					content: ROUND_CLOS, host_os: 'h1',
				},
			},
		]);
		mockQdrantClient.retrieve.mockResolvedValue([
			{ id: splitChunkId('split-p2-original', 1), payload: { chunk_index: 1, chunk_type: 'message_exchange', role: 'assistant', content: KEEPER_ARBITRAGES } },
		]);

		const parsed = JSON.parse(getTextContent(await searchTasksByContentTool.handler(
			{ search_query: 'cadence' },
			makeCache(),
			mockEnsureCache,
			defaultFallback
		)));

		const chunk = parsed.results[0].chunks[0];
		expect(chunk.agent_report_kind).toBe('agent_report');
		expect(chunk.assistant_turn_kind ?? null).toBeNull();
		// The report class pays its factor once; the authorship class pays nothing.
		expect(parsed.results[0].best_score).toBeCloseTo(0.9 * 0.85, 8);
		expect(parsed.current_machine.assistant_turn_provenance).toBeUndefined();
		expect(parsed.current_machine.agent_report_malus).toMatchObject({
			applied: 1,
			by_kind: { agent_report: 1 },
		});
	});

	test('rollback switch SEMANTIC_HARNESS_TURN_MALUS=0 covers the carried kind too', async () => {
		process.env.SEMANTIC_HARNESS_TURN_MALUS = '0';
		try {
			const prose = await runContinuation({ content: HUMAN_PARENT });
			const carried = await runContinuation({ content: COMPACTION_PARENT });
			expect(carried.results[0].chunks[0].harness_turn_kind ?? null).toBeNull();
			expect(carried.results[0].chunks[0].score).toBeCloseTo(prose.results[0].chunks[0].score, 8);
		} finally {
			delete process.env.SEMANTIC_HARNESS_TURN_MALUS;
		}
	});

	test('rollback switch SEMANTIC_AGENT_REPORT_MALUS=0 covers the carried kind too', async () => {
		process.env.SEMANTIC_AGENT_REPORT_MALUS = '0';
		try {
			const parsed = await runContinuation({ content: ROUND_CLOS, role: 'assistant' });
			expect(parsed.results[0].chunks[0].agent_report_kind ?? null).toBeNull();
		} finally {
			delete process.env.SEMANTIC_AGENT_REPORT_MALUS;
		}
	});

	test('a report is not a passage — it never takes a reserved slot', () => {
		const mkChunk = (snippet: string, score: number, over: Record<string, unknown> = {}) => ({
			score, relevance: 'good', snippet,
			chunk_type: 'message_exchange' as any, role: 'assistant' as const, relative_time: 'now',
			message_position: undefined, tool_name: undefined, has_error: undefined,
			...over,
		});
		const mkGroup = (taskId: string, snippet: string, score: number, over: Record<string, unknown> = {}) => ({
			taskId, task_title: taskId, workspace: undefined, host_os: 'h1',
			best_score: score, relevance: 'good', source: undefined, model: undefined,
			chunks: [mkChunk(snippet, score, over)],
		} as any);

		const report = mkGroup('r1', ROUND_CLOS, 0.75, { agent_report_kind: 'agent_report' });
		expect(isPassageGroup(report)).toBe(false);
		// The keeper, same authorship, stays a passage.
		expect(isPassageGroup(mkGroup('p1', KEEPER_ARBITRAGES, 0.9))).toBe(true);

		const groups = [
			mkGroup('p1', KEEPER_ARBITRAGES, 0.90), mkGroup('p2', KEEPER_ISSUE, 0.85),
			mkGroup('f1', 'court', 0.80), report,
		];
		const stats = composePassageSlots(groups, 3, 3);
		expect(stats.groups_promoted).toBe(0);
		expect(groups.slice(0, 3).map(g => g.taskId)).toEqual(['p1', 'p2', 'f1']);

		// #4992 (iii): the carried authorship kind does NOT evict a passage
		// slot — decision ai-01 of 2026-12-14 removed the eviction with the
		// malus. The same page, with the kind on every assistant keeper,
		// composes exactly as the page above. The q4 rubric, not the slot, is
		// what refuses an assistant turn as a HUMAN passage.
		const kind = { assistant_turn_kind: 'assistant_turn' };
		expect(isPassageGroup(mkGroup('k1', KEEPER_ARBITRAGES, 0.9, kind))).toBe(true);
		const carried = [
			mkGroup('p1', KEEPER_ARBITRAGES, 0.90, kind), mkGroup('p2', KEEPER_ISSUE, 0.85, kind),
			mkGroup('f1', 'court', 0.80), report,
		];
		expect(composePassageSlots(carried, 3, 3)).toEqual(stats);
		expect(carried.slice(0, 3).map(g => g.taskId)).toEqual(['p1', 'p2', 'f1']);
	});

	test('#4992 (iii): an assistant neighbour is NOT skipped by the adjacent promotion — it is promoted, as on main', async () => {
		// The independent review of ms#2174 named the adjacent-promotion SKIP
		// as having no direct witness. The skip went with the malus (decision
		// (iii)): this is its direct counterpart on the conserved path — it
		// failed on the malus head (promoted 0). The promoted chunk carries its
		// `role`, which is what the q4 rubric reads to refuse it as a HUMAN
		// passage; the stash is composed exactly as on main. What the rubric
		// makes of that role is pinned in tests/unit/eval/q4-rubric.test.ts.
		const fakeQdrant = {
			scroll: async () => ({
				points: [{
					payload: {
						message_index: 2, role: 'assistant', chunk_index: 1,
						content: KEEPER_ARBITRAGES, timestamp: '2026-12-13T00:00:00Z',
					},
				}],
			}),
		};
		const targets = [{
			taskId: 't1', task_title: 't1', workspace: undefined, host_os: 'h1',
			best_score: 0.5, relevance: 'good', source: undefined, model: undefined,
			chunks: [{
				score: 0.5, relevance: 'weak', snippet: 'Demande courte de l’utilisateur, sans passage.',
				chunk_type: 'message_exchange' as any, role: 'user' as const, relative_time: 'now',
				message_position: undefined, message_index: 1, tool_name: undefined, has_error: undefined,
			}],
		} as any];

		const stash = new Map<any, any>();
		const promoted = await collectAdjacentPassageCandidates(targets, 1, fakeQdrant as any, 'coll', stash);
		expect(promoted).toBe(1);
		expect(stash.size).toBe(1);
		const representative = stash.get(targets[0]);
		expect(representative.role).toBe('assistant');
		expect(representative.snippet).toBe(KEEPER_ARBITRAGES);
		expect(representative.assistant_turn_kind).toBeUndefined();
	});

	test('the report rollback switch covers the report kind only — the authorship provenance stays on', async () => {
		process.env.SEMANTIC_AGENT_REPORT_MALUS = '0';
		mockQdrantClient.query.mockResolvedValue([
			{ score: 0.9, payload: { task_id: 'task-report', chunk_type: 'message_exchange', role: 'assistant', content: ROUND_CLOS, host_os: 'h1' } }
		]);

		const result = await searchTasksByContentTool.handler(
			{ search_query: 'arbitrage' },
			makeCache(),
			mockEnsureCache,
			defaultFallback
		);

		const parsed = JSON.parse(getTextContent(result));
		// The REPORT kind is gone: the slot composition and the rubric no longer
		// see a report. #4992 (iii): authorship is a SEPARATE class and stays
		// on — the chunk is still an assistant turn, now carried as such. No
		// score moves: the raw 0.9 is what the other classes left.
		expect(parsed.results[0].chunks?.[0]?.agent_report_kind).toBeUndefined();
		expect(parsed.current_machine.agent_report_malus).toMatchObject({ applied: 0, enabled: false });
		expect(parsed.results[0].best_score).toBeCloseTo(0.9, 8);
		expect(parsed.results[0].chunks?.[0]?.assistant_turn_kind).toBe('assistant_turn');
	});

	test('the legacy arm — both switches off — carries no kind at all', async () => {
		process.env.SEMANTIC_AGENT_REPORT_MALUS = '0';
		process.env.SEMANTIC_ASSISTANT_TURN_PROVENANCE = '0';
		mockQdrantClient.query.mockResolvedValue([
			{ score: 0.9, payload: { task_id: 'task-report', chunk_type: 'message_exchange', role: 'assistant', content: ROUND_CLOS, host_os: 'h1' } }
		]);

		const result = await searchTasksByContentTool.handler(
			{ search_query: 'arbitrage' },
			makeCache(),
			mockEnsureCache,
			defaultFallback
		);

		const parsed = JSON.parse(getTextContent(result));
		expect(parsed.results[0].best_score).toBeCloseTo(0.9, 8);
		expect(parsed.results[0].chunks?.[0]?.agent_report_kind).toBeUndefined();
		expect(parsed.results[0].chunks?.[0]?.assistant_turn_kind).toBeUndefined();
	});

	// ---- #4992 (2): the scheduled prompt written OUTSIDE this repository ----
	//
	// Read at its writer on 2026-11-28 by two lanes of myia-po-2024 (read-only):
	// the live writer `D:\Dev\CoursIA-3\.claude\commands\tournee-trading.md` and
	// the fallback `D:\Dev\CoursIA-3\.local\trading\cron-prompt.md`. The three
	// revisions differ (backticks, cadence 4 h vs ~7 h, the follow-up line), so
	// the anchor is the 32-character prefix they share.
	test('the out-of-repo scheduled prompt is a scheduled prompt, in every revision', () => {
		const INDEXED_REVISION = 'Tournee lane trading CoursIA-3 (myia-po-2024:CoursIA-3) : lire et executer D:\\Dev\\CoursIA-3\\.local\\trading\\routine-tournee.md (cadence toutes les 4 h, demande user 03/10)';
		const LIVE_WRITER = 'Tournee lane trading CoursIA-3 (`myia-po-2024:CoursIA-3`), cadence ~7 h (7h23, 14h23, 21h23 heure de Paris ; demande user du 31/10). Fichier local, exclu de git.';
		const FALLBACK_WRITER = 'Tournee lane trading CoursIA-3 (myia-po-2024:CoursIA-3), cadence ~7 h depuis le 03/10.';
		expect(classifyHarnessTurn(INDEXED_REVISION)).toBe('scheduled_prompt');
		expect(classifyHarnessTurn(LIVE_WRITER)).toBe('scheduled_prompt');
		expect(classifyHarnessTurn(FALLBACK_WRITER)).toBe('scheduled_prompt');
		// Anchored: the opening must BE the prompt, not merely contain it.
		expect(classifyHarnessTurn('Hier, un agent a écrit : ' + LIVE_WRITER)).toBeNull();
	});
});

// ============================================================
// #2609 q4 — request-form de-rank
// ============================================================
//
// Measured live on the golden scenario 4 corpus (2026-11-01, seat ai-01):
// of the 7 groups returned for "arbitrage user question ouverte décision en
// attente", FIVE were bare user requests of 27-73 chars, and the 73-char one
// ("Représente moi stp…") ranked FIRST at 0.8914 — above a 317-char decision
// passage at 0.8303. Thinness cannot separate them: 12 words / 73 chars clears
// both bars of the fragment ramp, so it paid nothing.
describe('#2609 q4 — request-form de-rank', () => {
	beforeEach(() => {
		mockOpenAIClient.embeddings.create.mockResolvedValue({ data: [{ embedding: [0.1] }] });
		mockUnifiedStoreReader.isNull.mockReturnValue(true);
		mockQdrantClient.scroll.mockReset();
		delete process.env.SEMANTIC_REQUEST_MALUS;
	});

	// The five requests actually returned by the live golden query.
	const LIVE_REQUESTS = [
		'Représente moi stp tous les arbitrages en détail avec tes recommandations',
		'> Arbitrages owner en attente \nDétaille stp',
		'Tu peux me détailler un peu mieux les arbitrages?',
		'REdétaille les arbitrages stp',
		'Détaille les arbitrages stp',
	];

	test('the five requests measured live are de-ranked as requests', () => {
		for (const text of LIVE_REQUESTS) {
			const q = requestFormFactor(text);
			expect(q, text).toEqual({ factor: 0.85, applied: true });
		}
	});

	test('post-merge audit 01/11 — politeness outside the request slots no longer taxes a statement', () => {
		// The audit's wrongly-demoted cases, each attributed to its fix:
		// - "Listening now, please wait": \blist collided with *Listening* (stem border);
		// - "Listed below stp: 4 arbitrages": *Listed* is a statement, not the imperative (stem border);
		// - "Voici le résumé stp": *résumé* is the noun — a delivery, not the verb (stem border);
		// - "Explique pourquoi le résumé stp n'a pas marché": stem matches but the politeness
		//   token is quoted mid-sentence — neither the trailing nor the post-stem slot.
		for (const text of [
			'Listening now, please wait',
			'Listed below stp: 4 arbitrages',
			'Listed below, please',
			'Voici le résumé stp',
			"Explique pourquoi le résumé stp n'a pas marché",
		]) {
			expect(requestFormFactor(text), text).toEqual({ factor: 1, applied: false });
		}
	});

	test('post-merge audit 01/11 — the post-stem politeness slot still marks a request', () => {
		// The trailing slot alone would wrongly spare the live flagship
		// "Représente moi stp tous les arbitrages…" (stp sits right after the verb),
		// so both slots must count. Same for the bare imperative right after the stem.
		// (no own-content vocabulary in these two: "décisions" would trip the
		// REQUEST_OWN_CONTENT escape and spare the chunk for the wrong reason)
		for (const text of ['Résume stp les 4 arbitrages ouverts', 'Liste stp les arbitrages en attente']) {
			expect(requestFormFactor(text), text).toEqual({ factor: 0.85, applied: true });
		}
	});

	test('post-merge audit 01/11 — the own-content escape is reached, not shadowed (L298)', () => {
		// Both fixtures pass the form gate AND a politeness slot (post-stem for the
		// first, trailing for the second): the ONLY thing sparing them is
		// REQUEST_OWN_CONTENT — deleting that line turns exactly this test red
		// (the audit's point: the three older fixtures were spared by the form gate).
		for (const text of [
			'Détaille stp la décision: on garde 3h',
			'La décision: on garde 3h — détaille stp',
		]) {
			expect(requestFormFactor(text), text).toEqual({ factor: 1, applied: false });
		}
	});

	test('a passage ABOVE the floor that quotes a request is a passage, not a request', () => {
		// The live 298-char chunk that the harness excluded for quoting
		// "REdétaille les arbitrages stp". Form, not substring: above the floor a
		// chunk that mentions an ask is a passage ABOUT an ask.
		const quoted = 'Clear signal: with `exclude_tool_results`, structure improves (7 context groups, 4 machines) '
			+ 'but top snippets are user **questions** ("REdétaille les arbitrages stp") while the actual decision '
			+ 'passages sit in the `after_turn` context. The tool has a `role` filter too — let me test it.';
		expect(quoted.length).toBeGreaterThanOrEqual(100);
		expect(requestFormFactor(quoted)).toEqual({ factor: 1, applied: false });
	});

	test('a short chunk carrying its own outcome is an arbitration, not a request', () => {
		// Naming the topic must not buy an escape, but stating the result must.
		for (const text of ['OK pour ton tri — on garde la cadence 3h', 'Décision : validé, on garde 12h', 'approuvé, parce que la charge baisse']) {
			expect(requestFormFactor(text), text).toEqual({ factor: 1, applied: false });
		}
	});

	test('a short non-request passage is never taxed', () => {
		for (const text of ['La cadence du coordinateur est fixée à 3h.', 'Le JOIN Postgres est dans search-semantic.', 'ajouté au registre.']) {
			expect(requestFormFactor(text), text).toEqual({ factor: 1, applied: false });
		}
	});

	test('rollback SEMANTIC_REQUEST_MALUS=0 disables the signal', () => {
		process.env.SEMANTIC_REQUEST_MALUS = '0';
		expect(requestFormFactor('Détaille les arbitrages stp')).toEqual({ factor: 1, applied: false });
		delete process.env.SEMANTIC_REQUEST_MALUS;
	});

	test('a request no longer outranks a coherent passage through the handler', async () => {
		mockQdrantClient.query.mockResolvedValue([
			{ score: 0.8914, payload: { task_id: 'task-ask', chunk_type: 'message_exchange', content: 'Représente moi stp tous les arbitrages en détail avec tes recommandations', host_os: 'h1' } },
			{ score: 0.8303, payload: { task_id: 'task-passage', chunk_type: 'message_exchange', content: 'Carried forward: the user approved four arbitrages — OK pour ton tri, OK pour changer la règle. La cadence reste à 3h parce que la charge de coordination baisse.', host_os: 'h1' } },
		]);

		const result = await searchTasksByContentTool.handler(
			{ search_query: 'arbitrage' },
			makeCache(),
			mockEnsureCache,
			defaultFallback
		);

		const parsed = JSON.parse(getTextContent(result));
		expect(parsed.results.map((r: any) => r.taskId)).toEqual(['task-passage', 'task-ask']);
		expect(parsed.current_machine.request_malus).toMatchObject({ applied: 1, factor: 0.85, enabled: true });
		// De-ranked, never hidden: the request is still reachable.
		expect(parsed.results).toHaveLength(2);
	});
});

// ============================================================
// #5822 — the page with no certified human passage says so
// ============================================================
//
// Measured live 26/12 on the real #5822 query (role=user, cross-workspace,
// 05-07/12): 43 candidates result in 6 groups, `human_passages: 36`, and NONE
// of the six was typed by the user — two <task-notification> envelopes at the
// top (0.676, 0.674), an <ide_opened_file> + skill body opening a third, the
// rest compaction summaries and one retry line. Three defects, three witnesses:
//   D1  the bin contradicted the form classes (compaction / retry / IDE body
//       counted `human_passages` because the exclusion list knows neither);
//   D2  the envelopes the bin already knew were invisible to the RANKING
//       (no harness kind → raw score, full slot eligibility);
//   D3  the page was returned silently, so a caller read "not indexed".
describe('#5822 envelopes the bin knew are harness turns; a page with no human passage says so', () => {
	const TASK_NOTIFICATION = '<task-notification>\n<task-id>bd92f3e</task-id>\n<output-file>C:\\Users\\x\\tasks\\bd92f3e.output</output-file>\n<status>completed</status>\n<summary>Background command "install jupyter-papermill" completed (exit code 0)</summary>\n</task-notification>';
	const IDE_SKILL = '<ide_opened_file>The user opened the file c:\\dev\\roo-extensions\\.claude\\skills\\execute-notebook\\SKILL.md in the IDE.</ide_opened_file>\nBase directory for this skill: C:\\dev\\roo-extensions\\.claude\\skills\\execute-notebook\n\n<command-message>execute-notebook</command-message>\n<command-name>/execute-notebook</command-name>\n\n# Execute notebook\nRun the notebook through the jupyter-papermill MCP server only.';
	const RETRY_PROMPT = 'The previous response failed to produce a valid tool call. Please retry the tool call now.';
	const CROSS_SESSION = '<cross-session-message from="myia-ai-01:roo-extensions">\nArbitrage du registre : la question Q31 reste ouverte jusqu\'au 28/12.\n</cross-session-message>';
	const LOCAL_COMMAND = '<local-command-stdout>Index rebuilt: 1204 points</local-command-stdout>';
	const INTERRUPTED = '[Request interrupted by user] Continue where you left off on the audit.';
	const CAVEAT = 'Caveat: The messages below were generated by the user while running local commands.\n<command-name>/clear</command-name>';
	const SYSTEM_REMINDER = '<system-reminder>\nThe user has not used the todo tool yet.\n</system-reminder>';
	const TOOL_USE_ENVELOPE = '<tool-use-id>toolu_01AbCdEf</tool-use-id><output-file>C:/tmp/out.txt</output-file>\nLooking up the arbitration record before answering the pending question.';
	// NEGATIVE WITNESS: a genuine human answer, the shape of the #5822 target
	// (« OK pour reco »). Declarative prose, no envelope.
	const HUMAN_ANSWER = 'OK pour reco : installer jupyter-papermill pour cette lane, décision prise après lecture du registre et de la charge des exécuteurs.';
	const AGENT_REPORT = 'Round clos. Ce qui a été fait : lecture du registre, réponse sur le dashboard, aucune escalade ouverte sur ce volet.';

	const run = async (points: unknown[], args: Record<string, unknown> = {}) => {
		mockQdrantClient.query.mockResolvedValue(points);
		const result = await searchTasksByContentTool.handler(
			{ search_query: 'jupyter papermill', ...args },
			makeCache(),
			mockEnsureCache,
			defaultFallback
		);
		return JSON.parse(getTextContent(result));
	};

	beforeEach(() => {
		mockOpenAIClient.embeddings.create.mockResolvedValue({ data: [{ embedding: [0.1] }] });
		mockUnifiedStoreReader.isNull.mockReturnValue(true);
		mockQdrantClient.scroll.mockReset();
		mockQdrantClient.retrieve.mockResolvedValue([]);
		delete process.env.SEMANTIC_HARNESS_TURN_MALUS;
		delete process.env.SEMANTIC_FRAGMENT_MALUS;
		delete process.env.SEMANTIC_REQUEST_MALUS;
		delete process.env.SEMANTIC_AUTHORSHIP_BINS;
	});

	test('D2: the nine envelopes are classified at the opening, anchored; prose that names them stays prose', () => {
		const cases: Array<[string, string]> = [
			['task_notification', TASK_NOTIFICATION],
			['ide_context', IDE_SKILL],
			['local_command', LOCAL_COMMAND],
			['cross_session', CROSS_SESSION],
			['interrupted', INTERRUPTED],
			['caveat', CAVEAT],
			['system_reminder', SYSTEM_REMINDER],
			['tool_use_envelope', TOOL_USE_ENVELOPE],
			['retry_prompt', RETRY_PROMPT],
		];
		for (const [kind, content] of cases) {
			expect(classifyHarnessTurn(content), kind).toBe(kind);
		}
		// Anchored: the envelope must OPEN the chunk, not merely appear in it.
		expect(classifyHarnessTurn(`Hier, un agent a écrit : ${TASK_NOTIFICATION}`)).toBeNull();
		expect(classifyHarnessTurn(`Le fichier cité par <ide_opened_file> reste à relire.`)).toBeNull();
		expect(classifyHarnessTurn(`La réponse disait : ${RETRY_PROMPT}`)).toBeNull();
		expect(classifyHarnessTurn(HUMAN_ANSWER)).toBeNull();
	});

	test('D1: a chunk a form class recognised is not a human passage — the flag wins over source and role', () => {
		// The retry line and the IDE body open with no envelope the bin list knows:
		// read alone, they were `human_passages` (measured 26/12: 36 in the bin).
		expect(classifyAuthorshipBin('claude-code', 'user', RETRY_PROMPT)).toBe('human_passages');
		expect(classifyAuthorshipBin('claude-code', 'user', RETRY_PROMPT, true)).toBeNull();
		expect(effectiveAuthorshipBin('claude-code', 'user', IDE_SKILL, true)).toBeNull();
		// A proven form is non-human whatever the source reads as.
		expect(classifyAuthorshipBin('roo', 'user', TASK_NOTIFICATION, true)).toBeNull();
		expect(classifyAuthorshipBin(undefined, 'user', RETRY_PROMPT, true)).toBeNull();
		// The flag is opt-in: the pure classifier without it is unchanged.
		expect(classifyAuthorshipBin('claude-code', 'user', HUMAN_ANSWER, false)).toBe('human_passages');
	});

	test('D1+D2 through the handler: envelopes leave the human bin, pay ×0.85, and the human answer outranks them', async () => {
		const parsed = await run([
			{ score: 0.84, payload: { task_id: 'task-note', chunk_type: 'message_exchange', role: 'user', source: 'claude-code', content: TASK_NOTIFICATION, host_os: 'h1' } },
			{ score: 0.80, payload: { task_id: 'task-skill', chunk_type: 'message_exchange', role: 'user', source: 'claude-code', content: IDE_SKILL, host_os: 'h1' } },
			{ score: 0.76, payload: { task_id: 'task-human', chunk_type: 'message_exchange', role: 'user', source: 'claude-code', content: HUMAN_ANSWER, host_os: 'h1' } },
		]);
		expect(parsed.results.map((r: any) => r.taskId)).toEqual(['task-human', 'task-note', 'task-skill']);
		const byTask = new Map<string, any>(parsed.results.map((r: any) => [r.taskId, r.chunks[0]]));
		expect(byTask.get('task-human').authorship_bin).toBe('human_passages');
		expect(byTask.get('task-human').score).toBeCloseTo(0.76, 8);
		// The two envelopes: de-ranked ×0.85, kind carried, NO bin at all.
		expect(byTask.get('task-note').score).toBeCloseTo(0.84 * 0.85, 8);
		expect(byTask.get('task-note').harness_turn_kind).toBe('task_notification');
		expect(byTask.get('task-note').authorship_bin ?? null).toBeNull();
		expect(byTask.get('task-skill').harness_turn_kind).toBe('ide_context');
		expect(byTask.get('task-skill').authorship_bin ?? null).toBeNull();
		expect(parsed.current_machine.harness_turn_malus.by_kind).toEqual({ task_notification: 1, ide_context: 1 });
		expect(parsed.current_machine.authorship_bins).toMatchObject({ human_passages: 1, agent_syntheses: 0, indeterminate: 0 });
		// A certified human passage on the page → no advisory.
		expect(parsed.current_machine.human_passage_advisory).toBeUndefined();
	});

	test('D3: a page with no certified human passage carries the advisory, its counts and the dropped lead', async () => {
		const parsed = await run([
			{ score: 0.90, payload: { task_id: 'task-note', chunk_type: 'message_exchange', role: 'user', source: 'claude-code', content: TASK_NOTIFICATION, host_os: 'h1' } },
			{ score: 0.86, payload: { task_id: 'task-retry', chunk_type: 'message_exchange', role: 'user', source: 'claude-code', content: RETRY_PROMPT, host_os: 'h1' } },
			{ score: 0.80, payload: { task_id: 'task-agent', chunk_type: 'message_exchange', role: 'assistant', source: 'claude-code', content: AGENT_REPORT, host_os: 'h1' } },
			{ score: 0.78, payload: { task_id: 'task-tool', chunk_type: 'message_exchange', role: 'user', source: 'claude-code', content: '[tool_result] Result: {"ok":true,"papermill":"installed"}', host_os: 'h1', message_index: 42, workspace: 'CoursIA' } },
		], { exclude_tool_results: true });
		expect(parsed.current_machine.authorship_bins.human_passages).toBe(0);
		const advisory = parsed.current_machine.human_passage_advisory;
		expect(advisory).toBeTruthy();
		expect(advisory.reason).toBe('no_certified_human_passage');
		expect(advisory.returned_groups).toBe(parsed.results.length);
		expect(advisory.excluded_as_machine_output).toBe(1);
		expect(advisory.candidates_read).toBe(parsed.current_machine.recall_budget.candidates_fetched);
		expect(advisory.harness_turns_on_page).toEqual({ task_notification: 1, retry_prompt: 1 });
		expect(advisory.agent_syntheses_on_page).toBeGreaterThanOrEqual(1);
		// The message is actionable: what the page holds, the rerun that could
		// bring a tool-relayed answer, and the other corpus for a notion of code.
		expect(advisory.message).toContain('No certified human passage on this page');
		expect(advisory.message).toContain('exclude_tool_results=false');
		expect(advisory.message).toContain('codebase_search');
		// The strongest candidate dropped as machine output is the lead.
		expect(advisory.dropped_leads).toEqual([
			{ task_id: 'task-tool', message_index: 42, workspace: 'CoursIA', kind: 'tool_result', score: 0.78 },
		]);
	});

	test('D3: without exclude_tool_results the rerun hint is absent and the dropped lead is not invented', async () => {
		const parsed = await run([
			{ score: 0.90, payload: { task_id: 'task-note', chunk_type: 'message_exchange', role: 'user', source: 'claude-code', content: TASK_NOTIFICATION, host_os: 'h1' } },
		]);
		const advisory = parsed.current_machine.human_passage_advisory;
		expect(advisory.reason).toBe('no_certified_human_passage');
		expect(advisory.message).not.toContain('exclude_tool_results=false');
		expect(advisory.dropped_leads).toBeUndefined();
		expect(advisory.returned_groups).toBe(1);
	});

	test('D3 rollback: SEMANTIC_AUTHORSHIP_BINS=0 renders no advisory', async () => {
		process.env.SEMANTIC_AUTHORSHIP_BINS = '0';
		try {
			const parsed = await run([
				{ score: 0.90, payload: { task_id: 'task-note', chunk_type: 'message_exchange', role: 'user', source: 'claude-code', content: TASK_NOTIFICATION, host_os: 'h1' } },
			]);
			expect(parsed.current_machine.human_passage_advisory).toBeUndefined();
		} finally {
			delete process.env.SEMANTIC_AUTHORSHIP_BINS;
		}
	});

	test('D1 on the continuation path: a compaction summary continuation carries no bin', async () => {
		const COMPACTION_PARENT = 'This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.';
		const CONTINUATION = 'The coordinator cadence stays at three hours because this decision lowers the coordination load on every executor.';
		mockQdrantClient.query.mockResolvedValue([
			{
				score: 0.9,
				payload: {
					task_id: 'task-split', chunk_id: 'split-part-3', original_chunk_id: 'split-original',
					chunk_index: 3, total_chunks: 5, chunk_type: 'message_exchange', role: 'user',
					content: CONTINUATION, host_os: 'h1',
				},
			},
		]);
		mockQdrantClient.retrieve.mockResolvedValue([
			{ id: splitChunkId('split-original', 1), payload: { chunk_index: 1, chunk_type: 'message_exchange', role: 'user', source: 'claude-code', content: COMPACTION_PARENT } },
		]);
		const parsed = JSON.parse(getTextContent(await searchTasksByContentTool.handler(
			{ search_query: 'cadence' },
			makeCache(),
			mockEnsureCache,
			defaultFallback
		)));
		const chunk = parsed.results[0].chunks[0];
		expect(chunk.harness_turn_kind).toBe('compaction_summary');
		// Before #5822 this continuation was `human_passages` (the parent role is
		// user and the exclusion list knows no compaction envelope).
		expect(chunk.authorship_bin ?? null).toBeNull();
		expect(parsed.current_machine.authorship_bins ? parsed.current_machine.authorship_bins.human_passages : 0).toBe(0);
		// With no certified human passage on the page, the advisory is there too.
		expect(parsed.current_machine.human_passage_advisory.reason).toBe('no_certified_human_passage');
	});
});

// ============================================================
// #5822 — P1/P2 of the myia-ai-01 review of ms#2481 (26/12)
// ============================================================
//
// P1: the VS Code extension puts an `<ide_…>` tag ahead of what the user types,
// in the SAME message. Measured on ai-01 over the user-words journal (3 098
// messages): 43 messages open with an `<ide_…>` tag and ALL 43 carry typed text
// after it. The tag alone is context, not a harness turn.
// P2: a slash command typed with arguments (`/reprise vérifie d'abord la PR
// 5831`) is delivered as `<command-name>` + `<command-args>` — the args are the
// user's own words. Only a bare / empty-args command stays `local_command`.
describe('#5822 review P1/P2: the IDE block alone is context, typed words after it are human', () => {
	const IDE_OPENED_HUMAN = '<ide_opened_file>The user opened the file c:\\dev\\roo-extensions\\docs\\x.md in the IDE.</ide_opened_file>\nBonjour, peux-tu relire la PR ?';
	const IDE_SELECTION_HUMAN = '<ide_selection>The user selected the lines 3 to 8 from c:\\dev\\roo-extensions\\docs\\x.md:\npremière ligne du passage</ide_selection>\nBonjour, peux-tu relire la PR ?';
	const IDE_TWO_BLOCKS_HUMAN = '<ide_opened_file>The user opened the file a.md in the IDE.</ide_opened_file>\n<ide_selection>The user selected the lines 1 to 2 from a.md:\nab</ide_selection>\nRelis ce passage stp.';
	const IDE_ALONE = '<ide_opened_file>The user opened the file a.md in the IDE.</ide_opened_file>';
	const IDE_SKILL_HEAD = '<ide_opened_file>The user opened the file c:\\dev\\roo-extensions\\.claude\\skills\\execute-notebook\\SKILL.md in the IDE.</ide_opened_file>\nBase directory for this skill: c:\\dev\\roo-extensions\\.claude\\skills\\execute-notebook\n\n# Execute notebook';
	const IDE_TASK_NOTIFICATION = '<ide_opened_file>The user opened the file a.md in the IDE.</ide_opened_file>\n<task-notification>\n<task-id>bd92f3e</task-id>\n</task-notification>';
	const TYPED_COMMAND = '<command-message>reprise</command-message>\n<command-name>/reprise</command-name>\n<command-args>vérifie d\'abord la PR 5831</command-args>';
	const BARE_COMMAND = '<command-message>executor</command-message>\n<command-name>/executor</command-name>';
	const EMPTY_ARGS_COMMAND = '<command-message>executor</command-message>\n<command-name>/executor</command-name>\n<command-args>   </command-args>';
	const STDOUT_WITH_ARGS = '<local-command-stdout>echo</local-command-stdout>\n<command-args>echo</command-args>';
	// The older shape: the invocation tags and the command BODY in one message.
	// The body is written by the harness, with the typed words substituted into
	// it — #5367 keeps it a harness turn.
	const TYPED_COMMAND_WITH_BODY = `${TYPED_COMMAND}\n\n# Reprise\nVérifie d'abord la PR indiquée, puis reprends le cycle là où il s'est arrêté.`;

	const run = async (points: unknown[]) => {
		mockQdrantClient.query.mockResolvedValue(points);
		const result = await searchTasksByContentTool.handler(
			{ search_query: 'relire la PR' },
			makeCache(),
			mockEnsureCache,
			defaultFallback
		);
		return JSON.parse(getTextContent(result));
	};

	beforeEach(() => {
		mockOpenAIClient.embeddings.create.mockResolvedValue({ data: [{ embedding: [0.1] }] });
		mockUnifiedStoreReader.isNull.mockReturnValue(true);
		mockQdrantClient.scroll.mockReset();
		mockQdrantClient.retrieve.mockResolvedValue([]);
		delete process.env.SEMANTIC_HARNESS_TURN_MALUS;
		delete process.env.SEMANTIC_FRAGMENT_MALUS;
		delete process.env.SEMANTIC_REQUEST_MALUS;
		delete process.env.SEMANTIC_AUTHORSHIP_BINS;
	});

	test('P1: an ide block ahead of typed words is not a harness turn; alone or ahead of a harness form it is', () => {
		expect(classifyHarnessTurn(IDE_OPENED_HUMAN)).toBeNull();
		expect(classifyHarnessTurn(IDE_SELECTION_HUMAN)).toBeNull();
		expect(classifyHarnessTurn(IDE_TWO_BLOCKS_HUMAN)).toBeNull();
		expect(classifyHarnessTurn(IDE_ALONE)).toBe('ide_context');
		expect(classifyHarnessTurn(IDE_SKILL_HEAD)).toBe('ide_context');
		expect(classifyHarnessTurn(IDE_TASK_NOTIFICATION)).toBe('ide_context');
		// An IDE block ahead of a typed command WITH args is the user's words too.
		expect(classifyHarnessTurn(`<ide_opened_file>a.md</ide_opened_file>\n${TYPED_COMMAND}`)).toBeNull();
		// The bin follows the same reading: typed prose after the block stays human.
		expect(classifyAuthorshipBin('claude-code', 'user', IDE_OPENED_HUMAN)).toBe('human_passages');
		expect(classifyAuthorshipBin('claude-code', 'user', IDE_SELECTION_HUMAN)).toBe('human_passages');
		expect(effectiveAuthorshipBin('claude-code', 'user', IDE_SELECTION_HUMAN)).toBe('human_passages');
	});

	test('P1: through the handler, an ide-prefixed typed message keeps its bin and its score intact', async () => {
		const parsed = await run([
			{ score: 0.84, payload: { task_id: 'task-skill', chunk_type: 'message_exchange', role: 'user', source: 'claude-code', content: IDE_SKILL_HEAD, host_os: 'h1' } },
			{ score: 0.82, payload: { task_id: 'task-typed-ide', chunk_type: 'message_exchange', role: 'user', source: 'claude-code', content: IDE_SELECTION_HUMAN, host_os: 'h1' } },
		]);
		const byTask = new Map<string, any>(parsed.results.map((r: any) => [r.taskId, r.chunks[0]]));
		// No malus on the typed message: raw 0.82 outranks the skill body 0.84 × 0.85.
		expect(parsed.results.map((r: any) => r.taskId)).toEqual(['task-typed-ide', 'task-skill']);
		expect(byTask.get('task-typed-ide').score).toBeCloseTo(0.82, 8);
		expect(byTask.get('task-typed-ide').authorship_bin).toBe('human_passages');
		expect(byTask.get('task-typed-ide').harness_turn_kind).toBeUndefined();
		expect(byTask.get('task-skill').score).toBeCloseTo(0.84 * 0.85, 8);
		expect(byTask.get('task-skill').harness_turn_kind).toBe('ide_context');
		expect(byTask.get('task-skill').authorship_bin ?? null).toBeNull();
		expect(parsed.current_machine.harness_turn_malus.by_kind).toEqual({ ide_context: 1 });
	});

	test('P2: a slash command with non-empty command-args is human; bare or empty args stay harness; stdout stays machine', () => {
		expect(classifyHarnessTurn(TYPED_COMMAND)).toBeNull();
		expect(classifyHumanPassageExclusion(TYPED_COMMAND)).toBeNull();
		expect(classifyAuthorshipBin('claude-code', 'user', TYPED_COMMAND)).toBe('human_passages');
		expect(classifyHarnessTurn(BARE_COMMAND)).toBe('local_command');
		expect(classifyHumanPassageExclusion(BARE_COMMAND)).toBe('local_command');
		expect(classifyAuthorshipBin('claude-code', 'user', BARE_COMMAND)).toBeNull();
		expect(classifyHarnessTurn(EMPTY_ARGS_COMMAND)).toBe('local_command');
		expect(classifyHumanPassageExclusion(EMPTY_ARGS_COMMAND)).toBe('local_command');
		expect(classifyHarnessTurn(STDOUT_WITH_ARGS)).toBe('local_command');
		expect(classifyHumanPassageExclusion(STDOUT_WITH_ARGS)).toBe('local_command');
		// Limit: a shape that carries a command BODY after its tags stays a
		// harness turn (#5367) — the typed words are not the whole message.
		expect(classifyHarnessTurn(TYPED_COMMAND_WITH_BODY)).toBe('local_command');
		expect(classifyHumanPassageExclusion(TYPED_COMMAND_WITH_BODY)).toBe('local_command');
		expect(classifyAuthorshipBin('claude-code', 'user', TYPED_COMMAND_WITH_BODY)).toBeNull();
		// The same reading behind an IDE block (the block is stripped first).
		const ideThenTyped = `<ide_opened_file>a.md</ide_opened_file>\n${TYPED_COMMAND}`;
		expect(classifyHarnessTurn(ideThenTyped)).toBeNull();
		expect(classifyHumanPassageExclusion(ideThenTyped)).toBeNull();
		expect(classifyAuthorshipBin('claude-code', 'user', ideThenTyped)).toBe('human_passages');
	});

	test('P2: a point stamped command_expansion at extraction reads human when it is a typed record — the body keeps its stamp', () => {
		// The extractor stamps every invocation record `command_expansion`
		// (#5367), with or without typed arguments.
		expect(effectiveHarnessTurnKindOf('command_expansion', TYPED_COMMAND)).toBeNull();
		expect(effectiveHarnessTurnKindOf('command_expansion', `<ide_opened_file>a.md</ide_opened_file>\n${TYPED_COMMAND}`)).toBeNull();
		// A command body after the tags, a bare command, and any other kind: the
		// carried kind is honoured as before.
		expect(effectiveHarnessTurnKindOf('command_expansion', TYPED_COMMAND_WITH_BODY)).toBe('command_expansion');
		expect(effectiveHarnessTurnKindOf('command_expansion', BARE_COMMAND)).toBe('command_expansion');
		expect(effectiveHarnessTurnKindOf('meta_turn', TYPED_COMMAND)).toBe('meta_turn');
	});

	test('P2: through the handler, a stamped typed record keeps its bin and score; the body that follows pays the malus', async () => {
		const parsed = await run([
			{ score: 0.86, payload: { task_id: 'task-body', chunk_type: 'message_exchange', role: 'user', source: 'claude-code', content: TYPED_COMMAND_WITH_BODY, harness_turn_kind: 'command_expansion', host_os: 'h1' } },
			{ score: 0.82, payload: { task_id: 'task-record', chunk_type: 'message_exchange', role: 'user', source: 'claude-code', content: TYPED_COMMAND, harness_turn_kind: 'command_expansion', host_os: 'h1' } },
		]);
		const byTask = new Map<string, any>(parsed.results.map((r: any) => [r.taskId, r.chunks[0]]));
		expect(parsed.results.map((r: any) => r.taskId)).toEqual(['task-record', 'task-body']);
		expect(byTask.get('task-record').score).toBeCloseTo(0.82, 8);
		expect(byTask.get('task-record').authorship_bin).toBe('human_passages');
		expect(byTask.get('task-record').harness_turn_kind).toBeUndefined();
		expect(byTask.get('task-body').score).toBeCloseTo(0.86 * 0.85, 8);
		expect(byTask.get('task-body').harness_turn_kind).toBe('command_expansion');
		expect(byTask.get('task-body').authorship_bin ?? null).toBeNull();
		expect(parsed.current_machine.harness_turn_malus.by_kind).toEqual({ command_expansion: 1 });
		expect(parsed.current_machine.authorship_bins).toMatchObject({ human_passages: 1 });
	});

	test('P2: through the handler, a typed command keeps its bin and score; a bare command pays the malus', async () => {
		const parsed = await run([
			{ score: 0.86, payload: { task_id: 'task-bare', chunk_type: 'message_exchange', role: 'user', source: 'claude-code', content: BARE_COMMAND, host_os: 'h1' } },
			{ score: 0.82, payload: { task_id: 'task-typed', chunk_type: 'message_exchange', role: 'user', source: 'claude-code', content: TYPED_COMMAND, host_os: 'h1' } },
		]);
		const byTask = new Map<string, any>(parsed.results.map((r: any) => [r.taskId, r.chunks[0]]));
		expect(parsed.results.map((r: any) => r.taskId)).toEqual(['task-typed', 'task-bare']);
		expect(byTask.get('task-typed').score).toBeCloseTo(0.82, 8);
		expect(byTask.get('task-typed').authorship_bin).toBe('human_passages');
		expect(byTask.get('task-typed').harness_turn_kind).toBeUndefined();
		expect(byTask.get('task-bare').score).toBeCloseTo(0.86 * 0.85, 8);
		expect(byTask.get('task-bare').harness_turn_kind).toBe('local_command');
		expect(byTask.get('task-bare').authorship_bin ?? null).toBeNull();
		expect(parsed.current_machine.harness_turn_malus.by_kind).toEqual({ local_command: 1 });
		expect(parsed.current_machine.authorship_bins).toMatchObject({ human_passages: 1 });
	});
});

// ============================================================
// #5992 — the stored form of a stdin prompt, and the tag caveat
// ============================================================
//
// Measured live 30/12 (build 8290dc3a, role=user, 04-08/10): the query that
// repeats the opening of the GitHub-issue prompt returned 8 chunks of it, all
// 8 in the human bin and none with a kind. The first user message of a session
// launched with `claude -p -` opens with a lone dash line, ahead of the prompt
// (a BOM follows it on the older runs), and every opening is anchored behind
// `^`. Two openings were missing besides: that prompt itself, and the tag form
// of the local-command caveat. And where a machine lost the accents of a
// French prompt on the way (`?` on myia-ai-01, U+FFFD on myia-po-2027), its
// listed opening held on neither the bare nor the stored form.
describe('#5992: a prompt read from stdin is a harness turn on its stored form; the tag caveat too', () => {
	const MARKER = '-\n';
	const BOM = '\uFEFF';
	const DISPATCH =
		'You are an autonomous Claude Code agent on machine myia-po-2026.\nExecute the following GitHub issue autonomously. Do NOT ask for clarification - make reasonable decisions and proceed.\n\n## RooSync Dashboard Protocol\nBEFORE starting work, read the workspace dashboard.';
	const WAKE =
		'Tu es invoqué par le dashboard-listener car un message [WAKE-CLAUDE] a été posté sur workspace `roo-extensions`.\n\nMESSAGE DÉCLENCHEUR:\n- Timestamp: 09/29/2026 11:13:35';
	const RESUME =
		'=== REPRISE DE TÂCHE EN ATTENTE ===\n\nCette tâche a été mise en pause précédemment.\n\n**Raison de la pause :** PR ouverte, review attendue.';
	// The same prompts as the index keeps them where an accent was lost on the
	// way (read on the stored form 30/12): `?` on myia-ai-01, one U+FFFD per
	// accent on myia-po-2027. Verbatim openings of the rendered chunks.
	const RESUME_LOST =
		'=== REPRISE DE T?CHE EN ATTENTE ===\n\nCette t?che a ?t? mise en pause pr?c?demment.\n\n**Raison de la pause :** ?crivain du jumeau A non identifi?.';
	const WAKE_LOST =
		'Tu es invoqu\uFFFD par le dashboard-listener car un message [WAKE-CLAUDE] a \uFFFDt\uFFFD post\uFFFD sur workspace `roo-extensions`.\n\nMESSAGE D\uFFFDCLENCHEUR:\n- Timestamp: 11/10/2026 01:01:21';
	const MAINTENANCE = 'Exécute les tâches de maintenance :\n0. Lire dashboard workspace';
	const MAINTENANCE_LOST = 'Ex?cute les t?ches de maintenance :\n0. Lire dashboard workspace';
	const CAVEAT_TAG =
		'<local-command-caveat>The command below was run directly in Claude Code, not sent to you as a request, and its output goes straight to the user. It\'s recorded here as context for later messages.</local-command-caveat>';
	// NEGATIVE WITNESS: what a user types, behind the same dash line or not.
	const TYPED_BEHIND_DASH = `${MARKER}Peux-tu relire la PR 5875 avant la fusion ? J'ai corrigé les trois défauts de revue, relancé la suite complète, et le build passe sur le checkout propre.`;

	const run = async (points: unknown[], args: Record<string, unknown> = {}) => {
		mockQdrantClient.query.mockResolvedValue(points);
		const result = await searchTasksByContentTool.handler(
			{ search_query: 'dashboard protocol', ...args },
			makeCache(),
			mockEnsureCache,
			defaultFallback
		);
		return JSON.parse(getTextContent(result));
	};

	beforeEach(() => {
		mockOpenAIClient.embeddings.create.mockResolvedValue({ data: [{ embedding: [0.1] }] });
		mockUnifiedStoreReader.isNull.mockReturnValue(true);
		mockQdrantClient.scroll.mockReset();
		mockQdrantClient.retrieve.mockResolvedValue([]);
		delete process.env.SEMANTIC_HARNESS_TURN_MALUS;
		delete process.env.SEMANTIC_FRAGMENT_MALUS;
		delete process.env.SEMANTIC_REQUEST_MALUS;
		delete process.env.SEMANTIC_AUTHORSHIP_BINS;
	});

	test('the three launchers are read behind the dash line, with and without a BOM, LF and CRLF', () => {
		const launchers: Array<[string, string]> = [
			[DISPATCH, 'scheduled_prompt'],
			[WAKE, 'scheduled_prompt'],
			[RESUME, 'scheduled_prompt'],
		];
		for (const [prompt, kind] of launchers) {
			const storedForms = [MARKER + prompt, MARKER + BOM + prompt, '-\r\n' + BOM + prompt, ` \n${MARKER}${BOM}${prompt}`];
			for (const form of storedForms) {
				expect(classifyHarnessTurn(form), JSON.stringify(form.slice(0, 48))).toBe(kind);
			}
			// The bare opening, as the writer emits it, keeps its reading.
			expect(classifyHarnessTurn(prompt)).toBe(kind);
		}
	});

	test('the accented openings hold where an accent was lost on the way: `?` (ai-01), U+FFFD (po-2027)', () => {
		const pairs: Array<[string, string]> = [[RESUME, RESUME_LOST], [WAKE, WAKE_LOST], [MAINTENANCE, MAINTENANCE_LOST]];
		for (const [prompt, lost] of pairs) {
			// With its accents, bare and behind the dash line.
			for (const form of [prompt, MARKER + prompt]) {
				expect(classifyHarnessTurn(form), JSON.stringify(form.slice(0, 48))).toBe('scheduled_prompt');
			}
			for (const form of [lost, MARKER + BOM + lost, '-\r\n' + lost]) {
				expect(classifyHarnessTurn(form), JSON.stringify(form.slice(0, 48))).toBe('scheduled_prompt');
			}
		}
		// The folds the list read before are still read.
		expect(classifyHarnessTurn('=== REPRISE DE TACHE EN ATTENTE ===')).toBe('scheduled_prompt');
		expect(classifyHarnessTurn('Execute les taches de maintenance :')).toBe('scheduled_prompt');
		// NEGATIVE WITNESS: prose that quotes a lost form is prose.
		expect(classifyHarnessTurn(`Le transcript de po-2027 ouvre sur : ${MARKER}${WAKE_LOST}`)).toBeNull();
	});

	test('the tag caveat is a caveat turn in both classifiers', () => {
		expect(classifyHarnessTurn(CAVEAT_TAG)).toBe('caveat');
		expect(classifyHarnessTurn(MARKER + CAVEAT_TAG)).toBe('caveat');
		expect(classifyHumanPassageExclusion(CAVEAT_TAG)).toBe('caveat');
		// The older wording keeps its reading.
		expect(classifyHarnessTurn('Caveat: The messages below were generated by the user while running local commands.')).toBe('caveat');
	});

	test('anchored stays anchored: prose that carries the dash line, or quotes a prompt, is prose', () => {
		expect(classifyHarnessTurn(`Le lanceur écrit : ${MARKER}${WAKE}`)).toBeNull();
		expect(classifyHarnessTurn(`Hier, un agent a écrit : ${DISPATCH}`)).toBeNull();
		expect(classifyHarnessTurn(`Voici le texte complet :\n${CAVEAT_TAG}`)).toBeNull();
	});

	test('NEGATIVE WITNESS: a typed message that opens with a lone dash line stays a human passage', () => {
		const typed = [
			TYPED_BEHIND_DASH,
			`${MARKER}${BOM}OK pour tout, tu peux y aller : les trois défauts de revue sont corrigés et la suite complète passe.`,
			'- premier point\n- second point\nLes deux sont validés par le coordinateur.',
			'-- à vérifier',
		];
		for (const content of typed) {
			expect(classifyHarnessTurn(content), content).toBeNull();
			expect(classifyHumanPassageExclusion(content), content).toBeNull();
			expect(classifyAuthorshipBin('claude-code', 'user', content, false), content).toBe('human_passages');
		}
	});

	test('through the handler: the stored prompts leave the human bin and pay ×0.85; the typed dash line keeps both', async () => {
		const parsed = await run([
			{ score: 0.90, payload: { task_id: 'task-dispatch', chunk_type: 'message_exchange', role: 'user', source: 'claude-code', content: MARKER + BOM + DISPATCH, host_os: 'h1' } },
			{ score: 0.88, payload: { task_id: 'task-wake', chunk_type: 'message_exchange', role: 'user', source: 'claude-code', content: MARKER + WAKE, host_os: 'h1' } },
			{ score: 0.86, payload: { task_id: 'task-caveat', chunk_type: 'message_exchange', role: 'user', source: 'claude-code', content: CAVEAT_TAG, host_os: 'h1' } },
			{ score: 0.84, payload: { task_id: 'task-resume-lost', chunk_type: 'message_exchange', role: 'user', source: 'claude-code', content: MARKER + BOM + RESUME_LOST, host_os: 'h1' } },
			{ score: 0.80, payload: { task_id: 'task-typed', chunk_type: 'message_exchange', role: 'user', source: 'claude-code', content: TYPED_BEHIND_DASH, host_os: 'h1' } },
		]);
		const byTask = new Map<string, any>(parsed.results.map((r: any) => [r.taskId, r.chunks[0]]));
		// The typed message outranks the four prompts although it scored lowest raw.
		expect(parsed.results.map((r: any) => r.taskId)).toEqual(['task-typed', 'task-dispatch', 'task-wake', 'task-caveat', 'task-resume-lost']);
		expect(byTask.get('task-typed').score).toBeCloseTo(0.80, 8);
		expect(byTask.get('task-typed').harness_turn_kind).toBeUndefined();
		expect(byTask.get('task-typed').authorship_bin).toBe('human_passages');
		const expected: Array<[string, string, number]> = [
			['task-dispatch', 'scheduled_prompt', 0.90],
			['task-wake', 'scheduled_prompt', 0.88],
			['task-caveat', 'caveat', 0.86],
			['task-resume-lost', 'scheduled_prompt', 0.84],
		];
		for (const [taskId, kind, raw] of expected) {
			expect(byTask.get(taskId).harness_turn_kind, taskId).toBe(kind);
			expect(byTask.get(taskId).score, taskId).toBeCloseTo(raw * 0.85, 8);
			expect(byTask.get(taskId).authorship_bin ?? null, taskId).toBeNull();
		}
		expect(parsed.current_machine.harness_turn_malus.by_kind).toEqual({ scheduled_prompt: 3, caveat: 1 });
		expect(parsed.current_machine.authorship_bins).toMatchObject({ human_passages: 1, agent_syntheses: 0, indeterminate: 0 });
	});

	test('the parts after the head of a stored prompt follow it: the kind is carried, no bin', async () => {
		mockQdrantClient.query.mockResolvedValue([
			{
				score: 0.9,
				payload: {
					task_id: 'task-split', chunk_id: 'split-part-2', original_chunk_id: 'split-original',
					chunk_index: 2, total_chunks: 5, chunk_type: 'message_exchange', role: 'user', source: 'claude-code',
					content: 'Check for recent messages with tags: [DONE], [WAKE-CLAUDE], [PATROL], [FRICTION-FOUND], [ERROR], [ASK].',
					host_os: 'h1',
				},
			},
		]);
		mockQdrantClient.retrieve.mockResolvedValue([
			{ id: splitChunkId('split-original', 1), payload: { chunk_index: 1, chunk_type: 'message_exchange', role: 'user', source: 'claude-code', content: MARKER + BOM + DISPATCH } },
		]);
		const parsed = JSON.parse(getTextContent(await searchTasksByContentTool.handler(
			{ search_query: 'dashboard protocol' },
			makeCache(),
			mockEnsureCache,
			defaultFallback
		)));
		const chunk = parsed.results[0].chunks[0];
		expect(chunk.tool_continuation_status).toBe('not_tool_result');
		// Before #5992 the parent was read as prose and this part was `human_passages`.
		expect(chunk.harness_turn_kind).toBe('scheduled_prompt');
		expect(chunk.authorship_bin ?? null).toBeNull();
		expect(parsed.current_machine.authorship_bins ? parsed.current_machine.authorship_bins.human_passages : 0).toBe(0);
	});
});

// ============================================================
// #5853 point 2 (ai-01, 27/12): the page's cut runs AFTER the
// content dedup, and the refill loop's stop is counted on the
// groups the page will REALLY keep.
//
// Measured live on 01/01 (web1, semantic search, 40 groups asked,
// tool outputs excluded): the page returned 23 of 40 groups — the
// dedup had emptied 12 of the groups the cut had kept, and the
// reading said the budget was spent. Two defects, one fix each:
//   - the cut ran BEFORE the dedup, so the slots the dedup freed
//     were lost (the groups behind them could never reach the page);
//   - the loop's stop counted the TASKS the window had touched, so
//     it stopped with rounds left while the page was short.
// ============================================================
describe('#5853 point 2: the cut after the dedup, and the stop counted on the kept groups', () => {
	beforeEach(() => {
		mockOpenAIClient.embeddings.create.mockResolvedValue({ data: [{ embedding: [0.1] }] });
		mockUnifiedStoreReader.isNull.mockReturnValue(true); // bypass the Postgres join
		delete process.env.SEARCH_CUT_AFTER_DEDUP;
		delete process.env.SEARCH_DEDUP_ENABLED;
		delete process.env.SEARCH_DEDUP_NORMALIZE;
	});

	afterEach(() => {
		delete process.env.SEARCH_CUT_AFTER_DEDUP;
		delete process.env.SEARCH_DEDUP_ENABLED;
		delete process.env.SEARCH_DEDUP_NORMALIZE;
	});

	describe('countGroupsKeptByPage', () => {
		const point = (taskId: string, content: string, score: number) => ({
			score,
			payload: { task_id: taskId, content },
		});

		test('an echo group is not counted: the count is the groups that survive the dedup', () => {
			const points = [
				point('t-a', 'echo payload', 0.9),
				point('t-b', 'echo payload', 0.8),
				point('t-c', 'other payload', 0.7),
			];
			// t-b is an echo of t-a → the page keeps t-a and t-c.
			expect(countGroupsKeptByPage(points, 'payload', 10)).toBe(2);
		});

		test('the count never exceeds the page budget', () => {
			const points = [
				point('t-a', 'alpha', 0.9),
				point('t-b', 'beta', 0.8),
				point('t-c', 'gamma', 0.7),
			];
			expect(countGroupsKeptByPage(points, 'payload', 2)).toBe(2);
			expect(countGroupsKeptByPage(points, 'payload', 0)).toBe(0);
		});

		test('the per-task cap applies: only the two best chunks of a task can keep it alive', () => {
			// Three chunks in one task; the cap (#3043) keeps two — the second
			// and third are the SAME content, so the dedup drops one and the
			// group survives with its best chunk.
			const points = [
				point('t-a', 'first chunk', 0.9),
				point('t-a', 'second chunk', 0.8),
				point('t-a', 'second chunk', 0.7),
			];
			expect(countGroupsKeptByPage(points, 'chunk', 10)).toBe(1);
		});

		test('SEARCH_DEDUP_ENABLED=0 counts every group (the dedup is off)', () => {
			process.env.SEARCH_DEDUP_ENABLED = '0';
			const points = [
				point('t-a', 'echo payload', 0.9),
				point('t-b', 'echo payload', 0.8),
			];
			expect(countGroupsKeptByPage(points, 'echo', 10)).toBe(2);
		});

		test('an empty snippet never drops a group (same rule as the page)', () => {
			const points = [
				point('t-a', '', 0.9),
				point('t-b', '', 0.8),
			];
			expect(countGroupsKeptByPage(points, 'echo', 10)).toBe(2);
		});

		test('an empty window counts nothing', () => {
			expect(countGroupsKeptByPage([], 'echo', 10)).toBe(0);
		});
	});

	describe('the page keeps its budget when the dedup empties groups in the cut window', () => {
		// Five tasks, three of them echoes of the first; max_results = 3.
		//   legacy (cut then dedup): the cut keeps a, b, c → the dedup prunes
		//     b and c → the page holds ONE group.
		//   now (dedup then cut): the dedup runs on the whole ranked list →
		//     a, d, e survive → the cut keeps them → the page holds THREE.
		const fiveTasks = () => [
			{ score: 0.90, payload: { task_id: 'task-a', content: 'echo payload', host_os: 'h1' } },
			{ score: 0.85, payload: { task_id: 'task-b', content: 'echo payload', host_os: 'h1' } },
			{ score: 0.80, payload: { task_id: 'task-c', content: 'echo payload', host_os: 'h1' } },
			{ score: 0.75, payload: { task_id: 'task-d', content: 'distinct payload d', host_os: 'h1' } },
			{ score: 0.70, payload: { task_id: 'task-e', content: 'distinct payload e', host_os: 'h1' } },
		];

		test('the freed slots are filled by the groups behind them', async () => {
			mockQdrantClient.query.mockResolvedValue(fiveTasks());

			const parsed = JSON.parse(getTextContent(await searchTasksByContentTool.handler(
				{ search_query: 'payload', max_results: 3 },
				makeCache(),
				mockEnsureCache,
				defaultFallback,
			)));

			expect(parsed.results.map((r: any) => r.taskId)).toEqual(['task-a', 'task-d', 'task-e']);
			expect(parsed.current_machine.unique_tasks).toBe(3);
			// The counters now cover the WINDOW (the dedup ran on the whole
			// ranked list): two echoes removed, two groups pruned.
			expect(parsed.current_machine.dedup.duplicates_removed).toBe(2);
			expect(parsed.current_machine.dedup.groups_pruned).toBe(2);
		});

		test('SEARCH_CUT_AFTER_DEDUP=0 restores the legacy cut-then-dedup page (rollback arm)', async () => {
			process.env.SEARCH_CUT_AFTER_DEDUP = '0';
			mockQdrantClient.query.mockResolvedValue(fiveTasks());

			const parsed = JSON.parse(getTextContent(await searchTasksByContentTool.handler(
				{ search_query: 'payload', max_results: 3 },
				makeCache(),
				mockEnsureCache,
				defaultFallback,
			)));

			expect(parsed.results.map((r: any) => r.taskId)).toEqual(['task-a']);
			expect(isCutAfterDedupEnabled()).toBe(false);
		});
	});

	describe('the refill loop reads on while the page is short of the groups it will keep', () => {
		test('a window whose groups are echoes of one makes the loop read a second window', async () => {
			// max_results = 3 with exclude_tool_results → the window asks for
			// 3 × 12 = 36 candidates. The first window: 33 prose chunks that
			// are all the SAME content (33 tasks, ONE surviving group) + 3
			// tool-output chunks (filtered out). Legacy: the loop counted the
			// 33 tasks, saw 33 >= 3, and stopped with rounds left — the page
			// would hold a single group. Now: the count is the groups the page
			// will really keep (1 < 3) → the loop reads a second window,
			// whose distinct groups fill the page.
			const firstWindow: any[] = [];
			for (let i = 0; i < 33; i++) {
				firstWindow.push({
					score: 0.9 - i * 0.001,
					payload: { task_id: `echo-${i}`, content: 'the very same echo payload', host_os: 'h1', chunk_type: 'message_exchange' },
				});
			}
			for (let i = 0; i < 3; i++) {
				firstWindow.push({
					score: 0.2,
					payload: { task_id: `tool-${i}`, content: '{"tool":"read","output":"noise"}', host_os: 'h1', chunk_type: 'tool_interaction' },
				});
			}
			const secondWindow: any[] = [];
			for (let i = 0; i < 37; i++) {
				secondWindow.push({
					score: 0.5 - i * 0.001,
					payload: { task_id: `fresh-${i}`, content: `a distinct passage number ${i}`, host_os: 'h1', chunk_type: 'message_exchange' },
				});
			}
			mockQdrantClient.query
				.mockResolvedValueOnce(firstWindow)
				.mockResolvedValueOnce(secondWindow)
				.mockResolvedValue(secondWindow);

			const parsed = JSON.parse(getTextContent(await searchTasksByContentTool.handler(
				{ search_query: 'passage', max_results: 3, exclude_tool_results: true },
				makeCache(),
				mockEnsureCache,
				defaultFallback,
			)));

			// The loop read a second window…
			expect(parsed.current_machine.recall_budget.refill_windows).toBeGreaterThanOrEqual(1);
			// …and the page holds the three groups it was asked for.
			expect(parsed.results).toHaveLength(3);
			expect(parsed.current_machine.unique_tasks).toBe(3);
		});
	});
});

// ============================================================
// roo-extensions#6076 — a dropped lead that outscores the page is named
// ============================================================
//
// Measured 01/01 on the call of the issue (CoursIA, max_results 6, the default
// exclusion), replayed on the build of 9dc57481: six groups served, best
// 0.7541. The strongest candidate dropped as machine output scored 0.8400 (a
// tool result of `…b374cf72…#unit-3`, message 22978) and sat in
// `human_passage_advisory.dropped_leads` with nothing that said it beat the
// page. The rerun the generic hint already suggests (`exclude_tool_results:
// false`) held the answer at rank 4 — in ANOTHER task than the lead. So the
// sentence leads to the right second call; it never claims to lead to the
// answer.
describe('roo-extensions#6076: a dropped lead above the best group served is named', () => {
	const LEAD_TASK = 'claude-D--Dev-CoursIA-10462-gt10--b374cf72-b87d-480c-b8a5-8d4d01c23e83#unit-3';
	const OTHER_TASK = 'claude-d--dev-CoursIA-fc97c949';
	const ISSUE_QUERY = 'collision #35369 ML/PythonDonnees cinq fichiers remontée notebooks lot 1 de #34916';
	/** The call of the issue, as its author made it: the exclusion is the default. */
	const ISSUE_CALL = { action: 'semantic', search_query: ISSUE_QUERY, workspace: 'CoursIA', max_results: 6 };
	const SENTENCE_HEAD = 'A candidate dropped as machine output scores above every group on this page';
	const ENVELOPE = '<task-notification>\n<task-id>bd92f3e</task-id>\n<output-file>C:\\Users\\x\\tasks\\bd92f3e.output</output-file>\n<status>completed</status>\n<summary>Background command "install jupyter-papermill" completed (exit code 0)</summary>\n</task-notification>';
	const AGENT_PROSE = 'Le lot 1 de la remontée notebooks est prêt : cinq fichiers alignés sur la structure du module ML/PythonDonnees, chacun relu avant la livraison.';
	const HUMAN_ANSWER = 'OK pour reco : installer jupyter-papermill pour cette lane, décision prise après lecture du registre et de la charge des des exécuteurs.';

	/** A tool result stored as a message_exchange: dropped by exclude_tool_results, kept as a lead. */
	const toolPoint = (score: number, messageIndex: number, taskId = LEAD_TASK) => ({
		score,
		payload: {
			task_id: taskId,
			chunk_type: 'message_exchange',
			role: 'user',
			source: 'claude-code',
			content: `[tool_result] Result: {"files":5,"notebook":"lot-1-${messageIndex}.ipynb","ok":true}`,
			host_os: 'h1',
			message_index: messageIndex,
			workspace: 'CoursIA',
		},
	});

	/** Prose of the page: agent prose (assistant) or, role user, an envelope / a certified human passage. */
	const prosePoint = (taskId: string, score: number, content: string, role: 'user' | 'assistant' = 'assistant') => ({
		score,
		payload: { task_id: taskId, chunk_type: 'message_exchange', role, source: 'claude-code', content, host_os: 'h1' },
	});

	/** The call as an agent makes it: the public tool, not the handler. */
	const call = (args: Record<string, unknown>) => handleRooSyncSearch(
		args as RooSyncSearchArgs,
		makeCache(),
		mockEnsureCache,
		mockFallbackHandler as any
	);

	const taskIds = (parsed: any): string[] => parsed.results.map((group: any) => group.taskId);
	/** The best group of the page, as it is served. */
	const bestServed = (parsed: any): number => Math.max(...parsed.results.map((group: any) => group.best_score));

	beforeEach(() => {
		mockOpenAIClient.embeddings.create.mockResolvedValue({ data: [{ embedding: [0.1] }] });
		mockUnifiedStoreReader.isNull.mockReturnValue(true);
		mockQdrantClient.scroll.mockReset();
		mockQdrantClient.retrieve.mockResolvedValue([]);
		delete process.env.SEMANTIC_HARNESS_TURN_MALUS;
		delete process.env.SEMANTIC_FRAGMENT_MALUS;
		delete process.env.SEMANTIC_REQUEST_MALUS;
		delete process.env.SEMANTIC_AUTHORSHIP_BINS;
		delete process.env.SEMANTIC_DROPPED_LEAD_ADVISORY;
	});

	test('ENTRY: the call of the issue names the lead and gives the call that reads it', async () => {
		mockQdrantClient.query.mockResolvedValue([
			toolPoint(0.84, 22978),
			toolPoint(0.8321, 21790),
			toolPoint(0.8217, 21141),
			prosePoint('claude-d--dev-CoursIA--0dcec1d7', 0.7541, ENVELOPE, 'user'),
			prosePoint(OTHER_TASK, 0.7478, AGENT_PROSE),
		]);

		// 1. The call of the issue, with its original parameters.
		const first = getJsonPayload(await call({ ...ISSUE_CALL }));
		expect(taskIds(first)).not.toContain(LEAD_TASK);
		const advisory = first.current_machine.dropped_lead_advisory;
		expect(advisory).toBeTruthy();
		// The lead: the task, the message, its score — the strongest of three dropped.
		expect(advisory).toMatchObject({
			reason: 'dropped_lead_outscores_page',
			task_id: LEAD_TASK,
			message_index: 22978,
			workspace: 'CoursIA',
			kind: 'tool_result',
		});
		expect(advisory.score).toBeCloseTo(0.84, 8);
		// The page: its best group, as served.
		expect(advisory.best_served_score).toBe(bestServed(first));
		// One sentence: the lead, the two scores, the call to run again.
		const expectedCall = `roosync_search({ action: "semantic", search_query: ${JSON.stringify(ISSUE_QUERY)}, workspace: "CoursIA", max_results: 6, exclude_tool_results: false })`;
		expect(advisory.message).toBe(
			`${SENTENCE_HEAD}: ${LEAD_TASK}, message 22978 (tool_result, 0.8400) `
			+ `against the best group served (${bestServed(first).toFixed(4)}); to read it, run again: ${expectedCall}.`
		);
		expect(advisory.rerun.call).toBe(expectedCall);
		expect(advisory.rerun.args).toEqual({ search_query: ISSUE_QUERY, workspace: 'CoursIA', max_results: 6, exclude_tool_results: false });

		// 2. The page holds no certified human passage: the #5822 advisory says it too.
		const human = first.current_machine.human_passage_advisory;
		expect(human).toBeTruthy();
		expect(human.message.split(SENTENCE_HEAD).length - 1).toBe(1);
		expect(human.message).toContain(advisory.message);
		expect(human.dropped_leads.map((lead: any) => lead.message_index)).toEqual([22978, 21790, 21141]);

		// 3. The call to run again is one roosync_search accepts…
		for (const key of Object.keys({ action: 'semantic', ...advisory.rerun.args })) {
			expect(roosyncSearchTool.inputSchema.properties).toHaveProperty(key);
		}
		// …and it reads the lead.
		const second = getJsonPayload(await call({ action: 'semantic', ...advisory.rerun.args }));
		expect(taskIds(second)).toContain(LEAD_TASK);
		expect(second.current_machine.dropped_lead_advisory).toBeUndefined();
	});

	test('the sentence stands in its own field on a page that holds a certified human passage', async () => {
		mockQdrantClient.query.mockResolvedValue([
			toolPoint(0.84, 22978),
			prosePoint(OTHER_TASK, 0.76, HUMAN_ANSWER, 'user'),
		]);
		const parsed = getJsonPayload(await call({ ...ISSUE_CALL }));
		// A certified human passage on the page: the #5822 advisory is silent…
		expect(taskIds(parsed)).toEqual([OTHER_TASK]);
		expect(parsed.results[0].chunks[0].authorship_bin).toBe('human_passages');
		expect(parsed.current_machine.human_passage_advisory).toBeUndefined();
		// …the sentence is not.
		const advisory = parsed.current_machine.dropped_lead_advisory;
		expect(advisory.task_id).toBe(LEAD_TASK);
		expect(advisory.best_served_score).toBe(bestServed(parsed));
		expect(advisory.message).toContain('(tool_result, 0.8400)');
		expect(advisory.message).toContain('to read it, run again: roosync_search({ action: "semantic"');
	});

	test('a page whose best group beats every dropped lead is left as it is', async () => {
		// No certified human passage: the #5822 advisory speaks, the sentence does not.
		// 0.95 × 0.85 (harness-turn de-rank) = 0.8075 on the page, above the lead.
		mockQdrantClient.query.mockResolvedValue([
			toolPoint(0.78, 42, 'task-tool'),
			prosePoint(OTHER_TASK, 0.95, ENVELOPE, 'user'),
		]);
		const noHuman = getJsonPayload(await call({ ...ISSUE_CALL }));
		expect(bestServed(noHuman)).toBeGreaterThan(0.78);
		expect(Object.keys(noHuman.current_machine)).not.toContain('dropped_lead_advisory');
		const human = noHuman.current_machine.human_passage_advisory;
		expect(human.message).not.toContain(SENTENCE_HEAD);
		expect(human.dropped_leads).toEqual([
			{ task_id: 'task-tool', message_index: 42, workspace: 'CoursIA', kind: 'tool_result', score: 0.78 },
		]);

		// A certified human passage above the lead: neither advisory.
		mockQdrantClient.query.mockResolvedValue([
			toolPoint(0.78, 42, 'task-tool'),
			prosePoint(OTHER_TASK, 0.95, HUMAN_ANSWER, 'user'),
		]);
		const withHuman = getJsonPayload(await call({ ...ISSUE_CALL }));
		expect(Object.keys(withHuman.current_machine)).not.toContain('dropped_lead_advisory');
		expect(withHuman.current_machine.human_passage_advisory).toBeUndefined();
	});

	test('an empty page names its strongest lead: no group was served to beat it', async () => {
		mockQdrantClient.query.mockResolvedValue([
			toolPoint(0.84, 22978),
			toolPoint(0.82, 21790, 'claude-d--Dev-CoursIA-e252a762-8c5a-460d-bc77-d27e86ef527e#unit-3'),
		]);
		const parsed = getJsonPayload(await call({ ...ISSUE_CALL }));
		expect(parsed.results).toHaveLength(0);
		const advisory = parsed.current_machine.dropped_lead_advisory;
		expect(advisory.task_id).toBe(LEAD_TASK);
		expect(advisory.best_served_score).toBeNull();
		expect(advisory.message).toContain('(tool_result, 0.8400) against no group served (the page is empty)');
	});

	test('without the exclusion nothing is dropped, so nothing is named', async () => {
		mockQdrantClient.query.mockResolvedValue([
			toolPoint(0.84, 22978),
			prosePoint(OTHER_TASK, 0.7478, AGENT_PROSE),
		]);
		const parsed = getJsonPayload(await call({ ...ISSUE_CALL, exclude_tool_results: false }));
		// The tool result is on the page (de-ranked, not dropped).
		expect(taskIds(parsed)).toContain(LEAD_TASK);
		expect(Object.keys(parsed.current_machine)).not.toContain('dropped_lead_advisory');
		expect(JSON.stringify(parsed)).not.toContain(SENTENCE_HEAD);
	});

	test('the rule is strict — equal is not above — and names the strongest lead', () => {
		const args: SearchTasksByContentArgs = { search_query: 'q' };
		const leads = [
			{ task_id: 'task-low', kind: 'tool_result' as const, score: 0.70 },
			{ task_id: 'task-high', kind: 'tool_result' as const, score: 0.90, message_index: 7, workspace: 'w' },
		];
		expect(buildDroppedLeadAdvisory(leads, 0.90, args)).toBeNull();
		expect(buildDroppedLeadAdvisory(leads, 0.91, args)).toBeNull();
		expect(buildDroppedLeadAdvisory([], 0.2, args)).toBeNull();
		expect(buildDroppedLeadAdvisory(leads, 0.75, args)).toMatchObject({
			task_id: 'task-high', message_index: 7, workspace: 'w', score: 0.90, best_served_score: 0.75,
		});
		// An empty page: nothing was served to beat the lead.
		const empty = buildDroppedLeadAdvisory(leads, null, args)!;
		expect(empty.best_served_score).toBeNull();
		expect(empty.message).toContain('against no group served (the page is empty)');
	});

	test('the call to run again echoes the parameters the call reached the handler with, and only those', () => {
		const bare = buildDroppedLeadRerun({ search_query: 'cadence "Paris" des exécuteurs' });
		// JSON-escaped: a quoted query survives the copy.
		expect(bare.call).toBe('roosync_search({ action: "semantic", search_query: "cadence \\"Paris\\" des exécuteurs", exclude_tool_results: false })');
		expect(bare.args).toEqual({ search_query: 'cadence "Paris" des exécuteurs', exclude_tool_results: false });

		const full = buildDroppedLeadRerun({
			search_query: 'x', workspace: 'roo-extensions', max_results: 40, conversation_id: 'c-1', offset: 12,
			source: 'claude-code', chunk_type: 'message_exchange', role: 'user', tool_name: 'Read', has_errors: true,
			model: 'm', start_date: '2026-12-01', end_date: '2026-12-31', exclude_tool_results: true,
			// What roosync_search does not expose never reaches a caller's call.
			diagnose_index: true, strict_mode: true,
		} as SearchTasksByContentArgs);
		expect(full.args).toEqual({
			search_query: 'x', workspace: 'roo-extensions', max_results: 40, conversation_id: 'c-1', offset: 12,
			source: 'claude-code', chunk_type: 'message_exchange', role: 'user', tool_name: 'Read', has_errors: true,
			model: 'm', start_date: '2026-12-01', end_date: '2026-12-31', exclude_tool_results: false,
		});
		// The exclusion is the ONE parameter the second call changes.
		expect(full.call).toContain('exclude_tool_results: false');
		expect(full.call).not.toContain('exclude_tool_results: true');
		// Every parameter is one the public tool accepts.
		for (const key of Object.keys(full.args)) {
			expect(roosyncSearchTool.inputSchema.properties).toHaveProperty(key);
		}
	});

	test('the count and the leads are the same drops — by the opening, and by the provenance of a split tool output', async () => {
		// One tool result recognised by its own opening, one continuation whose
		// part 1 is a tool result (the fragment alone shows no marker).
		mockQdrantClient.query.mockResolvedValue([
			toolPoint(0.84, 22978),
			{
				score: 0.80,
				payload: {
					task_id: 'task-split', chunk_id: 'split-part-3', original_chunk_id: 'split-original',
					chunk_index: 3, total_chunks: 5, chunk_type: 'message_exchange', role: 'user',
					content: 'The rest of the tool output goes on here with its lines, and nothing in this fragment alone says that a tool printed it.',
					host_os: 'h1',
				},
			},
			prosePoint(OTHER_TASK, 0.70, AGENT_PROSE),
		]);
		mockQdrantClient.retrieve.mockResolvedValue([
			{ id: splitChunkId('split-original', 1), payload: { chunk_index: 1, chunk_type: 'message_exchange', role: 'user', source: 'claude-code', content: '[tool_result] Result: {"ok":true}' } },
		]);
		const parsed = getJsonPayload(await call({ ...ISSUE_CALL }));
		// One drop on each path.
		expect(parsed.current_machine.recall_budget).toMatchObject({
			candidates_fetched: 3, excluded_by_machine_output: 1, excluded_by_provenance: 1,
		});
		const human = parsed.current_machine.human_passage_advisory;
		// The message counts every drop, on both paths…
		expect(human.candidates_read).toBe(3);
		expect(human.excluded_as_machine_output).toBe(2);
		expect(human.message).toContain('3 candidate(s) read; 2 excluded as machine output.');
		// …and the leads are those same drops.
		expect(human.dropped_leads.map((lead: any) => lead.task_id).sort()).toEqual([LEAD_TASK, 'task-split'].sort());
	});

	test('past three drops the message counts them all and the list keeps the strongest three', async () => {
		mockQdrantClient.query.mockResolvedValue([
			toolPoint(0.84, 22978),
			toolPoint(0.83, 21790),
			toolPoint(0.82, 21141),
			toolPoint(0.81, 20000),
			prosePoint(OTHER_TASK, 0.70, AGENT_PROSE),
		]);
		const parsed = getJsonPayload(await call({ ...ISSUE_CALL }));
		const human = parsed.current_machine.human_passage_advisory;
		expect(human.message).toContain('5 candidate(s) read; 4 excluded as machine output.');
		expect(human.dropped_leads.map((lead: any) => lead.message_index)).toEqual([22978, 21790, 21141]);
		expect(parsed.current_machine.recall_budget).toMatchObject({
			candidates_fetched: 5, excluded_by_machine_output: 4, excluded_by_provenance: 0,
		});
	});

	test('the sentence does not depend on the authorship bins: SEMANTIC_AUTHORSHIP_BINS=0 keeps it', async () => {
		process.env.SEMANTIC_AUTHORSHIP_BINS = '0';
		try {
			mockQdrantClient.query.mockResolvedValue([
				toolPoint(0.84, 22978),
				prosePoint(OTHER_TASK, 0.7478, AGENT_PROSE),
			]);
			const parsed = getJsonPayload(await call({ ...ISSUE_CALL }));
			// The #5822 advisory is gone with its switch…
			expect(parsed.current_machine.human_passage_advisory).toBeUndefined();
			// …the lead is still named: the exclusion dropped it, not a bin.
			expect(parsed.current_machine.dropped_lead_advisory.task_id).toBe(LEAD_TASK);
		} finally {
			delete process.env.SEMANTIC_AUTHORSHIP_BINS;
		}
	});

	test('rollback: SEMANTIC_DROPPED_LEAD_ADVISORY=0 restores the page of before #6076', async () => {
		process.env.SEMANTIC_DROPPED_LEAD_ADVISORY = '0';
		try {
			mockQdrantClient.query.mockResolvedValue([
				toolPoint(0.84, 22978),
				prosePoint(OTHER_TASK, 0.7478, AGENT_PROSE),
			]);
			const parsed = getJsonPayload(await call({ ...ISSUE_CALL }));
			expect(isDroppedLeadAdvisoryEnabled()).toBe(false);
			expect(Object.keys(parsed.current_machine)).not.toContain('dropped_lead_advisory');
			// The #5822 advisory is what it was: its lead and its generic hint, without the sentence.
			const human = parsed.current_machine.human_passage_advisory;
			expect(human.dropped_leads).toHaveLength(1);
			expect(human.message).toContain('exclude_tool_results=false');
			expect(human.message).not.toContain(SENTENCE_HEAD);
		} finally {
			delete process.env.SEMANTIC_DROPPED_LEAD_ADVISORY;
		}
	});
});
