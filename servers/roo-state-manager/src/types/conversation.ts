/**
 * Seat adapter for `@vibesync/core/types/conversation` (#4886 S2 grain 8).
 *
 * The conversation storage contracts moved to the shared package together with
 * their closure (`types/indexing`). Nothing seat-specific remained in this
 * module, so this file is a pure re-export: every import site keeps its
 * historical path (`types/conversation.js`) and the module has exactly one
 * definition (the package).
 *
 * `export *` — not `export type *` — because the module also carries runtime
 * error classes (`RooStorageError`, `ConversationNotFoundError`,
 * `InvalidStoragePathError`) that callers `instanceof`.
 */
export * from '@vibesync/core/types/conversation';
