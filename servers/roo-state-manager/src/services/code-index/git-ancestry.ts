/**
 * #5825 — seat adapter: the git ancestry of a checkout is a trunk helper
 * (`src/utils/git-ancestry.ts`) since #5232, because the vibesync side
 * (`tools/roosync/dashboard.ts`) resolves a path-named author workspace with
 * the same walk and must not import the code-index engine
 * (`tests/unit/tool-domain-boundary.test.ts`,
 * `tests/unit/architecture/vibesync-boundary.test.ts`).
 *
 * This path stays the conversations side's entry: its readers
 * (`collection-naming.ts`, `search-codebase.tool.ts`) and their tests keep
 * importing — and mocking — it as before. No logic here.
 */
export * from '../../utils/git-ancestry.js';
