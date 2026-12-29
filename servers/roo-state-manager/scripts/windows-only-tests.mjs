// No shebang on purpose: the Windows CI config and the justification guard import this file.
/**
 * Test files the Linux CI job excludes and the windows-latest job runs instead
 * (roo-extensions#5348, option a).
 *
 * Read by:
 *   - vitest.config.ci.windows.ts — the `include` of the Windows leg of the CI;
 *   - tests/unit/ci-exclusion-justification.test.ts — which turns CI red when this
 *     list, the exclude table of vitest.config.ci.ts, the justification registry
 *     and the workflow job no longer say the same thing.
 *
 * Every entry stays an active exclusion of vitest.config.ci.ts: a file that comes
 * to pass on ubuntu-22.04 leaves BOTH lists (and its registry row).
 */
export const WINDOWS_ONLY_TESTS = [
  'src/services/__tests__/PowerShellExecutor.test.ts',
  'tests/unit/services/PowerShellExecutor.test.ts',
  'tests/unit/services/powershell-executor.test.ts',
  'tests/unit/services/InventoryCollector.test.ts',
  'tests/unit/services/InventoryCollectorWrapper.test.ts',
  'src/tools/roosync/__tests__/inventory.integration.test.ts',
  // #5876 : le test pose une ACL Windows réelle (`icacls`) et relit les droits
  // du `.env` après l'écriture — un job ubuntu ne peut ni la poser ni la lire.
  'src/services/__tests__/cascade-env-file.windows-acl.test.ts',
];
