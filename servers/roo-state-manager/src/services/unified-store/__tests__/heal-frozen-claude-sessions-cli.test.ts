/**
 * #5266 — scripts/heal-frozen-claude-sessions.mjs decides its exit code from
 * what the run actually did (review 6272330245, H2 and the H1 exit rule).
 *
 * A dry-run against a store that does not answer reports `error` for every
 * session, and used to exit 0: "nothing to heal" is the wrong reading of a run
 * that could not measure. An `--apply` that met an anchor too ambiguous to
 * write past healed nothing, and used to exit 0 as well.
 *
 * These tests run the REAL script (copied, byte for byte, into a temp RSM root
 * — the pattern of send-roosync-message-cli.test.ts) against a stub build whose
 * heal returns the totals each case needs. The exit code is the process's own.
 */

import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPTS = path.resolve(HERE, '../../../../scripts');

const STUBS: Record<string, string> = {
  'utils/claude-storage-detector.js': `
    export const ClaudeStorageDetector = {
      async detectStorageLocations() {
        const dir = process.env.HEAL_CLI_PROJECT_DIR;
        return dir ? [{ projectPath: dir }] : [];
      },
    };
  `,
  'services/unified-store/writer-factory.js': `
    class LiveWriter { async close() {} }
    export function getUnifiedStoreWriter() { return new LiveWriter(); }
  `,
  // The run's totals are the test's, through the env: what is under test is
  // what the script DOES with them.
  'services/unified-store/heal-frozen-ends.js': `
    const ZERO = { healed: 0, partial: 0, 'not-frozen': 0, 'no-transcript': 0, 'not-in-store': 0, 'no-anchor': 0,
                   'already-complete': 0, 'ambiguous-anchor': 0, 'write-failed': 0, error: 0 };
    export async function healFrozenSessions() {
      const byStatus = { ...ZERO, ...JSON.parse(process.env.HEAL_CLI_BY_STATUS ?? '{}') };
      const processed = Object.values(byStatus).reduce((sum, count) => sum + count, 0);
      return { reports: [], totals: { scanned: processed, processed, byStatus, rowsPlanned: 0, rowsWritten: 0,
        slicesSplit: Number(process.env.HEAL_CLI_SLICES_SPLIT ?? 0) } };
    }
    export async function fillSeqGaps(taskId) {
      const report = JSON.parse(process.env.HEAL_CLI_FILL_REPORT ?? '{"status":"no-gaps","gaps":[]}');
      return { taskId, rowsPlanned: 0, rowsLanded: 0, ...report };
    }
  `,
};

let root: string;

/** Run the real script; `byStatus` is what its heal reports for the run. */
function runCli(
  args: string[],
  byStatus: Record<string, number>,
  slicesSplit = 0,
  extraEnv: Record<string, string> = {},
) {
  // A scrubbed env: nothing inherited can reach a real store.
  const result = spawnSync(
    process.execPath,
    [path.join(root, 'scripts', 'heal-frozen-claude-sessions.mjs'), ...args],
    {
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        HEAL_CLI_BY_STATUS: JSON.stringify(byStatus),
        HEAL_CLI_SLICES_SPLIT: String(slicesSplit),
        ...extraEnv,
      },
      encoding: 'utf-8',
      timeout: 30_000,
    }
  );
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

describe('heal-frozen-claude-sessions.mjs — exit code of the run (#5266)', () => {
  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'rsm-heal-cli-test-'));
    mkdirSync(path.join(root, 'scripts', 'lib'), { recursive: true });
    copyFileSync(
      path.join(SCRIPTS, 'heal-frozen-claude-sessions.mjs'),
      path.join(root, 'scripts', 'heal-frozen-claude-sessions.mjs')
    );
    copyFileSync(
      path.join(SCRIPTS, 'lib', 'resolve-build-dir.mjs'),
      path.join(root, 'scripts', 'lib', 'resolve-build-dir.mjs')
    );
    writeFileSync(path.join(root, 'package.json'), '{"type":"module"}');
    for (const [rel, source] of Object.entries(STUBS)) {
      const file = path.join(root, 'build', rel);
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, source);
    }
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  test('a dry-run that could not measure the store exits 1, not 0', () => {
    const run = runCli([], { error: 3 });
    expect(run.stdout).toContain('DRY RUN');
    expect(run.stdout).toContain('error');
    expect(run.status, run.stderr).toBe(1);
  });

  test('a dry-run that measured fine exits 0', () => {
    const run = runCli([], { healed: 5, 'no-anchor': 1 });
    expect(run.status, run.stderr).toBe(0);
  });

  test('a dry-run shows the ambiguous anchors in its summary and still exits 0 — it wrote nothing on purpose', () => {
    const run = runCli([], { 'ambiguous-anchor': 2, healed: 1 });
    expect(run.stdout).toContain('ambiguous-anchor');
    expect(run.status, run.stderr).toBe(0);
  });

  test('a LIVE run exits 1 when a write did not reach the store', () => {
    const run = runCli(['--apply'], { 'write-failed': 1, healed: 2 });
    expect(run.status, run.stderr).toBe(1);
  });

  test('a LIVE run exits 1 when an anchor was too ambiguous to write past — the heal was asked for and did not happen', () => {
    const run = runCli(['--apply'], { 'ambiguous-anchor': 1, healed: 2 });
    expect(run.stdout).toContain('ambiguous-anchor');
    expect(run.status, run.stderr).toBe(1);
  });

  test('a LIVE run that healed what it was asked exits 0', () => {
    const run = runCli(['--apply'], { healed: 4 });
    expect(run.status, run.stderr).toBe(0);
  });

  // ─── review 6276077899: `error` and `no-anchor` are two exit codes in LIVE mode too ───

  test('a LIVE run that reports `error` exits 1 — a heal that did not happen is a failure', () => {
    const run = runCli(['--apply'], { error: 1, healed: 2 });
    expect(run.stdout).toContain('error');
    expect(run.status, run.stderr).toBe(1);
  });

  test('a LIVE run that reports `no-anchor` exits 0 — a finding, not a failure', () => {
    const run = runCli(['--apply'], { 'no-anchor': 1, healed: 2 });
    expect(run.stdout).toContain('no-anchor');
    expect(run.status, run.stderr).toBe(0);
  });

  // ─── #5302: the measure slices a statement timeout cut in two ───

  test('a run says how many measure slices a statement timeout cut — and exits 0: every session was measured', () => {
    const run = runCli([], { healed: 5 }, 3);
    expect(run.stdout).toContain('slices cut:');
    expect(run.stdout).toContain('3 (measure slices over the statement timeout');
    expect(run.status, run.stderr).toBe(0);
  });

  test('a run that measured every slice whole says nothing about cuts', () => {
    const run = runCli([], { healed: 5 }, 0);
    expect(run.stdout).not.toContain('slices cut');
    expect(run.status, run.stderr).toBe(0);
  });
});

describe('heal-frozen-claude-sessions.mjs — --fill-gaps (#5303)', () => {
  const TASK = 'claude-proj--abc';

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'rsm-heal-cli-test-'));
    mkdirSync(path.join(root, 'scripts', 'lib'), { recursive: true });
    copyFileSync(
      path.join(SCRIPTS, 'heal-frozen-claude-sessions.mjs'),
      path.join(root, 'scripts', 'heal-frozen-claude-sessions.mjs')
    );
    copyFileSync(
      path.join(SCRIPTS, 'lib', 'resolve-build-dir.mjs'),
      path.join(root, 'scripts', 'lib', 'resolve-build-dir.mjs')
    );
    writeFileSync(path.join(root, 'package.json'), '{"type":"module"}');
    for (const [rel, source] of Object.entries(STUBS)) {
      const file = path.join(root, 'build', rel);
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, source);
    }
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  /** This seat holds a transcript for `claude-proj--abc`. */
  function seatWithTranscript(): Record<string, string> {
    const project = path.join(root, 'projects', 'proj');
    mkdirSync(project, { recursive: true });
    writeFileSync(path.join(project, 'abc.jsonl'), '{}\n');
    return { HEAL_CLI_PROJECT_DIR: project };
  }

  test('--fill-gaps without --task is refused with a clear message, before anything runs', () => {
    const run = runCli(['--fill-gaps'], {});

    expect(run.stderr).toContain('--task is required');
    expect(run.status, run.stderr).toBe(2);
    // The store was not even reached: the refusal is arg parsing.
    expect(run.stdout).not.toContain('Writer:');
  });

  test('the help lists --fill-gaps and its --task requirement', () => {
    const run = runCli(['--help'], {});

    expect(run.stdout).toContain('--fill-gaps');
    expect(run.stdout).toContain('REQUIRES --task');
    expect(run.status).toBe(0);
  });

  test('a dry-run prints one line per hole and the totals, and exits 0', () => {
    const report = {
      status: 'filled',
      gaps: [{ from: 3, to: 4, status: 'planned', rowsPlanned: 2 }],
      rowsPlanned: 2,
      rowsLanded: 0,
    };
    const run = runCli(
      ['--fill-gaps', '--task', TASK],
      {},
      0,
      { ...seatWithTranscript(), HEAL_CLI_FILL_REPORT: JSON.stringify(report) }
    );

    expect(run.stdout).toContain('3..4');
    expect(run.stdout).toContain('planned=2');
    expect(run.stdout).toContain('DRY RUN complete');
    expect(run.status, run.stderr).toBe(0);
  });

  test('a LIVE run exits 1 when a hole was not filled — the fill was asked for and did not happen', () => {
    const report = {
      status: 'partial',
      gaps: [
        { from: 3, to: 4, status: 'filled', rowsPlanned: 2, rowsLanded: 2 },
        { from: 7, to: 8, status: 'ambiguous-gap', rowsPlanned: 0 },
      ],
      rowsPlanned: 2,
      rowsLanded: 2,
    };
    const run = runCli(
      ['--fill-gaps', '--task', TASK, '--apply'],
      {},
      0,
      { ...seatWithTranscript(), HEAL_CLI_FILL_REPORT: JSON.stringify(report) }
    );

    expect(run.stdout).toContain('ambiguous-gap');
    expect(run.status, run.stderr).toBe(1);
  });

  test('a LIVE run whose holes are all filled exits 0', () => {
    const report = {
      status: 'filled',
      gaps: [{ from: 3, to: 4, status: 'filled', rowsPlanned: 2, rowsLanded: 2 }],
      rowsPlanned: 2,
      rowsLanded: 2,
    };
    const run = runCli(
      ['--fill-gaps', '--task', TASK, '--apply'],
      {},
      0,
      { ...seatWithTranscript(), HEAL_CLI_FILL_REPORT: JSON.stringify(report) }
    );

    expect(run.stdout).toContain('LIVE fill-gaps complete');
    expect(run.status, run.stderr).toBe(0);
  });

  test('a fill run that could not measure the store exits 1 in dry-run too', () => {
    const report = { status: 'error', gaps: [], rowsPlanned: 0, rowsLanded: 0, error: 'connection refused' };
    const run = runCli(
      ['--fill-gaps', '--task', TASK],
      {},
      0,
      { ...seatWithTranscript(), HEAL_CLI_FILL_REPORT: JSON.stringify(report) }
    );

    expect(run.stdout).toContain('connection refused');
    expect(run.stdout).toContain('fill-gaps FAILED');
    expect(run.status, run.stderr).toBe(1);
  });
});
