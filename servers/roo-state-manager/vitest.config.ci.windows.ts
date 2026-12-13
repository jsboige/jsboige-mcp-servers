/**
 * Windows leg of the CI config (roo-extensions#5348, option a).
 *
 * `vitest.config.ci.ts` is the config the Linux job runs (ubuntu-22.04); it
 * excludes the tests that need Windows PowerShell / APPDATA. The
 * `roo-state-manager-windows` job (.github/workflows/ci.yml, windows-latest)
 * runs THIS config: the CI config — same setupFiles, same environment — with
 * two differences:
 * - `include` is narrowed to WINDOWS_ONLY_TESTS (scripts/windows-only-tests.mjs);
 * - the CI exclusion of each of those files is lifted here, and only here:
 *   vitest.config.ci.ts keeps its entries, the Linux job keeps its behaviour.
 *
 * Usage: npx vitest run --config vitest.config.ci.windows.ts
 *
 * The list, the CI exclude table, the justification registry and the workflow
 * job are tied together by tests/unit/ci-exclusion-justification.test.ts.
 */
import { defineConfig } from 'vitest/config';
import ciConfig from './vitest.config.ci.js';
import { WINDOWS_ONLY_TESTS } from './scripts/windows-only-tests.mjs';

export default defineConfig({
  ...ciConfig,
  test: {
    ...ciConfig.test,
    include: WINDOWS_ONLY_TESTS,
    exclude: (ciConfig.test?.exclude ?? []).filter((entry) => !WINDOWS_ONLY_TESTS.includes(entry)),
  },
});
