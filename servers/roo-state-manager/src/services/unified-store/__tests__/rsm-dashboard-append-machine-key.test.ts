/**
 * #5139 — the listener escalation CLI must REFUSE a `machine` key that is not
 * canonical, with the SAME verdict and the SAME message as the MCP tool.
 *
 * The CLI (`scripts/rsm-dashboard-append.mjs`) computes its dashboard key
 * itself — `buildDashboardKey('machine', <id>, '')` — and the server-side guard
 * (ms#2426 — `machineKeyRefusal` in `tools/roosync/dashboard.ts`) never saw
 * it: `buildDashboardKey` refuses no alias. Without a guard the CLI would write
 * `machine-ai-01.md` NEXT to `machine-myia-ai-01.md`. Eight alias keys were
 * inventoried in the shared store on 05/12 (#5139, comment 7442660998), one of
 * them written AFTER the server-side guard landed.
 *
 * Criterion (05/12, comment 7442660998, point 4): « un test écrit sous
 * `machine-ai-01` et reçoit un refus contenant `machine-myia-ai-01` », plus
 * the addition 1: « Canoniser à l'écriture … fail-closed avec la clé
 * canonique dans le message ».
 *
 * Method: the real CLI runs as a child process against a temp RSM root whose
 * `build/` holds the #4915 harness' doubles — EXCEPT the guard, which is the
 * SERVED module's own, RE-EXPORTED (never copied): the verdict AND the
 * message are the module's. The oracle is a second child that imports that
 * very same served module and prints its verdict for the ids under test; the
 * CLI's stderr must carry that very message, word for word.
 *
 * The id examined is the one the CLI puts in the key: it is lower-cased first,
 * so a case spelling (`MYIA-PO-2023`) can never create an alias key — it
 * lands on the canonical `machine-myia-po-2023`. The SERVER, whose key
 * preserves the case, refuses that spelling instead. The divergence is
 * deliberate (the CLI's key is lower-cased by construction) and both halves
 * are asserted here.
 *
 * The served build must exist: the CI compiles `roo-state-manager` before
 * vitest (`npm run build --workspace roo-state-manager`); in a fresh
 * worktree, `node node_modules/typescript/bin/tsc --outDir build` puts one
 * there. This test FAILS (never skips) when it is absent: a silent skip would
 * drop the coverage of the very guard this issue is about.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveBuildDir } from '../../../../scripts/lib/resolve-build-dir.mjs';

const SERVER_ROOT = path.resolve(__dirname, '../../../..');
const FIXTURES = path.join(__dirname, 'fixtures', 'rsm-dashboard-append-pg-primary');
const SERVED_DASHBOARD = path.join(resolveBuildDir(SERVER_ROOT), 'tools', 'roosync', 'dashboard.js');

const CONTENT = '[WARN][LISTENER][#3761] temoin #5139 (machine key).';
const SEEDED_KEY = 'machine-myia-po-2023';

/** The target before the run: one existing message, under the canonical key. */
const SEED_FILE = [
  '---',
  'type: machine',
  'lastModified: 2026-12-25T10:00:00.000Z',
  'totalMessages: 1',
  '---',
  '',
  '## Intercom',
  '',
  '### [2026-12-25T10:00:00.000Z] myia-po-2023|listener',
  '[msg: myia-po-2023:listener:ic-20261225T100000-0000]',
  '[WARN][LISTENER][#3761] temoin.',
  '',
].join('\n');

/**
 * The forms that MUST be refused: the ids a writer would pass to reach the
 * alias keys inventoried on 05/12 (`machine-ai-01`, `machine-po-2023`,
 * `machine-po-2026`), the double-prefixed form of the first, and the two
 * typos (`machine-myia-po-204`, `machine-myia-po-203`) that no case
 * normalisation can repair.
 */
const REFUSED_FORMS = [
  { id: 'ai-01', canonical: 'myia-ai-01' },
  { id: 'po-2023', canonical: 'myia-po-2023' },
  { id: 'po-2026', canonical: 'myia-po-2026' },
  { id: 'machine-ai-01', canonical: 'myia-ai-01' },
  { id: 'myia-po-204', canonical: null },
  { id: 'myia-po-203', canonical: null },
];

/**
 * The three case spellings of the 05/12 inventory (`machine-MYIA-PO-2023`,
 * `-2027`, `-2028`). The CLI lower-cases before the key, so they land on the
 * CANONICAL key: no alias key may appear, and the escalation is not lost.
 */
const CASE_FORMS = [
  { written: 'MYIA-PO-2023', canonical: 'myia-po-2023' },
  { written: 'MYIA-PO-2027', canonical: 'myia-po-2027' },
  { written: 'MYIA-PO-2028', canonical: 'myia-po-2028' },
];

/**
 * The oracle: the served module's own verdict and message for each id. It
 * imports the module in a child process — the same module the CLI is served —
 * so nothing of the verdict is copied into this file.
 */
const ORACLE_SRC = [
  "import { pathToFileURL } from 'node:url';",
  'const mod = await import(process.argv[2]);',
  'const admissible = mod.machineIdsAdmissibleForKey();',
  'const out = {};',
  'for (const id of JSON.parse(process.argv[3])) {',
  '  const refusal = mod.machineKeyRefusal(id, admissible);',
  '  out[id] =',
  '    refusal === null',
  '      ? null',
  "      : { form: refusal.form, message: mod.machineKeyRefusalMessage(refusal) };",
  '}',
  'console.log(JSON.stringify(out));',
  'process.exit(0);',
  '',
].join('\n');

type Oracle = Record<string, { form: string; message: string } | null>;

let ORACLE: Oracle = {};

/**
 * The child's environment. The admissible set must be the SAME for the oracle
 * and the CLI: the fleet's canonical machines, this seat's own id, and
 * nothing else (no roster, no trusted callers).
 */
function childEnv(journalPath: string, outDir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of Object.keys(env)) {
    if (k.startsWith('UNIFIED_STORE_')) delete env[k];
  }
  delete env.ROO_FLEET_ROSTER;
  delete env.ROOSYNC_TRUSTED_CALLER_IDS;
  delete env.ROOSYNC_DASHBOARD_MIRROR_WRITER;
  Object.assign(env, {
    ROOSYNC_MACHINE_ID: 'myia-po-2024',
    RSM_APPEND_TEST_JOURNAL: journalPath,
    RSM_APPEND_TEST_GATE: 'closed',
    RSM_APPEND_TEST_PG: 'ok',
    RSM_APPEND_TEST_TARGET_DIR: outDir,
    RSM_APPEND_TEST_TARGET: path.join(outDir, `${SEEDED_KEY}.md`),
    RSM_APPEND_TEST_MIRROR_DESIGNATED: '1',
    RSM_APPEND_TEST_MARKER: 'complete',
  });
  return env;
}

type Run = {
  status: number | null;
  stdout: string;
  stderr: string;
  journal: string[];
  files: string[];
  contents: Record<string, string>;
  file: string | null;
  parsed: Record<string, unknown> | null;
};

/**
 * The CLI, in a temp RSM root.
 *  - `guard: 'served'` (default) — the guard comes from the served module;
 *  - `guard: 'absent'` — a vintage that predates it: the CLI must fail OPEN
 *    and say so (an escalation is never lost, #4915).
 */
function runCli(argv: string[], options: { guard?: 'served' | 'absent' } = {}): Run {
  const root = mkdtempSync(path.join(tmpdir(), 'rsm-append-5139-'));
  const outDir = path.join(root, 'out');
  const journalPath = path.join(root, 'journal.log');
  try {
    mkdirSync(path.join(root, 'scripts', 'lib'), { recursive: true });
    copyFileSync(
      path.join(SERVER_ROOT, 'scripts', 'rsm-dashboard-append.mjs'),
      path.join(root, 'scripts', 'rsm-dashboard-append.mjs')
    );
    for (const lib of ['dashboard-journal.mjs', 'resolve-build-dir.mjs']) {
      copyFileSync(
        path.join(SERVER_ROOT, 'scripts', 'lib', lib),
        path.join(root, 'scripts', 'lib', lib)
      );
    }

    mkdirSync(path.join(root, 'build', 'services', 'unified-store'), { recursive: true });
    mkdirSync(path.join(root, 'build', 'tools', 'roosync'), { recursive: true });
    copyFileSync(
      path.join(FIXTURES, 'store-stub.mjs'),
      path.join(root, 'build', 'services', 'unified-store', 'roosync-dashboard-store.js')
    );
    copyFileSync(
      path.join(FIXTURES, 'dashboard-mirror-writer-stub.mjs'),
      path.join(root, 'build', 'services', 'unified-store', 'dashboard-mirror-writer.js')
    );
    // The doubles of the #4915 harness (the seven names the CLI imports).
    copyFileSync(
      path.join(FIXTURES, 'dashboard-stub.mjs'),
      path.join(root, 'build', 'tools', 'roosync', 'dashboard-twin.mjs')
    );
    copyFileSync(
      path.join(FIXTURES, 'dashboard-markdown-stub.mjs'),
      path.join(root, 'build', 'tools', 'roosync', 'dashboard-markdown.js')
    );
    // The CLI's warm-up imports the marker from the vintage's bundled core.
    const markerDir = path.join(
      root,
      'build',
      'node_modules',
      '@vibesync',
      'core',
      'dist',
      'services',
      'unified-store'
    );
    mkdirSync(markerDir, { recursive: true });
    copyFileSync(
      path.join(FIXTURES, 'pg-backfill-marker-stub.mjs'),
      path.join(markerDir, 'pg-backfill-marker.js')
    );

    // The served module, re-exported — the guard is NOT copied here.
    const served = options.guard === 'absent' ? [] : [
      'export {',
      '  machineKeyRefusal,',
      '  machineIdsAdmissibleForKey,',
      '  machineKeyRefusalMessage,',
      `} from ${JSON.stringify(pathToFileURL(SERVED_DASHBOARD).href)};`,
    ];
    writeFileSync(
      path.join(root, 'build', 'tools', 'roosync', 'dashboard.js'),
      [
        'export {',
        '  buildDashboardKey,',
        '  createEmptyDashboard,',
        '  readDashboardFile,',
        '  getDashboardPath,',
        '  buildDashboardMarkdown,',
        '  acquireAppendLock,',
        '  releaseAppendLock,',
        "} from './dashboard-twin.mjs';",
        ...served,
        '',
      ].join('\n'),
      'utf8'
    );

    // The target, under the canonical key (the CLI's path is KEY-derived).
    mkdirSync(outDir, { recursive: true });
    writeFileSync(path.join(outDir, `${SEEDED_KEY}.md`), SEED_FILE, 'utf8');

    const res = spawnSync(process.execPath, [path.join(root, 'scripts', 'rsm-dashboard-append.mjs'), ...argv], {
      encoding: 'utf8',
      env: childEnv(journalPath, outDir),
      timeout: 60000,
    });

    return {
      status: res.status,
      stdout: res.stdout,
      stderr: res.stderr,
      journal: existsSync(journalPath)
        ? readFileSync(journalPath, 'utf8').split('\n').filter(Boolean)
        : [],
      files: readdirSync(outDir).sort(),
      contents: Object.fromEntries(
        readdirSync(outDir).map((name) => [name, readFileSync(path.join(outDir, name), 'utf8')])
      ),
      file: (() => {
        const p = path.join(outDir, `${SEEDED_KEY}.md`);
        return existsSync(p) ? readFileSync(p, 'utf8') : null;
      })(),
      parsed: res.stdout.trim() ? (JSON.parse(res.stdout) as Record<string, unknown>) : null,
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

beforeAll(() => {
  if (!existsSync(SERVED_DASHBOARD)) {
    throw new Error(
      `build servi absent (${SERVED_DASHBOARD}) — la CI compile roo-state-manager avant vitest ; dans un worktree neuf : node node_modules/typescript/bin/tsc --outDir build`
    );
  }
  const root = mkdtempSync(path.join(tmpdir(), 'rsm-append-5139-oracle-'));
  try {
    const script = path.join(root, 'oracle.mjs');
    writeFileSync(script, ORACLE_SRC, 'utf8');
    const ids = [
      ...REFUSED_FORMS.map((f) => f.id),
      ...CASE_FORMS.map((f) => f.written),
      'myia-po-2023',
    ];
    const res = spawnSync(
      process.execPath,
      [script, pathToFileURL(SERVED_DASHBOARD).href, JSON.stringify(ids)],
      {
        encoding: 'utf8',
        env: childEnv(path.join(root, 'journal.log'), path.join(root, 'out')),
        timeout: 60000,
      }
    );
    if (res.status !== 0) {
      throw new Error(`oracle en échec (exit ${res.status}) : ${res.stderr}`);
    }
    const last = res.stdout.trim().split('\n').pop() ?? '{}';
    ORACLE = JSON.parse(last) as Oracle;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 120000);

describe('#5139 — a non-canonical machine key is refused, like the MCP tool', () => {
  for (const form of REFUSED_FORMS) {
    it(`refuses "${form.id}" with the server's own message and writes nothing`, () => {
      const expected = ORACLE[form.id.toLowerCase()];
      expect(expected, `l'oracle ne connaît pas ${form.id}`).not.toBeNull();

      const run = runCli(['--machine', form.id, '--content', CONTENT]);

      expect(run.status).toBe(2);
      expect(run.stdout.trim()).toBe(''); // nothing was posted anywhere
      expect(run.stderr.trim()).toBe(expected?.message);
      // The refusal precedes the lock, the read and the write: the journal is
      // empty (no lock line, no read line, no path line).
      expect(run.journal).toEqual([]);
      // No alias key was created next to the canonical one.
      expect(run.files).toEqual([`${SEEDED_KEY}.md`]);
      expect(run.files).not.toContain(`machine-${form.id.toLowerCase()}.md`);
      expect(run.file).toBe(SEED_FILE);
    }, 60000);
  }

  for (const form of CASE_FORMS) {
    it(`lands "${form.written}" on the canonical key — no alias key, no lost escalation`, () => {
      const run = runCli(['--machine', form.written, '--content', CONTENT]);
      const key = `machine-${form.canonical}`;

      expect(run.status).toBe(0);
      expect(run.parsed).toMatchObject({ ok: true, key });
      // The case spelling never reaches the disk: the key is lower-cased.
      expect(run.files).not.toContain(`machine-${form.written}.md`);
      expect(run.files).toContain(`${key}.md`);
      expect(run.contents[`${key}.md`]).toContain(CONTENT);
      // The SERVER refuses that spelling (its key preserves the case): the
      // CLI does not need to, because its key is lower-cased by construction.
      expect(ORACLE[form.written]?.form).toBe('alias');
    }, 60000);
  }

  it('posts the escalation under the canonical id — the guard does not lose a message', () => {
    const run = runCli(['--machine', 'myia-po-2023', '--content', CONTENT]);

    expect(run.status).toBe(0);
    expect(run.stderr).toBe('');
    expect(run.parsed).toMatchObject({ ok: true, key: SEEDED_KEY, totalMessages: 2 });
    expect(run.files).toEqual([`${SEEDED_KEY}.md`]);
    expect(run.file).toContain(CONTENT);
    // The witness message survives the fold.
    expect(run.file).toContain('[msg: myia-po-2023:listener:ic-20261225T100000-0000]');
  }, 60000);

  it('leaves the #4090 fleet surface alone: an alias author is not an alias key there', () => {
    const run = runCli([
      '--machine',
      'ai-01',
      '--dashboard',
      'workspace:roo-extensions',
      '--message-id',
      'rsm-append-5139-fleet-surface',
      '--content',
      '[WARN][LISTENER][#4090] temoin #5139.',
    ]);

    expect(run.status).toBe(0);
    expect(run.parsed).toMatchObject({ ok: true, key: 'workspace-ai-01-roo-extensions' });
    expect(run.files).toContain('workspace-ai-01-roo-extensions.md');
  }, 60000);

  it('fails OPEN on a vintage without the guard — and says so', () => {
    // A seat still serving a pre-#5139 build must keep posting: the escalation
    // is never lost (#4915). The alias key it then writes is exactly what the
    // guard prevents.
    const run = runCli(['--machine', 'ai-01', '--content', CONTENT], { guard: 'absent' });

    expect(run.status).toBe(0);
    expect(run.stderr).toContain('MACHINE_KEY_GUARD_EXPORT_ABSENT');
    expect(run.parsed).toMatchObject({ ok: true, key: 'machine-ai-01' });
    expect(run.files).toContain('machine-ai-01.md');
  }, 60000);
});
