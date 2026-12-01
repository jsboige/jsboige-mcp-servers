/**
 * Behaviour tests for the TaskIndexer façade (src/services/task-indexer.ts).
 *
 * ms#201 point 1 — the debt of 8f32dfb6 ("Fix all test failures", 2026-03-11), which cut
 * this file down to « exists and is callable » checks. Those checks never reached the façade:
 * the global setup (tests/setup/jest.setup.js) swaps ../task-indexer.js for a stub module and
 * this file did not opt out, so every assertion passed against the stub — down to the
 * 'not found' message, which was the stub's own string.
 *
 * This file opts out (vi.unmock) and asserts the contracts no other suite pins, so nothing
 * is duplicated. Where the rest is asserted:
 *   - tests/unit/services/task-indexer.test.ts         → not-found message, error log line,
 *                                                      getCollectionStatus / resetCollection
 *   - task-indexer.coverage.test.ts (same directory)   → argument forwarding of every wrapper,
 *                                                      single-location Roo success, #4352
 *   - task-indexer.claude-branches.test.ts (same dir)  → Claude Code path resolution
 *
 * What only this file asserts:
 *   1. not-found is the structured TASK_NOT_FOUND the callers dispatch on — code, service,
 *      and the locations that were searched — not merely a message;
 *   2. a storage-detection failure is reported as itself, never as TASK_NOT_FOUND;
 *   3. across several storage locations, the skeleton timestamp is stamped with the location
 *      that holds the task, after the indexing, and the search stops there;
 *   4. countPointsByHostOs hands `null` and `0` through untouched (#4928: "no per-host
 *      number" is neither a count of zero nor an error, and a real zero is not "unknown");
 *   5. the start/stop health-check cycle drives the façade's own monitor, in order, with no
 *      argument — one façade's stop never reaches another façade's monitor.
 *
 * Isolation: VectorIndexer, QdrantHealthMonitor, storage detectors and qdrant.js are mocked →
 * no Qdrant / embedding / global storage touched. The location tree lives in an OS temp dir
 * (real fs.access) → CI-safe (no APPDATA / GDrive / PowerShell).
 *
 * @module services/__tests__/task-indexer
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { StateManagerError } from '@vibesync/core/types/errors';

// Opt out of the global setup stub (jest.setup.js) so the REAL TaskIndexer class is
// exercised. File-level vi.unmock wins over the setup-level vi.mock — the same seam as
// task-indexer.coverage.test.ts and task-indexer.claude-branches.test.ts.
vi.unmock('../task-indexer.js');

// The constructor calls getQdrantClient() for a field no public path uses. Stub it: no
// client is built from the seat's environment.
vi.mock('../qdrant.js', () => ({ getQdrantClient: vi.fn(() => ({})) }));

// Intercept the VectorIndexer seam. All named exports task-indexer.ts imports are provided.
// Return values are wired inside each test (NOT in the factory): mockReset is on in the
// vitest config, which drops mockResolvedValue between tests.
vi.mock('../task-indexer/VectorIndexer.js', () => ({
    indexTask: vi.fn(),
    resetCollection: vi.fn(),
    countPointsByHostOs: vi.fn(),
    cleanupOldVectors: vi.fn(),
    updateSkeletonIndexTimestamp: vi.fn(),
    upsertPointsBatch: vi.fn(),
    qdrantRateLimiter: {},
}));

// Intercept the QdrantHealthMonitor seam. Methods sit on the constructor PROTOTYPE, so
// every `new` yields an object whose calls land on the shared vi.fn refs — and each call
// records its `this`: that is how the cycle tests tell one façade's monitor from another's.
vi.mock('../task-indexer/QdrantHealthMonitor.js', () => {
    const startHealthCheck = vi.fn();
    const stopHealthCheck = vi.fn();
    const getCollectionStatus = vi.fn();
    function MockQdrantHealthMonitor() {}
    MockQdrantHealthMonitor.prototype.startHealthCheck = startHealthCheck;
    MockQdrantHealthMonitor.prototype.stopHealthCheck = stopHealthCheck;
    MockQdrantHealthMonitor.prototype.getCollectionStatus = getCollectionStatus;
    return {
        QdrantHealthMonitor: MockQdrantHealthMonitor,
        logNetworkMetrics: vi.fn(),
        __mocks: { startHealthCheck, stopHealthCheck, getCollectionStatus },
    };
});

// Both detectors are reached through a dynamic import inside indexTask(); vi.mock
// intercepts those too.
vi.mock('../../utils/roo-storage-detector.js', () => ({
    RooStorageDetector: { detectStorageLocations: vi.fn() },
}));
vi.mock('../../utils/claude-storage-detector.js', () => ({
    ClaudeStorageDetector: { detectStorageLocations: vi.fn() },
}));

import { TaskIndexer } from '../task-indexer.js';
import {
    indexTask as indexTaskVector,
    countPointsByHostOs as countPointsByHostOsVector,
    updateSkeletonIndexTimestamp as updateSkeletonIndexTimestampVector,
} from '../task-indexer/VectorIndexer.js';
import { __mocks as healthMonitor } from '../task-indexer/QdrantHealthMonitor.js';
import { RooStorageDetector } from '../../utils/roo-storage-detector.js';
import { ClaudeStorageDetector } from '../../utils/claude-storage-detector.js';

const FAKE_POINTS = [{ id: 'p1', vector: [0.1], payload: {} }] as any;

/** The error a call rejected with, or null when it resolved. */
const rejectionOf = (p: Promise<unknown>): Promise<unknown> => p.then(() => null, (e: unknown) => e);

describe('TaskIndexer façade — behaviour (ms#201)', () => {
    let indexer: TaskIndexer;
    let tmpDir: string;
    let errSpy: ReturnType<typeof vi.spyOn>;

    beforeEach(async () => {
        // indexTask logs before rethrowing — silence the noise, the log line itself is
        // asserted in tests/unit/services/task-indexer.test.ts.
        errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
        tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ti-facade-'));
        indexer = new TaskIndexer();
    });

    afterEach(async () => {
        errSpy.mockRestore();
        await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    });

    describe('indexTask — the error the caller receives', () => {
        test('a task absent from every location rejects with the structured TASK_NOT_FOUND, carrying what was searched', async () => {
            const locations = [path.join(tmpDir, 'roo-a'), path.join(tmpDir, 'roo-b')];
            vi.mocked(RooStorageDetector.detectStorageLocations).mockResolvedValue(locations);

            const err = await rejectionOf(indexer.indexTask('missing-task'));

            // Callers dispatch on the code, not on the message text.
            expect(err).toBeInstanceOf(StateManagerError);
            const notFound = err as StateManagerError;
            expect(notFound.code).toBe('TASK_NOT_FOUND');
            expect(notFound.service).toBe('TaskIndexer');
            expect(notFound.message).toBe('Task missing-task not found in any storage location');
            expect(notFound.details).toEqual({ taskId: 'missing-task', searchedLocations: locations });

            // Nothing was indexed, so nothing was stamped as indexed.
            expect(indexTaskVector).not.toHaveBeenCalled();
            expect(updateSkeletonIndexTimestampVector).not.toHaveBeenCalled();
        });

        test('a Claude Code session absent from every project rejects with the same code, carrying the bare taskId', async () => {
            vi.mocked(ClaudeStorageDetector.detectStorageLocations).mockResolvedValue([
                { projectPath: path.join(tmpDir, 'proj-a') } as any,
            ]);
            const taskId = `claude-${path.basename(tmpDir)}--no-such-session`;

            const err = await rejectionOf(indexer.indexTask(taskId, 'claude-code'));

            expect(err).toBeInstanceOf(StateManagerError);
            const notFound = err as StateManagerError;
            expect(notFound.code).toBe('TASK_NOT_FOUND');
            expect(notFound.service).toBe('TaskIndexer');
            expect(notFound.message).toBe(`Claude Code session ${taskId} not found`);
            expect(notFound.details).toEqual({ taskId });
            expect(indexTaskVector).not.toHaveBeenCalled();
        });

        test('a storage-detection failure is reported as itself, never as TASK_NOT_FOUND', async () => {
            const detectionFailure = new StateManagerError('No Roo storage found', 'NO_STORAGE_FOUND', 'RooStorageDetector');
            vi.mocked(RooStorageDetector.detectStorageLocations).mockRejectedValue(detectionFailure);

            const err = await rejectionOf(indexer.indexTask('task-1'));

            // A seat without storage is a configuration problem, not a missing task: a
            // caller that dead-letters on TASK_NOT_FOUND must not be shown one. Same
            // principle as #4352 (an indexing error must not read as "not found").
            expect(err).toBe(detectionFailure);
            expect(indexTaskVector).not.toHaveBeenCalled();
            expect(updateSkeletonIndexTimestampVector).not.toHaveBeenCalled();
        });
    });

    describe('indexTask — where the skeleton timestamp is stamped', () => {
        test('stamps the location that holds the task, after indexing it, and stops searching there', async () => {
            const first = path.join(tmpDir, 'roo-first'); // holds nothing for this task
            const holder = path.join(tmpDir, 'roo-holder'); // holds tasks/task-42
            const later = path.join(tmpDir, 'roo-later'); // also holds it — must not be reached
            await fs.mkdir(path.join(first, 'tasks', 'other-task'), { recursive: true });
            await fs.mkdir(path.join(holder, 'tasks', 'task-42'), { recursive: true });
            await fs.mkdir(path.join(later, 'tasks', 'task-42'), { recursive: true });
            vi.mocked(RooStorageDetector.detectStorageLocations).mockResolvedValue([first, holder, later]);
            vi.mocked(indexTaskVector).mockResolvedValue(FAKE_POINTS);

            const points = await indexer.indexTask('task-42');

            expect(points).toBe(FAKE_POINTS);
            // Indexed exactly once, from the location that holds the task.
            expect(indexTaskVector).toHaveBeenCalledTimes(1);
            expect(indexTaskVector).toHaveBeenCalledWith(
                'task-42', path.join(holder, 'tasks', 'task-42'), 'roo', undefined, undefined
            );
            // The stamp names the storage LOCATION (the skeleton lives under
            // <location>/.skeletons/), not the task directory and not the first location probed.
            expect(updateSkeletonIndexTimestampVector).toHaveBeenCalledTimes(1);
            expect(updateSkeletonIndexTimestampVector).toHaveBeenCalledWith('task-42', holder);
            // Indexing first, stamp second: a stamp written before the points would mark a
            // task as indexed that is not.
            expect(indexTaskVector.mock.invocationCallOrder[0])
                .toBeLessThan(updateSkeletonIndexTimestampVector.mock.invocationCallOrder[0]);
        });
    });

    describe('countPointsByHostOs — the null contract (#4928)', () => {
        test.each([
            ['null — no per-host number for this collection', null],
            ['0 — a real count of zero', 0],
        ])('hands the vector layer\'s answer (%s) to the caller untouched', async (_label, answer) => {
            vi.mocked(countPointsByHostOsVector).mockResolvedValue(answer);

            // `null` means "do not compare"; coercing it to 0 would read as an empty host,
            // and coercing a real 0 to null would hide one.
            await expect(indexer.countPointsByHostOs('linux')).resolves.toBe(answer);
            expect(countPointsByHostOsVector).toHaveBeenCalledWith('linux');
        });
    });

    describe('startHealthCheck / stopHealthCheck — the cycle', () => {
        test('a start/stop cycle drives the façade\'s monitor in order, with no argument', () => {
            indexer.startHealthCheck();
            indexer.stopHealthCheck();
            indexer.startHealthCheck();
            indexer.stopHealthCheck();

            expect(healthMonitor.startHealthCheck).toHaveBeenCalledTimes(2);
            expect(healthMonitor.stopHealthCheck).toHaveBeenCalledTimes(2);
            expect(healthMonitor.startHealthCheck).toHaveBeenLastCalledWith();
            expect(healthMonitor.stopHealthCheck).toHaveBeenLastCalledWith();

            // Alternating start → stop → start → stop.
            const calls: Array<[string, number]> = [
                ...healthMonitor.startHealthCheck.mock.invocationCallOrder.map((o): [string, number] => ['start', o]),
                ...healthMonitor.stopHealthCheck.mock.invocationCallOrder.map((o): [string, number] => ['stop', o]),
            ];
            const cycle = calls.sort((a, b) => a[1] - b[1]).map(([name]) => name);
            expect(cycle).toEqual(['start', 'stop', 'start', 'stop']);

            // Every call lands on ONE monitor: a stop that reached a fresh monitor would
            // leave the periodic check of the first one running.
            const monitors = new Set([
                ...healthMonitor.startHealthCheck.mock.contexts,
                ...healthMonitor.stopHealthCheck.mock.contexts,
            ]);
            expect(monitors.size).toBe(1);
        });

        test('one façade\'s stop does not reach another façade\'s monitor', () => {
            const other = new TaskIndexer();
            indexer.startHealthCheck();
            other.startHealthCheck();
            indexer.stopHealthCheck();

            const driven = healthMonitor.startHealthCheck.mock.contexts;
            const stopped = healthMonitor.stopHealthCheck.mock.contexts[0];
            // Its own monitor: started, then stopped.
            expect(driven[0]).toBe(stopped);
            // The other façade's monitor was started and is left running: a façade that
            // stopped a shared monitor would kill a check it never started.
            expect(driven[1]).not.toBe(stopped);
        });
    });
});
