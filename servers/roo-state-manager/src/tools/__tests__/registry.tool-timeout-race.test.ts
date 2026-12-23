/**
 * #2267 (via roo-extensions#5343, step 5) — the per-tool anti-hang race of registry.ts, played.
 *
 * Already pinned before this file:
 *   - the budgets (registry.test.ts, "#833 C3: getToolTimeoutMs — #2267 per-tool timeout contract");
 *   - the classifier that recognises the timeout text (tool-error-classes.test.ts);
 *   - the ordering of the OUTER per-call guard (packages/vibesync-core/tests/tool-timeouts.test.ts).
 * None of them makes a handler hang. The incident was a 22 h call: a handler that never settles.
 * These tests do exactly that, on faked timers (the smallest budget in the table is 60 s).
 *
 * Not covered here: the outer guard of src/index.ts — it lives in the server class, behind a live
 * transport. It is defence in depth behind the race tested below, not a substitute for it.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { registerCallToolHandler, getToolTimeoutMs } from '../registry.js';

// #1609: auto-heartbeat runs after every successful call and boots the RooSync service.
// Unrelated to #2267, and not something a unit test should start.
vi.mock('../../utils/auto-heartbeat.js', () => ({
    autoHeartbeat: vi.fn(async () => false),
    getAutoHeartbeatState: () => ({ lastHeartbeatAt: 0, lastBootResilienceRefreshAt: 0, isInitialized: false }),
}));

/** The only tool whose handler is injected into registerCallToolHandler — the one a test can make hang. */
const TOOL = 'touch_mcp_settings';

type CallHandler = (request: any) => Promise<any>;
type Outcome = { state: 'pending' | 'resolved' | 'rejected'; value: unknown };

/** Registers the call handler with `handle` behind TOOL; returns the handler the transport would call. */
function registerWith(handle: () => Promise<any>): CallHandler {
    const mockServer = { setRequestHandler: vi.fn() } as any;
    const mockState = {
        conversationCache: new Map(),
        qdrantIndexQueue: new Set(),
        isQdrantIndexingEnabled: false,
        xmlExporterService: {},
        exportConfigManager: {},
    } as any;
    registerCallToolHandler(mockServer, mockState, handle, async () => true, async () => {});
    return mockServer.setRequestHandler.mock.calls[0][1];
}

const REQUEST = { params: { name: TOOL, arguments: {} } };

/** Calls `handler` and records how it settles, without awaiting it (the hanging case never settles on its own). */
function track(handler: CallHandler, request: unknown = REQUEST): Outcome {
    const outcome: Outcome = { state: 'pending', value: undefined };
    handler(request).then(
        (value) => { outcome.state = 'resolved'; outcome.value = value; },
        (error) => { outcome.state = 'rejected'; outcome.value = error; },
    );
    return outcome;
}

describe('#2267 — per-tool anti-hang race (registry.ts)', () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it('a handler that never settles is rejected at its own budget — not before, not never', async () => {
        const budget = getToolTimeoutMs(TOOL);
        const handler = registerWith(() => new Promise<never>(() => {}));
        const outcome = track(handler);

        await vi.advanceTimersByTimeAsync(budget - 1);
        expect(outcome.state).toBe('pending');

        await vi.advanceTimersByTimeAsync(1);
        expect(outcome.state).toBe('rejected');
        expect(outcome.value).toBeInstanceOf(Error);
        expect((outcome.value as Error).message).toBe(
            `Tool "${TOOL}" timed out after ${budget / 1000}s — ` +
                'the work was NOT cancelled and may still be running in this host: re-read its state ' +
                'before calling again. Possible cause: a long write, a stuck GDrive read, a dead ' +
                'transport bridge, or an unresponsive Qdrant. See #2267.'
        );
    });

    it('a handler that settles inside the budget wins; the timer left behind cannot fail the call', async () => {
        const RESULT = { content: [{ type: 'text', text: 'ok' }] };
        const handler = registerWith(
            () => new Promise<any>((resolve) => setTimeout(() => resolve(RESULT), 1000)),
        );
        const outcome = track(handler);

        await vi.advanceTimersByTimeAsync(1000);
        expect(outcome.state).toBe('resolved');
        expect(outcome.value).toEqual(RESULT);

        // The race is over and its loser is still armed: firing it must surface nowhere.
        const unhandled: unknown[] = [];
        const listener = (reason: unknown) => { unhandled.push(reason); };
        process.on('unhandledRejection', listener);
        try {
            await vi.advanceTimersByTimeAsync(getToolTimeoutMs(TOOL));
            expect(unhandled).toEqual([]);
            expect(outcome.state).toBe('resolved');
            expect(outcome.value).toEqual(RESULT);
        } finally {
            process.off('unhandledRejection', listener);
        }
    });

    it('an ordinary failure is raised at once — the race does not hold it until the budget', async () => {
        const handler = registerWith(() => new Promise<never>(() => {}));
        const outcome = track(handler, { params: { name: 'no_such_tool', arguments: {} } });

        await vi.advanceTimersByTimeAsync(0);
        expect(outcome.state).toBe('rejected');
        expect((outcome.value as Error).message).toBe('Tool not found: no_such_tool');
    });
});
