/**
 * A test run must never resolve the seat's .env into ROOSYNC_SHARED_PATH.
 *
 * jest.setup.js isolates ROOSYNC_SHARED_PATH (#2592), but many suites end with
 * `delete process.env.ROOSYNC_SHARED_PATH`. The next getSharedStatePath() then fell
 * back to the seat's .env (#1628), which names the LIVE shared store, and the trunk
 * cached that value into process.env for the rest of the worker. Measured 30/11 on
 * ai-01: global.md on G: replaced by a dashboard.test.ts fixture ("# Seed persist").
 *
 * The .env is simulated through a mocked fs, as in shared-state-path.test.ts: the
 * proof holds on a runner without a real .env (CI) and touches no seat file.
 *
 * @module utils/__tests__/shared-state-path.dotenv-guard
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const SEAT_STORE = '/seat/live/store';

function mockSeatDotenv(): void {
    vi.doMock('fs', async () => {
        const actual = await vi.importActual('fs');
        return {
            ...actual,
            existsSync: () => true,
            readFileSync: () => `ROOSYNC_SHARED_PATH=${SEAT_STORE}\n`,
        };
    });
}

describe('shared-state-path: the #1628 .env fallback is off under the test setup', () => {
    const originalPath = process.env.ROOSYNC_SHARED_PATH;
    const originalFlag = process.env.ROOSYNC_DOTENV_FALLBACK;

    beforeEach(() => {
        vi.resetModules();
    });

    afterEach(() => {
        if (originalPath !== undefined) process.env.ROOSYNC_SHARED_PATH = originalPath;
        else delete process.env.ROOSYNC_SHARED_PATH;
        if (originalFlag !== undefined) process.env.ROOSYNC_DOTENV_FALLBACK = originalFlag;
        else delete process.env.ROOSYNC_DOTENV_FALLBACK;
        vi.doUnmock('fs');
        vi.restoreAllMocks();
    });

    test('the suite setup sets ROOSYNC_DOTENV_FALLBACK=0', () => {
        expect(originalFlag).toBe('0');
    });

    test('a deleted ROOSYNC_SHARED_PATH is not refilled from the seat .env', async () => {
        mockSeatDotenv();
        delete process.env.ROOSYNC_SHARED_PATH;

        const { getSharedStatePath } = await import('../shared-state-path.js');

        expect(() => getSharedStatePath()).toThrow(/ROOSYNC_SHARED_PATH/);
        // Nothing was cached either: the next caller does not inherit the seat's store.
        expect(process.env.ROOSYNC_SHARED_PATH).toBeUndefined();
    });

    test('production keeps the fallback: flag absent, the seat .env is served', async () => {
        mockSeatDotenv();
        delete process.env.ROOSYNC_SHARED_PATH;
        delete process.env.ROOSYNC_DOTENV_FALLBACK;

        const { getSharedStatePath } = await import('../shared-state-path.js');

        expect(getSharedStatePath()).toBe(SEAT_STORE);
    });
});
