/**
 * No test runs when `vi.mock` has no effect.
 *
 * @module tests/setup/mocks-apply-guard
 *
 * WHY — typed `node d:/…/vitest.mjs run --root …`, vitest 3 starts normally and
 * ignores every `vi.mock`: the files are collected, the tests run, and the code
 * under test gets the real modules. Measured on ai-01, 2027-01-01: the
 * `applyConfig` suites, whose mocks stand between them and the repository,
 * overwrote `.roomodes` and `roo-config/model-configs.json` of the seat's main
 * clone with their fixtures, in a run that reported mostly green.
 *
 * Law on Windows, 20 launch forms: the mocks are lost when the entry is spelled
 * with a lower-case drive AND `--root` is given (8 of 8), whatever the cwd and
 * the case of `--root`; they apply in the 12 others, `npx` and `npm --prefix`
 * included.
 *
 * WHAT — asks the question itself instead of listing the forms: mocks a module
 * of its own, imports it, and throws when the real one came back. A setup file
 * that throws fails each test file before its first test, so nothing is written.
 *
 * SCOPE — first of `setupFiles` in every config that relies on mocks;
 * `vitest.config.eval-harness.ts` mocks nothing on purpose and does not list it.
 */
import { vi } from 'vitest';
import { MOCKS_APPLY } from './mocks-apply-canary.js';

vi.mock('./mocks-apply-canary.js', () => ({ MOCKS_APPLY: true }));

if (!MOCKS_APPLY) {
  throw new Error(
    'vi.mock has no effect in this run: the tests would reach the real files and services of this machine. ' +
      'Nothing was run. Launch from the package: `npx vitest run`, or `npm --prefix <package> run test:run -- <files>` ' +
      '— never `node d:/…/vitest.mjs … --root …`.',
  );
}
