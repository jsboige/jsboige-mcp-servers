/**
 * rx#6061 — the view announces the session's size, not its window's.
 *
 * A long Claude transcript is read as its head plus its last window (#4352 g9),
 * so the local skeleton counts the entries it read (2 162) and the session holds
 * 46 099 (ai-01, 01/01). #5998 repaired the view when it is served from the
 * store; the LOCAL path still announced the window.
 *
 * The store holds the whole session: on a partial read its count replaces the
 * window's, and the view says where the total comes from. A complete read keeps
 * its own count — nothing to correct.
 *
 * Only the reader factory is mocked: the real `announceStoredMessageCount`
 * runs, through the real PG reader gate.
 *
 * @module tools/__tests__/view-conversation-tree-6061
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';

const mockInit = vi.fn().mockResolvedValue(undefined);
const mockGetConversation = vi.fn().mockResolvedValue(null);
const mockGetMessages = vi.fn().mockResolvedValue([]);

vi.mock('../../services/unified-store/reader-factory.js', () => ({
	getUnifiedStoreReader: () => ({
		isNull: () => false,
		init: mockInit,
		getConversation: mockGetConversation,
		getMessages: mockGetMessages,
	}),
	resetReaderInstance: vi.fn(),
}));

const { rooDetectMock, claudeDetectMock, claudeAnalyzeMock } = vi.hoisted(() => ({
	rooDetectMock: vi.fn(),
	claudeDetectMock: vi.fn(),
	claudeAnalyzeMock: vi.fn(),
}));

vi.mock('../../services/skeleton-cache.service.js', () => ({
	SkeletonCacheService: {
		getInstance: () => ({ peekSkeleton: vi.fn(), ensureConversationHydrated: vi.fn() }),
		reset: vi.fn(),
		configure: vi.fn(),
	},
}));

vi.mock('../../utils/roo-storage-detector.js', () => ({
	RooStorageDetector: {
		detectStorageLocations: rooDetectMock,
		analyzeConversation: vi.fn(),
	},
}));

vi.mock('../../utils/claude-storage-detector.js', () => ({
	ClaudeStorageDetector: {
		detectStorageLocations: claudeDetectMock,
		analyzeConversation: claudeAnalyzeMock,
	},
}));

import { viewConversationTree } from '../view-conversation-tree.js';
import type { StoredConversation } from '../../services/unified-store/types.js';

const SESSION = 'aaaabbbb-cccc-dddd-eeee-ffff00006061';
const TASK = `claude-c--project-6061--${SESSION}`;
const STORED = 46_099;
const WINDOW = 2_162;

const message = (role: 'user' | 'assistant', content: string, timestamp: string) => ({
	role,
	content,
	timestamp,
});

/** The skeleton of a windowed read: the extract's count, flagged as a floor. */
const windowedSkeleton = (): StoredConversation => ({
	taskId: TASK,
	metadata: {
		title: 'A long session',
		messageCount: WINDOW,
		actionCount: 0,
		totalSize: 574_000_000,
		lastActivity: '2026-12-31T23:00:00.000Z',
		createdAt: '2026-11-01T00:00:00.000Z',
		machineId: 'myia-po-2023',
		source: 'claude-code',
		dataSource: 'claude',
		partialRead: true,
	} as any,
	sequence: [
		message('user', 'head-0', '2026-11-01T00:00:00.000Z'),
		message('assistant', 'head-1', '2026-11-01T00:00:01.000Z'),
		message('user', 'tail-0', '2026-12-31T22:59:59.000Z'),
		message('assistant', 'tail-1', '2026-12-31T23:00:00.000Z'),
	],
});

/** The skeleton of a short session, read whole: its count is exact. */
const completeSkeleton = (): StoredConversation => ({
	taskId: TASK,
	metadata: {
		title: 'A short session',
		messageCount: 3,
		actionCount: 0,
		totalSize: 4096,
		lastActivity: '2026-12-31T23:00:00.000Z',
		createdAt: '2026-12-31T21:00:00.000Z',
		machineId: 'myia-po-2023',
		source: 'claude-code',
		dataSource: 'claude',
	} as any,
	sequence: [
		message('user', 'q', '2026-12-31T21:00:00.000Z'),
		message('assistant', 'a', '2026-12-31T22:00:00.000Z'),
		message('user', 'thanks', '2026-12-31T23:00:00.000Z'),
	],
});

/** What the cache hands the view: the discovery skeleton, no sequence yet. */
const discoverySkeleton = (messageCount: number): StoredConversation => ({
	taskId: TASK,
	metadata: { title: 'A long session', messageCount, actionCount: 0, source: 'claude-code', dataSource: 'claude' } as any,
	sequence: [],
});

const headerRow = (msgCount: number) => ({
	task_id: TASK,
	machine_id: 'myia-po-2023',
	harness: 'claude',
	workspace: 'c:/project',
	parent_task_id: null,
	title: 'A long session',
	first_ts: '2026-11-01T00:00:00.000Z',
	last_ts: '2026-12-31T23:00:00.000Z',
	msg_count: msgCount,
	metadata: { messageCount: WINDOW, partialRead: true },
});

const textOf = (result: any): string => result.content[0].text;
const ORIGINAL_ENV = { ...process.env };

describe('rx#6061 — a windowed local skeleton announces the store\'s count', () => {
	let tempDir: string;
	let projectPath: string;

	beforeEach(async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'view-6061-'));
		projectPath = path.join(tempDir, 'c--project-6061');
		await fs.mkdir(projectPath, { recursive: true });
		// The ghost guard (#3721) stats the session file before analysing it.
		await fs.writeFile(path.join(projectPath, `${SESSION}.jsonl`), '{}\n', 'utf-8');

		mockInit.mockClear();
		mockGetConversation.mockReset().mockResolvedValue(null);
		mockGetMessages.mockReset().mockResolvedValue([]);
		rooDetectMock.mockReset().mockResolvedValue([]);
		claudeDetectMock.mockReset().mockResolvedValue([{ projectPath }]);
		claudeAnalyzeMock.mockReset().mockResolvedValue(windowedSkeleton());
		vi.spyOn(console, 'log').mockImplementation(() => {});
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		// The reader gate: a postgres:// URL arms it (#4131).
		process.env.UNIFIED_STORE_PG_URL = 'postgres://test:test@localhost:5432/test';
		delete process.env.UNIFIED_STORE_CONVERSATION_READ_PG;
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		process.env.UNIFIED_STORE_PG_URL = ORIGINAL_ENV.UNIFIED_STORE_PG_URL;
		if (ORIGINAL_ENV.UNIFIED_STORE_CONVERSATION_READ_PG === undefined) {
			delete process.env.UNIFIED_STORE_CONVERSATION_READ_PG;
		} else {
			process.env.UNIFIED_STORE_CONVERSATION_READ_PG = ORIGINAL_ENV.UNIFIED_STORE_CONVERSATION_READ_PG;
		}
		await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
	});

	test('the view announces what the store holds, and says the sequence is a window', async () => {
		mockGetConversation.mockResolvedValue(headerRow(STORED));
		const cache = new Map<string, StoredConversation>([[TASK, discoverySkeleton(WINDOW)]]);

		const result = await viewConversationTree.handler(
			{ task_id: TASK, view_mode: 'single', detail_level: 'summary' },
			cache
		);

		const text = textOf(result);
		expect(text).toContain(`Messages: ${STORED}`);
		expect(text).not.toContain(`Messages: ${WINDOW}`);
		expect(text).toContain('séquence partielle');
		expect(text).toContain('le total vient du store unifié');
		// One header read, by key.
		expect(mockGetConversation).toHaveBeenCalledTimes(1);
		expect(mockGetConversation).toHaveBeenCalledWith(TASK);
		// The cache keeps the announced count for the next view.
		expect(cache.get(TASK)!.metadata.messageCount).toBe(STORED);
	});

	test('without a store row, the window\'s count stands and is called a floor', async () => {
		mockGetConversation.mockResolvedValue(null);
		const cache = new Map<string, StoredConversation>([[TASK, discoverySkeleton(WINDOW)]]);

		const result = await viewConversationTree.handler(
			{ task_id: TASK, view_mode: 'single', detail_level: 'summary' },
			cache
		);

		const text = textOf(result);
		expect(text).toContain(`Messages: ${WINDOW}`);
		expect(text).toContain('au moins ces messages');
		expect(text).not.toContain('le total vient du store unifié');
		expect(cache.get(TASK)!.metadata.messageCount).toBe(WINDOW);
	});

	test('a short session read whole keeps its own count, whatever the store announces', async () => {
		claudeAnalyzeMock.mockResolvedValue(completeSkeleton());
		mockGetConversation.mockResolvedValue(headerRow(STORED));
		const cache = new Map<string, StoredConversation>([[TASK, discoverySkeleton(3)]]);

		const result = await viewConversationTree.handler(
			{ task_id: TASK, view_mode: 'single', detail_level: 'summary' },
			cache
		);

		const text = textOf(result);
		// #5998: a complete read counts its served messages.
		expect(text).toContain('Messages: 3');
		expect(text).not.toContain('séquence partielle');
		// No store read for a complete skeleton: nothing to correct.
		expect(mockGetConversation).not.toHaveBeenCalled();
		expect(cache.get(TASK)!.metadata.messageCount).toBe(3);
	});
});
