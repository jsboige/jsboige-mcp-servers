/**
 * Contracts of `config/server-config` (#4886 S2 grain 5).
 *
 * The server adapter's own test file (`src/config/__tests__/server-config.test.ts`)
 * keeps asserting the values through the old path. What is locked here is what
 * the trunk alone owns: the descriptor is built from the version it is GIVEN,
 * and the two env-derived members read the environment.
 */

import { describe, test, expect, afterEach, vi } from 'vitest';
import {
    SERVER_NAME,
    createServerConfig,
    CACHE_CONFIG,
    INDEXING_CONFIG,
    OUTPUT_CONFIG,
    ANTI_LEAK_CONFIG,
} from '../src/config/server-config.js';

describe('createServerConfig', () => {
    test('takes the name from the trunk and the version from its argument', () => {
        const config = createServerConfig('1.2.3');
        expect(config.name).toBe(SERVER_NAME);
        expect(config.version).toBe('1.2.3');
    });

    test('declares the tools capability and no other', () => {
        const config = createServerConfig('0.0.0');
        expect(config.capabilities).toEqual({ tools: {} });
        expect(config.capabilities.resources).toBeUndefined();
    });

    test('returns a fresh object per call', () => {
        expect(createServerConfig('1.0.0')).not.toBe(createServerConfig('1.0.0'));
    });

    test('does not read the environment for the version', () => {
        vi.stubEnv('npm_package_version', '9.9.9');
        expect(createServerConfig('1.0.0').version).toBe('1.0.0');
    });
});

describe('server config tables', () => {
    afterEach(() => {
        vi.unstubAllEnvs();
    });

    test('EMBEDDING_MODEL reads the environment on every access', () => {
        vi.stubEnv('EMBEDDING_MODEL', 'trunk-model');
        expect(INDEXING_CONFIG.EMBEDDING_MODEL).toBe('trunk-model');
        vi.stubEnv('EMBEDDING_MODEL', '');
        expect(INDEXING_CONFIG.EMBEDDING_MODEL).toBe('text-embedding-3-small');
    });

    test('the four tables carry their documented values', () => {
        expect(CACHE_CONFIG.MAX_CACHE_SIZE).toBe(1000);
        expect(CACHE_CONFIG.CACHE_TTL_MS).toBe(3600000);
        expect(typeof CACHE_CONFIG.DEFAULT_WORKSPACE).toBe('string');
        expect(INDEXING_CONFIG.MAX_CONCURRENT_REQUESTS).toBe(5);
        expect(INDEXING_CONFIG.BATCH_SIZE).toBe(50);
        expect(OUTPUT_CONFIG.MAX_OUTPUT_LENGTH).toBe(300000);
        expect(OUTPUT_CONFIG.SKELETON_CACHE_DIR_NAME).toBe('.skeletons');
        expect(ANTI_LEAK_CONFIG).toEqual({
            CONSISTENCY_CHECK_INTERVAL: 86400000,
            MIN_REINDEX_INTERVAL: 14400000,
            MAX_BACKGROUND_INTERVAL: 300000,
        });
    });

    test('the tables are the ones the barrel exports', async () => {
        const barrel = await import('../src/index.js');
        expect(barrel.CACHE_CONFIG).toBe(CACHE_CONFIG);
        expect(barrel.SERVER_NAME).toBe(SERVER_NAME);
    });
});
