/**
 * Windows leg of the CI config (roo-extensions#5348, option a).
 *
 * `vitest.config.ci.ts` is the config the Linux job runs (ubuntu-22.04); it
 * excludes the tests that need Windows PowerShell / APPDATA. The
 * `roo-state-manager-windows` job (.github/workflows/ci.yml, windows-latest)
 * runs THIS config — same setupFiles, same environment — with three differences:
 * - `include` is narrowed to WINDOWS_ONLY_TESTS (scripts/windows-only-tests.mjs);
 * - the CI exclusion of each of those files is lifted here, and only here:
 *   vitest.config.ci.ts keeps its entries, the Linux job keeps its behaviour;
 * - `exclude` keeps the hygiene entries only (the census classifier decides:
 *   node_modules, build, dist, backups, coverage, vitest-migration…). No declared
 *   exclusion of the CI or unit config is inherited: `include` is the six-file
 *   list, so an inherited glob matching a listed file could only shrink this
 *   leg, silently — a green job running fewer tests.
 *
 * Usage: npx vitest run --config vitest.config.ci.windows.ts
 *
 * The list, the CI exclude table, the justification registry and the workflow
 * job are tied together by tests/unit/ci-exclusion-justification.test.ts.
 */
import { defineConfig } from 'vitest/config';
import ciConfig from './vitest.config.ci.js';
import { WINDOWS_ONLY_TESTS } from './scripts/windows-only-tests.mjs';
import { isHygieneEntry } from './scripts/count-ci-exclusions.mjs';

export default defineConfig({
  ...ciConfig,
  test: {
    ...ciConfig.test,
    include: WINDOWS_ONLY_TESTS,
    exclude: (ciConfig.test?.exclude ?? []).filter(isHygieneEntry),
  },
});
