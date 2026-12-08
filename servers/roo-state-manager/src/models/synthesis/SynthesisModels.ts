/**
 * Seat adapter for `@vibesync/core/models/synthesis/SynthesisModels` (#4886 S2
 * grain 8).
 *
 * The synthesis v3 contracts are pure type declarations with no imports of
 * their own, so they were the cleanest seed of this grain. The shared package
 * owns the single definition; this file is a pure re-export and every import
 * site keeps its historical path (`models/synthesis/SynthesisModels.js`).
 *
 * The module carries types only — no runtime value — so `export *` and
 * `export type *` would emit the same surface; `export *` is kept for
 * uniformity with the other adapters of this grain.
 */
export * from '@vibesync/core/models/synthesis/SynthesisModels';
