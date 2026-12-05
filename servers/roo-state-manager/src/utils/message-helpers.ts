/**
 * Seat adapter for `@vibesync/core/utils/message-helpers` (#4886 S2 grain 6).
 *
 * The trunk owns the identity resolution (machine / workspace, provenance,
 * `as` trust gate), the recipient predicates and the message formatting —
 * nothing seat-specific remains in this module, so this file is a pure
 * re-export. Every import site keeps its historical path, and the module has
 * exactly one definition (the package).
 */
export * from '@vibesync/core/utils/message-helpers';
