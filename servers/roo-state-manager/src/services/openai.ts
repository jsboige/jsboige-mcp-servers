/**
 * Seat adapter for `@vibesync/core/services/openai` (#4886 S2 grain 7).
 *
 * The embedding/chat client factories and their singletons moved to the shared
 * package, together with their closure (`chat-key`, `chat-key-refresh`,
 * `embedding-endpoints`, `host-env-snapshot`). Every import site keeps its
 * historical path (`services/openai.js`) and gets the trunk through here, so the
 * module has exactly one definition.
 *
 * The side-effect import is load-bearing: `chat-key-refresh` reads the seat's
 * `.env`, and it can no longer find that path from inside the package. Importing
 * the seat adapter here configures the trunk with THIS seat's package root before
 * any consumer — whichever module it reached first — can call a getter.
 *
 * The default export is re-stated because `export *` does not carry one, and
 * `getOpenAIClient` is imported as a default by the task indexer and the eval
 * harness.
 */
import './chat-key-refresh.js';

export * from '@vibesync/core/services/openai';
export { default } from '@vibesync/core/services/openai';
