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
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
    import { writeFileSync } from 'node:fs';
    const ZERO = { healed: 0, partial: 0, 'not-frozen': 0, 'no-transcript': 0, 'not-in-store': 0, 'no-anchor': 0,
                   'already-complete': 0, 'ambiguous-anchor': 0, 'write-failed': 0, error: 0 };
    export async function healFrozenSessions(options) {
      // #5611: the run stops on an error — before anything, or after the sessions HEAL_CLI_REPORTS names.
      if (process.env.HEAL_CLI_THROW === '1') {
        for (const report of JSON.parse(process.env.HEAL_CLI_REPORTS ?? '[]')) options.onReport?.(report);
        throw new Error('Connection terminated unexpectedly');
      }
      // #5611: the measured crash form — an 'error' event emitted with no listener, while the run is still going.
      if (process.env.HEAL_CLI_THROW === 'event') {
        for (const report of JSON.parse(process.env.HEAL_CLI_REPORTS ?? '[]')) options.onReport?.(report);
        options.resolveTranscript?.(process.env.HEAL_CLI_IN_FLIGHT ?? '');
        const { EventEmitter } = await import('node:events');
        setTimeout(() => new EventEmitter().emit('error', new Error('Connection terminated unexpectedly')), 20);
        return new Promise(() => {});
      }
      // What the script passed, minus what JSON cannot carry: the test reads it back.
      const { writer, resolveTranscript, onReport, ...rest } = options;
      if (process.env.HEAL_CLI_OPTIONS_FILE) writeFileSync(process.env.HEAL_CLI_OPTIONS_FILE, JSON.stringify(rest));
      const byStatus = { ...ZERO, ...JSON.parse(process.env.HEAL_CLI_BY_STATUS ?? '{}') };
      const processed = Object.values(byStatus).reduce((sum, count) => sum + count, 0);
      return { reports: JSON.parse(process.env.HEAL_CLI_REPORTS ?? '[]'),
               totals: { scanned: processed, processed, byStatus, rowsPlanned: 0, rowsWritten: 0,
                         slicesSplit: Number(process.env.HEAL_CLI_SLICES_SPLIT ?? 0),
                         notReached: Number(process.env.HEAL_CLI_NOT_REACHED ?? 0),
                         notHealed: Number(process.env.HEAL_CLI_NOT_HEALED ?? 0),
                         stoppedByDeadline: process.env.HEAL_CLI_CROSSED === '1' } };
    }
    export async function fillSeqGaps(taskId) {
      const report = JSON.parse(process.env.HEAL_CLI_FILL_REPORT ?? '{"status":"no-gaps","gaps":[]}');
      return { taskId, rowsPlanned: 0, rowsLanded: 0, ...report };
    }
  `,
};

let root: string;

/** A temp RSM root holding the real script and the stub build; returned as `root`. */
function makeRoot(): string {
  const made = mkdtempSync(path.join(tmpdir(), 'rsm-heal-cli-test-'));
  mkdirSync(path.join(made, 'scripts', 'lib'), { recursive: true });
  copyFileSync(
    path.join(SCRIPTS, 'heal-frozen-claude-sessions.mjs'),
    path.join(made, 'scripts', 'heal-frozen-claude-sessions.mjs')
  );
  copyFileSync(
    path.join(SCRIPTS, 'lib', 'resolve-build-dir.mjs'),
    path.join(made, 'scripts', 'lib', 'resolve-build-dir.mjs')
  );
  writeFileSync(path.join(made, 'package.json'), '{"type":"module"}');
  for (const [rel, source] of Object.entries(STUBS)) {
    const file = path.join(made, 'build', rel);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, source);
  }
  return made;
}

/** This seat holds a transcript for `claude-proj--abc`. */
function seatWithTranscript(): Record<string, string> {
  const project = path.join(root, 'projects', 'proj');
  mkdirSync(project, { recursive: true });
  writeFileSync(path.join(project, 'abc.jsonl'), '{}\n');
  return { HEAL_CLI_PROJECT_DIR: project };
}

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
    root = makeRoot();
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
    root = makeRoot();
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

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

// ─── #5320 — the --max-duration-seconds bound (review of ms#2189: these lines had no test) ───

describe('heal-frozen-claude-sessions.mjs — the --max-duration-seconds bound (#5320)', () => {
  beforeEach(() => {
    root = makeRoot();
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  test('--max-duration-seconds reaches the heal in ms, and the banner says the bound', () => {
    const seen = path.join(root, 'seen-options.json');
    const run = runCli(['--max-duration-seconds', '90'], { healed: 2 }, 0, { HEAL_CLI_OPTIONS_FILE: seen });

    expect(run.stdout).toContain('Max duration: 90 s');
    expect(JSON.parse(readFileSync(seen, 'utf-8')).maxDurationMs).toBe(90_000);
    expect(run.status, run.stderr).toBe(0);
  });

  test('a run stopped at its bound says how many sessions it did not reach, and exits 3 — not 0, not "complete"', () => {
    const run = runCli([], { healed: 5 }, 0, { HEAL_CLI_NOT_REACHED: '120', HEAL_CLI_CROSSED: '1' });

    expect(run.stdout).toContain('sessions not reached: 120 (stopped at the --max-duration-seconds bound — a re-run measures them)');
    expect(run.stdout).not.toContain('sessions not healed');
    expect(run.stdout).toContain('DRY RUN crossed the --max-duration-seconds bound (exit 3) — 120 session(s) not reached, 0 not healed. A re-run continues from the new stored top.');
    expect(run.stdout).not.toContain('DRY RUN complete');
    expect(run.status, run.stdout).toBe(3);
  });

  test('sessions measured frozen and left unhealed are counted, and a LIVE run that crossed its bound exits 3', () => {
    const run = runCli(['--apply'], { healed: 1 }, 0, { HEAL_CLI_NOT_HEALED: '3', HEAL_CLI_CROSSED: '1' });

    expect(run.stdout).toContain('sessions not healed:  3 (measured frozen, stopped at the --max-duration-seconds bound — a re-run heals them from the new stored top)');
    expect(run.stdout).toContain('LIVE heal crossed the --max-duration-seconds bound (exit 3) — 0 session(s) not reached, 3 not healed. A re-run continues from the new stored top.');
    expect(run.stdout).not.toContain('LIVE heal complete');
    expect(run.status, run.stdout).toBe(3);
  });

  test('a bound crossed during the last unit, with nothing left, still exits 3 — and says that nothing was left', () => {
    const run = runCli([], { healed: 4 }, 0, { HEAL_CLI_CROSSED: '1' });

    expect(run.stdout).not.toContain('sessions not reached');
    expect(run.stdout).not.toContain('sessions not healed');
    expect(run.stdout).toContain('DRY RUN crossed the --max-duration-seconds bound (exit 3) — 0 session(s) not reached, 0 not healed. Every session was reached and healed: the run only ran long.');
    expect(run.status, run.stdout).toBe(3);
  });

  test('a failure comes first: a run that failed AND crossed its bound exits 1 and says FAILED', () => {
    const run = runCli([], { error: 2, healed: 1 }, 0, { HEAL_CLI_NOT_REACHED: '40', HEAL_CLI_CROSSED: '1' });

    expect(run.stdout).toContain('sessions not reached: 40');
    expect(run.stdout).toContain('DRY RUN heal FAILED');
    expect(run.stdout).not.toContain('crossed the --max-duration-seconds bound (exit 3)');
    expect(run.status, run.stdout).toBe(1);
  });

  test('a run that stayed inside its bound prints none of the bound lines', () => {
    const run = runCli([], { healed: 4 });

    expect(run.stdout).not.toContain('not reached');
    expect(run.stdout).not.toContain('not healed');
    expect(run.stdout).not.toContain('max-duration');
    expect(run.stdout).toContain('DRY RUN complete');
    expect(run.status, run.stderr).toBe(0);
  });

  test.each([
    ['letters', ['abc']],
    ['a negative number', ['-5']],
    ['no value at all', []],
    ['another flag as its value', ['--apply']],
  ])('--max-duration-seconds given as %s is refused with exit 2 — never read as "no bound"', (_case, value) => {
    const run = runCli(['--apply', '--max-duration-seconds', ...value], { healed: 1 });

    expect(run.stderr).toContain('--max-duration-seconds takes a number of seconds (0 or more)');
    expect(run.status, run.stderr).toBe(2);
    // The store was not even reached: the refusal is arg parsing.
    expect(run.stdout).not.toContain('Writer:');
  });

  test('0 is a bound — spent before the first measure — not a refusal', () => {
    const seen = path.join(root, 'seen-options.json');
    const run = runCli(['--max-duration-seconds', '0'], {}, 0, {
      HEAL_CLI_OPTIONS_FILE: seen, HEAL_CLI_NOT_REACHED: '12', HEAL_CLI_CROSSED: '1',
    });

    expect(JSON.parse(readFileSync(seen, 'utf-8')).maxDurationMs).toBe(0);
    expect(run.stdout).toContain('sessions not reached: 12');
    expect(run.status, run.stdout).toBe(3);
  });

  test('the help carries the option, its exit code, and that --fill-gaps does not apply it', () => {
    const run = runCli(['--help'], {});

    expect(run.stdout).toContain('[--task ID] [--max-duration-seconds S] [--fill-gaps]');
    expect(run.stdout).toContain('never inside one session\'s heal');
    expect(run.stdout).toContain('exits 3');
    expect(run.stdout).toContain('NOT applied in --fill-gaps mode');
    expect(run.status).toBe(0);
  });

  test('--fill-gaps does not list an active bound it never enforces', () => {
    const run = runCli(['--fill-gaps', '--task', 'claude-proj--abc', '--max-duration-seconds', '60'], {}, 0, seatWithTranscript());

    expect(run.stdout).toContain('Max duration: 60 s — NOT applied in --fill-gaps mode');
    expect(run.stdout).toContain('DRY RUN complete');
    expect(run.status, run.stderr).toBe(0);
  });

  test('a session whose plan consumed spare copies says how many — one that consumed none says nothing', () => {
    const report = (spareCopyRows: number) => ({
      taskId: 'claude-proj--abc', status: 'partial', lagHours: 30, rowsBefore: 10, rowsPlanned: 5, displacedRows: 0, spareCopyRows,
    });

    const withSpares = runCli([], { partial: 1 }, 0, { HEAL_CLI_REPORTS: JSON.stringify([report(4)]) });
    expect(withSpares.stdout).toContain('claude-proj--abc  partial  10  displaced=0  spareCopies=4');

    const without = runCli([], { partial: 1 }, 0, { HEAL_CLI_REPORTS: JSON.stringify([report(0)]) });
    expect(without.stdout).toContain('claude-proj--abc  partial  10  displaced=0');
    expect(without.stdout).not.toContain('spareCopies=');
  });
});

// ─── #5266 — a task asked for by name skips the lag floor (ai-01, 22/12) ───

describe('heal-frozen-claude-sessions.mjs — --task skips the lag floor (#5266)', () => {
  beforeEach(() => {
    root = makeRoot();
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  test('--task reaches the heal as an explicit task: the lag floor does not apply to it', () => {
    const seen = path.join(root, 'seen-options.json');
    const run = runCli(['--task', 'claude-proj--abc'], { healed: 1 }, 0, {
      HEAL_CLI_OPTIONS_FILE: seen, ...seatWithTranscript(),
    });

    const options = JSON.parse(readFileSync(seen, 'utf-8'));
    expect(options.explicitTasks).toBe(true);
    expect(options.taskIds).toEqual(['claude-proj--abc']);
    expect(options.explainSkipped).toBe(true);
    expect(run.status, run.stderr).toBe(0);
  });

  test('a whole-seat scan keeps the floor: explicitTasks is not set without --task', () => {
    const seen = path.join(root, 'seen-options.json');
    const run = runCli([], { healed: 1 }, 0, { HEAL_CLI_OPTIONS_FILE: seen, ...seatWithTranscript() });

    const options = JSON.parse(readFileSync(seen, 'utf-8'));
    expect(options.explicitTasks).toBe(false);
    expect(options.explainSkipped).toBe(false);
    expect(run.status, run.stderr).toBe(0);
  });

  test('the help says the floor is not applied to a task asked for by name', () => {
    const run = runCli(['--help'], {});

    expect(run.stdout).toContain('Not applied to a task');
    expect(run.stdout).toContain('lag floor is skipped');
    expect(run.status).toBe(0);
  });
});

// ─── #5611 — a transport drop at top level ends the run, but it must still say
// what it did: the heal measures and writes, so its result block is the only
// record of both. The drop is not one of the announced outcomes.

describe('heal-frozen-claude-sessions.mjs — a transport drop reaches the result block (#5611)', () => {
  beforeEach(() => {
    root = makeRoot();
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  test('a dry-run stopped by a rejection escaping the heal prints its result block and exits 1', () => {
    const run = runCli([], { healed: 5 }, 0, { HEAL_CLI_THROW: '1' });

    expect(run.stdout).toContain('=== Result ===');
    expect(run.stdout).toContain('stopped by:         Connection terminated unexpectedly');
    expect(run.stdout).toContain('sessions reported:  0');
    expect(run.stdout).toContain('DRY RUN STOPPED before its end (exit 1)');
    expect(run.stdout).not.toContain('DRY RUN complete');
    expect(run.status, run.stdout).toBe(1);
  });

  test('a LIVE run stopped mid-heal prints what it already wrote, and exits 1', () => {
    const healed = { taskId: 'claude-proj--abc', status: 'healed', rowsBefore: 10, rowsAfter: 50, rowsPlanned: 40, rowsLanded: 40, displacedRows: 0 };
    const run = runCli(['--apply'], {}, 0, { HEAL_CLI_THROW: '1', HEAL_CLI_REPORTS: JSON.stringify([healed]) });

    expect(run.stdout).toContain('=== Result ===');
    expect(run.stdout).toContain('rows written:       40');
    expect(run.stdout).toContain('claude-proj--abc  healed  10 → 50  displaced=0');
    expect(run.stdout).toContain('LIVE heal STOPPED before its end (exit 1)');
    expect(run.stdout).not.toContain('LIVE heal complete');
    expect(run.status, run.stdout).toBe(1);
  });

  test('an unlistened client error event during the heal prints the result block, names the session in flight, and exits 1', () => {
    const measured = { taskId: 'claude-proj--abc', status: 'not-frozen', error: '2.0 h behind its header', rowsBefore: 0, rowsPlanned: 0, displacedRows: 0 };
    const run = runCli(['--apply'], {}, 0, {
      HEAL_CLI_THROW: 'event',
      HEAL_CLI_REPORTS: JSON.stringify([measured]),
      HEAL_CLI_IN_FLIGHT: 'claude-proj--def',
    });

    expect(run.stdout).toContain('=== Result ===');
    expect(run.stdout).toContain('stopped by:         Connection terminated unexpectedly');
    expect(run.stdout).toContain('session in flight:  claude-proj--def — its outcome is unknown');
    expect(run.stdout).toContain('rows written:       0');
    expect(run.stdout).toContain('LIVE heal STOPPED before its end (exit 1)');
    expect(run.status, run.stdout).toBe(1);
  });
});
