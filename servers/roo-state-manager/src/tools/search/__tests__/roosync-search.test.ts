/**
 * Tests pour roosync_search (outil actif #2, AUCUN test existant)
 * Issue #492 - Couverture des outils actifs
 *
 * @module tools/search/__tests__/roosync-search
 */

import { describe, test, expect, vi, beforeEach } from 'vitest';

// Hoisted mocks for ESM compatibility
const { mockSemanticHandler, mockFallbackHandler } = vi.hoisted(() => ({
	mockSemanticHandler: vi.fn(),
	mockFallbackHandler: vi.fn()
}));

// Mock semantic search tool — ONLY the handler is faked. The classifier
// helpers (extractSemanticErrorMode / INFRASTRUCTURE_ERROR_MODES) are pulled
// from the REAL module: a hand-copied re-implementation in the factory could
// silently diverge from the code that decides the degraded wording (#2609 D3).
vi.mock('../search-semantic.tool.js', async (importOriginal) => {
	const actual = await importOriginal<typeof import('../search-semantic.tool.js')>();
	return {
		...actual,
		searchTasksByContentTool: {
			handler: mockSemanticHandler
		},
	};
});

// Mock fallback search
vi.mock('../search-fallback.tool.js', () => ({
	handleSearchTasksSemanticFallback: mockFallbackHandler,
	SearchFallbackArgs: {}
}));

import { handleRooSyncSearch, RooSyncSearchArgs } from '../roosync-search.tool.js';
import type { StoredConversation } from '../../../services/unified-store/types.js';

// Helpers
function getTextContent(result: any, index = 0): string {
	const content = result.content[index];
	return content?.type === 'text' ? content.text : '';
}

describe('roosync_search', () => {
	let mockCache: Map<string, StoredConversation>;
	let mockEnsureCache: (args?: { workspace?: string }) => Promise<boolean>;
	let mockDiagnoseHandler: () => Promise<any>;

	beforeEach(() => {
		vi.clearAllMocks();
		mockCache = new Map();
		mockEnsureCache = vi.fn(async () => true);
		mockDiagnoseHandler = vi.fn(async () => ({
			content: [{ type: 'text', text: 'diagnostic result' }]
		}));

		// Default mock returns
		mockSemanticHandler.mockResolvedValue({
			content: [{ type: 'text', text: 'semantic results' }]
		});
		mockFallbackHandler.mockResolvedValue({
			content: [{ type: 'text', text: 'text results' }]
		});
	});

	// ============================================================
	// Validation
	// ============================================================

	describe('validation', () => {
		test('rejects missing action', async () => {
			const result = await handleRooSyncSearch(
				{} as RooSyncSearchArgs,
				mockCache,
				mockEnsureCache,
				mockFallbackHandler
			);
			expect(result.isError).toBe(true);
			expect(getTextContent(result)).toContain('action');
			expect(getTextContent(result)).toContain('requis');
		});

		test('rejects invalid action', async () => {
			const result = await handleRooSyncSearch(
				{ action: 'invalid' as any },
				mockCache,
				mockEnsureCache,
				mockFallbackHandler
			);
			expect(result.isError).toBe(true);
			expect(getTextContent(result)).toContain('invalide');
		});

		test('semantic requires search_query', async () => {
			const result = await handleRooSyncSearch(
				{ action: 'semantic' },
				mockCache,
				mockEnsureCache,
				mockFallbackHandler
			);
			expect(result.isError).toBe(true);
			expect(getTextContent(result)).toContain('search_query');
		});

		test('text requires search_query', async () => {
			const result = await handleRooSyncSearch(
				{ action: 'text' },
				mockCache,
				mockEnsureCache,
				mockFallbackHandler
			);
			expect(result.isError).toBe(true);
			expect(getTextContent(result)).toContain('search_query');
		});

		test('#883: semantic works without workspace (global search)', async () => {
			await handleRooSyncSearch(
				{ action: 'semantic', search_query: 'test query' },
				mockCache,
				mockEnsureCache,
				mockFallbackHandler
			);
			// Should NOT error — workspace is optional, searches globally when not provided
			expect(mockSemanticHandler).toHaveBeenCalled();
			const callArgs = mockSemanticHandler.mock.calls[0][0];
			expect(callArgs.workspace).toBeUndefined();
		});

		test('diagnose does not require search_query', async () => {
			const result = await handleRooSyncSearch(
				{ action: 'diagnose' },
				mockCache,
				mockEnsureCache,
				mockFallbackHandler,
				mockDiagnoseHandler
			);
			expect(result.isError).toBeFalsy();
		});
	});

	// ============================================================
	// #2634: circuit breaker reset forwarding (end-to-end wiring)
	// ============================================================

	describe('#2634: reset_circuit_breaker forwarding', () => {
		// These tests guard the wiring gap: reset_circuit_breaker must reach the
		// underlying search-semantic handler (where the actual reset lives) from the
		// agent-facing roosync_search tool. Without forwarding, the param was silently
		// dropped and the feature never fired for agents (unit tests on the inner handler
		// alone could not catch this).
		test('action=semantic forwards reset_circuit_breaker to the semantic handler', async () => {
			await handleRooSyncSearch(
				{ action: 'semantic', search_query: 'x', reset_circuit_breaker: true },
				mockCache,
				mockEnsureCache,
				mockFallbackHandler,
				mockDiagnoseHandler
			);
			expect(mockSemanticHandler).toHaveBeenCalled();
			expect(mockSemanticHandler.mock.calls[0][0].reset_circuit_breaker).toBe(true);
		});

		test('action=diagnose forwards reset_circuit_breaker to the semantic handler', async () => {
			await handleRooSyncSearch(
				{ action: 'diagnose', reset_circuit_breaker: true },
				mockCache,
				mockEnsureCache,
				mockFallbackHandler,
				mockDiagnoseHandler
			);
			expect(mockSemanticHandler).toHaveBeenCalled();
			expect(mockSemanticHandler.mock.calls[0][0].reset_circuit_breaker).toBe(true);
		});
	});

	// ============================================================
	// Action: semantic
	// ============================================================

	describe('action: semantic', () => {
		test('delegates to semantic handler with correct args', async () => {
			await handleRooSyncSearch(
				{
					action: 'semantic',
					search_query: 'rate limiting',
					conversation_id: 'conv-123',
					max_results: 5,
					workspace: 'test-ws'
				},
				mockCache,
				mockEnsureCache,
				mockFallbackHandler,
				mockDiagnoseHandler
			);

			expect(mockSemanticHandler).toHaveBeenCalledWith(
				expect.objectContaining({
					search_query: 'rate limiting',
					conversation_id: 'conv-123',
					max_results: 5,
					workspace: 'test-ws',
					diagnose_index: false,
					// #1496: strict_mode must be passed through so semantic errors
					// propagate to the caller instead of silently falling back to text.
					strict_mode: true
				}),
				mockCache,
				mockEnsureCache,
				mockFallbackHandler,
				mockDiagnoseHandler
			);
		});

		test('#1496: passes strict_mode=true to semantic handler', async () => {
			await handleRooSyncSearch(
				{ action: 'semantic', search_query: 'test', workspace: 'd:\\test-workspace' },
				mockCache,
				mockEnsureCache,
				mockFallbackHandler
			);

			const callArgs = mockSemanticHandler.mock.calls[0][0];
			expect(callArgs.strict_mode).toBe(true);
		});

		test('returns semantic handler result', async () => {
			mockSemanticHandler.mockResolvedValue({
				content: [{ type: 'text', text: '{"results": []}' }]
			});

			const result = await handleRooSyncSearch(
				{ action: 'semantic', search_query: 'test query', workspace: 'd:\\test-workspace' },
				mockCache,
				mockEnsureCache,
				mockFallbackHandler
			);

			expect(getTextContent(result)).toBe('{"results": []}');
		});

		test('passes diagnose_index=false for semantic', async () => {
			await handleRooSyncSearch(
				{ action: 'semantic', search_query: 'test', workspace: 'd:\\test-workspace' },
				mockCache,
				mockEnsureCache,
				mockFallbackHandler
			);

			const callArgs = mockSemanticHandler.mock.calls[0][0];
			expect(callArgs.diagnose_index).toBe(false);
		});
	});

	// ============================================================
	// #4287: semantic degradation must be VISIBLE, not buried in JSON
	// ============================================================

	describe('#4287: degraded fallback response leads with a readable warning', () => {
		test('warning block first, #1496 structured payload second and parseable', async () => {
			mockSemanticHandler.mockResolvedValue({
				isError: true,
				content: [{ type: 'text', text: 'Semantic search failed after retry' }]
			});
			mockFallbackHandler.mockResolvedValue({
				content: [{ type: 'text', text: JSON.stringify({ results: [{ id: 'r1' }], total: 1 }) }]
			});

			const result = await handleRooSyncSearch(
				{ action: 'semantic', search_query: 'deploy checklist', workspace: 'test-ws' },
				mockCache,
				mockEnsureCache,
				mockFallbackHandler,
				mockDiagnoseHandler
			);

			// Block 0: human-readable warning — the FIRST thing the agent sees
			const first = getTextContent(result, 0);
			expect(first).toMatch(/SEMANTIC DEGRADED/i);
			expect(first).toMatch(/text search/i);
			expect(first).toMatch(/diagnose/i);
			// #5823: the banner says what an empty text page means — not absence.
			expect(first).toMatch(/NOT evidence of absence/);
			expect(first).toMatch(/conversation_browser/);

			// Block 1: structured payload stays parseable with #1496 metadata intact
			const payload = JSON.parse(getTextContent(result, 1));
			expect(payload.semantic_degraded).toBe(true);
			expect(payload.fallback_used).toBe(true);
			// #2609 D1/D2: the mock text carries NO classified mode (null), so no
			// backend outage may be claimed and the reason is "unclassified".
			expect(first).not.toMatch(/embedding backend unreachable/i);
			expect(payload.fallback_reason).toBe('semantic_error_unclassified');
			expect(payload.semantic_error_mode).toBeUndefined();
			expect(payload.original_search_mode).toBe('semantic');
			expect(payload.actual_search_mode).toBe('text');
			expect(payload.results).toEqual([{ id: 'r1' }]);
		});

		test('non-JSON fallback payload still gets the leading warning block', async () => {
			mockSemanticHandler.mockResolvedValue({
				isError: true,
				content: [{ type: 'text', text: 'Semantic search failed after retry' }]
			});
			mockFallbackHandler.mockResolvedValue({
				content: [{ type: 'text', text: 'plain text results' }]
			});

			const result = await handleRooSyncSearch(
				{ action: 'semantic', search_query: 'anything' },
				mockCache,
				mockEnsureCache,
				mockFallbackHandler
			);

			expect(getTextContent(result, 0)).toMatch(/SEMANTIC DEGRADED/i);
			expect(getTextContent(result, 1)).toBe('plain text results');
		});

		test('#2609 D1/D2: a classified NON-infrastructure mode is reported as itself, never as an API outage', async () => {
			mockSemanticHandler.mockResolvedValue({
				isError: true,
				content: [{ type: 'text', text: 'Semantic search failed: unknown' }]
			});
			mockFallbackHandler.mockResolvedValue({
				content: [{ type: 'text', text: JSON.stringify({ results: [{ id: 'r1' }], total: 1 }) }]
			});
			const result = await handleRooSyncSearch(
				{ action: 'semantic', search_query: 'q', workspace: 'ws' },
				mockCache, mockEnsureCache, mockFallbackHandler, mockDiagnoseHandler
			);
			const first = getTextContent(result, 0);
			expect(first).toMatch(/UNCLASSIFIED/i);
			expect(first).not.toMatch(/embedding backend unreachable/i);
			const payload = JSON.parse(getTextContent(result, 1));
			expect(payload.semantic_error_mode).toBe('unknown');
			// the reason is the REAL mode, not the hardcoded outage token
			expect(payload.fallback_reason).toBe('unknown');
			expect(payload.fallback_reason).not.toBe('embedding_api_error');
		});

		test('#2609 D1/D2: a known INFRASTRUCTURE mode keeps the backend-outage reason', async () => {
			mockSemanticHandler.mockResolvedValue({
				isError: true,
				content: [{ type: 'text', text: 'Semantic search failed: embedding_unreachable' }]
			});
			mockFallbackHandler.mockResolvedValue({
				content: [{ type: 'text', text: JSON.stringify({ results: [{ id: 'r1' }], total: 1 }) }]
			});
			const result = await handleRooSyncSearch(
				{ action: 'semantic', search_query: 'q', workspace: 'ws' },
				mockCache, mockEnsureCache, mockFallbackHandler, mockDiagnoseHandler
			);
			const first = getTextContent(result, 0);
			expect(first).toMatch(/embedding backend unreachable/i);
			const payload = JSON.parse(getTextContent(result, 1));
			expect(payload.semantic_error_mode).toBe('embedding_unreachable');
			expect(payload.fallback_reason).toBe('embedding_api_error');
		});
	});

	// ============================================================
	// #4438: the degraded warning names the component that FAILED
	// ============================================================

	describe('#4438: the degraded warning names the failing component, not always the embeddings', () => {
		const degradeWithMode = async (mode: string) => {
			mockSemanticHandler.mockResolvedValue({
				isError: true,
				content: [{ type: 'text', text: `Semantic search failed: ${mode}` }]
			});
			mockFallbackHandler.mockResolvedValue({
				content: [{ type: 'text', text: JSON.stringify({ results: [{ id: 'r1' }], total: 1 }) }]
			});
			return handleRooSyncSearch(
				{ action: 'semantic', search_query: 'q', workspace: 'ws' },
				mockCache, mockEnsureCache, mockFallbackHandler, mockDiagnoseHandler
			);
		};

		test('a Qdrant outage names qdrant, never the embedding backend', async () => {
			const result = await degradeWithMode('qdrant_unreachable');
			const first = getTextContent(result, 0);
			expect(first).toMatch(/qdrant/i);
			expect(first).not.toMatch(/embedding backend unreachable/i);
			const payload = JSON.parse(getTextContent(result, 1));
			expect(payload.semantic_error_mode).toBe('qdrant_unreachable');
			// the machine-readable field carried the same misattribution
			expect(payload.fallback_reason).toBe('qdrant_api_error');
			expect(payload.fallback_reason).not.toBe('embedding_api_error');
		});

		test('EVERY qdrant_* mode names qdrant', async () => {
			for (const mode of [
				'qdrant_unreachable', 'qdrant_client_failure', 'qdrant_proxy_drop',
				'qdrant_backend_slow', 'qdrant_collection_missing'
			]) {
				const result = await degradeWithMode(mode);
				const first = getTextContent(result, 0);
				expect(first).toMatch(/qdrant/i);
				expect(first).not.toMatch(/embedding backend unreachable/i);
			}
		});

		test('#4880: a slow qdrant is reported reachable-but-slow, never unreachable', async () => {
			const result = await degradeWithMode('qdrant_backend_slow');
			const first = getTextContent(result, 0);
			expect(first).toMatch(/reachable but too slow/i);
			expect(first).toMatch(/action: "diagnose"/);
			expect(first).not.toMatch(/unreachable/i);
			// the other qdrant modes keep their own wording
			const outage = getTextContent(await degradeWithMode('qdrant_unreachable'), 0);
			expect(outage).not.toMatch(/reachable but too slow/i);
		});

		test('an embedding outage still names the embedding backend (unchanged)', async () => {
			const result = await degradeWithMode('embedding_unreachable');
			const first = getTextContent(result, 0);
			expect(first).toMatch(/embedding backend unreachable/i);
			expect(first).not.toMatch(/qdrant/i);
			const payload = JSON.parse(getTextContent(result, 1));
			expect(payload.fallback_reason).toBe('embedding_api_error');
		});

		test('an auth failure is not reported as an outage of some other component', async () => {
			const result = await degradeWithMode('auth_failed');
			const first = getTextContent(result, 0);
			expect(first).toMatch(/authentication/i);
			expect(first).not.toMatch(/embedding backend unreachable/i);
			expect(first).not.toMatch(/qdrant/i);
			const payload = JSON.parse(getTextContent(result, 1));
			expect(payload.fallback_reason).toBe('auth_failed');
		});

		test('resource exhaustion names the host resources', async () => {
			const result = await degradeWithMode('resource_exhausted');
			const first = getTextContent(result, 0);
			expect(first).toMatch(/resources exhausted/i);
			expect(first).not.toMatch(/embedding backend unreachable/i);
			const payload = JSON.parse(getTextContent(result, 1));
			expect(payload.fallback_reason).toBe('resource_exhausted');
		});
	});

	// ============================================================
	// Action: text
	// ============================================================

	describe('action: text', () => {
		test('refreshes cache before text search', async () => {
			await handleRooSyncSearch(
				{ action: 'text', search_query: 'heartbeat', workspace: 'my-ws' },
				mockCache,
				mockEnsureCache,
				mockFallbackHandler
			);

			expect(mockEnsureCache).toHaveBeenCalledWith({ workspace: 'my-ws' });
		});

		test('calls fallback handler directly (not semantic)', async () => {
			await handleRooSyncSearch(
				{ action: 'text', search_query: 'config sync' },
				mockCache,
				mockEnsureCache,
				mockFallbackHandler
			);

			expect(mockFallbackHandler).toHaveBeenCalledWith(
				expect.objectContaining({
					query: 'config sync'
				}),
				mockCache
			);
			expect(mockSemanticHandler).not.toHaveBeenCalled();
		});

		test('passes workspace filter to fallback', async () => {
			await handleRooSyncSearch(
				{ action: 'text', search_query: 'test', workspace: 'd:\\roo-extensions' },
				mockCache,
				mockEnsureCache,
				mockFallbackHandler
			);

			expect(mockFallbackHandler).toHaveBeenCalledWith(
				expect.objectContaining({
					query: 'test',
					workspace: 'd:\\roo-extensions'
				}),
				mockCache
			);
		});

		test('returns fallback handler result', async () => {
			mockFallbackHandler.mockResolvedValue({
				content: [{ type: 'text', text: '{"success":true,"totalFound":3}' }]
			});

			const result = await handleRooSyncSearch(
				{ action: 'text', search_query: 'query' },
				mockCache,
				mockEnsureCache,
				mockFallbackHandler
			);

			expect(getTextContent(result)).toBe('{"success":true,"totalFound":3}');
		});
	});

	// ============================================================
	// Action: diagnose
	// ============================================================

	describe('action: diagnose', () => {
		test('delegates to semantic handler with diagnose_index=true', async () => {
			await handleRooSyncSearch(
				{ action: 'diagnose' },
				mockCache,
				mockEnsureCache,
				mockFallbackHandler,
				mockDiagnoseHandler
			);

			// #4005 fix: search_query is no longer the literal 'diagnose' string —
			// it's now a representative probe ('_index_diagnostic_probe_') so the
			// semantic measurement tracks the action being diagnosed.
			expect(mockSemanticHandler).toHaveBeenCalledWith(
				expect.objectContaining({
					search_query: '_index_diagnostic_probe_',
					diagnose_index: true
				}),
				mockCache,
				mockEnsureCache,
				mockFallbackHandler,
				mockDiagnoseHandler
			);
		});

		test('does not require search_query parameter', async () => {
			const result = await handleRooSyncSearch(
				{ action: 'diagnose' },
				mockCache,
				mockEnsureCache,
				mockFallbackHandler,
				mockDiagnoseHandler
			);

			expect(result.isError).toBeFalsy();
		});

		test('returns diagnostic result', async () => {
			mockSemanticHandler.mockResolvedValue({
				content: [{ type: 'text', text: 'Collection: exists, Points: 1234' }]
			});

			const result = await handleRooSyncSearch(
				{ action: 'diagnose' },
				mockCache,
				mockEnsureCache,
				mockFallbackHandler,
				mockDiagnoseHandler
			);

			expect(getTextContent(result)).toContain('1234');
		});
	});

	// ============================================================
	// Error handling
	// ============================================================

	describe('error handling', () => {
		test('propagates semantic handler errors', async () => {
			mockSemanticHandler.mockRejectedValue(new Error('Qdrant down'));

			await expect(
				handleRooSyncSearch(
					{ action: 'semantic', search_query: 'test', workspace: 'd:\\test-workspace' },
					mockCache,
					mockEnsureCache,
					mockFallbackHandler
				)
			).rejects.toThrow('Qdrant down');
		});

		test('propagates text handler errors', async () => {
			mockFallbackHandler.mockRejectedValue(new Error('Cache corrupt'));

			await expect(
				handleRooSyncSearch(
					{ action: 'text', search_query: 'test' },
					mockCache,
					mockEnsureCache,
					mockFallbackHandler
				)
			).rejects.toThrow('Cache corrupt');
		});

		test('propagates diagnose handler errors', async () => {
			mockSemanticHandler.mockRejectedValue(new Error('Connection refused'));

			await expect(
				handleRooSyncSearch(
					{ action: 'diagnose' },
					mockCache,
					mockEnsureCache,
					mockFallbackHandler,
					mockDiagnoseHandler
				)
			).rejects.toThrow('Connection refused');
		});
	});

	// ============================================================
	// #636 Phase 2: Temporal filters
	// ============================================================

	describe('#636 Phase 2: temporal filters', () => {
		test('passes start_date and end_date to semantic handler', async () => {
			await handleRooSyncSearch(
				{
					action: 'semantic',
					search_query: 'heartbeat',
					workspace: 'd:\\test-workspace',
					start_date: '2026-03-01',
					end_date: '2026-03-11'
				},
				mockCache,
				mockEnsureCache,
				mockFallbackHandler,
				mockDiagnoseHandler
			);

			const callArgs = mockSemanticHandler.mock.calls[0][0];
			expect(callArgs.start_date).toBe('2026-03-01');
			expect(callArgs.end_date).toBe('2026-03-11');
		});

		test('temporal filters are optional (undefined when not provided)', async () => {
			await handleRooSyncSearch(
				{ action: 'semantic', search_query: 'test', workspace: 'd:\\test-workspace' },
				mockCache,
				mockEnsureCache,
				mockFallbackHandler
			);

			const callArgs = mockSemanticHandler.mock.calls[0][0];
			expect(callArgs.start_date).toBeUndefined();
			expect(callArgs.end_date).toBeUndefined();
		});

		test('only start_date can be provided', async () => {
			await handleRooSyncSearch(
				{
					action: 'semantic',
					search_query: 'recent tasks',
					workspace: 'd:\\test-workspace',
					start_date: '2026-03-10'
				},
				mockCache,
				mockEnsureCache,
				mockFallbackHandler
			);

			const callArgs = mockSemanticHandler.mock.calls[0][0];
			expect(callArgs.start_date).toBe('2026-03-10');
			expect(callArgs.end_date).toBeUndefined();
		});

		test('only end_date can be provided', async () => {
			await handleRooSyncSearch(
				{
					action: 'semantic',
					search_query: 'old tasks',
					workspace: 'd:\\test-workspace',
					end_date: '2026-02-28'
				},
				mockCache,
				mockEnsureCache,
				mockFallbackHandler
			);

			const callArgs = mockSemanticHandler.mock.calls[0][0];
			expect(callArgs.start_date).toBeUndefined();
			expect(callArgs.end_date).toBe('2026-02-28');
		});
	});

	// ============================================================
	// #936: Pagination cursor (offset) for broad queries
	// ============================================================

	describe('#936: offset pagination cursor', () => {
		test('passes offset to semantic handler', async () => {
			await handleRooSyncSearch(
				{
					action: 'semantic',
					search_query: 'broad query',
					workspace: 'd:\\test-workspace',
					max_results: 10,
					offset: 10
				},
				mockCache,
				mockEnsureCache,
				mockFallbackHandler
			);

			const callArgs = mockSemanticHandler.mock.calls[0][0];
			expect(callArgs.offset).toBe(10);
		});

		test('clamps offset to [0, 10000]', async () => {
			await handleRooSyncSearch(
				{
					action: 'semantic',
					search_query: 'broad query',
					workspace: 'd:\\test-workspace',
					offset: 50000
				},
				mockCache,
				mockEnsureCache,
				mockFallbackHandler
			);

			const callArgs = mockSemanticHandler.mock.calls[0][0];
			expect(callArgs.offset).toBe(10000);
		});

		test('negative offset clamps to 0', async () => {
			await handleRooSyncSearch(
				{
					action: 'semantic',
					search_query: 'broad query',
					workspace: 'd:\\test-workspace',
					offset: -5
				},
				mockCache,
				mockEnsureCache,
				mockFallbackHandler
			);

			const callArgs = mockSemanticHandler.mock.calls[0][0];
			expect(callArgs.offset).toBe(0);
		});

		test('offset defaults to 0 when not provided', async () => {
			await handleRooSyncSearch(
				{ action: 'semantic', search_query: 'test', workspace: 'd:\\test-workspace' },
				mockCache,
				mockEnsureCache,
				mockFallbackHandler
			);

			const callArgs = mockSemanticHandler.mock.calls[0][0];
			expect(callArgs.offset).toBe(0);
		});

		test('passes offset to text fallback args (action=text)', async () => {
			await handleRooSyncSearch(
				{
					action: 'text',
					search_query: 'broad query',
					workspace: 'd:\\test-workspace',
					offset: 20
				},
				mockCache,
				mockEnsureCache,
				mockFallbackHandler
			);

			const callArgs = mockFallbackHandler.mock.calls[0][0];
			expect(callArgs.offset).toBe(20);
		});
	});

	// ============================================================
	// Optional parameter handling
	// ============================================================

	describe('optional parameters', () => {
		test('#883: semantic with workspace=* does global search (no filter)', async () => {
			await handleRooSyncSearch(
				{ action: 'semantic', search_query: 'global query', workspace: '*' },
				mockCache,
				mockEnsureCache,
				mockFallbackHandler
			);

			const callArgs = mockSemanticHandler.mock.calls[0][0];
			expect(callArgs.workspace).toBeUndefined();
		});

		test('semantic works with only required params (search_query + workspace)', async () => {
			await handleRooSyncSearch(
				{ action: 'semantic', search_query: 'minimal query', workspace: 'd:\\test-workspace' },
				mockCache,
				mockEnsureCache,
				mockFallbackHandler
			);

			const callArgs = mockSemanticHandler.mock.calls[0][0];
			expect(callArgs.search_query).toBe('minimal query');
			// #883: Full paths are passed through — semantic handler does flexible matching
			expect(callArgs.workspace).toBe('d:\\test-workspace');
			expect(callArgs.conversation_id).toBeUndefined();
			// #2473: max_results now defaults to 10 (clamped [1,100]) instead of undefined
			expect(callArgs.max_results).toBe(10);
		});

		test('text works without workspace', async () => {
			await handleRooSyncSearch(
				{ action: 'text', search_query: 'no workspace' },
				mockCache,
				mockEnsureCache,
				mockFallbackHandler
			);

			expect(mockFallbackHandler).toHaveBeenCalledWith(
				expect.objectContaining({
					query: 'no workspace',
					workspace: undefined
				}),
				mockCache
			);
		});

		test('diagnose handler is optional', async () => {
			// Call without diagnoseHandler parameter
			const result = await handleRooSyncSearch(
				{ action: 'diagnose' },
				mockCache,
				mockEnsureCache,
				mockFallbackHandler
				// No diagnoseHandler
			);

			// Should still delegate to semantic handler
			expect(mockSemanticHandler).toHaveBeenCalledWith(
				expect.anything(),
				mockCache,
				mockEnsureCache,
				mockFallbackHandler,
				undefined // diagnoseHandler passed as undefined
			);
		});

		test('translates "all" workspace to undefined for text search (#1324)', async () => {
			await handleRooSyncSearch(
				{ action: 'text', search_query: 'global search', workspace: 'all' },
				mockCache,
				mockEnsureCache,
				mockFallbackHandler
			);

			// #1324: "all" must be translated to undefined, same as semantic path
			expect(mockFallbackHandler).toHaveBeenCalledWith(
				expect.objectContaining({
					query: 'global search',
					workspace: undefined
				}),
				mockCache
			);
		});

		test('passes "*" workspace as undefined for semantic search', async () => {
			await handleRooSyncSearch(
				{ action: 'semantic', search_query: 'global query', workspace: '*' },
				mockCache,
				mockEnsureCache,
				mockSemanticHandler,
				mockFallbackHandler
			);

			expect(mockSemanticHandler).toHaveBeenCalled();
			const callArgs = mockSemanticHandler.mock.calls[0][0];
			expect(callArgs.search_query).toBe('global query');
			expect(callArgs.workspace).toBeUndefined();
			expect(callArgs.diagnose_index).toBe(false);
		});

		test('includes exclude_tool_results filter in semantic search', async () => {
			await handleRooSyncSearch(
				{
					action: 'semantic',
					search_query: 'test query',
					exclude_tool_results: true
				},
				mockCache,
				mockEnsureCache,
				mockSemanticHandler,
				mockFallbackHandler
			);

			expect(mockSemanticHandler).toHaveBeenCalled();
			const callArgs = mockSemanticHandler.mock.calls[0][0];
			expect(callArgs.search_query).toBe('test query');
			expect(callArgs.exclude_tool_results).toBe(true);
			expect(callArgs.workspace).toBeUndefined();
			expect(callArgs.diagnose_index).toBe(false);
		});

		test('translates "all" workspace to undefined for text search (#1324)', async () => {
			await handleRooSyncSearch(
				{ action: 'text', search_query: 'global search', workspace: 'all' },
				mockCache,
				mockEnsureCache,
				mockFallbackHandler
			);

			// #1324: "all" must be translated to undefined, same as semantic path
			expect(mockFallbackHandler).toHaveBeenCalledWith(
				expect.objectContaining({
					query: 'global search',
					workspace: undefined
				}),
				mockCache
			);
		});

		test('passes "*" workspace as undefined for semantic search', async () => {
			await handleRooSyncSearch(
				{ action: 'semantic', search_query: 'global query', workspace: '*' },
				mockCache,
				mockEnsureCache,
				mockSemanticHandler,
				mockFallbackHandler
			);

			expect(mockSemanticHandler).toHaveBeenCalled();
			const callArgs = mockSemanticHandler.mock.calls[0][0];
			expect(callArgs.search_query).toBe('global query');
			expect(callArgs.workspace).toBeUndefined();
			expect(callArgs.diagnose_index).toBe(false);
		});

		test('includes exclude_tool_results filter in semantic search', async () => {
			await handleRooSyncSearch(
				{
					action: 'semantic',
					search_query: 'test query',
					exclude_tool_results: true
				},
				mockCache,
				mockEnsureCache,
				mockSemanticHandler,
				mockFallbackHandler
			);

			expect(mockSemanticHandler).toHaveBeenCalled();
			const callArgs = mockSemanticHandler.mock.calls[0][0];
			expect(callArgs.search_query).toBe('test query');
			expect(callArgs.exclude_tool_results).toBe(true);
			expect(callArgs.workspace).toBeUndefined();
			expect(callArgs.diagnose_index).toBe(false);
		});

		test('translates "all" workspace to undefined for text search (#1324)', async () => {
			await handleRooSyncSearch(
				{ action: 'text', search_query: 'global search', workspace: 'all' },
				mockCache,
				mockEnsureCache,
				mockFallbackHandler
			);

			// #1324: "all" must be translated to undefined, same as semantic path
			expect(mockFallbackHandler).toHaveBeenCalledWith(
				expect.objectContaining({
					query: 'global search',
					workspace: undefined
				}),
				mockCache
			);
		});

		test('passes "*" workspace as undefined for semantic search', async () => {
			await handleRooSyncSearch(
				{ action: 'semantic', search_query: 'global query', workspace: '*' },
				mockCache,
				mockEnsureCache,
				mockSemanticHandler,
				mockFallbackHandler
			);

			expect(mockSemanticHandler).toHaveBeenCalled();
			const callArgs = mockSemanticHandler.mock.calls[0][0];
			expect(callArgs.search_query).toBe('global query');
			expect(callArgs.workspace).toBeUndefined();
			expect(callArgs.diagnose_index).toBe(false);
		});

		test('translates "all" workspace to undefined for text search (#1324)', async () => {
			await handleRooSyncSearch(
				{ action: 'text', search_query: 'global search', workspace: 'all' },
				mockCache,
				mockEnsureCache,
				mockFallbackHandler
			);

			// #1324: "all" must be translated to undefined, same as semantic path
			expect(mockFallbackHandler).toHaveBeenCalledWith(
				expect.objectContaining({
					query: 'global search',
					workspace: undefined
				}),
				mockCache
			);
		});

		test('passes "*" workspace as undefined for semantic search', async () => {
			await handleRooSyncSearch(
				{ action: 'semantic', search_query: 'global query', workspace: '*' },
				mockCache,
				mockEnsureCache,
				mockSemanticHandler,
				mockFallbackHandler
			);

			expect(mockSemanticHandler).toHaveBeenCalled();
			const callArgs = mockSemanticHandler.mock.calls[0][0];
			expect(callArgs.search_query).toBe('global query');
			expect(callArgs.workspace).toBeUndefined();
			expect(callArgs.diagnose_index).toBe(false);
		});

		test('includes exclude_tool_results filter in semantic search', async () => {
			await handleRooSyncSearch(
				{
					action: 'semantic',
					search_query: 'test query',
					exclude_tool_results: true
				},
				mockCache,
				mockEnsureCache,
				mockSemanticHandler,
				mockFallbackHandler
			);

			expect(mockSemanticHandler).toHaveBeenCalled();
			const callArgs = mockSemanticHandler.mock.calls[0][0];
			expect(callArgs.search_query).toBe('test query');
			expect(callArgs.exclude_tool_results).toBe(true);
			expect(callArgs.workspace).toBeUndefined();
			expect(callArgs.diagnose_index).toBe(false);
		});

		test('includes exclude_tool_results filter in semantic search', async () => {
			await handleRooSyncSearch(
				{
					action: 'semantic',
					search_query: 'test query',
					exclude_tool_results: true
				},
				mockCache,
				mockEnsureCache,
				mockSemanticHandler,
				mockFallbackHandler
			);

			expect(mockSemanticHandler).toHaveBeenCalled();
			const callArgs = mockSemanticHandler.mock.calls[0][0];
			expect(callArgs.search_query).toBe('test query');
			expect(callArgs.exclude_tool_results).toBe(true);
			expect(callArgs.workspace).toBeUndefined();
			expect(callArgs.diagnose_index).toBe(false);
		});

		test('translates "all" workspace to undefined for text search (#1324)', async () => {
			await handleRooSyncSearch(
				{ action: 'text', search_query: 'global search', workspace: 'all' },
				mockCache,
				mockEnsureCache,
				mockFallbackHandler
			);

			// #1324: "all" must be translated to undefined, same as semantic path
			expect(mockFallbackHandler).toHaveBeenCalledWith(
				expect.objectContaining({
					query: 'global search',
					workspace: undefined
				}),
				mockCache
			);
		});

		test('passes "*" workspace as undefined for semantic search', async () => {
			await handleRooSyncSearch(
				{ action: 'semantic', search_query: 'global query', workspace: '*' },
				mockCache,
				mockEnsureCache,
				mockSemanticHandler,
				mockFallbackHandler
			);

			expect(mockSemanticHandler).toHaveBeenCalled();
			const callArgs = mockSemanticHandler.mock.calls[0][0];
			expect(callArgs.search_query).toBe('global query');
			expect(callArgs.workspace).toBeUndefined();
			expect(callArgs.diagnose_index).toBe(false);
		});

		test('includes exclude_tool_results filter in semantic search', async () => {
			await handleRooSyncSearch(
				{
					action: 'semantic',
					search_query: 'test query',
					exclude_tool_results: true
				},
				mockCache,
				mockEnsureCache,
				mockSemanticHandler,
				mockFallbackHandler
			);

			expect(mockSemanticHandler).toHaveBeenCalled();
			const callArgs = mockSemanticHandler.mock.calls[0][0];
			expect(callArgs.search_query).toBe('test query');
			expect(callArgs.exclude_tool_results).toBe(true);
			expect(callArgs.workspace).toBeUndefined();
			expect(callArgs.diagnose_index).toBe(false);
		});
	});
});
