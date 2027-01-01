/**
 * `tests/setup/mocks-apply-guard.ts`: a run whose `vi.mock` has no effect stops before its first test.
 *
 * - the canary is mocked by the guard alone: reading `true` here proves the guard
 *   is in force in the config that runs this file (default, unit, ci);
 * - a tripwire covers the configs that do not run it;
 * - on Windows, a child run typed in the form that loses the mocks.
 */
import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MOCKS_APPLY } from '../setup/mocks-apply-canary.js';

const packageDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const IN_CHILD = process.env.MOCKS_APPLY_GUARD_CHILD === '1';

describe('mocks-apply-guard', () => {
  it('is in force in this run', () => {
    expect(MOCKS_APPLY).toBe(true);
  });

  // The child runs the test above, which fails when the mocks are lost: the only
  // two outcomes accepted are "the guard refused" and "the mocks apply after all"
  // (a `node_modules` reached through a junction, a vitest that no longer splits).
  it.skipIf(process.platform !== 'win32' || IN_CHILD)('refuses a run typed `node d:/…/vitest.mjs … --root …`', () => {
    const entry = path.join(path.dirname(createRequire(import.meta.url).resolve('vitest/package.json')), 'vitest.mjs');
    const lower = (p: string): string => p[0].toLowerCase() + p.slice(1);
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(VITEST|TINYPOOL)/.test(key)));
    const child = spawnSync(
      process.execPath,
      [
        lower(entry),
        'run',
        '--config',
        lower(path.join(packageDir, 'vitest.config.unit.ts')),
        '--root',
        lower(packageDir),
        'tests/unit/mocks-apply-guard.test.ts',
      ],
      { cwd: realpathSync(packageDir), encoding: 'utf8', timeout: 60_000, env: { ...env, MOCKS_APPLY_GUARD_CHILD: '1' } },
    );
    const output = `${child.stdout}${child.stderr}`;
    expect(output).not.toContain('AssertionError');
    if (child.status !== 0) expect(output).toContain('vi.mock has no effect in this run');
  }, 90_000);
});

describe('vitest configs list the guard first', () => {
  const GUARD = "'./tests/setup/mocks-apply-guard.ts'";
  /** Mocks nothing on purpose: its tests talk to the live services. */
  const WITHOUT_MOCKS = 'vitest.config.eval-harness.ts';

  const setupLists = readdirSync(packageDir)
    .filter((name) => /^vitest\.config(\.[a-z-]+)*\.ts$/.test(name) && name !== WITHOUT_MOCKS)
    .flatMap((name) =>
      [...readFileSync(path.join(packageDir, name), 'utf8').matchAll(/^\s*setupFiles:\s*(.*)$/gm)].map(
        (match): [string, string] => [name, match[1]],
      ),
    );

  it('is not vacuous: the three base configs declare their setup files', () => {
    expect([...new Set(setupLists.map(([name]) => name))].sort()).toEqual([
      'vitest.config.integration.ts',
      'vitest.config.ts',
      'vitest.config.unit.ts',
    ]);
  });

  it.each(setupLists)('%s: %s', (_name, list) => {
    expect(list.startsWith(`[${GUARD}, `)).toBe(true);
  });
});
