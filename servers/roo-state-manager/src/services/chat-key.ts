/**
 * Seat adapter for `@vibesync/core/services/chat-key` (#4886 S2 grain 7).
 *
 * Pure re-export: the resolution order (VLLM_API_KEY_MEDIUM, then OPENAI_API_KEY,
 * never EMBEDDING_API_KEY) is domain-neutral and lives in the shared package.
 * Read at boot by `index.ts` for the startup banner.
 */
export * from '@vibesync/core/services/chat-key';
