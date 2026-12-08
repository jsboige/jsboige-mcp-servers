/**
 * Seat adapter for `@vibesync/core/types/indexing` (#4886 S2 grain 8).
 *
 * The indexing checkpoint contracts and their env-tunable defaults moved to the
 * shared package, which now owns the single definition. Nothing seat-specific
 * remained here, so this file is a pure re-export: every import site keeps its
 * historical path (`types/indexing.js`).
 *
 * `export *` — not `export type *` — because the module carries runtime values
 * (`INDEX_VERSION_CURRENT`, the retry/backoff constants, and the
 * `getReindexChangedAfterMs` / `isStuckRetry` / `isProgressAwareRetryEnabled`
 * helpers) that callers evaluate, not just reference as types.
 */
export * from '@vibesync/core/types/indexing';
