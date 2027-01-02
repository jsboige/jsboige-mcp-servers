/**
 * Tests d'exécution pour codebase_search
 *
 * Couvre les chemins d'exécution de la fonction handleCodebaseSearch
 * pour améliorer la couverture de tests (23.34% -> objectif 80%+)
 *
 * @module search/codebase-search-execution.test
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
	CANDIDATE_LOT,
	handleCodebaseSearch,
	getWorkspaceCollectionName
} from '../../../../src/tools/search/search-codebase.tool.js';

// Mock de Qdrant
const mockQuery = vi.fn();
const mockGetCollection = vi.fn();

vi.mock('../../../../src/services/qdrant.js', () => ({
	getQdrantClient: () => ({
		query: mockQuery,
		getCollection: mockGetCollection
	})
}));

// Mock de OpenAI
const mockEmbeddingsCreate = vi.fn();

vi.mock('openai', () => ({
	default: vi.fn().mockImplementation(() => ({
		embeddings: {
			create: mockEmbeddingsCreate
		}
	}))
}));

// Mock process.env
const originalEnv = process.env;

function setupMocks() {
	mockQuery.mockReset();
	mockGetCollection.mockReset();
	mockEmbeddingsCreate.mockReset();

	mockEmbeddingsCreate.mockResolvedValue({
		data: [{ embedding: new Array(2560).fill(0.1) }]
	});

	mockGetCollection.mockResolvedValue({ status: 'green' });

	mockQuery.mockResolvedValue({
		points: [
			{
				score: 0.95,
				payload: {
					filePath: 'src/test.ts',
					codeChunk: 'export function test() { return true; }',
					startLine: 10,
					endLine: 12,
					pathSegments: ['src', 'test.ts']
				}
			},
			{
				score: 0.75,
				payload: {
					filePath: 'src/other.ts',
					codeChunk: 'const value = 42;',
					startLine: 5,
					endLine: 5,
					pathSegments: ['src', 'other.ts']
				}
			}
		]
	});
}

/**
 * Re-registers mocks with vi.doMock() then dynamically imports a fresh module.
 * Needed because vi.restoreAllMocks() (restoreMocks: true config) resets the
 * OpenAI constructor mock before each test, and vi.resetModules() alone does
 * not cause the vi.mock() factory to re-run.
 */
async function getFreshHandleCodebaseSearch(): Promise<typeof handleCodebaseSearch> {
	vi.resetModules();
	vi.doMock('../../../../src/services/qdrant.js', () => ({
		getQdrantClient: () => ({
			query: mockQuery,
			getCollection: mockGetCollection
		})
	}));
	vi.doMock('openai', () => ({
		default: vi.fn().mockImplementation(() => ({
			embeddings: {
				create: mockEmbeddingsCreate
			}
		}))
	}));
	const mod = await import('../../../../src/tools/search/search-codebase.tool.js');
	return mod.handleCodebaseSearch;
}

describe('codebase_search - handleCodebaseSearch - Validation', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		process.env = { ...originalEnv };
		process.env.EMBEDDING_API_KEY = 'test-key';
		mockEmbeddingsCreate.mockResolvedValue({
			data: [{ embedding: new Array(2560).fill(0.1) }]
		});
	});

	afterEach(() => {
		process.env = { ...originalEnv };
	});

	it('devrait rejeter une query vide', async () => {
		const result = await handleCodebaseSearch({ query: '', workspace: '/test' });
		expect(result.isError).toBe(true);
		expect(result.content[0].text).toContain('requis');
	});

	it('devrait rejeter une query avec seulement des espaces', async () => {
		const result = await handleCodebaseSearch({ query: '   ', workspace: '/test' });
		expect(result.isError).toBe(true);
	});

	it('devrait rejeter query undefined', async () => {
		const result = await handleCodebaseSearch({ query: undefined as any, workspace: '/test' });
		expect(result.isError).toBe(true);
	});
});

describe('codebase_search - handleCodebaseSearch - Collection not found', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		process.env = { ...originalEnv };
		process.env.EMBEDDING_API_KEY = 'test-key';
		mockEmbeddingsCreate.mockResolvedValue({
			data: [{ embedding: new Array(2560).fill(0.1) }]
		});
		mockGetCollection.mockImplementation(() => {
			throw new Error('Collection not found');
		});
	});

	afterEach(() => {
		process.env = { ...originalEnv };
	});

	it('devrait retourner collection_not_found si aucune collection trouvée', async () => {
		const result = await handleCodebaseSearch({ query: 'test', workspace: '/test' });
		expect(result.isError).toBe(false);
		const response = JSON.parse(result.content[0].text);
		expect(response.status).toBe('collection_not_found');
		expect(response.tried_variants).toBeDefined();
		expect(response.tried_variants.length).toBeGreaterThan(0);
	});

	it('devrait inclure un hint pour indexer le workspace', async () => {
		const result = await handleCodebaseSearch({ query: 'test', workspace: 'd:\\test' });
		const response = JSON.parse(result.content[0].text);
		expect(response.hint).toContain('index_code_ws');
		// The extension is off on the whole fleet: no remedy of this answer may send there.
		expect(`${response.hint} ${JSON.stringify(response.troubleshooting)}`).not.toMatch(/Roo Code|Zoo/);
	});

	it('devrait inclure le workspace testé', async () => {
		const result = await handleCodebaseSearch({ query: 'test', workspace: 'c:\\projects\\test' });
		const response = JSON.parse(result.content[0].text);
		expect(response.workspace).toBe('c:\\projects\\test');
	});
});

describe('codebase_search - handleCodebaseSearch - Search success', () => {
	let hcs: typeof handleCodebaseSearch;

	beforeEach(async () => {
		vi.clearAllMocks();
		process.env = { ...originalEnv };
		process.env.EMBEDDING_API_KEY = 'test-key';
		setupMocks();
		hcs = await getFreshHandleCodebaseSearch();
	});

	afterEach(() => {
		process.env = { ...originalEnv };
	});

	it('devrait retourner les résultats formatés', async () => {
		const result = await hcs({ query: 'test function', workspace: '/test' });
		expect(result.isError).toBe(false);
		const response = JSON.parse(result.content[0].text);
		expect(response.status).toBe('success');
		expect(response.results_count).toBe(2);
	});

	it('devrait inclure le score et la relevance', async () => {
		const result = await hcs({ query: 'test', workspace: '/test' });
		const response = JSON.parse(result.content[0].text);
		// #5564: the first hit holds the word of the query, 1 - (1 - 0.95) × (1 - 0.7); the second does not.
		expect(response.results[0].score).toBeCloseTo(0.985, 5);
		expect(response.results[1].score).toBe(0.75);
		expect(response.results[0].relevance).toBe('excellent');
		expect(response.results[1].relevance).toBe('good');
	});

	it('devrait inclure un snippet extrait', async () => {
		const result = await hcs({ query: 'function', workspace: '/test' });
		const response = JSON.parse(result.content[0].text);
		expect(response.results[0].snippet).toBeDefined();
		expect(response.results[0].snippet).toContain('function');
	});

	it('devrait inclure les numéros de ligne', async () => {
		const result = await hcs({ query: 'test', workspace: '/test' });
		const response = JSON.parse(result.content[0].text);
		expect(response.results[0].lines).toBe('10-12');
		expect(response.results[0].start_line).toBe(10);
		expect(response.results[0].end_line).toBe(12);
	});

	it('devrait respecter le paramètre limit', async () => {
		// tests-rank-reranking (po-2024 c.194, GO ai-01 c.197): the tool over-fetches a candidate
		// pool so post-retrieval re-ranking has headroom. #5820 PR 1: the pool is a FIXED lot,
		// whatever the page (it was 3× the requested limit, capped at MAX_LIMIT), so the
		// qdrant query requests it whole for limit:5; the RESULT-level cap at the requested limit (5)
		// is validated in the diversification tests in src/tools/search/__tests__/search-codebase.tool.test.ts.
		await hcs({ query: 'test', workspace: '/test', limit: 5 });
		expect(mockQuery).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ limit: CANDIDATE_LOT })
		);
	});

	it('devrait plafonner le limit à MAX_LIMIT', async () => {
		// #5820 PR 1: the lot no longer follows the page, so the cap of the PAGE at MAX_LIMIT
		// (50) is read on the results: 60 candidates for limit:100 -> 50 results.
		mockQuery.mockResolvedValue({
			points: Array.from({ length: 60 }, (_, i) => ({
				score: 0.9 - i * 0.001,
				payload: {
					filePath: `src/file${i}.ts`,
					codeChunk: `export const value${i} = ${i};`,
					startLine: 1,
					endLine: 1,
					pathSegments: ['src', `file${i}.ts`]
				}
			}))
		});
		const result = await hcs({ query: 'test', workspace: '/test', limit: 100 });
		expect(result.isError).toBe(false);
		const response = JSON.parse(result.content[0].text);
		expect(response.status).toBe('success');
		expect(response.results_count).toBe(50);
		expect(response.results).toHaveLength(50);
		expect(mockQuery).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ limit: CANDIDATE_LOT })
		);
	});

	it('devrait utiliser le min_score fourni', async () => {
		await hcs({ query: 'test', workspace: '/test', min_score: 0.8 });
		expect(mockQuery).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ score_threshold: 0.8 })
		);
	});

	it('devrait utiliser le workspace par défaut si non fourni', async () => {
		const result = await hcs({ query: 'test', workspace: '/test' });
		const response = JSON.parse(result.content[0].text);
		expect(response.workspace).toBeDefined();
	});
});

describe('codebase_search - handleCodebaseSearch - Directory filter', () => {
	let hcs: typeof handleCodebaseSearch;

	beforeEach(async () => {
		vi.clearAllMocks();
		process.env = { ...originalEnv };
		process.env.EMBEDDING_API_KEY = 'test-key';
		mockEmbeddingsCreate.mockResolvedValue({
			data: [{ embedding: new Array(2560).fill(0.1) }]
		});
		mockGetCollection.mockResolvedValue({ status: 'green' });
		mockQuery.mockResolvedValue({ points: [] });
		hcs = await getFreshHandleCodebaseSearch();
	});

	afterEach(() => {
		process.env = { ...originalEnv };
	});

	it('ne pousse plus le préfixe en filtre pathSegments : sur-échantillonne puis post-filtre sur filePath (#5493)', async () => {
		await hcs({ query: 'test', workspace: '/test', directory_prefix: 'src/services' });
		// ws-* points carry no pathSegments: a `must: pathSegments.*` filter matches only
		// residual legacy points and empties the result. The query goes out prefix-free
		// and over-sampled; the prefix is enforced on filePath after retrieval.
		const [, opts] = mockQuery.mock.calls[0];
		expect(opts.filter.must).toBeUndefined();
		expect(opts.filter.must_not).toEqual(expect.any(Array));
		expect(opts.limit).toBeGreaterThan(15 * 3);
	});

	it('devrait normaliser les séparateurs', async () => {
		const result = await hcs({ query: 'test', workspace: '/test', directory_prefix: 'src\\services' });
		const response = JSON.parse(result.content[0].text);
		expect(response.directory_prefix_filter).toMatchObject({
			prefix: 'src\\services',
			segments: ['src', 'services'],
			applied: 'filePath'
		});
		expect(mockQuery.mock.calls[0][1].filter.must).toBeUndefined();
	});

	it('devrait ignorer les segments vides', async () => {
		await hcs({ query: 'test', workspace: '/test', directory_prefix: 'src//services/' });
		expect(mockQuery).toHaveBeenCalled();
	});
});

describe('codebase_search - handleCodebaseSearch - Results filtering', () => {
	let hcs: typeof handleCodebaseSearch;

	beforeEach(async () => {
		vi.clearAllMocks();
		process.env = { ...originalEnv };
		process.env.EMBEDDING_API_KEY = 'test-key';
		mockEmbeddingsCreate.mockResolvedValue({
			data: [{ embedding: new Array(2560).fill(0.1) }]
		});
		mockGetCollection.mockResolvedValue({ status: 'green' });
		hcs = await getFreshHandleCodebaseSearch();
	});

	afterEach(() => {
		process.env = { ...originalEnv };
	});

	it('devrait filtrer les résultats sans filePath', async () => {
		mockQuery.mockResolvedValue({
			points: [
				{ score: 0.9, payload: { codeChunk: 'test' } },
				{ score: 0.8, payload: { filePath: 'valid.ts', codeChunk: 'valid' } }
			]
		});

		const result = await hcs({ query: 'test', workspace: '/test' });
		const response = JSON.parse(result.content[0].text);
		expect(response.results_count).toBe(1);
		expect(response.results[0].file_path).toBe('valid.ts');
	});

	it('devrait filtrer les résultats sans codeChunk', async () => {
		mockQuery.mockResolvedValue({
			points: [
				{ score: 0.9, payload: { filePath: 'test.ts' } },
				{ score: 0.8, payload: { filePath: 'valid.ts', codeChunk: 'valid' } }
			]
		});

		const result = await hcs({ query: 'test', workspace: '/test' });
		const response = JSON.parse(result.content[0].text);
		expect(response.results_count).toBe(1);
		expect(response.results[0].file_path).toBe('valid.ts');
	});

	it('devrait gérer les résultats sans startLine/endLine', async () => {
		mockQuery.mockResolvedValue({
			points: [
				{ score: 0.9, payload: { filePath: 'no-lines.ts', codeChunk: 'code' } }
			]
		});

		const result = await hcs({ query: 'test', workspace: '/test' });
		const response = JSON.parse(result.content[0].text);
		expect(response.results[0].lines).toBeUndefined();
	});
});

describe('codebase_search - workspace collection name', () => {
	it('devrait générer le même nom pour le même workspace', () => {
		const name1 = getWorkspaceCollectionName('d:\\test');
		const name2 = getWorkspaceCollectionName('d:\\test');
		expect(name1).toBe(name2);
	});

	it('devrait générer des noms différents pour des workspaces différents', () => {
		const name1 = getWorkspaceCollectionName('d:\\test');
		const name2 = getWorkspaceCollectionName('d:\\other');
		expect(name1).not.toBe(name2);
	});
});
