import { searchTasksByContentTool, _resetEmbeddingCircuitBreaker } from '../../../../src/tools/search/search-semantic.tool.js';
import { indexIdsOf } from '../../../../src/utils/conversation-part-id.js';
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import { CallToolResult } from '@modelcontextprotocol/sdk/types.js';

// Mocks
const mockQdrantClient = {
  // #4808: client 1.20.0 removed search() — the tool now calls query(); the
  // response is { points: ScoredPoint[] }.
  query: vi.fn(),
  getCollection: vi.fn(),
};

const mockOpenAIClient = {
  embeddings: {
    create: vi.fn()
  }
};

vi.mock('../../../../src/services/qdrant.js', () => ({
  getQdrantClient: vi.fn(() => mockQdrantClient),
  resetQdrantClient: vi.fn(),
  isLargeCollection: vi.fn(async () => false),
  getCollectionSize: vi.fn(async () => 1000)
}));

vi.mock('../../../../src/services/openai.js', () => ({
  default: vi.fn(() => mockOpenAIClient),
  // #4352 (a5): semantic query paths read through the interactive (query) client.
  getEmbeddingQueryClient: vi.fn(() => mockOpenAIClient),
  getEmbeddingModel: vi.fn(() => 'text-embedding-3-small'),
  getEmbeddingDimensions: vi.fn(() => 1536)
}));

// Mock TaskIndexer pour getHostIdentifier
vi.mock('../../../../src/services/task-indexer.js', () => ({
  TaskIndexer: class {},
  getHostIdentifier: vi.fn(() => 'test-host-os')
}));

vi.mock('../../../../src/services/task-indexer/ChunkExtractor.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/services/task-indexer/ChunkExtractor.js')>()),
  getHostIdentifier: vi.fn(() => 'test-host-os')
}));

describe('🔍 search_tasks_by_content', () => {
  let conversationCache: Map<string, any>;
  let ensureCacheFreshCallback: any;
  let fallbackHandler: any;
  let diagnoseHandler: any;

  beforeEach(() => {
    conversationCache = new Map();
    ensureCacheFreshCallback = vi.fn().mockResolvedValue(true);
    fallbackHandler = vi.fn().mockResolvedValue({
      content: [{ type: 'text', text: 'Fallback result' }]
    });
    diagnoseHandler = vi.fn().mockResolvedValue({
      content: [{ type: 'text', text: 'Diagnostic result' }]
    });

    // Reset mocks
    vi.clearAllMocks();

    // #2167: Reset circuit breaker + query embedding cache between tests
    _resetEmbeddingCircuitBreaker();
    
    // Setup default mock responses
    mockOpenAIClient.embeddings.create.mockResolvedValue({
      data: [{ embedding: Array(1536).fill(0.1) }]
    });

    mockQdrantClient.query.mockResolvedValue({
      points: [
        {
          id: 'chunk-1',
          score: 0.95,
          payload: {
            task_id: 'task-1',
            content: 'This is a test content match',
            chunk_type: 'message_exchange',
            workspace: 'test-workspace',
            task_title: 'Test Task',
            host_os: 'test-host-os'
          }
        }
      ]
    });
  });

  it('should perform semantic search successfully', async () => {
    const args = {
      search_query: 'test query',
      max_results: 5
    };

    const result = await searchTasksByContentTool.handler(
      args,
      conversationCache,
      ensureCacheFreshCallback,
      fallbackHandler
    );

    expect(mockOpenAIClient.embeddings.create).toHaveBeenCalledWith({
      model: 'text-embedding-3-small',
      input: 'test query'
    });

    expect(mockQdrantClient.query).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        query: { nearest: expect.any(Array) },
        // #3043 (SDDD #2766): diversify-by-task over-fetches by DIVERSIFY_OVERFETCH=3
        // so grouping + per-task cap can surface >=3 unique_tasks. Pre-fix limit was 5.
        limit: 5 * 3,
        with_payload: expect.any(Object),
        params: expect.any(Object)
      })
    );

    expect(result.isError).toBe(false);
    const content = JSON.parse(result.content[0].text as string);
    expect(content.results).toHaveLength(1);
    expect(content.results[0].taskId).toBe('task-1');
    expect(content.current_machine.host_id).toBe('test-host-os');
  });

  it('should apply filters correctly', async () => {
    const args = {
      search_query: 'test query',
      conversation_id: 'task-123',
      workspace: 'specific-workspace'
    };

    await searchTasksByContentTool.handler(
      args,
      conversationCache,
      ensureCacheFreshCallback,
      fallbackHandler
    );

    // #883: Verify filter structure — basename workspace uses should (OR) clause
    const searchCall = mockQdrantClient.query.mock.calls[0][1];
    expect(searchCall.filter).toBeDefined();
    expect(searchCall.filter.must).toBeDefined();
    // conversation_id filter: every part of the conversation (rx#6058)
    expect(searchCall.filter.must).toContainEqual({ key: 'task_id', match: { any: indexIdsOf('task-123') } });
    // #883: basename → workspace_name field for cross-machine matching
    expect(searchCall.filter.must).toContainEqual({ key: 'workspace_name', match: { value: 'specific-workspace' } });
  });

  it('should handle diagnostic mode', async () => {
    const args = {
      search_query: 'ignored',
      diagnose_index: true
    };

    const result = await searchTasksByContentTool.handler(
      args,
      conversationCache,
      ensureCacheFreshCallback,
      fallbackHandler,
      diagnoseHandler
    );

    expect(diagnoseHandler).toHaveBeenCalled();
    expect(result.content[0].text).toBe('Diagnostic result');
  });

  it('should fallback to text search on semantic error', async () => {
    mockOpenAIClient.embeddings.create.mockRejectedValue(new Error('OpenAI Error'));

    const args = {
      search_query: 'test query'
    };

    const result = await searchTasksByContentTool.handler(
      args,
      conversationCache,
      ensureCacheFreshCallback,
      fallbackHandler
    );

    expect(fallbackHandler).toHaveBeenCalled();
    expect(result.content[0].text).toBe('Fallback result');
  });

  it('should handle empty results gracefully', async () => {
    mockQdrantClient.query.mockResolvedValue({ points: [] });

    const args = {
      search_query: 'no match'
    };

    const result = await searchTasksByContentTool.handler(
      args,
      conversationCache,
      ensureCacheFreshCallback,
      fallbackHandler
    );

    const content = JSON.parse(result.content[0].text as string);
    expect(content.results).toHaveLength(0);
    expect(content.current_machine.results_count).toBe(0);
  });
});