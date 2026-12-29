/**
 * CI exclusion justification-guard (roo-extensions#5343, volet C of #5338).
 *
 * Twin of the "Registre des justifications" table in
 * docs/CI-EXCLUSIONS-CENSUS.md. The drift-guard (ci-exclusion-drift-guard.test.ts)
 * pins HOW MANY entries the exclude array declares; this guard pins WHY each
 * one exists — a repo-qualified tracking issue and a condition of return. An
 * exclusion added without its row turns CI red.
 *
 * The test does NOT read GitHub: whether the tracking issue is still open is
 * checked at each audit (`gh issue view N --repo jsboige/roo-extensions
 * --json state`), not here.
 *
 * A declared exclusion is every entry of the exclude array that is not
 * hygiene: a test file, a glob or a directory, under `tests/` as well as
 * under `src/`. Only the hygiene allowlist (node_modules, build, dist,
 * backups…) is out of scope, as in the canonical count. The exclude array of
 * vitest.config.unit.ts counts too: the CI config extends it (mergeConfig),
 * so its exclusions run on the Linux job.
 *
 * FAILS when:
 *  - an active entry of vitest.config.ci.ts — or of vitest.config.unit.ts — has no row,
 *  - a row's issue cell carries no repo-qualified reference (a bare `#N` names
 *    different objects in roo-extensions and jsboige-mcp-servers),
 *  - a row's return condition is missing, states nothing, or defers without
 *    naming a trigger,
 *  - a row is stale (its entry left the exclude array) or duplicated,
 *  - the census carries a second registry heading (its rows would be invisible).
 *
 * The Windows job guard (roo-extensions#5348) closes the loop for the rows that
 * cite that tracker: the files they justify are exactly the ones the
 * windows-latest job runs, through vitest.config.ci.windows.ts.
 */
import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import {
  auditJustifications,
  classifyEntries,
  isHygieneEntry,
  parseCiExclusions,
  parseExcludeSrc,
  parseJustificationRegistry,
  parseUnitExclusions,
} from '../../scripts/count-ci-exclusions.mjs';
import { WINDOWS_ONLY_TESTS } from '../../scripts/windows-only-tests.mjs';
import windowsConfig from '../../vitest.config.ci.windows.js';

describe('CI exclusion justification-guard (roo-extensions#5343)', () => {
  const audit = auditJustifications();

  it('every declared exclusion has a justification row', () => {
    expect(
      audit.registryFound,
      'docs/CI-EXCLUSIONS-CENSUS.md must carry a "## Registre des justifications" table'
    ).toBe(true);
    expect(
      audit.missingRow,
      'exclusions without a justification — add one row per entry in the registry: `entry` | roo-extensions#N | condition de retour'
    ).toEqual([]);
  });

  it('the exclusions the unit config hands to the CI config are declared and justified too', () => {
    // vitest.config.ci.ts extends vitest.config.unit.ts (mergeConfig): the
    // unit config's non-hygiene excludes run on the Linux job without a line
    // of their own in the CI config's array.
    const { inheritedEntries, testFileEntries, dirGlobEntries } = parseCiExclusions();
    // 2026-12-24 (#2276): '**/_archives/**' left the unit config after its 8
    // archived test files passed under vitest.config.ci.ts (249/249) — the unit
    // config now declares no entry, only hygiene.
    expect(inheritedEntries).toEqual([]);
    const own = [...testFileEntries, ...dirGlobEntries];
    expect(inheritedEntries.filter((entry) => own.includes(entry))).toEqual([]);
    expect(audit.declared).toEqual([...own, ...inheritedEntries]);
    expect(audit.justified).toEqual(audit.declared);
  });

  it('every row names a repo-qualified tracking issue', () => {
    expect(
      audit.noIssue,
      'issue cell must carry roo-extensions#N or mcp-servers#N (owner optional) — a bare #N names different objects in the two repos'
    ).toEqual([]);
  });

  it('every row states a return condition', () => {
    expect(
      audit.noCondition,
      'return condition missing, too short to state anything, a placeholder ("non", "statu quo", "idem", a dash) or a deferral without a trigger ("un jour", "plus tard")'
    ).toEqual([]);
  });

  it('no stale, duplicated or malformed row', () => {
    expect(
      audit.staleRow,
      'rows whose entry is no longer excluded — remove the row when the exclusion leaves the config'
    ).toEqual([]);
    expect(audit.duplicateRow).toEqual([]);
    expect(
      audit.malformedRow,
      'a table line under the registry heading is not `entry` | issue | condition'
    ).toEqual([]);
  });

  it('the census carries a single registry heading', () => {
    expect(
      audit.duplicateRegistryHeading,
      'a second "## Registre des justifications" would hide its rows from this guard'
    ).toEqual([]);
  });
});

describe('exclude-array classifier — hygiene vs declared exclusion (roo-extensions#5343)', () => {
  it('classifies a glob or a directory entry as declared, whatever its root', () => {
    const { testFileEntries, dirGlobEntries, structuralEntries } = classifyEntries([
      'src/services/__tests__/PowerShellExecutor.test.ts',
      'src/services/__tests__/**',
      'src/**/__tests__/**',
      './tests/unit/services/**',
      '**/tests/integration/**',
      'tests/unit/services/Inventory*',
      'tests/e2e',
      'node_modules',
      'build',
      'dist',
      '**/node_modules/**',
      '**/build/**',
      '**/dist/**',
      '**/backups/**',
      '**/vitest-migration/backups/**',
      'vitest-migration/backups/**',
    ]);
    expect(testFileEntries).toEqual(['src/services/__tests__/PowerShellExecutor.test.ts']);
    expect(dirGlobEntries).toEqual([
      'src/services/__tests__/**',
      'src/**/__tests__/**',
      './tests/unit/services/**',
      '**/tests/integration/**',
      'tests/unit/services/Inventory*',
      'tests/e2e',
    ]);
    expect(structuralEntries).toEqual([
      'node_modules',
      'build',
      'dist',
      '**/node_modules/**',
      '**/build/**',
      '**/dist/**',
      '**/backups/**',
      '**/vitest-migration/backups/**',
      'vitest-migration/backups/**',
    ]);
  });

  it('refuses a spread element: the census cannot see what it adds', () => {
    const src = `test: { exclude: [ 'a.test.ts', ...MORE_EXCLUSIONS ] }`;
    expect(() => parseExcludeSrc(src)).toThrow(/spread/i);
  });
});

describe('justification registry parser — behaviour on a synthetic census', () => {
  const WINDOWS_CONDITION = "Le job Windows l'exécute vert ; l'entrée quitte alors le tableau.";
  const registry = [
    '## Mesures canoniques',
    '',
    '| Pas | une | ligne du registre |',
    '|---|---|---|',
    `| \`not-a-registry-row.test.ts\` | #1 | ${WINDOWS_CONDITION} |`,
    '',
    '## Registre des justifications',
    '',
    'Texte libre entre le titre et le tableau.',
    '',
    '| Entrée | Issue de traqueur | Condition de retour |',
    '|---|---|---|',
    `| \`a.test.ts\` | roo-extensions#12 | ${WINDOWS_CONDITION} |`,
    '|   `tests/e2e/**`  |  mcp-servers#3 (fermée : contexte)  |  Retrait du dépôt avec preuve de préservation.  |',
    '| `c.test.ts` | roo-extensions#4 |',
    `| d.test.ts | roo-extensions#5 | ${WINDOWS_CONDITION} |`,
    '',
    '## Section suivante',
    '',
    `| \`hors-registre.test.ts\` | roo-extensions#9 | ${WINDOWS_CONDITION} |`,
  ].join('\n');
  const parsed = parseJustificationRegistry(registry);

  it('reads the rows of the registry section only, whatever the column padding', () => {
    expect(parsed.found).toBe(true);
    expect(parsed.rows.map(({ entry, issueCell, condition }) => ({ entry, issueCell, condition }))).toEqual([
      { entry: 'a.test.ts', issueCell: 'roo-extensions#12', condition: WINDOWS_CONDITION },
      {
        entry: 'tests/e2e/**',
        issueCell: 'mcp-servers#3 (fermée : contexte)',
        condition: 'Retrait du dépôt avec preuve de préservation.',
      },
    ]);
  });

  it('reports a row that is not `entry` | issue | condition as malformed', () => {
    expect(parsed.malformedRows.map(({ text }) => text)).toEqual([
      '| `c.test.ts` | roo-extensions#4 |',
      `| d.test.ts | roo-extensions#5 | ${WINDOWS_CONDITION} |`,
    ]);
  });

  it('separates the defects: missing row, bare issue number, weak condition, stale row', () => {
    const src = [
      '## Registre des justifications',
      '',
      '| Entrée | Issue de traqueur | Condition de retour |',
      '|---|---|---|',
      `| \`ok.test.ts\` | roo-extensions#12 | ${WINDOWS_CONDITION} |`,
      `| \`bare.test.ts\` | #7 | ${WINDOWS_CONDITION} |`,
      `| \`vague.test.ts\` | roo-extensions#8 | statu quo |`,
      `| \`short.test.ts\` | roo-extensions#9 | réactiver un jour |`,
      `| \`stale.test.ts\` | roo-extensions#10 | ${WINDOWS_CONDITION} |`,
    ].join('\n');
    const audit = auditJustifications(
      {
        testFileEntries: ['ok.test.ts', 'bare.test.ts', 'vague.test.ts', 'short.test.ts', 'absent.test.ts'],
        dirGlobEntries: [],
      },
      parseJustificationRegistry(src)
    );
    expect(audit.justified).toEqual(['ok.test.ts']);
    expect(audit.missingRow).toEqual(['absent.test.ts']);
    expect(audit.noIssue.map(({ entry }) => entry)).toEqual(['bare.test.ts']);
    expect(audit.noCondition.map(({ entry }) => entry)).toEqual(['vague.test.ts', 'short.test.ts']);
    expect(audit.staleRow.map(({ entry }) => entry)).toEqual(['stale.test.ts']);
  });

  it('an absent registry is reported as such, with every entry missing', () => {
    const audit = auditJustifications(
      { testFileEntries: ['a.test.ts'], dirGlobEntries: ['tests/x/**'] },
      parseJustificationRegistry('# pas de registre')
    );
    expect(audit.registryFound).toBe(false);
    expect(audit.missingRow).toEqual(['a.test.ts', 'tests/x/**']);
  });
});

describe('unit config exclusions — inherited by the CI config (roo-extensions#5343)', () => {
  const CONDITION =
    "Le fichier passe vert sous vitest.config.ci.ts ; l'entrée quitte alors le config unit avec cette ligne.";
  const registryOf = (entries: string[]) =>
    parseJustificationRegistry(
      [
        '## Registre des justifications',
        '',
        '| Entrée | Issue de traqueur | Condition de retour |',
        '|---|---|---|',
        ...entries.map((entry) => `| \`${entry}\` | mcp-servers#2276 | ${CONDITION} |`),
      ].join('\n')
    );

  it('reads the declared entries of an exclude array — files, then globs and directories — and leaves hygiene out', () => {
    const src = [
      'test: {',
      '  exclude: [',
      "    'node_modules',",
      "    '**/build/**',",
      "    '**/_archives/**',",
      "    // a commented 'dropped.test.ts',",
      "    'tests/unit/x.test.ts',",
      '  ],',
      '}',
    ].join('\n');
    expect(parseUnitExclusions(src)).toEqual(['tests/unit/x.test.ts', '**/_archives/**']);
  });

  it('refuses a spread element like the CI array: the census cannot see what it adds', () => {
    expect(() => parseUnitExclusions('test: { exclude: [ ...MORE ] }')).toThrow(/spread/i);
  });

  it('an inherited entry without a row is reported missing', () => {
    const audit = auditJustifications(
      { testFileEntries: ['a.test.ts'], dirGlobEntries: [], inheritedEntries: ['u.test.ts', 'tests/u/**'] },
      registryOf(['a.test.ts'])
    );
    expect(audit.justified).toEqual(['a.test.ts']);
    expect(audit.missingRow).toEqual(['u.test.ts', 'tests/u/**']);
  });

  it('an entry declared by both configs is counted once', () => {
    const audit = auditJustifications(
      { testFileEntries: ['a.test.ts'], dirGlobEntries: [], inheritedEntries: ['a.test.ts'] },
      registryOf(['a.test.ts'])
    );
    expect(audit.declared).toEqual(['a.test.ts']);
    expect(audit.justified).toEqual(['a.test.ts']);
  });

  it('a row is stale as soon as its entry left the unit config', () => {
    const audit = auditJustifications(
      { testFileEntries: [], dirGlobEntries: [], inheritedEntries: [] },
      registryOf(['u.test.ts'])
    );
    expect(audit.staleRow.map(({ entry }) => entry)).toEqual(['u.test.ts']);
  });
});

describe('justification row checks — the row must state something (roo-extensions#5343)', () => {
  const CONDITION = "Un job windows-latest exécute ce fichier vert ; l'entrée et cette ligne partent ensemble.";

  const auditRows = (rows: [string, string, string][]) => {
    const src = [
      '## Registre des justifications',
      '',
      '| Entrée | Issue de traqueur | Condition de retour |',
      '|---|---|---|',
      ...rows.map(([entry, issue, condition]) => `| \`${entry}\` | ${issue} | ${condition} |`),
    ].join('\n');
    return auditJustifications(
      { testFileEntries: rows.map(([entry]) => entry), dirGlobEntries: [] },
      parseJustificationRegistry(src)
    );
  };

  it('accepts a repo-qualified issue, whatever the owner prefix', () => {
    const audit = auditRows([
      ['a.test.ts', 'roo-extensions#12', CONDITION],
      ['b.test.ts', 'jsboige/roo-extensions#12', CONDITION],
      ['c.test.ts', 'jsboige/jsboige-mcp-servers#3', CONDITION],
      ['d.test.ts', 'mcp-servers#3', CONDITION],
    ]);
    expect(audit.justified).toEqual(['a.test.ts', 'b.test.ts', 'c.test.ts', 'd.test.ts']);
  });

  it('refuses an issue that does not name its repo, its owner or a positive number', () => {
    const audit = auditRows([
      ['fork.test.ts', 'someone-else/roo-extensions#1', CONDITION],
      ['zero.test.ts', 'roo-extensions#0', CONDITION],
      ['bare.test.ts', '#7', CONDITION],
      ['glued.test.ts', 'xroo-extensions#1', CONDITION],
    ]);
    expect(audit.noIssue.map(({ entry }) => entry)).toEqual([
      'fork.test.ts',
      'zero.test.ts',
      'bare.test.ts',
      'glued.test.ts',
    ]);
    expect(audit.justified).toEqual([]);
  });

  it('refuses a condition that states nothing or defers without a trigger', () => {
    const audit = auditRows([
      ['filler.test.ts', 'roo-extensions#12', 'xxxxxxxxxxxxxxxxxxxx'],
      ['statu.test.ts', 'roo-extensions#13', 'statu quo (W1), à réauditer plus tard'],
      ['vague.test.ts', 'roo-extensions#14', 'Réactiver un jour, peut-être.'],
      ['short.test.ts', 'roo-extensions#15', 'réactiver un jour'],
    ]);
    expect(audit.noCondition.map(({ entry }) => entry)).toEqual([
      'filler.test.ts',
      'statu.test.ts',
      'vague.test.ts',
      'short.test.ts',
    ]);
    expect(audit.justified).toEqual([]);
  });

  it('reads a cell carrying an escaped pipe', () => {
    const parsed = parseJustificationRegistry(
      [
        '## Registre des justifications',
        '',
        '| Entrée | Issue de traqueur | Condition de retour |',
        '|---|---|---|',
        `| \`a\\|b.test.ts\` | roo-extensions#12 | ${CONDITION} |`,
      ].join('\n')
    );
    expect(parsed.malformedRows).toEqual([]);
    expect(parsed.rows.map(({ entry }) => entry)).toEqual(['a|b.test.ts']);
  });

  it('reports a second registry heading instead of ignoring its rows', () => {
    const parsed = parseJustificationRegistry(
      [
        '## Registre des justifications',
        '',
        '| Entrée | Issue de traqueur | Condition de retour |',
        '|---|---|---|',
        `| \`a.test.ts\` | roo-extensions#12 | ${CONDITION} |`,
        '',
        '## Registre des justifications',
        '',
        `| \`b.test.ts\` | roo-extensions#13 | ${CONDITION} |`,
      ].join('\n')
    );
    expect(parsed.duplicateHeadings).toEqual([7]);
    expect(parsed.rows.map(({ entry }) => entry)).toEqual(['a.test.ts']);
    const audit = auditJustifications(
      { testFileEntries: ['a.test.ts'], dirGlobEntries: [] },
      parsed
    );
    expect(audit.duplicateRegistryHeading).toEqual([7]);
  });
});

/**
 * Top-level job blocks of a workflow: `{ id, body }`, `body` being the block's
 * lines. Layout rule relied upon: job ids sit at two spaces under `jobs:`; a
 * trailing comment on the id line does not merge the job into the previous one.
 */
function splitWorkflowJobs(workflow: string): { id: string; body: string }[] {
  const lines = workflow.replaceAll('\r\n', '\n').split('\n');
  const from = lines.findIndex((line) => line.startsWith('jobs:'));
  if (from === -1) throw new Error('workflow has no "jobs:" section');
  const jobs: { id: string; body: string }[] = [];
  for (const line of lines.slice(from + 1)) {
    const id = line.match(/^ {2}([\w-]+):\s*(?:#.*)?$/);
    if (id) jobs.push({ id: id[1], body: '' });
    else if (jobs.length > 0) jobs[jobs.length - 1].body += `${line}\n`;
  }
  return jobs;
}

/** Comment lines dropped: a name met in a comment is not a command. */
function withoutCommentLines(block: string): string {
  return block
    .split('\n')
    .filter((line) => !/^\s*#/.test(line))
    .join('\n');
}

const WINDOWS_CONFIG_INVOCATION = /--config\s+vitest\.config\.ci\.windows\.ts/;

/**
 * Ids of the top-level jobs that INVOKE the Windows config. Filtering on the raw
 * block would not do: the Windows job's own comment names the config, so the
 * guard stayed green with the test step deleted or repointed to the CI config
 * (measured by an independent review, roo-extensions#5348).
 */
function jobsRunningWindowsConfig(workflow: string): string[] {
  return splitWorkflowJobs(workflow)
    .filter((job) => WINDOWS_CONFIG_INVOCATION.test(withoutCommentLines(job.body)))
    .map((job) => job.id);
}

describe('workflow job splitter — behaviour on a synthetic workflow', () => {
  const SYNTHETIC = [
    'name: CI',
    'on: push',
    'jobs:',
    '  linux:',
    '    runs-on: ubuntu-22.04',
    '    steps:',
    '      - run: npm test',
    '  windows:',
    '    runs-on: windows-latest',
    '    steps:',
    '      - run: npm test',
    '',
  ].join('\n');

  it('splits the top-level jobs and keeps the steps inside their job', () => {
    expect(splitWorkflowJobs(SYNTHETIC).map(({ id }) => id)).toEqual(['linux', 'windows']);
    const [linux, windows] = splitWorkflowJobs(SYNTHETIC);
    expect(linux.body).toContain('ubuntu-22.04');
    expect(linux.body).not.toContain('windows-latest');
    expect(windows.body).toContain('windows-latest');
  });

  it('reads a CRLF workflow the same way', () => {
    expect(splitWorkflowJobs(SYNTHETIC.replaceAll('\n', '\r\n')).map(({ id }) => id)).toEqual([
      'linux',
      'windows',
    ]);
  });

  it('refuses a workflow without a jobs section instead of returning an empty list', () => {
    expect(() => splitWorkflowJobs('name: CI\n')).toThrow(/jobs:/);
  });

  it('keeps a job whose id line carries a trailing comment instead of merging it into the previous job', () => {
    const commented = SYNTHETIC.replace('  windows:', '  windows: # needs PowerShell');
    expect(splitWorkflowJobs(commented).map(({ id }) => id)).toEqual(['linux', 'windows']);
  });
});

describe('Windows-config invocation detector — a comment is not a run', () => {
  const job = (lines: string[]) => ['name: CI', 'on: push', 'jobs:', '  windows:', ...lines, ''].join('\n');
  const run = (config: string) => `      - run: npm run test:run -- --config ${config}`;
  const comment = '    # runs vitest.config.ci.windows.ts';

  it('counts the config only when a command line passes it to --config', () => {
    expect(jobsRunningWindowsConfig(job([comment, run('vitest.config.ci.windows.ts')]))).toEqual(['windows']);
    expect(jobsRunningWindowsConfig(job([comment]))).toEqual([]);
    expect(jobsRunningWindowsConfig(job([comment, run('vitest.config.ci.ts')]))).toEqual([]);
  });

  it('reads a block-form run step like a single-line one', () => {
    expect(
      jobsRunningWindowsConfig(
        job(['      - run: |', '        npx vitest run --config vitest.config.ci.windows.ts'])
      )
    ).toEqual(['windows']);
  });

  it('counts both jobs when two invoke it — the real-workflow guard refuses that', () => {
    const two = ['name: CI', 'on: push', 'jobs:', '  a:', run('vitest.config.ci.windows.ts'), '  b:', run('vitest.config.ci.windows.ts'), ''].join('\n');
    expect(jobsRunningWindowsConfig(two)).toEqual(['a', 'b']);
  });
});

describe('Windows job guard (roo-extensions#5348) — the rows citing the tracker are the files the windows-latest job runs', () => {
  const ROOT = fileURLToPath(new URL('../../', import.meta.url));
  const WORKFLOW = path.join(ROOT, '..', '..', '.github', 'workflows', 'ci.yml');
  const TRACKER = /(?<![\w./-])(?:jsboige\/)?roo-extensions#5348\b/;

  it('every Windows-only test is still an active exclusion of the CI config — a file that passes on Linux leaves the list', () => {
    const { testFileEntries } = parseCiExclusions();
    expect(WINDOWS_ONLY_TESTS.filter((entry) => !testFileEntries.includes(entry))).toEqual([]);
  });

  it('every Windows-only test exists on disk', () => {
    expect(WINDOWS_ONLY_TESTS.filter((entry) => !existsSync(path.join(ROOT, entry)))).toEqual([]);
  });

  it('the registry rows citing the tracker are exactly the Windows-only tests, and each names where its file runs', () => {
    const tracked = parseJustificationRegistry().rows.filter((row) => TRACKER.test(row.issueCell));
    expect(tracked.map((row) => row.entry).sort()).toEqual([...WINDOWS_ONLY_TESTS].sort());
    for (const row of tracked) {
      expect(row.condition, `return condition of ${row.entry}`).toMatch(/vitest\.config\.ci\.windows\.ts/);
    }
  });

  it('exactly the roo-state-manager-windows job invokes the Windows config, on a Windows runner', () => {
    const workflow = readFileSync(WORKFLOW, 'utf8');
    expect(jobsRunningWindowsConfig(workflow)).toEqual(['roo-state-manager-windows']);
    const windows = splitWorkflowJobs(workflow).find((job) => job.id === 'roo-state-manager-windows');
    expect(windows?.body ?? '').toMatch(/^\s*runs-on:\s*['"]?windows-/m);
  });

  it('the Windows config excludes nothing but hygiene — no declared exclusion of the CI or unit config reaches this leg', () => {
    const excluded = windowsConfig.test?.exclude ?? [];
    expect(excluded.filter((entry) => !isHygieneEntry(entry))).toEqual([]);
    expect(excluded.length).toBeGreaterThan(0);
    expect(windowsConfig.test?.include).toEqual(WINDOWS_ONLY_TESTS);
  });
});
