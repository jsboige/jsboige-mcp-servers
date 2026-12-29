/**
 * #5925 — `view` with `detail_level: 'full'` must give the REAL text of the
 * requested window of a LOCAL Claude session.
 *
 * The skeleton cache stores every Claude message cut at 400 chars
 * (ClaudeStorageDetector.analyzeConversation), so the seat that most needs its
 * own last messages was the only one that could not read them — and the answer
 * did not say the text was cut.
 *
 * The window asked for is re-read from the session JSONL, uncapped; the cache
 * and the list keep their 400 chars. When a text is cut anyway (no local
 * source), the answer says so and says how to read the rest.
 *
 * @module tools/__tests__/view-conversation-tree-uncut-window
 */

import { describe, test, expect, vi, beforeEach } from 'vitest';
import path from 'path';
import os from 'os';

const {
	loadPgMock,
	rooDetectMock,
	claudeDetectMock,
	claudeAnalyzeMock,
	claudeUncutMock,
} = vi.hoisted(() => ({
	loadPgMock: vi.fn(),
	rooDetectMock: vi.fn(),
	claudeDetectMock: vi.fn(),
	claudeAnalyzeMock: vi.fn(),
	claudeUncutMock: vi.fn(),
}));

vi.mock('../../services/unified-store/conversation-list-store.js', () => ({
	loadPgConversationBody: loadPgMock,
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
		analyzeConversationUncut: claudeUncutMock,
	},
}));

import { viewConversationTree } from '../view-conversation-tree.js';
import type { StoredConversation } from '../../services/unified-store/types.js';

const TASK_ID = 'claude-d--dev-roo-extensions--11111111-2222-3333-4444-555555555555';
const PROJECT_PATH = path.join(os.tmpdir(), 'rsm-5925', 'd--dev-roo-extensions');

/** The real text of the last message: 3 000 characters. */
const LONG_MESSAGE = 'A'.repeat(2990) + 'END-OF-THE-3000-CHAR-MESSAGE';
const LONG_MESSAGE_LENGTH = 3000;

/** The skeleton's cut: 200 head chars + '...' + 200 tail chars. */
const cutAtSkeletonBound = (text: string): string => {
	const half = 200;
	return `${text.substring(0, half)}...${text.substring(text.length - half)}`;
};

const CACHED_CONTENT = cutAtSkeletonBound(LONG_MESSAGE);

const message = (role: 'user' | 'assistant', content: string, timestamp: string, isTruncated = false) => ({
	role,
	content,
	timestamp,
	isTruncated,
});

/** The cached skeleton: the message cut at 400 chars, flagged as truncated. */
const cachedSkeleton = (): StoredConversation => ({
	taskId: TASK_ID,
	metadata: {
		title: 'Reprise apres redemarrage',
		messageCount: 2,
		actionCount: 0,
		totalSize: 4096,
		lastActivity: '2026-12-29T22:00:00.000Z',
		createdAt: '2026-12-29T21:00:00.000Z',
		machineId: 'myia-ai-01',
		source: 'claude-code',
		dataSource: 'claude',
	} as any,
	sequence: [
		message('user', 'question', '2026-12-29T21:00:00.000Z'),
		message('assistant', CACHED_CONTENT, '2026-12-29T22:00:00.000Z', true),
	],
});

/** The uncut session read from the JSONL. */
const uncutSkeleton = (): StoredConversation => ({
	taskId: TASK_ID,
	metadata: { title: 'Reprise apres redemarrage' } as any,
	sequence: [
		message('user', 'question', '2026-12-29T21:00:00.000Z'),
		message('assistant', LONG_MESSAGE, '2026-12-29T22:00:00.000Z'),
	],
});

const textOf = (result: any): string => result.content[0].text;

describe('#5925 — view en detail_level full relit la fenetre sans la borne de 400 caracteres', () => {
	beforeEach(() => {
		loadPgMock.mockReset();
		rooDetectMock.mockReset();
		claudeDetectMock.mockReset();
		claudeAnalyzeMock.mockReset();
		claudeUncutMock.mockReset();

		loadPgMock.mockResolvedValue(null);
		rooDetectMock.mockResolvedValue([]);
		claudeDetectMock.mockResolvedValue([{ projectPath: PROJECT_PATH }]);
		claudeAnalyzeMock.mockResolvedValue(null);
		claudeUncutMock.mockResolvedValue(uncutSkeleton());
	});

	test('la fenetre demandee rend les 3 000 caracteres du dernier message', async () => {
		const cache = new Map<string, StoredConversation>([[TASK_ID, cachedSkeleton()]]);

		const result = await viewConversationTree.handler(
			{
				task_id: TASK_ID,
				view_mode: 'single',
				detail_level: 'full',
				messageStart: 1,
				messageEnd: 2,
				max_output_length: 20000,
			},
			cache
		);

		const text = textOf(result);
		expect(text).toContain('END-OF-THE-3000-CHAR-MESSAGE');
		// The whole message is there, not its 400-char skeleton cut.
		expect(text).toContain(LONG_MESSAGE);
		expect(text).not.toContain(CACHED_CONTENT);
		expect(text).not.toContain('...');
	});

	test('le squelette en cache garde ses 400 caracteres', async () => {
		const cache = new Map<string, StoredConversation>([[TASK_ID, cachedSkeleton()]]);

		await viewConversationTree.handler(
			{
				task_id: TASK_ID,
				view_mode: 'single',
				detail_level: 'full',
				messageStart: 1,
				messageEnd: 2,
				max_output_length: 20000,
			},
			cache
		);

		const cached = cache.get(TASK_ID)!;
		const last = cached.sequence[cached.sequence.length - 1] as any;
		expect(last.content).toBe(CACHED_CONTENT);
		expect(last.content.length).toBe(403);
	});

	test('une session sans source locale annonce la coupe et dit comment lire la suite', async () => {
		claudeDetectMock.mockResolvedValue([]);
		claudeUncutMock.mockRejectedValue(new Error('no local source'));
		const cache = new Map<string, StoredConversation>([[TASK_ID, cachedSkeleton()]]);

		const result = await viewConversationTree.handler(
			{
				task_id: TASK_ID,
				view_mode: 'single',
				detail_level: 'full',
				messageStart: 1,
				messageEnd: 2,
				max_output_length: 20000,
			},
			cache
		);

		const text = textOf(result);
		expect(text).toContain('END-OF-THE-3000-CHAR-MESSAGE'.substring(0, 40));
		// The cut is announced, with the way to read the rest.
		expect(text).toMatch(/tronqu/i);
		expect(text).toMatch(/fenêtre|fenetre/i);
		expect(text).toMatch(/jsonl/i);
	});

	test('un message sans texte mais flaggue tronque n\'est pas une coupe', async () => {
		// The detector measures the RAW content: a `tool_use` array can be long
		// while its text is empty, so `isTruncated` is true on a message with no
		// text at all (measured on ai-01: 3 such messages in the last window of
		// a real session). Nothing is cut there — the answer must not say it is.
		const skeleton = cachedSkeleton();
		skeleton.sequence = [
			message('assistant', '', '2026-12-29T21:30:00.000Z', true),
			message('assistant', CACHED_CONTENT, '2026-12-29T22:00:00.000Z', true),
		];
		const cache = new Map<string, StoredConversation>([[TASK_ID, skeleton]]);

		const result = await viewConversationTree.handler(
			{
				task_id: TASK_ID,
				view_mode: 'single',
				detail_level: 'full',
				messageStart: 0,
				messageEnd: 2,
				max_output_length: 20000,
			},
			cache
		);

		const text = textOf(result);
		// The window was re-read: the message with a text is whole...
		expect(text).toContain('END-OF-THE-3000-CHAR-MESSAGE');
		// ...and nothing is announced as cut.
		expect(text).not.toMatch(/tronqu/i);
	});
});
