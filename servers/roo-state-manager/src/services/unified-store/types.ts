/**
 * Seat adapter for `@vibesync/core/services/unified-store/types` (#4886 S2
 * grain 8).
 *
 * The PG row contracts of the unified store moved to the shared package — they
 * are the storage surface both servers read, not a conversation-only concern.
 * Their only dependency (`types/conversation`) travelled in the same grain, so
 * the package stays closed. This file is a pure re-export and every import site
 * keeps its historical path (`services/unified-store/types.js`).
 *
 * `export *` — not `export type *` — because the module also exports the
 * runtime sentinel `PINNED_TAG` used by the dashboard/store predicates.
 */
export * from '@vibesync/core/services/unified-store/types';
