/**
 * Drive-letter case of the entry, for every vitest run (roo-extensions#5318).
 *
 * @module tests/setup/entry-drive-case
 *
 * WHY — inside a vitest worker, `vitest` reaches the test and setup files
 * under a spelling that is not the one the worker core was loaded with:
 *
 * - the core keeps the spelling under which the main process entered vitest,
 *   the realpath of the entry script (`process.argv[1]`). A junction on that
 *   path (an npm workspace link, a worktree's `node_modules`) gives the
 *   spelling of its target;
 * - the test and setup files get `file:` URLs rebuilt from the ids the server
 *   sends, and vite-node re-spells their drive letter after `process.cwd()`
 *   (`normalizeRequestId`: "keep drive the same as in process cwd").
 *
 * Typed `d:\` with an entry realpath in `D:\`, the worker holds two instances
 * of `vitest` / `@vitest/runner`. The runner keeps its state at module level
 * (`dist/chunk-hooks.js`: `let runner`), the copy the setup files see is never
 * initialised, and the first `beforeAll` throws "Vitest failed to find the
 * runner".
 *
 * WHAT — when the entry and the cwd sit on the same drive spelled with a
 * different letter case, moves the process to the cwd spelled with the entry's
 * letter: same directory, same drive, only that letter changes. Every other
 * case is a no-op — including a lower-case cwd whose entry is lower-case too
 * (no junction on the entry path), which runs fine as typed.
 *
 * NOT the canonical cwd: forcing `D:\` cures the junction cell and breaks the
 * one where the core stays `d:\` (measured; first version of the PR).
 *
 * SCOPE — Windows only; every base `vitest.config*.ts` calls it at load, the
 * others inherit through the config they import.
 */
import { realpathSync } from 'node:fs';

type Realpath = (path: string) => string;
type Chdir = (dir: string) => void;

/** `d:` and `D:\` are two spellings of one drive; `\\server` is a drive of its own. */
const driveOf = (p: string): string => p.slice(0, 2);

/**
 * Moves the process to `cwd` spelled with the drive letter of the vitest entry
 * when the two differ by case only. Returns the directory adopted, or `null`
 * when nothing was done.
 *
 * Every argument is injectable, so the unit test proves the decision table
 * without moving the real cwd of a vitest worker (and on Linux CI, where the
 * function is inert).
 */
export function adoptEntryDriveCase(
  cwd: string = process.cwd(),
  entry: string | null = process.argv[1] ?? null,
  realpath: Realpath = (p) => realpathSync(p),
  chdir: Chdir = (dir) => process.chdir(dir),
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (platform !== 'win32' || entry === null) return null;
  let entered: string;
  try {
    entered = realpath(entry);
  } catch {
    return null;
  }
  const entryDrive = driveOf(entered);
  const cwdDrive = driveOf(cwd);
  if (entryDrive === cwdDrive || entryDrive.toLowerCase() !== cwdDrive.toLowerCase()) return null;
  const adopted = entryDrive + cwd.slice(2);
  chdir(adopted);
  return adopted;
}
