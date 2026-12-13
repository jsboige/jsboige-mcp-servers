/**
 * #5367 — the catch-up sweep script's safety contract, without a build.
 *
 * `--help` exits 0 BEFORE any server code is imported, so this needs no
 * `build/` and fails on a syntax error in the script. The sweep's logic is the
 * two functions it glues together (`extractChunksFromClaudeSession`,
 * `restampHarnessTurnKinds`), both pinned by the sibling suites.
 *
 * @issue roo-extensions#5367
 */

import { describe, test, expect } from 'vitest';
import { execFile } from 'child_process';
import { promisify } from 'util';
import path from 'path';
import { fileURLToPath } from 'url';

const execFileAsync = promisify(execFile);

const RSM_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const SCRIPT = path.join(RSM_ROOT, 'scripts', 'restamp-harness-turns.mjs');

describe('#5367 restamp-harness-turns.mjs — safety contract', () => {
  test('--help exits 0 without a build and documents the dry-run default', async () => {
    const { stdout } = await execFileAsync(process.execPath, [SCRIPT, '--help'], { timeout: 30_000 });

    expect(stdout).toContain('--apply');
    expect(stdout).toContain('--limit');
    expect(stdout).toMatch(/dry run/i);
    expect(stdout).toMatch(/default/i);
  });
});
