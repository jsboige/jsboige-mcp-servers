/**
 * #5367 — the catch-up sweep script's safety contract, without a real build.
 *
 * `--help` and the argument guards run BEFORE any server code is imported, so
 * they need no `build/` and fail on a syntax error in the script.
 *
 * The cursor and the exit code are exercised end to end through the script's
 * own `--build-dir` seam: the test writes four tiny modules (storage detector,
 * extractor, re-stamp, Qdrant client) and a throwaway projects directory, then
 * spawns the real script against them. No real session and no Qdrant is read.
 * The sweep's logic is the two functions it glues together
 * (`extractChunksFromClaudeSession`, `restampHarnessTurnKinds`), both pinned by
 * the sibling suites.
 *
 * @issue roo-extensions#5367
 */

import { describe, test, expect } from 'vitest';
import { execFile } from 'child_process';
import { promisify } from 'util';
import path from 'path';
import os from 'os';
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'fs/promises';
import { fileURLToPath } from 'url';

const execFileAsync = promisify(execFile);

const RSM_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const SCRIPT = path.join(RSM_ROOT, 'scripts', 'restamp-harness-turns.mjs');

/** Run the script; a non-zero exit resolves with its code instead of rejecting. */
async function run(args: string[], env: Record<string, string> = {}) {
  return execFileAsync(process.execPath, [SCRIPT, ...args], {
    timeout: 60_000,
    env: { ...process.env, ...env },
  }).then(
    ({ stdout, stderr }) => ({ code: 0, stdout, stderr }),
    (err: any) => ({ code: err?.code, stdout: String(err?.stdout ?? ''), stderr: String(err?.stderr ?? '') })
  );
}

/**
 * The four modules the script imports through `--build-dir`; `restamp` is the
 * literal object `restampHarnessTurnKinds` resolves to.
 */
async function writeStubBuild(root: string, restamp: string): Promise<void> {
  await mkdir(path.join(root, 'utils'), { recursive: true });
  await mkdir(path.join(root, 'services', 'task-indexer'), { recursive: true });
  await writeFile(path.join(root, 'package.json'), '{"type":"module"}\n', 'utf8');
  await writeFile(
    path.join(root, 'utils', 'claude-storage-detector.js'),
    'export const ClaudeStorageDetector = {\n' +
      '  detectStorageLocations: async () => [{ projectPath: process.env.RSM_STUB_PROJECTS_DIR }],\n' +
      '};\n',
    'utf8'
  );
  await writeFile(
    path.join(root, 'services', 'task-indexer', 'ChunkExtractor.js'),
    'export const extractChunksFromClaudeSession = async (taskId) => [{\n' +
      "  indexed: true, task_id: taskId, message_index: 1, harness_turn_kind: 'command_expansion', content: 'x',\n" +
      '}];\n' +
      'export const splitChunk = (chunk) => [chunk];\n',
    'utf8'
  );
  await writeFile(
    path.join(root, 'services', 'task-indexer', 'VectorIndexer.js'),
    `export const restampHarnessTurnKinds = async () => (${restamp});\n`,
    'utf8'
  );
  await writeFile(
    path.join(root, 'services', 'qdrant.js'),
    'export const getQdrantClient = () => ({ setPayload: async () => ({ result: {} }) });\n',
    'utf8'
  );
}

/** `minutes` ascending: the LAST file is the freshest (the sweep sorts mtime descending). */
async function writeSessions(dir: string, minutes: number[]): Promise<void> {
  for (let i = 0; i < minutes.length; i++) {
    const file = path.join(dir, `session${i + 1}.jsonl`);
    await writeFile(file, '{}\n', 'utf8');
    const when = new Date(1_700_000_000_000 + minutes[i] * 60_000);
    await utimes(file, when, when);
  }
}

describe('#5367 restamp-harness-turns.mjs — safety contract', () => {
  test('--help exits 0 without a build, documents the dry-run default and the --offset cursor', async () => {
    const { code, stdout } = await run(['--help']);

    expect(code).toBe(0);
    expect(stdout).toContain('--apply');
    expect(stdout).toContain('--limit');
    expect(stdout).toContain('--offset');
    expect(stdout).toMatch(/dry run/i);
    expect(stdout).toMatch(/default/i);
  });

  test('--limit 0 is refused (exit 2) — a limit that bounds nothing would sweep the same slice forever', async () => {
    const { code, stderr } = await run(['--limit', '0']);

    expect(code).toBe(2);
    expect(stderr).toContain('--limit');
  });

  test('a bad --offset is refused (exit 2) — negative or non-numeric cursors', async () => {
    for (const bad of ['-1', 'abc']) {
      const { code, stderr } = await run(['--offset', bad]);

      expect(code).toBe(2);
      expect(stderr).toContain('--offset');
    }
  });

  test('--limit 1 --offset 1 selects the SECOND freshest session', async () => {
    const projects = await mkdtemp(path.join(os.tmpdir(), 'rsm-restamp-projects-'));
    const build = await mkdtemp(path.join(os.tmpdir(), 'rsm-restamp-build-'));
    try {
      await writeSessions(projects, [0, 10, 20]); // session1 oldest, session3 freshest
      await writeStubBuild(build, '{ messages: 1, stamped: 0, failed: 0 }');

      const { code, stdout } = await run(
        ['--build-dir', build, '--limit', '1', '--offset', '1'],
        { RSM_STUB_PROJECTS_DIR: projects }
      );

      const prefix = `claude-${path.basename(projects)}--`;
      expect(code).toBe(0);
      expect(stdout).toContain(`${prefix}session2`);
      expect(stdout).not.toContain(`${prefix}session1`);
      expect(stdout).not.toContain(`${prefix}session3`);
    } finally {
      await rm(projects, { recursive: true, force: true });
      await rm(build, { recursive: true, force: true });
    }
  });

  test('exit 1 when the re-stamp reports a failed group, even though nothing threw', async () => {
    const projects = await mkdtemp(path.join(os.tmpdir(), 'rsm-restamp-projects-'));
    const build = await mkdtemp(path.join(os.tmpdir(), 'rsm-restamp-build-'));
    try {
      await writeSessions(projects, [0]);
      await writeStubBuild(build, '{ messages: 1, stamped: 0, failed: 1 }');

      const { code, stdout } = await run(['--build-dir', build], { RSM_STUB_PROJECTS_DIR: projects });

      expect(code).toBe(1);
      expect(stdout).toContain('1 failed re-stamp(s)');
    } finally {
      await rm(projects, { recursive: true, force: true });
      await rm(build, { recursive: true, force: true });
    }
  });
});