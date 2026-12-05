/**
 * Seat adapter for `@vibesync/core/services/host-env-snapshot` (#4886 S2 grain 7).
 *
 * Pure re-export, and deliberately still a separate module in the seat: `index.ts`
 * imports it statically at boot, before dotenv, and `config-reload` reads it — the
 * trunk module it re-exports has no imports of its own, so the boot path is unchanged.
 */
export * from '@vibesync/core/services/host-env-snapshot';
