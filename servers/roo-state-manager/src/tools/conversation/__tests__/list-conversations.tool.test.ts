/**
 * Tests pour list-conversations.tool.ts
 * Module de listing des conversations Roo et Claude Code
 *
 * Issue #656 - Phase 2.4 : Couverture Tests
 * Priorité MOYENNE - Grounding conversationnel
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Mock hoisted functions - must be declared before vi.mock
const { mockHomedir } = vi.hoisted(() => ({
	mockHomedir: vi.fn(() => '/Users/test')
}));

// Mock os module BEFORE any imports
vi.mock('os', async () => {
	const actual = await vi.importActual<typeof import('os')>('os');
	return {
		...actual,
		default: { ...actual, homedir: mockHomedir },
		homedir: mockHomedir
	};
});

// Mock fs/promises with importActual to preserve all exports
vi.mock('fs/promises', async (importOriginal) => {
	const actual = await importOriginal<typeof import('fs/promises')>();
	return {
		...actual,
		readdir: vi.fn(),
		readFile: vi.fn(),
		writeFile: vi.fn(),
		mkdir: vi.fn(),
		access: vi.fn()
	};
});

// Mock disk-scanner to avoid scanning actual disk
// NOTE (#2642): the SUT list-conversations.tool.ts (in src/tools/conversation/) imports these via
// '../task/disk-scanner.js' and '../../utils/*-storage-detector.js' — resolved from ITS dir. From this
// test's dir (src/tools/conversation/__tests__/) the same absolute modules are one level deeper:
// '../../task/disk-scanner.js' and '../../../utils/*-storage-detector.js'. The previous same-literal
// mocks resolved to src/tools/conversation/{task,utils}/ (non-existent) → no-op silently.
vi.mock('../../task/disk-scanner.js', () => ({
	scanDiskForNewTasks: vi.fn(() => Promise.resolve([])),
	evictGoneLocalTasks: vi.fn(async () => ({ evicted: [], skippedRemote: 0, failOpenRoo: true, failOpenClaude: true })),
}));

// Mock claude-storage-detector
vi.mock('../../../utils/claude-storage-detector.js', () => ({
	ClaudeStorageDetector: {
		detectStorageLocations: vi.fn(() => Promise.resolve([])),
		analyzeConversation: vi.fn()
	}
}));

// Mock roo-storage-detector
vi.mock('../../../utils/roo-storage-detector.js', () => ({
	RooStorageDetector: {
		detectStorageLocations: vi.fn(() => Promise.resolve([]))
	}
}));

// #3661 (stubs) — matchesContentPattern lit les archives Tier 3 non hydratées
// via TaskArchiver (lecture disque bornée). Mock pour le test consumer.
const { mockReadArchivedTaskFromPath } = vi.hoisted(() => ({
	mockReadArchivedTaskFromPath: vi.fn(() => Promise.resolve(null)),
}));
vi.mock('../../../services/task-archiver/index.js', () => ({
	TaskArchiver: {
		listArchivedTaskFiles: vi.fn(() => Promise.resolve([])),
		readArchivedTaskFromPath: mockReadArchivedTaskFromPath,
	},
}));

// Mock SkeletonCacheService (needed for includeArchives / Bug #3 / #1752)
// Both functions hoisted so vi.restoreAllMocks() in afterEach can be safely reset.
// #1747 D: isLoadInProgress defaults to true — an elapsed budget with a load
// running stays 'loading'; tests opt into false to pin the 'failed' arm.
const { mockGetCache, mockImmediateCache, mockGetInstance, mockAwaitFreshness, mockGetCacheAge, mockIsLoadInProgress, mockTier3KnowsMachine, mockIsCacheFreshWithoutLoad, mockTriggerBackgroundRefresh, mockIsTier3IndexLoaded, mockGetLastBackgroundRefreshError, mockHasLoadAttempted } = vi.hoisted(() => {
	const cacheFn = vi.fn(() => Promise.resolve(new Map()));
	// #1747 E — le Tier 3 lit le cache en IMMÉDIAT (sync) après le probe de
	// fraîcheur ; les tests configurent la même Map sur les deux accès.
	const immediateFn = vi.fn(() => new Map());
	const awaitFn = vi.fn(() => Promise.resolve(true));
	const ageFn = vi.fn(() => 1234);
	const loadInProgressFn = vi.fn(() => true);
	// #3661 (stubs) — default: l'index connaît la machine (pas de notice).
	const knowsMachineFn = vi.fn(() => true);
	// #4151 S3 — sonde sans effet de bord. Défaut false : rien de frais, donc
	// l'état rendu reste celui que les describes antérieurs attendent.
	const freshWithoutLoadFn = vi.fn(() => false);
	const triggerRefreshFn = vi.fn(() => undefined);
	// #4151 S3 (B2) — défaut true : l'index est peuple, la revendication
	// « machineId inconnu » est autorisée (comportement d'avant la PR).
	const tier3IndexLoadedFn = vi.fn(() => true);
	// #4151 S3 (N1) — défaut null : pas d'échec de warm-up.
	const lastRefreshErrorFn = vi.fn(() => null as string | null);
	// #4151 S3 (N1) — un load a-t-il été tenté ? (défaut : non)
	const loadAttemptedFn = vi.fn(() => false);
	return {
		mockGetCache: cacheFn,
		mockImmediateCache: immediateFn,
		mockAwaitFreshness: awaitFn,
		mockGetCacheAge: ageFn,
		mockIsLoadInProgress: loadInProgressFn,
		mockTier3KnowsMachine: knowsMachineFn,
		mockIsCacheFreshWithoutLoad: freshWithoutLoadFn,
		mockTriggerBackgroundRefresh: triggerRefreshFn,
		mockIsTier3IndexLoaded: tier3IndexLoadedFn,
		mockGetLastBackgroundRefreshError: lastRefreshErrorFn,
		mockHasLoadAttempted: loadAttemptedFn,
		mockGetInstance: vi.fn(() => ({ getCache: cacheFn, getCacheImmediate: immediateFn, awaitFreshnessWithBudget: awaitFn, getCacheAgeMs: ageFn, isLoadInProgress: loadInProgressFn, tier3KnowsMachine: knowsMachineFn, isCacheFreshWithoutLoad: freshWithoutLoadFn, triggerBackgroundRefresh: triggerRefreshFn, isTier3IndexLoaded: tier3IndexLoadedFn, getLastBackgroundRefreshError: lastRefreshErrorFn, hasLoadAttempted: loadAttemptedFn }))
	};
});

vi.mock('../../../services/skeleton-cache.service.js', () => ({
	SkeletonCacheService: {
		getInstance: mockGetInstance
	}
}));

// #4151 S1 — the PG conversation tier is mocked so tests can make PG "serve
// the list" without a store. Defaults reproduce the no-PG seat exactly:
// reader null → the tool's PG block is skipped (single gate read), and the
// tier3/notice behavior of every other describe is unchanged.
const { mockGetConversationListPgReader, mockLoadPgConversationTier } = vi.hoisted(() => ({
	mockGetConversationListPgReader: vi.fn((): null => null),
	mockLoadPgConversationTier: vi.fn(async () => ({
		status: 'ready', rows_read: 0, truncated: false, skeletons: [], epoch1970_filtered: 0,
	})),
}));

// rx#6061 — the pure helpers of the module (`withStoredMessageCount`) stay
// real: only the two PG seams are doubled.
vi.mock('../../../services/unified-store/conversation-list-store.js', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../services/unified-store/conversation-list-store.js')>()),
	getConversationListPgReader: mockGetConversationListPgReader,
	loadPgConversationTier: mockLoadPgConversationTier,
}));

import * as fs from 'fs/promises';
const mockedFs = vi.mocked(fs);

import path from 'path';

// Import du module après les mocks
import { listConversationsTool } from '../list-conversations.tool.js';
import { ClaudeStorageDetector } from '../../../utils/claude-storage-detector.js';

describe('list-conversations', () => {
  const mockConversationCache = new Map();

  beforeEach(() => {
    vi.clearAllMocks();
    // Mock homedir returns default value from hoisted mock
    mockHomedir.mockReturnValue('/Users/test');
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('tool metadata', () => {
    it('should have correct name', () => {
      expect(listConversationsTool.definition.name).toBe('list_conversations');
    });

    it('should have description', () => {
      expect(listConversationsTool.definition.description).toBeDefined();
      expect(listConversationsTool.definition.description.length).toBeGreaterThan(0);
    });

    it('should have all expected input parameters', () => {
      const schema = listConversationsTool.definition.inputSchema;
      expect(schema.properties).toHaveProperty('limit');
      expect(schema.properties).toHaveProperty('sortBy');
      expect(schema.properties).toHaveProperty('sortOrder');
      expect(schema.properties).toHaveProperty('workspace');
      expect(schema.properties).toHaveProperty('pendingSubtaskOnly');
      expect(schema.properties).toHaveProperty('contentPattern');
    });

    it('should have sortBy enum values', () => {
      const schema = listConversationsTool.definition.inputSchema;
      expect(schema.properties.sortBy.enum).toEqual(['lastActivity', 'messageCount', 'totalSize']);
    });

    it('should have sortOrder enum values', () => {
      const schema = listConversationsTool.definition.inputSchema;
      expect(schema.properties.sortOrder.enum).toEqual(['asc', 'desc']);
    });
  });

  describe('handler - basic functionality', () => {
    it('should return empty array when cache is empty', async () => {
      const result = await listConversationsTool.handler({}, mockConversationCache);
      const text = result.content[0].text as string;

      expect(text).toBeDefined();
      const _response = JSON.parse(text);
      const parsed = _response.conversations ?? _response;
      expect(parsed).toEqual([]);
    });

    it('should return valid JSON structure', async () => {
      const result = await listConversationsTool.handler({}, mockConversationCache);
      const text = result.content[0].text as string;

      expect(() => JSON.parse(text)).not.toThrow();
    });

    it('should return array structure', async () => {
      const result = await listConversationsTool.handler({}, mockConversationCache);
      const _response = JSON.parse(result.content[0].text as string);
      const parsed = _response.conversations ?? _response;

      expect(Array.isArray(parsed)).toBe(true);
    });
  });

  describe('handler - workspace filter', () => {
    it('should filter conversations by workspace', async () => {
      // Create mock skeletons with different workspaces
      const mockCache = new Map<string, any>([
        ['task1', {
          taskId: 'task1',
          metadata: {
            lastActivity: '2025-01-01T12:00:00.000Z',
            createdAt: '2025-01-01T12:00:00.000Z',
            messageCount: 10,
            actionCount: 5,
            totalSize: 1000,
            workspace: 'workspace-a'
          }
        }],
        ['task2', {
          taskId: 'task2',
          metadata: {
            lastActivity: '2025-01-01T12:00:00.000Z',
            createdAt: '2025-01-01T12:00:00.000Z',
            messageCount: 10,
            actionCount: 5,
            totalSize: 1000,
            workspace: 'workspace-b'
          }
        }]
      ]);

      const result = await listConversationsTool.handler(
        { workspace: 'workspace-a' },
        mockCache
      );
      const _response = JSON.parse(result.content[0].text as string);
      const parsed = _response.conversations ?? _response;

      expect(parsed).toHaveLength(1);
    });

    it('should return empty array for non-existent workspace', async () => {
      const mockCache = new Map<string, any>([
        ['task1', {
          taskId: 'task1',
          metadata: {
            lastActivity: '2025-01-01T12:00:00.000Z',
            createdAt: '2025-01-01T12:00:00.000Z',
            messageCount: 10,
            actionCount: 5,
            totalSize: 1000,
            workspace: 'other-workspace'
          }
        }]
      ]);

      const result = await listConversationsTool.handler(
        { workspace: 'non-existent-workspace' },
        mockCache
      );
      const _response = JSON.parse(result.content[0].text as string);
      const parsed = _response.conversations ?? _response;

      expect(parsed).toEqual([]);
    });
  });

  describe('handler - sortBy parameter', () => {
    it('should sort by lastActivity when specified', async () => {
      const mockCache = new Map<string, any>([
        ['task1', {
          taskId: 'task1',
          metadata: {
            lastActivity: '2025-01-03T12:00:00.000Z',
            createdAt: '2025-01-01T12:00:00.000Z',
            messageCount: 10,
            actionCount: 5,
            totalSize: 1000
          }
        }],
        ['task2', {
          taskId: 'task2',
          metadata: {
            lastActivity: '2025-01-01T12:00:00.000Z',
            createdAt: '2025-01-01T12:00:00.000Z',
            messageCount: 10,
            actionCount: 5,
            totalSize: 1000
          }
        }],
        ['task3', {
          taskId: 'task3',
          metadata: {
            lastActivity: '2025-01-02T12:00:00.000Z',
            createdAt: '2025-01-01T12:00:00.000Z',
            messageCount: 10,
            actionCount: 5,
            totalSize: 1000
          }
        }]
      ]);

      const result = await listConversationsTool.handler(
        { sortBy: 'lastActivity' },
        mockCache
      );
      const _response = JSON.parse(result.content[0].text as string);
      const parsed = _response.conversations ?? _response;

      // Default sortOrder is desc, so task1 (latest) should be first
      expect(parsed[0].taskId).toBe('task1');
      expect(parsed[1].taskId).toBe('task3');
      expect(parsed[2].taskId).toBe('task2');
    });

    it('should sort by messageCount when specified', async () => {
      const mockCache = new Map<string, any>([
        ['task1', {
          taskId: 'task1',
          metadata: {
            lastActivity: '2025-01-01T12:00:00.000Z',
            createdAt: '2025-01-01T12:00:00.000Z',
            messageCount: 10,
            actionCount: 5,
            totalSize: 1000
          }
        }],
        ['task2', {
          taskId: 'task2',
          metadata: {
            lastActivity: '2025-01-01T12:00:00.000Z',
            createdAt: '2025-01-01T12:00:00.000Z',
            messageCount: 5,
            actionCount: 5,
            totalSize: 1000
          }
        }],
        ['task3', {
          taskId: 'task3',
          metadata: {
            lastActivity: '2025-01-01T12:00:00.000Z',
            createdAt: '2025-01-01T12:00:00.000Z',
            messageCount: 15,
            actionCount: 5,
            totalSize: 1000
          }
        }]
      ]);

      const result = await listConversationsTool.handler(
        { sortBy: 'messageCount', sortOrder: 'asc' },
        mockCache
      );
      const _response = JSON.parse(result.content[0].text as string);
      const parsed = _response.conversations ?? _response;

      expect(parsed[0].taskId).toBe('task2'); // 5 messages
      expect(parsed[1].taskId).toBe('task1'); // 10 messages
      expect(parsed[2].taskId).toBe('task3'); // 15 messages
    });

    it('should sort by totalSize when specified', async () => {
      const mockCache = new Map<string, any>([
        ['task1', {
          taskId: 'task1',
          metadata: {
            lastActivity: '2025-01-01T12:00:00.000Z',
            createdAt: '2025-01-01T12:00:00.000Z',
            messageCount: 10,
            actionCount: 5,
            totalSize: 1000
          }
        }],
        ['task2', {
          taskId: 'task2',
          metadata: {
            lastActivity: '2025-01-01T12:00:00.000Z',
            createdAt: '2025-01-01T12:00:00.000Z',
            messageCount: 10,
            actionCount: 5,
            totalSize: 500
          }
        }],
        ['task3', {
          taskId: 'task3',
          metadata: {
            lastActivity: '2025-01-01T12:00:00.000Z',
            createdAt: '2025-01-01T12:00:00.000Z',
            messageCount: 10,
            actionCount: 5,
            totalSize: 2000
          }
        }]
      ]);

      const result = await listConversationsTool.handler(
        { sortBy: 'totalSize', sortOrder: 'desc' },
        mockCache
      );
      const _response = JSON.parse(result.content[0].text as string);
      const parsed = _response.conversations ?? _response;

      expect(parsed[0].taskId).toBe('task3'); // 2000 bytes
      expect(parsed[1].taskId).toBe('task1'); // 1000 bytes
      expect(parsed[2].taskId).toBe('task2'); // 500 bytes
    });
  });

  describe('handler - sortOrder parameter', () => {
    it('should sort in descending order by default', async () => {
      const mockCache = new Map<string, any>([
        ['task1', {
          taskId: 'task1',
          metadata: {
            lastActivity: '2025-01-01T12:00:00.000Z',
            createdAt: '2025-01-01T12:00:00.000Z',
            messageCount: 10,
            actionCount: 5,
            totalSize: 1000
          }
        }],
        ['task2', {
          taskId: 'task2',
          metadata: {
            lastActivity: '2025-01-03T12:00:00.000Z',
            createdAt: '2025-01-01T12:00:00.000Z',
            messageCount: 10,
            actionCount: 5,
            totalSize: 1000
          }
        }]
      ]);

      const result = await listConversationsTool.handler({}, mockCache);
      const _response = JSON.parse(result.content[0].text as string);
      const parsed = _response.conversations ?? _response;

      expect(parsed[0].taskId).toBe('task2'); // Latest first
    });

    it('should sort in ascending order when specified', async () => {
      const mockCache = new Map<string, any>([
        ['task1', {
          taskId: 'task1',
          metadata: {
            lastActivity: '2025-01-01T12:00:00.000Z',
            createdAt: '2025-01-01T12:00:00.000Z',
            messageCount: 10,
            actionCount: 5,
            totalSize: 1000
          }
        }],
        ['task2', {
          taskId: 'task2',
          metadata: {
            lastActivity: '2025-01-03T12:00:00.000Z',
            createdAt: '2025-01-01T12:00:00.000Z',
            messageCount: 10,
            actionCount: 5,
            totalSize: 1000
          }
        }]
      ]);

      const result = await listConversationsTool.handler(
        { sortOrder: 'asc' },
        mockCache
      );
      const _response = JSON.parse(result.content[0].text as string);
      const parsed = _response.conversations ?? _response;

      expect(parsed[0].taskId).toBe('task1'); // Oldest first
    });
  });

  describe('handler - limit parameter', () => {
    it('should honor limit when above the floor (#1245: clamped to [10, 100])', async () => {
      // Create 20 tasks, ask for 15 → returns 15
      const mockCache = new Map<string, any>();
      for (let i = 0; i < 20; i++) {
        mockCache.set(`task${i}`, {
          taskId: `task${i}`,
          metadata: {
            lastActivity: new Date(Date.now() - i * 3600000).toISOString(),
            createdAt: '2025-01-01T12:00:00.000Z',
            messageCount: 10,
            actionCount: 5,
            totalSize: 1000
          }
        });
      }

      const result = await listConversationsTool.handler(
        { limit: 15 },
        mockCache
      );
      const _response = JSON.parse(result.content[0].text as string);
      const parsed = _response.conversations ?? _response;

      expect(parsed).toHaveLength(15);
    });

    it('should respect limit as hard cap (#1410: floor only applies to per_page)', async () => {
      // Create 12 tasks, ask for 5 → returns 5 (limit is a hard cap, not page size)
      const mockCache = new Map<string, any>();
      for (let i = 0; i < 12; i++) {
        mockCache.set(`task${i}`, {
          taskId: `task${i}`,
          metadata: {
            lastActivity: new Date(Date.now() - i * 3600000).toISOString(),
            createdAt: '2025-01-01T12:00:00.000Z',
            messageCount: 10,
            actionCount: 5,
            totalSize: 1000
          }
        });
      }

      const result = await listConversationsTool.handler(
        { limit: 5 },
        mockCache
      );
      const _response = JSON.parse(result.content[0].text as string);
      const parsed = _response.conversations ?? _response;

      expect(parsed).toHaveLength(5);
    });

    it('should return all results when limit is not specified', async () => {
      const mockCache = new Map<string, any>();
      for (let i = 0; i < 5; i++) {
        mockCache.set(`task${i}`, {
          taskId: `task${i}`,
          metadata: {
            lastActivity: new Date(Date.now() - i * 3600000).toISOString(),
            createdAt: '2025-01-01T12:00:00.000Z',
            messageCount: 10,
            actionCount: 5,
            totalSize: 1000
          }
        });
      }

      const result = await listConversationsTool.handler({}, mockCache);
      const _response = JSON.parse(result.content[0].text as string);
      const parsed = _response.conversations ?? _response;

      expect(parsed).toHaveLength(5);
    });
  });

  describe('handler - error handling', () => {
    it('should handle empty cache gracefully', async () => {
      const result = await listConversationsTool.handler({}, mockConversationCache);
      const text = result.content[0].text as string;

      expect(text).toBeDefined();
      // Should return empty array, not error
      expect(() => JSON.parse(text)).not.toThrow();
    });

    it('should handle cache with missing metadata gracefully', async () => {
      const mockCache = new Map<string, any>([
        ['task1', {
          taskId: 'task1',
          metadata: null // Missing metadata
        }]
      ]);

      const result = await listConversationsTool.handler({}, mockCache);
      const _response = JSON.parse(result.content[0].text as string);
      const parsed = _response.conversations ?? _response;

      // Should handle gracefully
      expect(Array.isArray(parsed)).toBe(true);
    });
  });

  // #1752 Bug #3 — includeArchives loads GDrive cross-machine archives (Tier 3)
  describe('handler - includeArchives parameter (#1752 Bug #3)', () => {
    beforeEach(() => {
      // Re-wire after vi.restoreAllMocks() in afterEach may have cleared implementations.
      mockGetCache.mockResolvedValue(new Map());
      mockImmediateCache.mockReturnValue(new Map());
      mockAwaitFreshness.mockResolvedValue(true);
      mockIsLoadInProgress.mockReturnValue(true);
      mockGetInstance.mockReturnValue({ getCache: mockGetCache, getCacheImmediate: mockImmediateCache, awaitFreshnessWithBudget: mockAwaitFreshness, getCacheAgeMs: mockGetCacheAge, isLoadInProgress: mockIsLoadInProgress, tier3KnowsMachine: mockTier3KnowsMachine, isCacheFreshWithoutLoad: mockIsCacheFreshWithoutLoad, triggerBackgroundRefresh: mockTriggerBackgroundRefresh, isTier3IndexLoaded: mockIsTier3IndexLoaded, getLastBackgroundRefreshError: mockGetLastBackgroundRefreshError, hasLoadAttempted: mockHasLoadAttempted });
    });

    it('should not load archives when includeArchives is false (default)', async () => {
      const result = await listConversationsTool.handler({ includeArchives: false }, new Map());
      const _response = JSON.parse(result.content[0].text as string);
      const parsed = _response.conversations ?? _response;

      expect(parsed).toEqual([]);
      expect(mockGetInstance).not.toHaveBeenCalled();
    });

    // #3661 (stubs) — un machineId inconnu de l'index Tier 3 rend une liste
    // vide légitime, mais la réponse doit PORTER la distinction (pas de
    // "corpus vide" silencieux — review #1205 pt 5).
    it('surfaces machine_filter_notice when machineId is unknown to the Tier 3 index and results are empty', async () => {
      mockTier3KnowsMachine.mockReturnValue(false);
      const result = await listConversationsTool.handler(
        { includeArchives: true, machineId: 'myia-po-9999' },
        new Map()
      );
      expect(result.isError).toBeFalsy();
      const _response = JSON.parse(result.content[0].text as string);
      expect(_response.machine_filter_notice).toContain('myia-po-9999');
      expect(_response.machine_filter_notice).toContain('inconnu');
      expect(mockTier3KnowsMachine).toHaveBeenCalledWith('myia-po-9999');
    });

    it('does not surface machine_filter_notice for a machine the index knows', async () => {
      mockTier3KnowsMachine.mockReturnValue(true);
      const result = await listConversationsTool.handler(
        { includeArchives: true, machineId: 'myia-po-2025' },
        new Map()
      );
      const _response = JSON.parse(result.content[0].text as string);
      expect(_response.machine_filter_notice).toBeUndefined();
    });

    // #3661 (stubs) — LE contrat anti-échec-silencieux : un stub (corps non
    // hydraté) atteint le filtre contentPattern SANS jamais rendre un faux
    // négatif. La lecture est bornée (match puis jette), le stub ne mute pas.
    it('contentPattern finds content inside an UNHYDRATED archive stub via bounded disk read — no silent empty', async () => {
      const hitStub = {
        taskId: 'arch-stub-hit',
        sequence: [], // stub : corps NON résident
        metadata: {
          title: 'Archive stub hit',
          lastActivity: '2025-06-01T10:00:00.000Z',
          createdAt: '2025-06-01T09:00:00.000Z',
          messageCount: 3,
          actionCount: 0,
          totalSize: 0,
          machineId: 'myia-web1',
          dataSource: 'gdrive-archive',
          hydrated: false,
          archiveFilePath: '/mock/archive/myia-web1/arch-stub-hit.json.gz',
        },
      };
      const missStub = {
        ...hitStub,
        taskId: 'arch-stub-miss',
        metadata: { ...hitStub.metadata, title: 'Archive stub miss', archiveFilePath: '/mock/archive/myia-web1/arch-stub-miss.json.gz' },
      };
      const stubCache = new Map([
        ['arch-stub-hit', hitStub],
        ['arch-stub-miss', missStub],
      ]);
      mockGetCache.mockResolvedValue(stubCache);
      mockImmediateCache.mockReturnValue(stubCache);
      mockReadArchivedTaskFromPath.mockImplementation(async (filePath: string) => {
        if (filePath.includes('arch-stub-hit')) {
          return {
            version: 1,
            taskId: 'arch-stub-hit',
            machineId: 'myia-web1',
            archivedAt: '2026-04-01T00:00:00Z',
            metadata: { title: 'Archive stub hit' },
            messages: [{ role: 'user', content: 'the needle lives in the archive body', timestamp: '2026-04-01T00:00:00Z' }],
          };
        }
        return {
          version: 1,
          taskId: 'arch-stub-miss',
          machineId: 'myia-web1',
          archivedAt: '2026-04-01T00:00:00Z',
          metadata: { title: 'Archive stub miss' },
          messages: [{ role: 'user', content: 'nothing relevant here', timestamp: '2026-04-01T00:00:00Z' }],
        };
      });

      const result = await listConversationsTool.handler(
        { includeArchives: true, contentPattern: 'needle' },
        new Map()
      );
      expect(result.isError).toBeFalsy();
      const _response = JSON.parse(result.content[0].text as string);
      const parsed = _response.conversations ?? _response;
      const taskIds = parsed.map((c: any) => c.taskId);
      expect(taskIds).toContain('arch-stub-hit');
      expect(taskIds).not.toContain('arch-stub-miss');

      // Lecture bornée : le stub n'a PAS été hydraté au passage (pas de
      // mutation du cache — la recherche ne consomme ni cap ni mémoire).
      expect(hitStub.metadata.hydrated).toBe(false);
      expect(hitStub.sequence).toEqual([]);
      expect(mockReadArchivedTaskFromPath).toHaveBeenCalledWith('/mock/archive/myia-web1/arch-stub-hit.json.gz');
    });

    it('should include gdrive-archive skeletons when includeArchives is true', async () => {
      const archiveSkeleton = {
        taskId: 'archive-task-1',
        metadata: {
          lastActivity: '2025-06-01T10:00:00.000Z',
          createdAt: '2025-06-01T09:00:00.000Z',
          messageCount: 5,
          actionCount: 2,
          totalSize: 500,
          dataSource: 'gdrive-archive',
          workspace: 'remote-machine:my-project'
        }
      };

      const archiveCache1 = new Map([['archive-task-1', archiveSkeleton]]);
      mockGetCache.mockResolvedValue(archiveCache1);
      mockImmediateCache.mockReturnValue(archiveCache1);

      const result = await listConversationsTool.handler(
        { includeArchives: true },
        new Map() // local cache is empty
      );
      const _response = JSON.parse(result.content[0].text as string);
      const parsed = _response.conversations ?? _response;

      expect(parsed.length).toBeGreaterThanOrEqual(1);
      const found = parsed.find((c: any) => c.taskId === 'archive-task-1');
      expect(found).toBeDefined();
    });

    it('should exclude gdrive-archive tasks already present in local cache', async () => {
      const localSkeleton = {
        taskId: 'shared-task',
        metadata: {
          lastActivity: '2025-06-01T10:00:00.000Z',
          createdAt: '2025-06-01T09:00:00.000Z',
          messageCount: 8,
          actionCount: 3,
          totalSize: 800,
          workspace: 'my-workspace'
        }
      };
      const archiveSkeleton = {
        taskId: 'shared-task', // same taskId as local
        metadata: {
          lastActivity: '2025-06-01T10:00:00.000Z',
          createdAt: '2025-06-01T09:00:00.000Z',
          messageCount: 5,
          actionCount: 2,
          totalSize: 500,
          dataSource: 'gdrive-archive',
          workspace: 'remote-machine:my-project'
        }
      };

      const sharedCache = new Map([['shared-task', archiveSkeleton]]);
      mockGetCache.mockResolvedValue(sharedCache);
      mockImmediateCache.mockReturnValue(sharedCache);

      const localCache = new Map([['shared-task', localSkeleton]]);
      const result = await listConversationsTool.handler({ includeArchives: true }, localCache);
      const _response = JSON.parse(result.content[0].text as string);
      const parsed = _response.conversations ?? _response;

      // Should appear only once (from local cache, not duplicated from archive)
      const matches = parsed.filter((c: any) => c.taskId === 'shared-task');
      expect(matches).toHaveLength(1);
    });

    it('should skip non-gdrive-archive entries from SkeletonCacheService', async () => {
      const localTierSkeleton = {
        taskId: 'local-tier-task',
        metadata: {
          lastActivity: '2025-06-01T10:00:00.000Z',
          createdAt: '2025-06-01T09:00:00.000Z',
          messageCount: 3,
          actionCount: 1,
          totalSize: 300,
          dataSource: 'roo-local', // NOT gdrive-archive
          workspace: 'my-workspace'
        }
      };

      const localTierCache = new Map([['local-tier-task', localTierSkeleton]]);
      mockGetCache.mockResolvedValue(localTierCache);
      mockImmediateCache.mockReturnValue(localTierCache);

      const result = await listConversationsTool.handler({ includeArchives: true }, new Map());
      const _response = JSON.parse(result.content[0].text as string);
      const parsed = _response.conversations ?? _response;

      // roo-local tasks should not be surfaced via the archive path
      const found = parsed.find((c: any) => c.taskId === 'local-tier-task');
      expect(found).toBeUndefined();
    });

    // #1747 follow-up — `source` must filter Tier 3 archive skeletons the same
    // way it filters Tiers 1/2. Pre-fix, every gdrive-archive skeleton was
    // concatenated regardless of source: a source=claude sweep on another
    // machine served that machine's whole Roo corpus as noise.
    const mixedArchiveCache = () => {
      const claudeArchive = {
        taskId: 'claude-3f8a2c1e-archived',
        metadata: {
          lastActivity: '2025-06-01T10:00:00.000Z',
          createdAt: '2025-06-01T09:00:00.000Z',
          messageCount: 5,
          actionCount: 2,
          totalSize: 500,
          dataSource: 'gdrive-archive',
          workspace: 'remote-machine:my-project'
        }
      };
      const rooArchive = {
        taskId: 'roo-hex-archive-task',
        metadata: {
          lastActivity: '2025-06-01T10:00:00.000Z',
          createdAt: '2025-06-01T09:00:00.000Z',
          messageCount: 5,
          actionCount: 2,
          totalSize: 500,
          dataSource: 'gdrive-archive',
          workspace: 'remote-machine:my-project'
        }
      };
      return new Map([
        [claudeArchive.taskId, claudeArchive],
        [rooArchive.taskId, rooArchive]
      ]);
    };

    it('source=claude serves only claude-* archive skeletons (not the Roo corpus as noise)', async () => {
      const cache = mixedArchiveCache();
      mockGetCache.mockResolvedValue(cache);
      mockImmediateCache.mockReturnValue(cache);

      const result = await listConversationsTool.handler(
        { includeArchives: true, source: 'claude' },
        new Map()
      );
      const _response = JSON.parse(result.content[0].text as string);
      const parsed = _response.conversations ?? _response;

      const taskIds = parsed.map((c: any) => c.taskId);
      expect(taskIds).toContain('claude-3f8a2c1e-archived');
      expect(taskIds).not.toContain('roo-hex-archive-task');
    });

    it('source=roo (default) excludes claude-* archive skeletons', async () => {
      const cache = mixedArchiveCache();
      mockGetCache.mockResolvedValue(cache);
      mockImmediateCache.mockReturnValue(cache);

      const result = await listConversationsTool.handler(
        { includeArchives: true, source: 'roo' },
        new Map()
      );
      const _response = JSON.parse(result.content[0].text as string);
      const parsed = _response.conversations ?? _response;

      const taskIds = parsed.map((c: any) => c.taskId);
      expect(taskIds).toContain('roo-hex-archive-task');
      expect(taskIds).not.toContain('claude-3f8a2c1e-archived');
    });

    it('source=all serves both claude and roo archive skeletons', async () => {
      const cache = mixedArchiveCache();
      mockGetCache.mockResolvedValue(cache);
      mockImmediateCache.mockReturnValue(cache);

      const result = await listConversationsTool.handler(
        { includeArchives: true, source: 'all' },
        new Map()
      );
      const _response = JSON.parse(result.content[0].text as string);
      const parsed = _response.conversations ?? _response;

      const taskIds = parsed.map((c: any) => c.taskId);
      expect(taskIds).toContain('claude-3f8a2c1e-archived');
      expect(taskIds).toContain('roo-hex-archive-task');
    });

    it('should continue gracefully when SkeletonCacheService throws', async () => {
      mockGetCache.mockRejectedValue(new Error('GDrive unavailable'));

      // Should not throw; just returns local results
      const result = await listConversationsTool.handler({ includeArchives: true }, new Map());
      const _response = JSON.parse(result.content[0].text as string);
      const parsed = _response.conversations ?? _response;

      expect(Array.isArray(parsed)).toBe(true);
    });

    // #977 Tier 3 cold-start Hybride: graceful-degradation arm. When the archive
    // cache isn't ready within budget (awaitFreshnessWithBudget -> false, e.g. slow
    // GDrive at boot), the handler must return LOCAL results + a `notice` field
    // instead of hard-failing or hanging — and must NOT call getCache().
    it('should degrade gracefully (local + notice) when archive cache not ready within budget', async () => {
      const localSkeleton = {
        taskId: 'local-only-task',
        metadata: {
          lastActivity: '2025-06-01T10:00:00.000Z',
          createdAt: '2025-06-01T09:00:00.000Z',
          messageCount: 4,
          actionCount: 1,
          totalSize: 400,
          workspace: 'my-workspace'
        }
      };

      // Force the budget to elapse (cache not ready) — the Hybride degradation arm.
      mockAwaitFreshness.mockResolvedValue(false);

      const result = await listConversationsTool.handler(
        { includeArchives: true },
        new Map([['local-only-task', localSkeleton]])
      );
      const _response = JSON.parse(result.content[0].text as string);

      // Local results ARE returned (graceful — never empty/hard-fail).
      const parsed = _response.conversations ?? _response;
      expect(Array.isArray(parsed)).toBe(true);
      expect(parsed.length).toBeGreaterThanOrEqual(1);
      expect(parsed.find((c: any) => c.taskId === 'local-only-task')).toBeDefined();

      // A notice explains the archives are still loading.
      expect(_response.notice).toEqual(expect.any(String));
      expect(_response.notice.toLowerCase()).toContain('archiv');

      // The archive cache was NOT read (awaitFreshnessWithBudget short-circuited).
      expect(mockGetCache).not.toHaveBeenCalled();
    });

    // ============================================================
    // #3255 — Tier 3 must not block the local render by default.
    // Default budget = 0 (archives served only if cache already fresh);
    // wait_for_archives opts into the bounded 45s wait (wire key: waitForArchives,
    // camelCase like includeArchives — registry dispatch passes raw args). The response carries
    // a deterministic tier3 status instead of "Retry shortly" advice.
    // ============================================================
    describe('handler - tier3 fast-path (#3255)', () => {
      // Faithful mini-reimplementation of the real awaitFreshnessWithBudget race:
      // resolves false after exactly the budget the handler chose to pass. If the
      // handler blocks on a long budget, the test pays that latency visibly.
      const suspendLoader = () =>
        mockAwaitFreshness.mockImplementation(
          (ms: number) => new Promise<boolean>(resolve => setTimeout(() => resolve(false), ms))
        );

      it('default (no wait_for_archives): budget 0, response <2s, tier3.status=loading', async () => {
        suspendLoader();
        const startedAt = Date.now();

        const result = await listConversationsTool.handler({ includeArchives: true }, new Map());
        const elapsed = Date.now() - startedAt;
        const _response = JSON.parse(result.content[0].text as string);

        expect(mockAwaitFreshness).toHaveBeenCalledWith(0);
        expect(elapsed).toBeLessThan(2000);
        expect(_response.tier3).toBeDefined();
        expect(_response.tier3.status).toBe('loading');
        expect(_response.tier3).toHaveProperty('cache_age_ms');
        // Deterministic option instead of a bare "Retry shortly".
        expect(_response.notice).toContain('waitForArchives=true');
      });

      it('wait_for_archives=true: passes the bounded 45s budget to the freshness race', async () => {
        // The default test (budget 0) can afford suspendLoader; here the handler
        // OPTS INTO 45s, which we must not actually pay. Resolve immediately and
        // assert the budget ARG, not the wall clock. (#3255: default 0, opt-in 45000.)
        mockAwaitFreshness.mockResolvedValue(false);

        const result = await listConversationsTool.handler(
          { includeArchives: true, waitForArchives: true },
          new Map()
        );
        const _response = JSON.parse(result.content[0].text as string);

        expect(mockAwaitFreshness).toHaveBeenCalledWith(45000);
        // Cache not ready within budget -> same graceful loading degradation.
        expect(_response.tier3.status).toBe('loading');
        expect(_response.tier3).toHaveProperty('cache_age_ms');
      });

      it('#1747 D: budget elapsed with NO load running -> tier3.status=failed, not the "still warming" lie', async () => {
        // Measured 3x on po-204 (Claude-only host): budget exhausted, no load in
        // progress, yet the response said "still warming in background; re-call
        // once tier3.status=ready" — advice that never converges. The fix asks
        // the service whether anything is actually loading.
        mockAwaitFreshness.mockResolvedValue(false);
        mockIsLoadInProgress.mockReturnValue(false);

        const result = await listConversationsTool.handler(
          { includeArchives: true, waitForArchives: true },
          new Map()
        );
        const _response = JSON.parse(result.content[0].text as string);

        expect(_response.tier3.status).toBe('failed');
        expect(_response.notice).toContain('no archive load in progress');
        // Must NOT advise "re-call once tier3.status=ready" — nothing will make it ready.
        expect(_response.notice).not.toContain('re-call once tier3.status=ready');
      });

      it('#1747 D: budget elapsed WITH a load running -> stays loading (the wait advice is truthful)', async () => {
        mockAwaitFreshness.mockResolvedValue(false);
        mockIsLoadInProgress.mockReturnValue(true);

        const result = await listConversationsTool.handler(
          { includeArchives: true, waitForArchives: true },
          new Map()
        );
        const _response = JSON.parse(result.content[0].text as string);

        expect(_response.tier3.status).toBe('loading');
        expect(_response.notice).toContain('waitForArchives=true');
      });

      it('cache fresh: tier3.status=ready with cache_age_ms, archives served in the same call', async () => {
        const archiveSkeleton = {
          taskId: 'ready-archive-task',
          metadata: {
            lastActivity: '2025-06-01T10:00:00.000Z',
            createdAt: '2025-06-01T09:00:00.000Z',
            messageCount: 5,
            actionCount: 2,
            totalSize: 500,
            dataSource: 'gdrive-archive',
            workspace: 'remote-machine:my-project'
          }
        };
        mockAwaitFreshness.mockResolvedValue(true);
        const readyCache = new Map([['ready-archive-task', archiveSkeleton]]);
        mockGetCache.mockResolvedValue(readyCache);
        mockImmediateCache.mockReturnValue(readyCache);
        mockGetCacheAge.mockReturnValue(4321);

        const result = await listConversationsTool.handler({ includeArchives: true }, new Map());
        const _response = JSON.parse(result.content[0].text as string);

        expect(_response.tier3.status).toBe('ready');
        expect(_response.tier3.cache_age_ms).toBe(4321);
        // #4151 (ms#1549 review) — the G: archive scan served: source is set,
        // not just declared. 'gdrive' was previously never emitted.
        expect(_response.tier3.source).toBe('gdrive');
        const parsed = _response.conversations ?? _response;
        expect(parsed.find((c: any) => c.taskId === 'ready-archive-task')).toBeDefined();
      });

      it('SkeletonCacheService failure: tier3.status=failed, local results still served', async () => {
        mockGetInstance.mockImplementation(() => { throw new Error('SCS exploded'); });

        const localSkeleton = {
          taskId: 'survivor-task',
          metadata: {
            lastActivity: '2025-06-01T10:00:00.000Z',
            createdAt: '2025-06-01T09:00:00.000Z',
            messageCount: 2,
            actionCount: 1,
            totalSize: 200,
            workspace: 'my-workspace'
          }
        };
        const result = await listConversationsTool.handler(
          { includeArchives: true },
          new Map([['survivor-task', localSkeleton]])
        );
        const _response = JSON.parse(result.content[0].text as string);

        expect(_response.tier3.status).toBe('failed');
        const parsed = _response.conversations ?? _response;
        expect(parsed.find((c: any) => c.taskId === 'survivor-task')).toBeDefined();
      });
    });
  });

  // ============================================================
  // #4151 S1 — tier3 honest status. When the PG conversation tier has
  // served the cross-machine coverage, the response SAYS so (tier3
  // ready/source=pg, no GDrive re-call prescription) instead of rendering
  // the structurally-non-converging "loading" advice. When nothing serves
  // cross-machine, the notice names the partial fleet in plain words.
  // ============================================================
  describe('handler - tier3 honest status (#4151 S1)', () => {
    const pgRowSkeleton = (taskId: string, machineId: string) => ({
      taskId,
      metadata: {
        lastActivity: '2026-10-01T10:00:00.000Z',
        createdAt: '2026-10-01T09:00:00.000Z',
        messageCount: 3,
        actionCount: 0,
        totalSize: 100,
        machineId,
        dataSource: 'unified-store-pg',
      },
      sequence: [],
    });

    beforeEach(() => {
      // Deterministic tier3 G: state for this describe: budget exhausted with
      // a load running → 'loading' (the #4151 starting point), unless a test
      // overrides. PG mocks re-armed to the no-PG default so nothing leaks in
      // or out (clearAllMocks does not undo mockReturnValue/mockResolvedValue).
      mockAwaitFreshness.mockResolvedValue(false);
      mockIsLoadInProgress.mockReturnValue(true);
      mockGetConversationListPgReader.mockReturnValue(null);
      mockLoadPgConversationTier.mockReset();
      mockLoadPgConversationTier.mockResolvedValue({
        status: 'ready', rows_read: 0, truncated: false, skeletons: [], epoch1970_filtered: 0,
      });
    });

    afterEach(() => {
      mockGetConversationListPgReader.mockReturnValue(null);
    });

    it('PG served the list (ready, contributed > 0) while tier3 G: is loading → tier3 ready/source=pg, no GDrive re-call advice', async () => {
      mockGetConversationListPgReader.mockReturnValue({ isNull: () => false } as any);
      mockLoadPgConversationTier.mockResolvedValue({
        status: 'ready',
        rows_read: 2,
        truncated: false,
        skeletons: [pgRowSkeleton('pg-task-1', 'myia-ai-01'), pgRowSkeleton('pg-task-2', 'myia-po-2025')],
        epoch1970_filtered: 0,
      });

      const result = await listConversationsTool.handler({ includeArchives: true }, new Map());
      const _response = JSON.parse(result.content[0].text as string);

      expect(_response.tier3.status).toBe('ready');
      expect(_response.tier3.source).toBe('pg');
      // ms#1549 review pt 3 — the G: diagnosis survives the overlay.
      expect(_response.tier3.archive_status).toBe('loading');
      expect(_response.tier3).toHaveProperty('cache_age_ms');
      expect(_response.notice).toContain('source=pg');
      expect(_response.notice).toContain('gdrive=loading');
      // The original G: reason is appended, not replaced.
      expect(_response.notice).toContain('GDrive archive cache still warming');
      // The prescription that never converges is GONE.
      expect(_response.notice).not.toContain('re-call once tier3.status=ready');
      expect(_response.notice).not.toContain('waitForArchives=true');
      expect(_response.pg_tier.contributed).toBe(2);
      const parsed = _response.conversations ?? _response;
      expect(parsed.find((c: any) => c.taskId === 'pg-task-1')).toBeDefined();
    });

    it('ms#1549 review pt 1 — contentPattern drops every PG row → no coverage claim, tier3 NOT rewritten, filters named', async () => {
      mockGetConversationListPgReader.mockReturnValue({ isNull: () => false } as any);
      mockLoadPgConversationTier.mockResolvedValue({
        status: 'ready',
        rows_read: 1,
        truncated: false,
        skeletons: [pgRowSkeleton('pg-dropped', 'myia-ai-01')],
        epoch1970_filtered: 0,
      });

      // pg rows carry an empty sequence: the content filter drops them all.
      const result = await listConversationsTool.handler(
        { includeArchives: true, contentPattern: 'needle-not-in-pg-rows' },
        new Map()
      );
      const _response = JSON.parse(result.content[0].text as string);

      // Contribution is counted on what SURVIVES the filters → 0 → no overlay.
      expect(_response.tier3.status).toBe('loading');
      expect(_response.tier3.source).toBeUndefined();
      expect(_response.notice).not.toContain('cross-machine coverage served');
      expect(_response.notice).toContain(`none of its rows survive this query's filters`);
      expect(_response.notice).toContain('contributed before filters');
    });

    it('ms#1549 review pt 2 — scoped machineId query → no « flotte partielle » sentence', async () => {
      mockGetConversationListPgReader.mockReturnValue({ isNull: () => false } as any);

      const localOnly = new Map([['local-task', {
        taskId: 'local-task',
        metadata: {
          lastActivity: '2026-10-02T10:00:00.000Z',
          createdAt: '2026-10-02T09:00:00.000Z',
          messageCount: 1,
          totalSize: 10,
          machineId: 'myia-po-204',
          workspace: 'w',
        },
      }]]);

      const result = await listConversationsTool.handler(
        { includeArchives: true, machineId: 'myia-po-204' },
        localOnly
      );
      const _response = JSON.parse(result.content[0].text as string);

      expect(_response.tier3.status).toBe('loading');
      // A scoped query did not ask for fleet coverage: the partial-fleet
      // sentence would describe a question nobody asked.
      expect(_response.notice).not.toContain('flotte partielle');
    });

    it('no cross-machine coverage at all (G: loading, PG contributes 0) → the notice names the partial fleet', async () => {
      mockGetConversationListPgReader.mockReturnValue({ isNull: () => false } as any);

      const localOnly = new Map([['local-task', {
        taskId: 'local-task',
        metadata: {
          lastActivity: '2026-10-02T10:00:00.000Z',
          createdAt: '2026-10-02T09:00:00.000Z',
          messageCount: 1,
          totalSize: 10,
          machineId: 'myia-po-2024',
          workspace: 'w',
        },
      }]]);

      const result = await listConversationsTool.handler({ includeArchives: true }, localOnly);
      const _response = JSON.parse(result.content[0].text as string);

      expect(_response.tier3.status).toBe('loading');
      expect(_response.notice).toContain('flotte partielle');
      expect(_response.notice).toContain('1 machine');
      // The G: deterministic options stay visible (nothing was masked).
      expect(_response.notice).toContain('waitForArchives=true');
    });

    it('epoch-junk rows are counted in the response (pg_tier.epoch1970_filtered)', async () => {
      mockGetConversationListPgReader.mockReturnValue({ isNull: () => false } as any);
      mockLoadPgConversationTier.mockResolvedValue({
        status: 'ready',
        rows_read: 1,
        truncated: false,
        skeletons: [pgRowSkeleton('pg-junk-row', 'myia-ai-01')],
        epoch1970_filtered: 1,
      });

      const result = await listConversationsTool.handler({ includeArchives: true }, new Map());
      const _response = JSON.parse(result.content[0].text as string);

      expect(_response.pg_tier.epoch1970_filtered).toBe(1);
    });

    it('without includeArchives the S1 block stays inert (no tier3 info, no notice rewrite)', async () => {
      mockGetConversationListPgReader.mockReturnValue({ isNull: () => false } as any);
      mockLoadPgConversationTier.mockResolvedValue({
        status: 'ready',
        rows_read: 1,
        truncated: false,
        skeletons: [pgRowSkeleton('pg-noarchive', 'myia-ai-01')],
        epoch1970_filtered: 0,
      });

      const result = await listConversationsTool.handler({}, new Map());
      const _response = JSON.parse(result.content[0].text as string);

      expect(_response.tier3).toBeUndefined();
      expect(_response.notice).toBeUndefined();
      expect(_response.pg_tier.contributed).toBe(1);
    });
  });

  // ============================================================
  // roo-extensions#5830 — the PG tier honours `source`.
  //
  // The bug (measured on two PG seats, 26/12): `list` with `source: 'roo'`
  // rendered Claude conversations. The PG tier received the machine and the
  // window, never the source, and its rows were concatenated as they were —
  // so a caller asking for Roo got the mixed population, silently.
  //
  // The mock below behaves like the SQL WHERE on the `harness` column: it
  // returns only the rows whose harness is in the allow-list it is handed.
  // Before the fix the tool handed no allow-list down, so the Claude row came
  // through a `source: 'roo'` list — the assertion below goes red.
  // ============================================================
  describe('handler - PG tier honours `source` (roo-extensions#5830)', () => {
    const pgRow = (taskId: string, harness: 'roo' | 'zoo' | 'claude') => ({
      taskId,
      harness,
      metadata: {
        lastActivity: '2026-12-26T10:00:00.000Z',
        createdAt: '2026-12-26T09:00:00.000Z',
        messageCount: 3,
        actionCount: 0,
        totalSize: 100,
        machineId: 'myia-web1',
        dataSource: 'unified-store-pg',
        source: harness === 'claude' ? 'claude-code' : harness === 'zoo' ? 'zoo-code' : 'roo',
      },
      sequence: [],
    });

    const store = [pgRow('roo-task', 'roo'), pgRow('zoo-task', 'zoo'), pgRow('claude-task', 'claude')];

    beforeEach(() => {
      mockGetConversationListPgReader.mockReturnValue({ isNull: () => false } as any);
      mockLoadPgConversationTier.mockReset();
      // The SQL's behaviour: `harness = ANY($5::text[])` — no allow-list means
      // every row, an allow-list means the rows it names.
      mockLoadPgConversationTier.mockImplementation(async (filters: { harness?: string[] } = {}) => {
        const allowed = filters.harness?.length ? new Set(filters.harness) : null;
        const skeletons = allowed ? store.filter(row => allowed.has(row.harness)) : [...store];
        return {
          status: 'ready',
          rows_read: skeletons.length,
          truncated: false,
          skeletons,
          epoch1970_filtered: 0,
        };
      });
    });

    afterEach(() => {
      mockGetConversationListPgReader.mockReturnValue(null);
      mockLoadPgConversationTier.mockReset();
      mockLoadPgConversationTier.mockResolvedValue({
        status: 'ready', rows_read: 0, truncated: false, skeletons: [], epoch1970_filtered: 0,
      });
    });

    it('source: roo renders the Roo and Zoo rows, and NO claude row', async () => {
      const result = await listConversationsTool.handler({ source: 'roo' }, new Map());
      const _response = JSON.parse(result.content[0].text as string);
      const conversations = _response.conversations ?? _response;

      const sources = conversations.map((c: any) => c.source);
      expect(sources).toContain('roo');
      expect(sources).toContain('zoo');
      expect(sources).not.toContain('claude');
    });

    it('source: claude renders the claude rows, and NO roo/zoo row', async () => {
      const result = await listConversationsTool.handler({ source: 'claude' }, new Map());
      const _response = JSON.parse(result.content[0].text as string);
      const conversations = _response.conversations ?? _response;

      const sources = conversations.map((c: any) => c.source);
      expect(sources).toContain('claude');
      expect(sources).not.toContain('roo');
      expect(sources).not.toContain('zoo');
    });

    it('the allow-list is handed to the PG tier: roo → roo+zoo, claude → claude', async () => {
      await listConversationsTool.handler({ source: 'roo' }, new Map());
      expect(mockLoadPgConversationTier).toHaveBeenCalledWith(
        expect.objectContaining({ harness: ['roo', 'zoo'] }),
        expect.anything(),
      );

      mockLoadPgConversationTier.mockClear();
      await listConversationsTool.handler({ source: 'claude' }, new Map());
      expect(mockLoadPgConversationTier).toHaveBeenCalledWith(
        expect.objectContaining({ harness: ['claude'] }),
        expect.anything(),
      );
    });

    it('source: all asks for everything — NO allow-list rides the query', async () => {
      await listConversationsTool.handler({ source: 'all' }, new Map());
      const [filters] = mockLoadPgConversationTier.mock.calls[0] as [{ harness?: string[] }];
      expect(filters).not.toHaveProperty('harness');

      const result = await listConversationsTool.handler({ source: 'all' }, new Map());
      const _response = JSON.parse(result.content[0].text as string);
      const conversations = _response.conversations ?? _response;
      expect(conversations.map((c: any) => c.source).sort()).toEqual(['claude', 'roo', 'zoo']);
    });

    it('the default source (no argument) is all (#5844) — NO allow-list rides the query', async () => {
      const result = await listConversationsTool.handler({}, new Map());
      const [filters] = mockLoadPgConversationTier.mock.calls[0] as [{ harness?: string[] }];
      expect(filters).not.toHaveProperty('harness');

      const _response = JSON.parse(result.content[0].text as string);
      const conversations = _response.conversations ?? _response;
      expect(conversations.map((c: any) => c.source).sort()).toEqual(['claude', 'roo', 'zoo']);
    });
  });

  // rx#6061 — a local skeleton read through a window (#4352 g9) counts the
  // entries it read: 2 162 announced for a session of 46 099 (ai-01, 01/01), so
  // the longest conversations ranked as medium ones. The PG tier drops the rows
  // the local tiers already produced; it hands back the store's header count for
  // exactly those rows, and only a partial read takes it.
  describe('handler — a windowed local skeleton announces the store\'s count (rx#6061)', () => {
    const LONG_ID = 'claude-c--project--6061-long';
    const SHORT_ID = 'claude-c--project--6061-short';

    const cacheEntry = (taskId: string, messageCount: number, extra: Record<string, unknown> = {}) => ({
      taskId,
      metadata: {
        title: taskId,
        lastActivity: '2026-12-31T23:00:00.000Z',
        createdAt: '2026-12-31T21:00:00.000Z',
        messageCount,
        actionCount: 0,
        totalSize: 100,
        workspace: '/dev/roo-extensions',
        source: 'claude-code',
        dataSource: 'claude',
        ...extra,
      },
    });

    const sharedCache = () => new Map<string, any>([
      // The window's count, flagged as a floor.
      [LONG_ID, cacheEntry(LONG_ID, 2_162, { partialRead: true })],
      // A complete read: its count is exact.
      [SHORT_ID, cacheEntry(SHORT_ID, 3_000)],
    ]);

    beforeEach(() => {
      mockGetConversationListPgReader.mockReturnValue({ isNull: () => false } as any);
      mockLoadPgConversationTier.mockReset();
      // Both rows are local: the PG tier drops them and reports their headers.
      mockLoadPgConversationTier.mockResolvedValue({
        status: 'ready',
        rows_read: 2,
        truncated: false,
        skeletons: [],
        epoch1970_filtered: 0,
        headerCounts: [
          { taskId: LONG_ID, msgCount: 46_099 },
          { taskId: SHORT_ID, msgCount: 46_099 },
        ],
      });
    });

    afterEach(() => {
      mockGetConversationListPgReader.mockReturnValue(null);
      mockLoadPgConversationTier.mockReset();
      mockLoadPgConversationTier.mockResolvedValue({
        status: 'ready', rows_read: 0, truncated: false, skeletons: [], epoch1970_filtered: 0,
      });
    });

    it('the long session announces 46 099 and ranks first by messageCount', async () => {
      const result = await listConversationsTool.handler(
        { source: 'all', sortBy: 'messageCount', sortOrder: 'desc' },
        sharedCache()
      );
      const _response = JSON.parse(result.content[0].text as string);
      const conversations = _response.conversations ?? _response;

      expect(conversations.map((c: any) => c.taskId)).toEqual([LONG_ID, SHORT_ID]);
      expect(conversations[0].metadata.messageCount).toBe(46_099);
      // A complete read keeps its own number, whatever the store announces.
      expect(conversations[1].metadata.messageCount).toBe(3_000);
    });

    it('without header counts (an older tier, or none dropped) nothing changes', async () => {
      mockLoadPgConversationTier.mockResolvedValue({
        status: 'ready', rows_read: 0, truncated: false, skeletons: [], epoch1970_filtered: 0,
      });
      const result = await listConversationsTool.handler(
        { source: 'all', sortBy: 'messageCount', sortOrder: 'desc' },
        sharedCache()
      );
      const _response = JSON.parse(result.content[0].text as string);
      const conversations = _response.conversations ?? _response;

      expect(conversations.map((c: any) => c.metadata.messageCount)).toEqual([3_000, 2_162]);
    });
  });

  // ============================================================
  // #3174 — sizeWarning names both bounds (usability, successor of #3171)
  // The warning is the only guidance a caller gets BEFORE paying for a view call.
  // It was recommending max_output_length alone; messageStart/messageEnd is the bound
  // a caller can reason about without knowing the session's character cost.
  // The field had NO test coverage before this block — the threshold and the wording
  // were both free to drift silently.
  // ============================================================
  // ============================================================
  // #4151 S3 — PG-first seats must not PRELOAD the GDrive archive tier as a
  // side effect of asking for archives. The discriminating assertion is that
  // `awaitFreshnessWithBudget` is NOT called on that path: it is not a probe,
  // it kicks `ensureFreshCache()` off (race against a 0 ms timer), i.e. the
  // ~11k-archive load per host that S1 already supersedes.
  // ============================================================
  describe('handler - PG-first does not preload G: (#4151 S3)', () => {
    const pgRowSkeleton = (taskId: string, machineId: string) => ({
      taskId,
      metadata: {
        lastActivity: '2026-10-01T10:00:00.000Z',
        createdAt: '2026-10-01T09:00:00.000Z',
        messageCount: 3,
        actionCount: 0,
        totalSize: 100,
        machineId,
        dataSource: 'unified-store-pg',
      },
      sequence: [],
    });

    beforeEach(() => {
      mockGetConversationListPgReader.mockReturnValue({ isNull: () => false } as any);
      mockAwaitFreshness.mockResolvedValue(false);
      mockIsCacheFreshWithoutLoad.mockReturnValue(false);
      mockIsLoadInProgress.mockReturnValue(false);
      mockLoadPgConversationTier.mockReset();
      mockLoadPgConversationTier.mockResolvedValue({
        status: 'ready', rows_read: 0, truncated: false, skeletons: [], epoch1970_filtered: 0,
      });
      // Faithful to the real service: `ensureFreshCache()` sets `loadPromise`
      // SYNCHRONOUSLY, so a load kicked off by this request IS in progress when
      // the handler resolves the tier3 status (review B1 — a status rendered
      // before the kick-off would say "not started" about a load that started).
      mockTriggerBackgroundRefresh.mockImplementation(() => {
        mockIsLoadInProgress.mockReturnValue(true);
      });
      mockGetLastBackgroundRefreshError.mockReturnValue(null);
      mockIsTier3IndexLoaded.mockReturnValue(true);
      mockTier3KnowsMachine.mockReturnValue(true);
    });

    afterEach(() => {
      mockGetConversationListPgReader.mockReturnValue(null);
      mockIsLoadInProgress.mockReturnValue(true);
      mockTriggerBackgroundRefresh.mockReset();
      mockGetLastBackgroundRefreshError.mockReturnValue(null);
      mockIsTier3IndexLoaded.mockReturnValue(true);
      mockTier3KnowsMachine.mockReturnValue(true);
    });

    it('PG served the coverage → G: is peeked, never triggered, and PG contributing costs no background load', async () => {
      mockLoadPgConversationTier.mockResolvedValue({
        status: 'ready',
        rows_read: 1,
        truncated: false,
        skeletons: [pgRowSkeleton('pg-task-s3', 'myia-ai-01')],
        epoch1970_filtered: 0,
      });

      const result = await listConversationsTool.handler({ includeArchives: true }, new Map());
      const response = JSON.parse(result.content[0].text as string);

      // The load-triggering probe is what we removed from this path.
      expect(mockAwaitFreshness).not.toHaveBeenCalled();
      expect(mockIsCacheFreshWithoutLoad).toHaveBeenCalled();
      // PG served → G: would buy nothing → no kick-off at all.
      expect(mockTriggerBackgroundRefresh).not.toHaveBeenCalled();
      expect(response.tier3.status).toBe('ready');
      expect(response.tier3.source).toBe('pg');
      // 'failed' would claim "archives unreachable"; we never tried.
      expect(response.tier3.archive_status).toBe('deferred');
      expect(response.notice).toContain('source=pg');
      expect(response.notice).toContain('gdrive=deferred');
    });

    it('PG contributed nothing → the kick-off runs and the status says LOADING, not "not started" (review B1)', async () => {
      // PG gate open but the tier failed: G: must still be able to warm up.
      mockLoadPgConversationTier.mockResolvedValue({
        status: 'failed', rows_read: 0, truncated: false, skeletons: [], epoch1970_filtered: 0,
        error: 'pg down',
      });

      const result = await listConversationsTool.handler({ includeArchives: true }, new Map());
      const response = JSON.parse(result.content[0].text as string);

      expect(mockAwaitFreshness).not.toHaveBeenCalled();
      expect(mockTriggerBackgroundRefresh).toHaveBeenCalledTimes(1);
      // B1 — the load IS running (this request started it): 'deferred' with a
      // "not started" notice was a self-contradicting payload.
      expect(response.tier3.status).toBe('loading');
      expect(response.tier3.source).toBeUndefined();
      expect(response.notice).toContain('tier3_status=loading');
      expect(response.notice).toContain('warming in background');
      expect(response.notice).not.toContain('load not started');
      // Honest about what is NOT done, and names the explicit lever.
      expect(response.notice).toContain('waitForArchives=true');
    });

    it('a FAILED background warm-up is reported as failed, never as "not started" (review N1)', async () => {
      mockLoadPgConversationTier.mockResolvedValue({
        status: 'failed', rows_read: 0, truncated: false, skeletons: [], epoch1970_filtered: 0,
        error: 'pg down',
      });
      mockGetLastBackgroundRefreshError.mockReturnValue('GDrive unreachable');
      // Un load déjà tenté, échoué, et plus de load en cours : c'est la
      // TENTATIVE (pas l'exception, avalée par le service) qui tranche.
      mockHasLoadAttempted.mockReturnValue(true);
      mockIsLoadInProgress.mockReturnValue(false);

      const result = await listConversationsTool.handler({ includeArchives: true }, new Map());
      const response = JSON.parse(result.content[0].text as string);

      expect(response.tier3.status).toBe('failed');
      expect(response.notice).toContain('GDrive unreachable');
      expect(response.notice).not.toContain('not started');
    });

    it('the warm-up decision uses the POST-FILTER PG coverage (review N3): rows filtered out still warm G: up', async () => {
      // PG contributes a row, but the contentPattern filter removes it: the
      // response is served by NO cross-machine source, so G: must warm up
      // (pre-filter counting left G:-only matches unreachable).
      mockLoadPgConversationTier.mockResolvedValue({
        status: 'ready',
        rows_read: 1,
        truncated: false,
        skeletons: [pgRowSkeleton('pg-task-filtered', 'myia-ai-01')],
        epoch1970_filtered: 0,
      });

      const result = await listConversationsTool.handler(
        { includeArchives: true, contentPattern: 'no-such-text' },
        new Map()
      );
      const response = JSON.parse(result.content[0].text as string);

      expect(mockTriggerBackgroundRefresh).toHaveBeenCalledTimes(1);
      expect(response.tier3.status).toBe('loading');
    });

    it('a PG seat whose G: cache is ALREADY warm serves the archives and reports ready/source=gdrive (review N5)', async () => {
      mockIsCacheFreshWithoutLoad.mockReturnValue(true);

      const result = await listConversationsTool.handler({ includeArchives: true }, new Map());
      const response = JSON.parse(result.content[0].text as string);

      expect(mockAwaitFreshness).not.toHaveBeenCalled();
      expect(response.tier3.status).toBe('ready');
      expect(response.tier3.source).toBe('gdrive');
      // A warm cache needs no warm-up.
      expect(mockTriggerBackgroundRefresh).not.toHaveBeenCalled();
    });

    it('the "machineId inconnu" claim is WITHHELD when the Tier 3 index was never loaded (review B2)', async () => {
      mockIsTier3IndexLoaded.mockReturnValue(false);
      mockTier3KnowsMachine.mockReturnValue(false);
      mockLoadPgConversationTier.mockResolvedValue({
        status: 'failed', rows_read: 0, truncated: false, skeletons: [], epoch1970_filtered: 0,
        error: 'pg down',
      });

      const result = await listConversationsTool.handler(
        { includeArchives: true, machineId: 'myia-po-2026' },
        new Map()
      );
      const response = JSON.parse(result.content[0].text as string);

      // An empty index proves nothing: accusing the caller of a typo would be
      // permanent and false on a PG-first seat.
      expect(response.machine_filter_notice).toBeUndefined();
    });

    it('the "machineId inconnu" claim is emitted when the index IS loaded and does not know the machine (review B2)', async () => {
      mockIsTier3IndexLoaded.mockReturnValue(true);
      mockTier3KnowsMachine.mockReturnValue(false);

      const result = await listConversationsTool.handler(
        { includeArchives: true, machineId: 'myia-po-2026' },
        new Map()
      );
      const response = JSON.parse(result.content[0].text as string);

      expect(response.machine_filter_notice).toContain('myia-po-2026');
      expect(response.machine_filter_notice).toContain('inconnu');
    });

    it('explicit waitForArchives:true keeps the historical load path (the documented G: fallback)', async () => {
      mockAwaitFreshness.mockResolvedValue(true);

      const result = await listConversationsTool.handler(
        { includeArchives: true, waitForArchives: true },
        new Map()
      );
      const response = JSON.parse(result.content[0].text as string);

      // Explicit opt-in → the real probe, with the 45 s budget.
      expect(mockAwaitFreshness).toHaveBeenCalledWith(45000);
      expect(mockIsCacheFreshWithoutLoad).not.toHaveBeenCalled();
      expect(mockTriggerBackgroundRefresh).not.toHaveBeenCalled();
      expect(response.tier3.status).toBe('ready');
      expect(response.tier3.source).toBe('gdrive');
    });

    it('no PG seat (reader null) → unchanged pre-#4151 behaviour: budget-0 probe still runs', async () => {
      mockGetConversationListPgReader.mockReturnValue(null);

      await listConversationsTool.handler({ includeArchives: true }, new Map());

      expect(mockAwaitFreshness).toHaveBeenCalledWith(0);
      expect(mockIsCacheFreshWithoutLoad).not.toHaveBeenCalled();
      expect(mockTriggerBackgroundRefresh).not.toHaveBeenCalled();
    });
  });

  describe('handler - sizeWarning (#3174)', () => {
    const bigSession = (totalSize: number) => new Map<string, any>([
      ['task-big', {
        taskId: 'task-big',
        metadata: {
          lastActivity: '2025-01-01T12:00:00.000Z',
          createdAt: '2025-01-01T12:00:00.000Z',
          messageCount: 10,
          actionCount: 5,
          totalSize,
          workspace: 'test-workspace'
        }
      }]
    ]);

    const firstEntry = (result: any) => {
      const response = JSON.parse(result.content[0].text as string);
      const parsed = response.conversations ?? response;
      return parsed[0];
    };

    it('names BOTH bounds — the char budget and the message range', async () => {
      const result = await listConversationsTool.handler({}, bigSession(12_000_000));
      const warning = firstEntry(result).sizeWarning;

      expect(warning).toBeDefined();
      // Both instruments must be named: one caps characters, the other caps messages.
      expect(warning).toContain('max_output_length');
      expect(warning).toContain('messageStart/messageEnd');
      expect(warning).toContain('smart_truncation: true');
    });

    it('fires above 10 MB and stays silent at or below it', async () => {
      const above = firstEntry(await listConversationsTool.handler({}, bigSession(10_000_001)));
      const at = firstEntry(await listConversationsTool.handler({}, bigSession(10_000_000)));
      const below = firstEntry(await listConversationsTool.handler({}, bigSession(1_000)));

      expect(above.sizeWarning).toBeDefined();
      expect(at.sizeWarning).toBeUndefined();
      expect(below.sizeWarning).toBeUndefined();
    });
  });

  describe('result structure validation', () => {
    it('should return valid JSON structure', async () => {
      const result = await listConversationsTool.handler({}, mockConversationCache);
      const text = result.content[0].text as string;

      expect(() => JSON.parse(text)).not.toThrow();
    });

    it('should return array of conversation summaries', async () => {
      const mockCache = new Map<string, any>([
        ['20250101-120000-test-task', {
          taskId: '20250101-120000-test-task',
          metadata: {
            lastActivity: '2025-01-01T12:00:00.000Z',
            createdAt: '2025-01-01T12:00:00.000Z',
            messageCount: 10,
            actionCount: 5,
            totalSize: 1000,
            workspace: 'test-workspace'
          }
        }]
      ]);

      const result = await listConversationsTool.handler({}, mockCache);
      const _response = JSON.parse(result.content[0].text as string);
      const parsed = _response.conversations ?? _response;

      expect(Array.isArray(parsed)).toBe(true);
      if (parsed.length > 0) {
        expect(parsed[0]).toMatchObject({
          taskId: expect.any(String),
          metadata: {
            lastActivity: expect.any(String),
            messageCount: expect.any(Number),
            totalSize: expect.any(Number)
          }
        });
      }
    });
  });

  // ============================================================
  // roo-extensions#5830 — the `includeRoo` block served the WHOLE shared cache.
  //
  // Second leak of `source: 'roo'` (after ms#2463 fixed the PG tier): the local
  // cache also holds Claude sessions — background services load them, view/tree
  // write them back — and `list` with `source: 'roo'` (the default) rendered
  // them. Measured on ai-01, 26/12: 20/20 rows `source: "claude"` on pages 1 and 8.
  //
  // The fix applies the archives' own predicate (the `claude-` prefix) to the
  // cache block, and stops `source: 'all'` from appending a scanned Claude
  // session the cache already holds.
  // ============================================================
  describe('handler - local cache honours `source` (roo-extensions#5830)', () => {
    const CLAUDE_ID = 'claude-proj5830--sessabc';
    const ROO_ID = '20261226-100000-roo-task';

    const cacheEntry = (taskId: string, over: Record<string, unknown> = {}) => ({
      taskId,
      metadata: {
        lastActivity: '2026-12-26T10:00:00.000Z',
        createdAt: '2026-12-26T09:00:00.000Z',
        messageCount: 3,
        actionCount: 0,
        totalSize: 100,
        workspace: '/dev/roo-extensions',
        ...over,
      },
    });

    // The shared cache as a real seat holds it: one Claude session (loaded by
    // background services, metadata.source = 'claude-code') next to one Roo task.
    const sharedCache = () => new Map<string, any>([
      [CLAUDE_ID, cacheEntry(CLAUDE_ID, { title: 'cached claude title', source: 'claude-code', dataSource: 'claude' })],
      [ROO_ID, cacheEntry(ROO_ID, { title: 'roo task title', source: 'roo' })],
    ]);

    afterEach(() => {
      vi.mocked(ClaudeStorageDetector.detectStorageLocations).mockResolvedValue([]);
      mockedFs.readdir.mockReset();
    });

    it('source: roo (the default) renders the Roo entry only — no claude-* cache entry', async () => {
      const result = await listConversationsTool.handler({ source: 'roo' }, sharedCache());
      const _response = JSON.parse(result.content[0].text as string);
      const taskIds = (_response.conversations ?? _response).map((c: any) => c.taskId);

      expect(taskIds).toContain(ROO_ID);
      expect(taskIds).not.toContain(CLAUDE_ID);
      expect(_response.pagination.total_count).toBe(1);
    });

    it('source: condensation reads the same block: the _cond-* summary is served, the claude-* entry is not', async () => {
      // Checked for the #5830 review: `condensation` reads the same includeRoo
      // block, but its own filter (only `_cond-*` rows survive) already kept a
      // Claude session out — this test pins that no regression reopens it.
      const cache = sharedCache();
      const COND_ID = '_cond-workspace-roo-extensions-2026-12-26T10-00-00';
      cache.set(COND_ID, cacheEntry(COND_ID, { title: 'condensation summary' }));

      const result = await listConversationsTool.handler({ source: 'condensation' }, cache);
      const _response = JSON.parse(result.content[0].text as string);
      const taskIds = (_response.conversations ?? _response).map((c: any) => c.taskId);

      expect(taskIds).toEqual([COND_ID]);
    });

    it('source: all lists a session the cache holds and the Claude scan also finds exactly once', async () => {
      const actualFs = await vi.importActual<typeof import('fs/promises')>('fs/promises');
      const actualOs = await vi.importActual<typeof import('os')>('os');
      const tmpDir = await actualFs.mkdtemp(path.join(actualOs.tmpdir(), 'rsm-5830-'));
      try {
        // One Claude session on disk: scanClaudeSessions builds the SAME taskId
        // the cache holds (`claude-<projectName>--<uuid>`).
        const jsonlPath = path.join(tmpDir, 'sessabc.jsonl');
        await actualFs.writeFile(
          jsonlPath,
          JSON.stringify({
            type: 'user',
            cwd: '/dev/roo-extensions',
            message: { role: 'user', content: 'scan first message' },
          }) + '\n',
          'utf8'
        );
        // The scan derives the skeleton's lastActivity from the file mtime: make
        // it OLDER than the cache entry's lastActivity so the duplicate sorts
        // AFTER the cache copy. Before the fix the skeletonMap kept the last of
        // the two, so the scan copy overwrote the cache copy — the assertion on
        // firstUserMessage below went red.
        await actualFs.utimes(
          jsonlPath,
          new Date('2026-12-26T09:00:00.000Z'),
          new Date('2026-12-26T09:30:00.000Z')
        );
        vi.mocked(ClaudeStorageDetector.detectStorageLocations).mockResolvedValue([
          { projectPath: tmpDir, projectName: 'proj5830' } as any,
        ]);
        // Harmless when the tool reads the real fs (the file is really there);
        // needed when its fs is the mocked module.
        mockedFs.readdir.mockResolvedValue(['sessabc.jsonl'] as any);

        // Earlier tests in this file already called the Claude scan (empty seat)
        // and primed its 5-minute result cache; move the clock past the TTL so
        // THIS call really scans the temp session.
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(new Date(Date.now() + 10 * 60_000));
        let result: Awaited<ReturnType<typeof listConversationsTool.handler>>;
        try {
          result = await listConversationsTool.handler({ source: 'all' }, sharedCache());
        } finally {
          vi.useRealTimers();
        }
        const _response = JSON.parse(result.content[0].text as string);
        const rows = (_response.conversations ?? _response).filter((c: any) => c.taskId === CLAUDE_ID);

        expect(rows).toHaveLength(1); // not listed twice
        expect(_response.pagination.total_count).toBe(2);
        // The cache copy is the one kept: it has the most recent lastActivity
        // (#5856 — the rule is the date, not the tier; the scan's is older here).
        expect(rows[0].firstUserMessage).toBe('cached claude title');
      } finally {
        await actualFs.rm(tmpDir, { recursive: true, force: true });
      }
    });
  });

  // ============================================================
  // roo-extensions#5856 (follow-up of #5830, asked by ai-01 on the
  // 26/12 measure comment) — in `source: 'all'`, when the same id
  // comes from two tiers, the row with the most recent `lastActivity`
  // wins.
  //
  // Measured on the code before the fix (this block, red run 27/12):
  // the cache copy beat a fresher disk scan and a fresher archive stub
  // (both were skipped when the cache held the id), and a session the
  // scan found that the archive tier also held was served as the
  // archive stub — the row builder keeps the LAST row read for an id —
  // even when the scan had read a later date.
  // ============================================================
  describe('handler - same id from two tiers: the most recent lastActivity wins (roo-extensions#5856)', () => {
    const CLAUDE_ID = 'claude-proj5856--sessnew';
    const SCAN_FIRST_MESSAGE = 'scan first message';
    const ARCHIVE_FIRST_MESSAGE = 'archive stub first message';
    const CACHE_TITLE = 'cached claude title';
    const AT_1000 = '2026-12-26T10:00:00.000Z';
    const AT_1030 = '2026-12-26T10:30:00.000Z';

    const cacheEntry = (taskId: string, over: Record<string, unknown> = {}) => ({
      taskId,
      metadata: {
        createdAt: '2026-12-26T09:00:00.000Z',
        lastActivity: AT_1000,
        messageCount: 3,
        actionCount: 0,
        totalSize: 100,
        workspace: '/dev/roo-extensions',
        title: CACHE_TITLE,
        source: 'claude-code',
        dataSource: 'claude',
        ...over,
      },
    });
    const claudeCache = (taskId: string = CLAUDE_ID, over: Record<string, unknown> = {}) =>
      new Map<string, any>([[taskId, cacheEntry(taskId, over)]]);

    // A Tier 3 stub as `archiveToStub` builds it: body not resident, previews pre-extracted.
    const archiveStub = (taskId: string, over: Record<string, unknown> = {}) => ({
      taskId,
      sequence: [],
      metadata: {
        createdAt: '2026-12-26T09:00:00.000Z',
        lastActivity: AT_1000,
        messageCount: 5,
        actionCount: 0,
        totalSize: 0,
        machineId: 'myia-po-2025',
        dataSource: 'gdrive-archive',
        hydrated: false,
        ...over,
      },
      _stubFirstUserMessage: ARCHIVE_FIRST_MESSAGE,
    });
    const setArchives = (...stubs: any[]) => {
      mockImmediateCache.mockReturnValue(new Map(stubs.map(stub => [stub.taskId, stub])));
    };

    const rowsOf = (response: any, taskId: string = CLAUDE_ID) => {
      const list = Array.isArray(response) ? response : (response.conversations ?? response);
      return list.filter((c: any) => c.taskId === taskId);
    };

    beforeEach(() => {
      // Re-wire after vi.restoreAllMocks() in afterEach may have cleared implementations.
      mockGetCache.mockResolvedValue(new Map());
      mockImmediateCache.mockReturnValue(new Map());
      mockAwaitFreshness.mockResolvedValue(true);
      mockGetInstance.mockReturnValue({ getCache: mockGetCache, getCacheImmediate: mockImmediateCache, awaitFreshnessWithBudget: mockAwaitFreshness, getCacheAgeMs: mockGetCacheAge, isLoadInProgress: mockIsLoadInProgress, tier3KnowsMachine: mockTier3KnowsMachine, isCacheFreshWithoutLoad: mockIsCacheFreshWithoutLoad, triggerBackgroundRefresh: mockTriggerBackgroundRefresh, isTier3IndexLoaded: mockIsTier3IndexLoaded, getLastBackgroundRefreshError: mockGetLastBackgroundRefreshError, hasLoadAttempted: mockHasLoadAttempted });
      mockGetConversationListPgReader.mockReturnValue(null);
    });

    afterEach(() => {
      vi.mocked(ClaudeStorageDetector.detectStorageLocations).mockResolvedValue([]);
      mockedFs.readdir.mockReset();
    });

    // The scan keeps its result 5 minutes; each call below moves the clock one
    // step further than the previous one, so every call really scans.
    let scanClockShiftMs = 20 * 60_000;

    /** One Claude session on disk; its mtime is the date the scan will read. Returns the cleanup. */
    const writeScannedSession = async (mtime: string) => {
      const actualFs = await vi.importActual<typeof import('fs/promises')>('fs/promises');
      const actualOs = await vi.importActual<typeof import('os')>('os');
      const tmpDir = await actualFs.mkdtemp(path.join(actualOs.tmpdir(), 'rsm-5856-'));
      const jsonlPath = path.join(tmpDir, 'sessnew.jsonl');
      await actualFs.writeFile(
        jsonlPath,
        JSON.stringify({
          type: 'user',
          cwd: '/dev/roo-extensions',
          message: { role: 'user', content: SCAN_FIRST_MESSAGE },
        }) + '\n',
        'utf8'
      );
      await actualFs.utimes(jsonlPath, new Date(mtime), new Date(mtime));
      vi.mocked(ClaudeStorageDetector.detectStorageLocations).mockResolvedValue([
        { projectPath: tmpDir, projectName: 'proj5856' } as any,
      ]);
      // Harmless when the tool reads the real fs (the file is really there);
      // needed when its fs is the mocked module.
      mockedFs.readdir.mockResolvedValue(['sessnew.jsonl'] as any);
      return () => actualFs.rm(tmpDir, { recursive: true, force: true });
    };

    const listWithScan = async (cache: Map<string, any>, args: Record<string, unknown> = {}) => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date(Date.now() + scanClockShiftMs));
      scanClockShiftMs += 10 * 60_000;
      try {
        const result = await listConversationsTool.handler({ source: 'all', ...args }, cache);
        return JSON.parse(result.content[0].text as string);
      } finally {
        vi.useRealTimers();
      }
    };

    it('source: all — a disk scan fresher than the cache copy wins: one row, the scan\'s date and preview', async () => {
      const cleanup = await writeScannedSession(AT_1030);
      try {
        const response = await listWithScan(claudeCache(CLAUDE_ID, { lastActivity: AT_1000 }));
        const rows = rowsOf(response);
        expect(rows).toHaveLength(1);
        expect(response.pagination.total_count).toBe(1);
        expect(rows[0].metadata.lastActivity).toBe(AT_1030);
        expect(rows[0].firstUserMessage).toBe(SCAN_FIRST_MESSAGE);
      } finally {
        await cleanup();
      }
    });

    it('source: all — equal lastActivity keeps the tier order: the cache row stays', async () => {
      const cleanup = await writeScannedSession(AT_1000);
      try {
        const rows = rowsOf(await listWithScan(claudeCache(CLAUDE_ID, { lastActivity: AT_1000 })));
        expect(rows).toHaveLength(1);
        expect(rows[0].metadata.lastActivity).toBe(AT_1000);
        expect(rows[0].firstUserMessage).toBe(CACHE_TITLE);
      } finally {
        await cleanup();
      }
    });

    it('source: all — a session the scan finds fresher than its archive stub: one row, the scan\'s', async () => {
      const cleanup = await writeScannedSession(AT_1030);
      try {
        setArchives(archiveStub(CLAUDE_ID, { lastActivity: AT_1000 }));
        const response = await listWithScan(new Map(), { includeArchives: true });
        const rows = rowsOf(response);
        expect(rows).toHaveLength(1);
        expect(response.pagination.total_count).toBe(1);
        expect(rows[0].metadata.lastActivity).toBe(AT_1030);
        expect(rows[0].firstUserMessage).toBe(SCAN_FIRST_MESSAGE);
        expect(rows[0].tier).toBeUndefined(); // served as the local session it is
      } finally {
        await cleanup();
      }
    });

    it('source: claude with archives reads the same merge: the fresher scan is served, not the stub', async () => {
      const cleanup = await writeScannedSession(AT_1030);
      try {
        setArchives(archiveStub(CLAUDE_ID, { lastActivity: AT_1000 }));
        const response = await listWithScan(new Map(), { source: 'claude', includeArchives: true });
        const rows = rowsOf(response);
        expect(rows).toHaveLength(1);
        expect(response.pagination.total_count).toBe(1);
        expect(rows[0].metadata.lastActivity).toBe(AT_1030);
        expect(rows[0].firstUserMessage).toBe(SCAN_FIRST_MESSAGE);
      } finally {
        await cleanup();
      }
    });

    it('source: all — an archive stub fresher than the cache copy wins', async () => {
      // An id the disk scan never produces: this pair is cache × archive only.
      const ARCHIVED_ID = 'claude-proj5856--archived';
      setArchives(archiveStub(ARCHIVED_ID, { lastActivity: AT_1030 }));
      const result = await listConversationsTool.handler(
        { source: 'all', includeArchives: true },
        claudeCache(ARCHIVED_ID, { lastActivity: AT_1000 })
      );
      const rows = rowsOf(JSON.parse(result.content[0].text as string), ARCHIVED_ID);
      expect(rows).toHaveLength(1);
      expect(rows[0].metadata.lastActivity).toBe(AT_1030);
      expect(rows[0].firstUserMessage).toBe(ARCHIVE_FIRST_MESSAGE);
      expect(rows[0].tier).toBe('archive');
    });

    it('a row whose lastActivity cannot be read never unseats a dated one; a dated row unseats it', async () => {
      const DATED_IN_CACHE = 'claude-proj5856--dated-in-cache';
      const UNDATED_IN_CACHE = 'claude-proj5856--undated-in-cache';
      const cache = new Map<string, any>([
        [DATED_IN_CACHE, cacheEntry(DATED_IN_CACHE, { lastActivity: AT_1000 })],
        [UNDATED_IN_CACHE, cacheEntry(UNDATED_IN_CACHE, { lastActivity: undefined })],
      ]);
      setArchives(
        archiveStub(DATED_IN_CACHE, { lastActivity: undefined }),
        archiveStub(UNDATED_IN_CACHE, { lastActivity: AT_1030 }),
      );
      const result = await listConversationsTool.handler({ source: 'all', includeArchives: true }, cache);
      const rows = JSON.parse(result.content[0].text as string).conversations;
      // The dated cache row stays: an undated stub does not unseat it.
      const kept = rowsOf(rows, DATED_IN_CACHE);
      expect(kept).toHaveLength(1);
      expect(kept[0].firstUserMessage).toBe(CACHE_TITLE);
      // A dated stub DOES unseat a cache row whose date cannot be read.
      const unseated = rowsOf(rows, UNDATED_IN_CACHE);
      expect(unseated).toHaveLength(1);
      expect(unseated[0].firstUserMessage).toBe(ARCHIVE_FIRST_MESSAGE);
    });

    // Review P1 (ai-01, 27/12) — witness asked: cache copy with X in the middle
    // at 10:00, scan at 10:30 without X, contentPattern: "X" → one row, dated 10:30.
    it('contentPattern reads the sequence of the row the date unseated; the row served stays the most recent', async () => {
      const X = 'MIDDLE-NEEDLE-5856';
      const cleanup = await writeScannedSession(AT_1030); // the scan sees only the first/last messages
      try {
        const cache = claudeCache(CLAUDE_ID, { lastActivity: AT_1000 });
        // The cache copy carries the whole sequence — X sits in the middle only.
        (cache.get(CLAUDE_ID) as any).sequence = [
          { role: 'user', content: 'opening question' },
          { role: 'assistant', content: `the ${X} sits here` },
          { role: 'assistant', content: 'closing answer' },
        ];
        const response = await listWithScan(cache, { contentPattern: X });
        const rows = rowsOf(response);
        expect(rows).toHaveLength(1);
        expect(response.pagination.total_count).toBe(1);
        // The served row is the one the date chose: the scan's, dated 10:30, with its own preview.
        expect(rows[0].metadata.lastActivity).toBe(AT_1030);
        expect(rows[0].firstUserMessage).toBe(SCAN_FIRST_MESSAGE);
        // The match context comes from the unseated row's sequence.
        expect(rows[0].contentMatch?.field).toBe('sequence');
        expect(rows[0].contentMatch?.snippet).toContain(X);
      } finally {
        await cleanup();
      }
    });
  });

  // ============================================================
  // roo-extensions#5844 — `list` used to default `source` to 'roo', so a seat
  // whose conversations are Claude sessions (nothing in the Roo/Zoo task dirs)
  // rendered 0 rows when the caller named no source — the `/reprise` recipe.
  // The default is now 'all'; an explicit `source: 'roo'` keeps #5830's meaning.
  // And a request scoped to ANOTHER seat's machineId no longer runs the local
  // Claude scan: its rows are only ever stamped with this seat's hostname, so
  // the scan could only spend its 5 s timeout (measured: 5.1 s on web1).
  // ============================================================
  describe('handler - default source is all; another seat skips the local Claude scan (roo-extensions#5844)', () => {
    const CLAUDE_ID = 'claude-proj5844--sessabc';
    const ROO_ID = '20261227-100000-roo-task';

    const cacheEntry = (taskId: string, over: Record<string, unknown> = {}) => ({
      taskId,
      metadata: {
        lastActivity: '2026-12-27T09:00:00.000Z',
        createdAt: '2026-12-27T08:00:00.000Z',
        messageCount: 3,
        actionCount: 0,
        totalSize: 100,
        workspace: '/dev/roo-extensions',
        ...over,
      },
    });

    beforeEach(() => {
      // No PG seat in these witnesses: the local cache / Claude scan is the tier under test.
      mockGetConversationListPgReader.mockReturnValue(null);
    });

    afterEach(() => {
      vi.useRealTimers();
      vi.mocked(ClaudeStorageDetector.detectStorageLocations).mockResolvedValue([]);
      mockedFs.readdir.mockReset();
    });

    it('the recipe without `source` returns the Claude session it used to hide (default all)', async () => {
      const actualFs = await vi.importActual<typeof import('fs/promises')>('fs/promises');
      const actualOs = await vi.importActual<typeof import('os')>('os');
      const tmpDir = await actualFs.mkdtemp(path.join(actualOs.tmpdir(), 'rsm-5844-'));
      try {
        const jsonlPath = path.join(tmpDir, 'sessabc.jsonl');
        await actualFs.writeFile(
          jsonlPath,
          JSON.stringify({
            type: 'user',
            cwd: '/dev/roo-extensions',
            message: { role: 'user', content: 'scan first message' },
          }) + '\n',
          'utf8'
        );
        await actualFs.utimes(
          jsonlPath,
          new Date('2026-12-27T08:30:00.000Z'),
          new Date('2026-12-27T09:30:00.000Z')
        );
        vi.mocked(ClaudeStorageDetector.detectStorageLocations).mockResolvedValue([
          { projectPath: tmpDir, projectName: 'proj5844' } as any,
        ]);
        mockedFs.readdir.mockResolvedValue(['sessabc.jsonl'] as any);

        // Past the 5-minute scan-result TTL: earlier tests in this file primed
        // it (the #5830 witness included), so this call really scans the temp file.
        const base = Date.now();
        vi.useFakeTimers({ toFake: ['Date'] });
        // The #5856 tests above also advance the scan cache clock; move past them.
        vi.setSystemTime(new Date(base + 120 * 60_000));
        // The `/reprise` recipe: machineId + workspace, NO `source`.
        const result = await listConversationsTool.handler(
          { machineId: actualOs.hostname(), workspace: '/dev/roo-extensions', workspacePathMatch: 'normalized' },
          new Map()
        );
        vi.useRealTimers();
        const _response = JSON.parse(result.content[0].text as string);
        const rows = (_response.conversations ?? _response) as any[];

        expect(rows).toHaveLength(1);
        expect(rows[0].taskId).toBe(CLAUDE_ID);
        expect(rows[0].source).toBe('claude');
      } finally {
        vi.useRealTimers();
        await actualFs.rm(tmpDir, { recursive: true, force: true });
      }
    });

    it('the default lists Roo tasks AND cached Claude sessions; explicit `source: roo` keeps #5830', async () => {
      const cache = () => new Map<string, any>([
        [CLAUDE_ID, cacheEntry(CLAUDE_ID, { title: 'cached claude title', source: 'claude-code', dataSource: 'claude' })],
        [ROO_ID, cacheEntry(ROO_ID, { title: 'roo task title', source: 'roo' })],
      ]);
      const ids = (result: Awaited<ReturnType<typeof listConversationsTool.handler>>) => {
        const _response = JSON.parse(result.content[0].text as string);
        return ((_response.conversations ?? _response) as any[]).map(r => r.taskId).sort();
      };

      expect(ids(await listConversationsTool.handler({}, cache()))).toEqual([ROO_ID, CLAUDE_ID].sort());
      expect(ids(await listConversationsTool.handler({ source: 'roo' }, cache()))).toEqual([ROO_ID]);
    });

    it('a machineId naming another seat does not run the local Claude scan', async () => {
      const actualOs = await vi.importActual<typeof import('os')>('os');
      vi.mocked(ClaudeStorageDetector.detectStorageLocations).mockResolvedValue([]);
      const base = Date.now();
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date(base + 130 * 60_000));
      const result = await listConversationsTool.handler(
        { machineId: `${actualOs.hostname()}-other-seat`, source: 'all' },
        new Map()
      );
      vi.useRealTimers();
      const _response = JSON.parse(result.content[0].text as string);

      expect(_response.conversations ?? _response).toEqual([]);
      expect(ClaudeStorageDetector.detectStorageLocations).not.toHaveBeenCalled();
    });

    it('the same call scoped to THIS seat does run the scan — the skip is the machineId comparison', async () => {
      const actualOs = await vi.importActual<typeof import('os')>('os');
      vi.mocked(ClaudeStorageDetector.detectStorageLocations).mockResolvedValue([]);
      const base = Date.now();
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date(base + 140 * 60_000));
      await listConversationsTool.handler(
        { machineId: actualOs.hostname(), source: 'all' },
        new Map()
      );
      vi.useRealTimers();

      expect(ClaudeStorageDetector.detectStorageLocations).toHaveBeenCalled();
    });
  });

  // ============================================================
  // roo-extensions#5856 (ai-01, 27/12, [RESULT] on the served build) —
  // the merge rule holds inside one call, but ONE case still serves the old
  // row: when `scanClaudeSessions` loses its 5 s race, the tool has only the
  // cache copy, so `keepMostRecentPerTaskId` has nothing newer to choose —
  // and the response does not say so. A reader that sorts on `lastActivity`
  // cannot tell the two cases apart.
  //
  // Two steps (GO ai-01):
  //  1. the response carries the state of the local scan (`claude_scan`),
  //     with one readable line;
  //  2. the abandoned scan keeps running and fills the 5-minute cache when it
  //     ends — a long-lived host recovers on its next call, a one-shot CLI
  //     never does (the process ends first). The 5 s limit is NOT raised.
  // ============================================================
  describe('handler - the response names a local Claude scan that did not serve the rows (roo-extensions#5856)', () => {
    const CLAUDE_ID = 'claude-proj5856b--sessold';
    const AT_1000 = '2026-12-26T10:00:00.000Z';
    const AT_1030 = '2026-12-26T10:30:00.000Z';
    const SCAN_FIRST_MESSAGE = 'scan first message';

    const cacheEntry = (taskId: string, over: Record<string, unknown> = {}) => ({
      taskId,
      metadata: {
        createdAt: '2026-12-26T09:00:00.000Z',
        lastActivity: AT_1000,
        messageCount: 3,
        actionCount: 0,
        totalSize: 100,
        workspace: '/dev/roo-extensions',
        title: 'cached claude title',
        source: 'claude-code',
        dataSource: 'claude',
        ...over,
      },
    });
    const claudeCache = (taskId: string = CLAUDE_ID) =>
      new Map<string, any>([[taskId, cacheEntry(taskId)]]);

    const rowsOf = (response: any, taskId: string = CLAUDE_ID) => {
      const list = Array.isArray(response) ? response : (response.conversations ?? response);
      return list.filter((c: any) => c.taskId === taskId);
    };

    beforeEach(() => {
      mockGetCache.mockResolvedValue(new Map());
      mockImmediateCache.mockReturnValue(new Map());
      mockAwaitFreshness.mockResolvedValue(true);
      mockGetInstance.mockReturnValue({ getCache: mockGetCache, getCacheImmediate: mockImmediateCache, awaitFreshnessWithBudget: mockAwaitFreshness, getCacheAgeMs: mockGetCacheAge, isLoadInProgress: mockIsLoadInProgress, tier3KnowsMachine: mockTier3KnowsMachine, isCacheFreshWithoutLoad: mockIsCacheFreshWithoutLoad, triggerBackgroundRefresh: mockTriggerBackgroundRefresh, isTier3IndexLoaded: mockIsTier3IndexLoaded, getLastBackgroundRefreshError: mockGetLastBackgroundRefreshError, hasLoadAttempted: mockHasLoadAttempted });
      mockGetConversationListPgReader.mockReturnValue(null);
    });

    afterEach(() => {
      vi.useRealTimers();
      vi.mocked(ClaudeStorageDetector.detectStorageLocations).mockResolvedValue([]);
      mockedFs.readdir.mockReset();
    });

    it('a scan that never resolves within the 5 s limit: the response names it and the cache row is still served', async () => {
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
      // Past every TTL the earlier witnesses in this file primed.
      vi.setSystemTime(new Date(Date.now() + 24 * 60 * 60_000));
      vi.mocked(ClaudeStorageDetector.detectStorageLocations).mockImplementation(() => new Promise(() => {}));

      const pending = listConversationsTool.handler({ source: 'all' }, claudeCache());
      await vi.advanceTimersByTimeAsync(5000);
      const result = await pending;
      const response = JSON.parse(result.content[0].text as string);

      expect(response.claude_scan).toBeDefined();
      expect(response.claude_scan.status).toBe('timed_out');
      expect(response.claude_scan.rows).toBe('cache');
      // The one readable line: the rows may be older than their files.
      expect(response.claude_scan.message).toMatch(/older than their files/i);

      // The row is still served — the cache copy, with its own (older) date.
      const rows = rowsOf(response);
      expect(rows).toHaveLength(1);
      expect(rows[0].metadata.lastActivity).toBe(AT_1000);
    });

    it('source: claude — a scan that never resolves: the response names it and says that no local row was read', async () => {
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
      vi.setSystemTime(new Date(Date.now() + 36 * 60 * 60_000));
      vi.mocked(ClaudeStorageDetector.detectStorageLocations).mockImplementation(() => new Promise(() => {}));

      const pending = listConversationsTool.handler({ source: 'claude' }, new Map());
      await vi.advanceTimersByTimeAsync(5000);
      const result = await pending;
      const response = JSON.parse(result.content[0].text as string);

      expect(response.claude_scan.status).toBe('timed_out');
      // `source: 'claude'` never reads the shared cache: no local row was served.
      expect(response.claude_scan.rows).toBe('none');
      expect(response.claude_scan.message).toMatch(/no local Claude row/i);
    });

    it('the abandoned scan keeps running and fills the 5-minute cache: the next call reads it, with no notice', async () => {
      const actualFs = await vi.importActual<typeof import('fs/promises')>('fs/promises');
      const actualOs = await vi.importActual<typeof import('os')>('os');
      const tmpDir = await actualFs.mkdtemp(path.join(actualOs.tmpdir(), 'rsm-5856b-'));
      try {
        const jsonlPath = path.join(tmpDir, 'sessold.jsonl');
        await actualFs.writeFile(
          jsonlPath,
          JSON.stringify({
            type: 'user',
            cwd: '/dev/roo-extensions',
            message: { role: 'user', content: SCAN_FIRST_MESSAGE },
          }) + '\n',
          'utf8'
        );
        await actualFs.utimes(jsonlPath, new Date(AT_1030), new Date(AT_1030));

        vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
        vi.setSystemTime(new Date(Date.now() + 48 * 60 * 60_000));
        // The scan outlives its 5 s budget: the storage detection settles at 6 s.
        vi.mocked(ClaudeStorageDetector.detectStorageLocations).mockImplementation(() => new Promise(resolve => {
          setTimeout(() => resolve([{ projectPath: tmpDir, projectName: 'proj5856b' } as any]), 6000);
        }));

        // First call: the scan loses the race.
        const pending = listConversationsTool.handler({ source: 'all' }, claudeCache());
        await vi.advanceTimersByTimeAsync(5000);
        const first = JSON.parse((await pending).content[0].text as string);

        // The abandoned scan ends when its detection settles (6 s) and fills
        // the cache. The tool reads `fs.promises` of the 'fs' module (not the
        // mocked 'fs/promises'), so its file reads are real: it reads the one
        // file through three handles (cwd, session meta, JSONL meta), and the
        // third `open` is the start of its last I/O.
        const nodeFs = await vi.importActual<typeof import('fs')>('fs');
        const openSpy = vi.spyOn(nodeFs.promises, 'open');
        await vi.advanceTimersByTimeAsync(1000);
        await vi.waitFor(() => expect(openSpy).toHaveBeenCalledTimes(3), { timeout: 5000, interval: 10 });
        // The last read and close still have to land: real I/O, real turns.
        for (let turn = 0; turn < 20; turn++) {
          await new Promise<void>(resolve => setImmediate(resolve));
        }
        await vi.advanceTimersByTimeAsync(0);

        // Second call.
        vi.mocked(ClaudeStorageDetector.detectStorageLocations).mockClear();
        const secondPending = listConversationsTool.handler({ source: 'all' }, claudeCache());
        // If the cache had NOT been filled, this call would start a new scan
        // and wait for its 5 s budget: the clock is moved so that the call ends
        // either way (a missing cache then shows up as a new scan, not a hang).
        await vi.advanceTimersByTimeAsync(6000);
        const second = JSON.parse((await secondPending).content[0].text as string);

        // Step 2 — the abandoned scan filled the 5-minute cache: the next call
        // starts no scan, and serves the date only the scan could give (the
        // cache copy is dated 10:00).
        expect(ClaudeStorageDetector.detectStorageLocations).not.toHaveBeenCalled();
        expect(rowsOf(second)[0].metadata.lastActivity).toBe(AT_1030);
        expect(second.claude_scan).toBeUndefined();

        // Step 1 — the first call named what it served: the cache copy, with
        // its older date.
        expect(first.claude_scan?.status).toBe('timed_out');
        expect(first.claude_scan?.rows).toBe('cache');
        expect(rowsOf(first)[0].metadata.lastActivity).toBe(AT_1000);
      } finally {
        vi.useRealTimers();
        await actualFs.rm(tmpDir, { recursive: true, force: true });
      }
    });
  });
});
