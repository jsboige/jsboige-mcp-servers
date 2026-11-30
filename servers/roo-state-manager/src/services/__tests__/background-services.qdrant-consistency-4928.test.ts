/**
 * #4928 (b) — la vérification de cohérence Qdrant ne compare plus une estimation
 * qui ne dit rien de l'hôte.
 *
 * `roo_tasks_semantic_index` ne porte pas d'index de payload sur `host_os` : sans
 * cet index le moteur répond son estimation « inconnu » — la moitié de la
 * collection — pour N'IMPORTE QUELLE valeur (mesuré 29/11 : la valeur-sentinelle
 * et l'hôte réel de la machine rendent le même 9 322 530 sur 18 645 247 points).
 * Comparée aux squelettes locaux, cette moitié produisait un « Incohérence
 * détectée » d'environ 9 M sur chaque siège. `countPointsByHostOs` rend donc
 * `null` quand il n'a pas de nombre par hôte, et `verifyQdrantConsistency` ne
 * compare ni ne date le contrôle dans ce cas.
 *
 * L'élection Worker A est épinglée (leader) : `verifyQdrantConsistency` ne tourne
 * que dans la pile leader (`bringUpLeaderStackOnce`).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { workerALeader } = vi.hoisted(() => ({
	workerALeader: { value: true },
}));

// The election uses node:fs and a lock shared with live hosts: pin it so this
// file always exercises the leader stack.
vi.mock('../worker-a-lock.js', async (importOriginal) => ({
	...(await importOriginal<typeof import('../worker-a-lock.js')>()),
	tryAcquireWorkerALeaderLock: vi.fn(async () => workerALeader.value),
	ensureWorkerALeadershipForTick: vi.fn(async () => workerALeader.value),
}));

vi.mock('fs', async () => {
	const actual = await vi.importActual<typeof import('fs')>('fs');
	return {
		...actual,
		promises: {
			readdir: vi.fn(),
			readFile: vi.fn(),
			writeFile: vi.fn(),
			stat: vi.fn(),
			access: vi.fn(),
			mkdir: vi.fn(),
		},
	};
});

vi.mock('../../utils/roo-storage-detector.js', () => ({
	RooStorageDetector: {
		detectStorageLocations: vi.fn(() => Promise.resolve([])),
		analyzeConversation: vi.fn(),
	},
}));

vi.mock('../../utils/claude-storage-detector.js', () => ({
	ClaudeStorageDetector: {
		detectStorageLocations: vi.fn(() => Promise.resolve([])),
		analyzeConversation: vi.fn(),
	},
}));

vi.mock('../../tools/index.js', () => ({}));

vi.mock('../task-archiver/index.js', () => ({
	TaskArchiver: {
		archiveTask: vi.fn().mockResolvedValue(undefined),
	},
}));

vi.mock('../task-indexer.js', () => {
	const indexTaskSpy = vi.fn().mockResolvedValue([]);
	const countPointsByHostOsSpy = vi.fn().mockResolvedValue(0);
	class MockTaskIndexer {
		async indexTask(taskId: string, source: 'roo' | 'claude-code') {
			return indexTaskSpy(taskId, source);
		}
		async countPointsByHostOs(hostOs: string) {
			return countPointsByHostOsSpy(hostOs);
		}
	}
	(MockTaskIndexer as any).indexTaskSpy = indexTaskSpy;
	(MockTaskIndexer as any).countPointsByHostOsSpy = countPointsByHostOsSpy;
	return {
		TaskIndexer: MockTaskIndexer,
		getHostIdentifier: vi.fn().mockReturnValue('test-host'),
	};
});

vi.mock('../unified-store/writer-factory.js', () => {
	const upsertConversationOnly = vi.fn().mockResolvedValue(undefined);
	return {
		getUnifiedStoreWriter: () => ({
			upsertConversationOnly,
			upsertMessages: vi.fn().mockResolvedValue(undefined),
			ping: vi.fn().mockResolvedValue(true),
		}),
		resetWriterInstance: vi.fn(),
	};
});

import { initializeBackgroundServices } from '../background-services.js';
import type { ServerState } from '../state-manager.service.js';
import { TaskIndexer } from '../task-indexer.js';

const countSpy = (TaskIndexer as any).countPointsByHostOsSpy as ReturnType<typeof vi.fn>;

function createMockState(): ServerState {
	return {
		conversationCache: new Map(),
		qdrantIndexQueue: new Set(),
		qdrantIndexInterval: null,
		isQdrantIndexingEnabled: true,
		qdrantIndexCache: new Map(),
		lastQdrantConsistencyCheck: 0,
		indexingDecisionService: {
			shouldIndex: vi.fn().mockReturnValue({ shouldIndex: false, reason: 'skip', action: 'skip', requiresSave: false }),
			migrateLegacyIndexingState: vi.fn().mockReturnValue(false),
			markIndexingSuccess: vi.fn(),
			markIndexingFailure: vi.fn(),
		},
		indexingMetrics: {
			totalTasks: 0,
			skippedTasks: 0,
			indexedTasks: 0,
			failedTasks: 0,
			retryTasks: 0,
			bandwidthSaved: 0,
			lastIndexedAt: undefined,
		},
		xmlExporterService: {} as any,
		exportConfigManager: {} as any,
		traceSummaryService: {} as any,
		llmService: {} as any,
		narrativeContextBuilderService: {} as any,
		synthesisOrchestratorService: {} as any,
	} as unknown as ServerState;
}

/** Laisse la chaîne fire-and-forget (Worker A → bringUpLeaderStackOnce → verify) se jouer. */
async function settle(param: () => void): Promise<void> {
	await vi.waitFor(param, { timeout: 5000, interval: 25 });
}

describe('verifyQdrantConsistency — pas de nombre par hôte, pas de verdict (#4928)', () => {
	const logged = (channel: 'log' | 'warn') =>
		(console[channel] as unknown as ReturnType<typeof vi.fn>).mock.calls.map(args => String(args[0]));

	beforeEach(() => {
		vi.clearAllMocks();
		workerALeader.value = true;
		vi.spyOn(console, 'log').mockImplementation(() => {});
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		vi.spyOn(console, 'error').mockImplementation(() => {});
		vi.spyOn(console, 'debug').mockImplementation(() => {});
	});

	afterEach(() => {
		countSpy.mockResolvedValue(0);
		vi.restoreAllMocks();
	});

	it('ne compare pas et ne date pas le contrôle quand aucun nombre par hôte n\'existe', async () => {
		const state = createMockState();
		countSpy.mockResolvedValue(null);

		await initializeBackgroundServices(state);
		await settle(() => expect(countSpy).toHaveBeenCalled());

		expect(logged('log').some(line => line.includes('non vérifiée'))).toBe(true);
		expect(logged('warn').some(line => line.includes('Incohérence détectée'))).toBe(false);
		expect(logged('log').some(line => line.includes('validée'))).toBe(false);
		expect(state.lastQdrantConsistencyCheck).toBe(0);
	});

	it('compare encore un nombre réel contre les squelettes locaux (contrôle)', async () => {
		const state = createMockState();
		// Aucun squelette ne porte qdrantIndexedAt : 1 000 points contre 0 dépasse
		// le plancher de 50, donc l'écart est signalé comme avant.
		countSpy.mockResolvedValue(1000);

		await initializeBackgroundServices(state);
		await settle(() =>
			expect(logged('warn').some(line => line.includes('Incohérence détectée'))).toBe(true)
		);

		expect(logged('log').some(line => line.includes('non vérifiée'))).toBe(false);
		expect(state.lastQdrantConsistencyCheck).toBeGreaterThan(0);
	});
});
