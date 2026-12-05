/**
 * #4886 S2 grain 6 — `message-helpers` (and its transitive closure
 * `transport/caller-context`) is published by `@vibesync/core`.
 *
 * THE CONTRACT:
 *   - the trunk exports the moved helpers from the package surface, so a
 *     consumer can import them without the server;
 *   - the seat adapter left at the historical path re-exports the very same
 *     functions (one definition, no shadow copy) — in particular the
 *     AsyncLocalStorage carrying the per-request caller identity is a single
 *     module instance, which is what makes the HTTP transport's install
 *     visible to the identity helpers.
 *
 * Red before this grain: `@vibesync/core/utils/message-helpers` does not exist
 * (the module lives under the server). Green after: the package exports it and
 * the adapter is identity-equal to the package.
 */
import { describe, expect, it } from 'vitest';
import * as core from '@vibesync/core/utils/message-helpers';
import * as coreCaller from '@vibesync/core/transport/caller-context';
import * as seat from '../../../src/utils/message-helpers.js';
import * as seatCaller from '../../../src/transport/caller-context.js';

describe('#4886 S2 grain 6 — message-helpers lives in @vibesync/core', () => {
  it('exposes the moved helpers from the package surface', () => {
    const exported = core as unknown as Record<string, unknown>;
    for (const name of [
      'getLocalMachineId',
      'getLocalWorkspaceId',
      'getLocalFullId',
      'resolveMachineIdentity',
      'resolveWorkspaceIdentity',
      'resolveCallerIdentity',
      'assertStampsMachine',
      'parseMachineWorkspace',
      'canonicalMachineId',
      'canonicalizeFullId',
      'normalizeWorkspaceId',
      'matchesRecipient',
      'matchesMachineTarget',
      'isMachineWideTarget',
      'perReaderStatus',
      'formatDate',
      'formatDateFull',
      'getPriorityIcon',
      'getStatusIcon',
    ]) {
      expect(typeof exported[name], name).toBe('function');
    }
    expect(exported.TRUSTED_CALLER_IDS_ENV).toBe('ROOSYNC_TRUSTED_CALLER_IDS');
  });

  it('the seat adapters re-export the same functions (no divergent copy)', () => {
    expect(seat.getLocalMachineId).toBe(core.getLocalMachineId);
    expect(seat.resolveCallerIdentity).toBe(core.resolveCallerIdentity);
    expect(seat.matchesRecipient).toBe(core.matchesRecipient);
    expect(seatCaller.getCallerContext).toBe(coreCaller.getCallerContext);
    expect(seatCaller.runWithCallerContext).toBe(coreCaller.runWithCallerContext);
    expect(seatCaller.isHttpCaller).toBe(coreCaller.isHttpCaller);
  });
});
