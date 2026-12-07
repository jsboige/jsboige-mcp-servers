/**
 * #4886 S2 grain 8 — `services/unified-store/types` and its closure
 * (`types/conversation`, `types/indexing`) plus `models/synthesis/SynthesisModels`
 * are published by `@vibesync/core`.
 *
 * THE CONTRACT:
 *   - the trunk exports the moved contracts and their runtime values (storage
 *     error classes, indexing constants/helpers, the `PINNED_TAG` sentinel), so a
 *     second server can speak the same storage and indexing vocabulary without
 *     this seat;
 *   - the seat adapters left at the four historical paths re-export the very same
 *     bindings (one definition, no shadow copy) — `export *`, never
 *     `export type *`, because callers `instanceof` the error classes and
 *     evaluate the helpers;
 *   - the `src/types/index.ts` barrel keeps serving the conversation error
 *     classes through those adapters, so no import site had to be rewritten.
 *
 * Red before this grain: `@vibesync/core/types/conversation` (and the three
 * siblings) do not exist. Green after: the package exposes them and the four
 * adapters are identity-equal.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import * as seatConv from '../../../src/types/conversation.js';
import * as coreConv from '@vibesync/core/types/conversation';
import * as seatIdx from '../../../src/types/indexing.js';
import * as coreIdx from '@vibesync/core/types/indexing';
import * as seatStore from '../../../src/services/unified-store/types.js';
import * as coreStore from '@vibesync/core/services/unified-store/types';
import * as seatSynth from '../../../src/models/synthesis/SynthesisModels.js';
import * as coreSynth from '@vibesync/core/models/synthesis/SynthesisModels';
import * as typesBarrel from '../../../src/types/index.js';

const SEAT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

describe('#4886 S2 grain 8 — the type contracts live in @vibesync/core', () => {
  it('exposes the storage error classes from the package surface', () => {
    const exported = coreConv as unknown as Record<string, unknown>;
    for (const name of ['RooStorageError', 'ConversationNotFoundError', 'InvalidStoragePathError']) {
      expect(typeof exported[name], name).toBe('function');
    }
    // The taxonomy still holds inside the package: the specific errors derive
    // from the root one, which is what callers catch.
    expect(new coreConv.ConversationNotFoundError('x')).toBeInstanceOf(coreConv.RooStorageError);
    expect(new coreConv.InvalidStoragePathError('x')).toBeInstanceOf(coreConv.RooStorageError);
  });

  it('exposes the indexing constants and helpers the seat evaluates', () => {
    expect(coreIdx.INDEX_VERSION_CURRENT).toBe('1.2');
    expect(coreIdx.DEFAULT_REINDEX_TTL_HOURS).toBe(168);
    expect(coreIdx.MAX_RETRY_ATTEMPTS).toBe(3);
    for (const name of [
      'getReindexChangedAfterMs',
      'getFailedRearmCooldownMs',
      'isProgressAwareRetryEnabled',
      'isStuckRetry',
    ]) {
      expect(typeof (coreIdx as unknown as Record<string, unknown>)[name], name).toBe('function');
    }
  });

  it('exposes the unified-store contracts and the PINNED sentinel', () => {
    expect(coreStore.PINNED_TAG).toBe('PINNED');
  });

  it('the seat adapters re-export the same bindings (no divergent copy)', () => {
    expect(seatConv.RooStorageError).toBe(coreConv.RooStorageError);
    expect(seatConv.ConversationNotFoundError).toBe(coreConv.ConversationNotFoundError);
    expect(seatConv.InvalidStoragePathError).toBe(coreConv.InvalidStoragePathError);
    expect(seatIdx.INDEX_VERSION_CURRENT).toBe(coreIdx.INDEX_VERSION_CURRENT);
    expect(seatIdx.getReindexChangedAfterMs).toBe(coreIdx.getReindexChangedAfterMs);
    expect(seatIdx.isStuckRetry).toBe(coreIdx.isStuckRetry);
    expect(seatStore.PINNED_TAG).toBe(coreStore.PINNED_TAG);
    expect(Object.keys(seatSynth).sort()).toEqual(Object.keys(coreSynth).sort());
  });

  it('the types barrel still serves the conversation error classes', () => {
    expect(typesBarrel.RooStorageError).toBe(coreConv.RooStorageError);
    expect(typesBarrel.ConversationNotFoundError).toBe(coreConv.ConversationNotFoundError);
  });

  it('the four historical paths are pure adapters, not copies', () => {
    const adapters: Array<[string, string]> = [
      ['src/types/conversation.ts', '@vibesync/core/types/conversation'],
      ['src/types/indexing.ts', '@vibesync/core/types/indexing'],
      ['src/services/unified-store/types.ts', '@vibesync/core/services/unified-store/types'],
      ['src/models/synthesis/SynthesisModels.ts', '@vibesync/core/models/synthesis/SynthesisModels'],
    ];
    for (const [file, specifier] of adapters) {
      const source = readFileSync(path.join(SEAT_ROOT, file), 'utf8');
      expect(source, file).toContain(`export * from '${specifier}'`);
      // A declaration left behind would be the shadow copy this grain forbids.
      expect(source, file).not.toMatch(/^export (class|const|function|interface|type) /m);
    }
  });
});
