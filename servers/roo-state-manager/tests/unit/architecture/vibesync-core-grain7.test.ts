/**
 * #4886 S2 grain 7 — `services/openai` (and its closure: `chat-key`,
 * `chat-key-refresh`, `embedding-endpoints`, `host-env-snapshot`) is published by
 * `@vibesync/core`.
 *
 * THE CONTRACT:
 *   - the trunk exports the moved factories/helpers from the package surface, so a
 *     second server can build embedding and chat clients without this seat;
 *   - the seat adapters left at the historical paths re-export the very same
 *     functions (one definition, no shadow copy), including the default export
 *     `getOpenAIClient` that `export *` alone would drop;
 *   - the ONE seat-specific fact travels through the seam: the rotation-aware
 *     refresh must resolve THIS seat's `.env` (the seat package root), never the
 *     package root it now lives in — otherwise a key rotation would silently stop
 *     being picked up (#4095 regression).
 *
 * Red before this grain: `@vibesync/core/services/openai` does not exist (the
 * modules live under the server). Green after: the package exports them, the
 * adapters are identity-equal, and the `.env` root resolves to the seat.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import seatDefault, * as seat from '../../../src/services/openai.js';
import coreDefault, * as core from '@vibesync/core/services/openai';
import * as seatChatKey from '../../../src/services/chat-key.js';
import * as coreChatKey from '@vibesync/core/services/chat-key';
import * as seatRefresh from '../../../src/services/chat-key-refresh.js';
import * as coreRefresh from '@vibesync/core/services/chat-key-refresh';
import * as seatEndpoints from '../../../src/services/embedding-endpoints.js';
import * as coreEndpoints from '@vibesync/core/services/embedding-endpoints';
import * as seatHostEnv from '../../../src/services/host-env-snapshot.js';
import * as coreHostEnv from '@vibesync/core/services/host-env-snapshot';

const SEAT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

describe('#4886 S2 grain 7 — openai client factories live in @vibesync/core', () => {
  it('exposes the moved factories from the package surface', () => {
    const exported = core as unknown as Record<string, unknown>;
    for (const name of [
      'getEmbeddingModel',
      'getEmbeddingDimensions',
      'getEmbeddingQueryClient',
      'getChatOpenAIClient',
      'getLLMModelId',
      'getFallbackLLMModelId',
      'getFallbackChatOpenAIClient',
      'resetFallbackChatOpenAIClient',
      'resetChatOpenAIClient',
      'resetEmbeddingOpenAIClient',
      'probeChatKeyState',
    ]) {
      expect(typeof exported[name], name).toBe('function');
    }
    expect(typeof coreDefault, 'default export (getOpenAIClient)').toBe('function');
  });

  it('exposes the closure: chat key, refresh, endpoints, host env snapshot', () => {
    expect(typeof coreChatKey.resolveChatApiKey).toBe('function');
    for (const name of [
      'CHAT_ENV_KEYS',
      'resolveChatEnvPath',
      'setChatEnvRoot',
      'refreshChatKeyEnvIfChanged',
      'setChatEnvPathForTest',
    ]) {
      expect((coreRefresh as unknown as Record<string, unknown>)[name], name).toBeDefined();
    }
    for (const name of [
      'getEmbeddingEndpointPlan',
      'getEmbeddingClientTimeoutMs',
      'createEmbeddingFailoverFetch',
      'withoutExplicitContentLength',
      'parseEmbeddingEndpoints',
      'getCanonicalEmbeddingBaseUrl',
      'EmbeddingEndpointsUnavailableError',
    ]) {
      expect((coreEndpoints as unknown as Record<string, unknown>)[name], name).toBeDefined();
    }
    expect(coreHostEnv.HOST_ENV_KEYS_VAR).toBe('RSM_HOST_ENV_KEYS');
    for (const name of ['captureHostEnvKeys', 'applyEnvFileForNonHostKeys', 'getHostEnvKeys']) {
      expect(typeof (coreHostEnv as unknown as Record<string, unknown>)[name], name).toBe('function');
    }
  });

  it('the seat adapters re-export the same functions (no divergent copy)', () => {
    expect(seat.getChatOpenAIClient).toBe(core.getChatOpenAIClient);
    expect(seat.getEmbeddingQueryClient).toBe(core.getEmbeddingQueryClient);
    expect(seat.getFallbackChatOpenAIClient).toBe(core.getFallbackChatOpenAIClient);
    expect(seat.resetChatOpenAIClient).toBe(core.resetChatOpenAIClient);
    expect(seat.probeChatKeyState).toBe(core.probeChatKeyState);
    expect(seatDefault).toBe(coreDefault);
    expect(seatChatKey.resolveChatApiKey).toBe(coreChatKey.resolveChatApiKey);
    expect(seatRefresh.refreshChatKeyEnvIfChanged).toBe(coreRefresh.refreshChatKeyEnvIfChanged);
    expect(seatRefresh.setChatEnvRoot).toBe(coreRefresh.setChatEnvRoot);
    expect(seatEndpoints.getEmbeddingEndpointPlan).toBe(coreEndpoints.getEmbeddingEndpointPlan);
    expect(seatEndpoints.createEmbeddingFailoverFetch).toBe(coreEndpoints.createEmbeddingFailoverFetch);
    expect(seatHostEnv.captureHostEnvKeys).toBe(coreHostEnv.captureHostEnvKeys);
    expect(seatHostEnv.getHostEnvKeys).toBe(coreHostEnv.getHostEnvKeys);
  });

  it('the refresh resolves the SEAT .env, not the package root', () => {
    // Importing any seat adapter above ran the seat's `setChatEnvRoot`, so the
    // trunk must now point at this server's package root — the same path it
    // computed for itself before the extraction.
    expect(coreRefresh.resolveChatEnvPath()).toBe(path.join(SEAT_ROOT, '.env'));
    expect(seatRefresh.resolveChatEnvPath()).toBe(path.join(SEAT_ROOT, '.env'));
    // And it must not be the package root, which carries no `.env`.
    expect(coreRefresh.resolveChatEnvPath()).not.toContain('vibesync-core');
  });
});
