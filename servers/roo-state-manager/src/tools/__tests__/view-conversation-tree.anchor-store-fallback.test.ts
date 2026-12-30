/**
 * #5998 — l'ancre absente de la fenetre LOCALE se replie sur le store unifie.
 *
 * La sequence locale d'une session Claude n'est qu'une fenetre (tete + queue
 * du fichier JSONL) : le message cite par la recherche peut etre dans le
 * milieu, donc absent du rendu local. Sans repli, l'appelant recevait une
 * erreur alors que le store porte la session complete.
 *
 * Ce test exerce les deux issues du repli :
 * - le store detient l'ancre -> le message cite est rendu ;
 * - le store ne la detient pas -> l'echec nomme la cause (fenetre tronquee).
 *
 * Framework: Vitest
 * @module tools/__tests__/view-conversation-tree.anchor-store-fallback
 */

import { describe, test, expect, vi, beforeEach } from 'vitest';

const { loadPgMock, peekMock, rooDetectMock, claudeDetectMock, claudeAnalyzeMock } = vi.hoisted(() => ({
	loadPgMock: vi.fn(),
	peekMock: vi.fn(),
	rooDetectMock: vi.fn(),
	claudeDetectMock: vi.fn(),
	claudeAnalyzeMock: vi.fn(),
}));

vi.mock('../../services/unified-store/conversation-list-store.js', () => ({
	loadPgConversationBody: loadPgMock,
}));

vi.mock('../../services/skeleton-cache.service.js', () => ({
	SkeletonCacheService: {
		getInstance: () => ({ peekSkeleton: peekMock, ensureConversationHydrated: vi.fn() }),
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
		analyzeConversationUncut: vi.fn(),
	},
}));

import { viewConversationTree } from '../view-conversation-tree.js';
import type { StoredConversation } from '../../services/unified-store/types.js';

const TASK_ID = 'claude-d--dev-CoursIA--5998anchor';
const ANCHOR_TIMESTAMP = '2026-12-30T09:06:28.698Z';
const ANCHOR_TEXT = 'passage cite par la recherche';

/** La fenetre LOCALE : deux messages, aucun ne porte l'ancre. */
const localWindow = (): StoredConversation => ({
	taskId: TASK_ID,
	metadata: {
		title: 'session locale tronquee',
		lastActivity: '2026-12-30T23:00:00.000Z',
		createdAt: '2026-12-30T01:00:00.000Z',
		messageCount: 2,
		actionCount: 0,
		totalSize: 0,
		machineId: 'myia-po-2026',
		source: 'claude-code',
	} as any,
	sequence: [
		{ role: 'user', content: 'tete de la fenetre locale', timestamp: '2026-12-30T01:00:00.000Z', isTruncated: false },
		{ role: 'assistant', content: 'queue de la fenetre locale', timestamp: '2026-12-30T23:00:00.000Z', isTruncated: false },
	],
});

/** Le store : la session complete, l'ancre y est. */
const storeBody = (withAnchor: boolean): StoredConversation => ({
	taskId: TASK_ID,
	metadata: {
		title: 'session complete',
		lastActivity: '2026-12-30T23:00:00.000Z',
		createdAt: '2026-12-30T01:00:00.000Z',
		messageCount: 3,
		actionCount: 0,
		totalSize: 0,
		machineId: 'myia-po-2026',
		dataSource: 'unified-store',
	} as any,
	sequence: [
		{ role: 'user', content: 'tete de la fenetre locale', timestamp: '2026-12-30T01:00:00.000Z', isTruncated: false },
		...(withAnchor
			? [{ role: 'assistant', content: ANCHOR_TEXT, timestamp: ANCHOR_TIMESTAMP, isTruncated: false }]
			: []),
		{ role: 'assistant', content: 'queue de la fenetre locale', timestamp: '2026-12-30T23:00:00.000Z', isTruncated: false },
	],
});

const textOf = (result: any): string => result.content[0].text;

describe('#5998 — l\'ancre absente de la fenetre locale se replie sur le store', () => {
	beforeEach(() => {
		loadPgMock.mockReset();
		peekMock.mockReset();
		rooDetectMock.mockReset();
		claudeDetectMock.mockReset();
		claudeAnalyzeMock.mockReset();
		peekMock.mockReturnValue(undefined);
		rooDetectMock.mockResolvedValue([]);
		claudeDetectMock.mockResolvedValue([]);
		loadPgMock.mockResolvedValue(null);
	});

	test('ancre absente localement, presente au store -> le message cite est rendu', async () => {
		loadPgMock.mockResolvedValue(storeBody(true));
		const cache = new Map<string, StoredConversation>([[TASK_ID, localWindow()]]);

		const result = await viewConversationTree.handler(
			{ task_id: TASK_ID, view_mode: 'single', detail_level: 'skeleton', messageTimestamp: ANCHOR_TIMESTAMP, window: 0 },
			cache as any,
		);

		const text = textOf(result);
		expect(loadPgMock).toHaveBeenCalledWith(TASK_ID);
		expect(text).toContain('Source: unified store (PG, machine myia-po-2026)');
		expect(text).toContain(ANCHOR_TEXT);
		expect(text).toContain(`ancre: ${ANCHOR_TIMESTAMP}`);
	});

	test('ancre absente localement ET au store -> l\'echec nomme la cause', async () => {
		loadPgMock.mockResolvedValue(storeBody(false));
		const cache = new Map<string, StoredConversation>([[TASK_ID, localWindow()]]);

		await expect(
			viewConversationTree.handler(
				{ task_id: TASK_ID, view_mode: 'single', detail_level: 'skeleton', messageTimestamp: ANCHOR_TIMESTAMP },
				cache as any,
			),
		).rejects.toThrow(/absente des \d+ entrées servies/);
		expect(loadPgMock).toHaveBeenCalledTimes(1);
	});

	test('appariement local seulement approché -> le store (session complète) fait foi', async () => {
		// La fenetre locale porte un message a 698 ms de l'ancre : un appariement
		// approche ne peut pas etre le message cite, puisque le milieu de la
		// session manque a la fenetre. Le store porte l'horodatage exact.
		const nearMiss: StoredConversation = {
			...localWindow(),
			sequence: [
				{ role: 'user', content: 'tete de la fenetre locale', timestamp: '2026-12-30T01:00:00.000Z', isTruncated: false },
				{ role: 'assistant', content: 'voisin approche, pas le message cite', timestamp: '2026-12-30T09:06:28.000Z', isTruncated: false },
				{ role: 'assistant', content: 'queue de la fenetre locale', timestamp: '2026-12-30T23:00:00.000Z', isTruncated: false },
			],
		};
		loadPgMock.mockResolvedValue(storeBody(true));
		const cache = new Map<string, StoredConversation>([[TASK_ID, nearMiss]]);

		const result = await viewConversationTree.handler(
			{ task_id: TASK_ID, view_mode: 'single', detail_level: 'skeleton', messageTimestamp: ANCHOR_TIMESTAMP, window: 0 },
			cache as any,
		);

		const text = textOf(result);
		expect(text).toContain('Source: unified store (PG, machine myia-po-2026)');
		expect(text).toContain(ANCHOR_TEXT);
		expect(text).not.toContain('approché');
		expect(text).not.toContain('voisin approche, pas le message cite');
	});
});
