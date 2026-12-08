/**
 * Domain-neutral contracts and utilities shared by the VibeSync servers (#2190).
 *
 * `known-value-masker` is intentionally not re-exported here: `secret-redaction`
 * already re-exports its two public functions, and a second star export of the
 * same names would make them ambiguous at this barrel.
 */
export * from './types/errors.js';
export * from './utils/int-validator.js';
export * from './utils/server-capabilities.js';
export * from './utils/secret-redaction.js';
export * from './config/tool-timeouts.js';
export * from './config/server-config.js';
export * from './utils/logger.js';
export * from './services/unified-store/pg-flags.js';
export * from './services/unified-store/pg-backfill-marker.js';
export * from './services/unified-store/pg-read-gates.js';
export * from './utils/shared-state-path.js';
export * from './services/chat-key.js';
export * from './services/host-env-snapshot.js';
export * from './services/embedding-endpoints.js';
export * from './utils/message-helpers.js';
export * from './transport/caller-context.js';
// `services/openai` and `services/chat-key-refresh` are deliberately NOT
// re-exported here (#4886 S2 grain 7): importing them pulls the OpenAI SDK into
// every barrel consumer, and the refresh module stats a `.env` at load. Both are
// reachable through their subpath (`@vibesync/core/services/openai`), which is how
// the seat adapters consume them.
//
// `types/conversation`, `types/indexing`, `services/unified-store/types` and
// `models/synthesis/SynthesisModels` are also subpath-only (#4886 S2 grain 8).
// They carry the storage, indexing and synthesis vocabulary rather than shared
// utilities; the seat adapters import them by subpath, so adding them here would
// only widen every barrel consumer's type surface.