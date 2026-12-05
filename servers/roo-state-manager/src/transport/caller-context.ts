/**
 * Seat adapter for `@vibesync/core/transport/caller-context` (#4886 S2 grain 6).
 *
 * The AsyncLocalStorage that carries the per-request caller identity moved with
 * `message-helpers`, its only reader. One instance must serve both sides: the
 * HTTP transport installs the context through this adapter, and the trunk reads
 * it directly — both resolve to the same package module, so the install is
 * visible to `getLocalMachineId` / `getLocalWorkspaceId`.
 */
export * from '@vibesync/core/transport/caller-context';
