/**
 * Canonical working directory for every vitest run (roo-extensions#5318).
 *
 * @module tests/setup/canonical-cwd
 *
 * WHY — `npm --prefix d:/...` keeps the typed drive-letter case in
 * `process.cwd()`, while every path that crosses a reparse point (a worktree's
 * `node_modules` junction) is canonical (`D:`). The worker then loads `vitest`
 * under two URLs that differ only in that letter. `@vitest/runner` keeps its
 * state at module level (`dist/chunk-hooks.js`: `let runner`), so the copy the
 * setup files see is never initialised and `beforeAll` throws "Vitest failed to
 * find the runner".
 *
 * WHAT — re-spells the cwd in its canonical form, on the SAME drive only: the
 * directory does not change and neither does the drive, so drive-relative paths
 * keep their meaning. A cwd whose canonical form lies elsewhere (a `subst`
 * drive, a cross-drive junction, a mapped drive resolved to its UNC target) is
 * left untouched.
 *
 * HOW — `fs.realpathSync.native` is the realpath that canonicalises the letter
 * (`fs.realpathSync` keeps the case it is given — measured on Node 25.2.1).
 * A canonical `root` in the config is NOT enough: the split survives it.
 *
 * SCOPE — Windows only; every base `vitest.config*.ts` calls it at load, the
 * others inherit through the config they import.
 */
import { realpathSync } from 'node:fs';

type Realpath = (path: string) => string;
type Chdir = (dir: string) => void;

/** `d:` and `D:\` are the same drive; `\\server` is a drive of its own. */
const driveOf = (p: string): string => p.slice(0, 2).toLowerCase();

/**
 * Moves the process to the canonical spelling of `cwd` when the two differ and
 * share a drive. Returns the directory adopted, or `null` when nothing was done.
 *
 * Every argument is injectable, so the unit test proves the decision table
 * without moving the real cwd of a vitest worker (and on Linux CI, where the
 * function is inert).
 */
export function adoptCanonicalCwd(
  cwd: string = process.cwd(),
  realpath: Realpath = (p) => realpathSync.native(p),
  chdir: Chdir = (dir) => process.chdir(dir),
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (platform !== 'win32') return null;
  let canonical: string;
  try {
    canonical = realpath(cwd);
  } catch {
    return null;
  }
  if (canonical === cwd || driveOf(canonical) !== driveOf(cwd)) return null;
  chdir(canonical);
  return canonical;
}
