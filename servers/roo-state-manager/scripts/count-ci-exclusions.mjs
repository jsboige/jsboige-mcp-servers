// No shebang on purpose: the drift-guard test imports this file, and vitest's
// transform rejects a leading '#!' on CRLF checkouts (Windows autocrlf).
// Invoke as: node scripts/count-ci-exclusions.mjs
/**
 * Canonical CI exclusion census for vitest.config.ci.ts (#3322).
 *
 * WHY: three documents disagreed on the CI exclusion count (29 vs 32 vs 33)
 * because every count was taken by hand. This script is THE canonical
 * measure: it parses the `exclude` array of vitest.config.ci.ts and
 * classifies every active entry.
 *
 * Canonical units (#3322 decision):
 *   - "test-file entries"    : explicit exclusion entries matching *.test.* / *.spec.*
 *   - "tests-directory globs": globs rooted under tests/ (archives, eval-harness, e2e)
 *   - "structural entries"   : build-artifact/dir hygiene globs (node_modules, build,
 *                              dist, backups) — NOT test exclusions
 *
 * Usage (from servers/roo-state-manager):
 *   node scripts/count-ci-exclusions.mjs           # human report; exit 1 on header drift, ghost
 *                                                   # entry or unjustified exclusion
 *   node scripts/count-ci-exclusions.mjs --json    # machine-readable (same exit codes)
 *   node scripts/count-ci-exclusions.mjs --collect # + effective measure (vitest list diff;
 *                                                   # slow, requires node_modules installed)
 *
 * CI twins (both parse with this script):
 *   - tests/unit/ci-exclusion-drift-guard.test.ts — FAILS when the header counts
 *     no longer match the exclude array;
 *   - tests/unit/ci-exclusion-justification.test.ts — FAILS when a declared
 *     exclusion has no registry row (tracking issue + return condition).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const WORKSPACE_ROOT = path.resolve(ROOT, '..', '..');
const CONFIG = path.join(ROOT, 'vitest.config.ci.ts');
const CENSUS = path.join(ROOT, 'docs', 'CI-EXCLUSIONS-CENSUS.md');

/**
 * Resolve a dependency path next to the package first, then at the workspace
 * root (#4886): npm workspaces hoist dependencies, so the server no longer
 * owns a node_modules/ of its own under an install from `mcps/internal`.
 */
function resolveDependency(...segments) {
  const candidates = [
    path.join(ROOT, 'node_modules', ...segments),
    path.join(WORKSPACE_ROOT, 'node_modules', ...segments),
  ];
  return candidates.find((candidate) => fs.existsSync(candidate)) ?? candidates[0];
}

const TEST_FILE_RE = /\.(test|spec)\.[cm]?[jt]sx?$/;
const HEADER_RE = /(\d+)\s+test-file entr(?:y|ies)\s*\+\s*(\d+)\s+tests-directory globs/;
const AUDIT_RE = /Last audit:\s*(\d{4}-\d{2}-\d{2})\s*\(#(\d+)\)/;
/** Level-2 section of the census read by the justification guard. */
const REGISTRY_HEADING_RE = /^## Registre des justifications[^\n]*$/m;
const NEXT_SECTION_RE = /^## /m;
/** A bare `#N` names different objects in the two repos: a row must say which repo. */
const QUALIFIED_ISSUE_RE = /\b(roo-extensions|mcp-servers)#\d+\b/g;
const BARE_ISSUE_RE = /#\d+/;
const PLACEHOLDER_RE = /^(?:-+|—+|n\/?a|non|oui|statu\s*quo|idem|todo|tbd|\.{3}|…)\.?$/i;
const MIN_CONDITION_LENGTH = 20;

/**
 * Extract the body of the `exclude: [...]` array with balanced brackets,
 * skipping bracket and comment markers inside quoted strings and inside //
 * comments (W2, #2639: a lazy `\[(.*?)\]` stops at the first `]`, which a glob
 * character class like `foo[0-9]*.test.ts` would close early; strings and
 * comments carrying `]` or `//` would do the same).
 */
export function extractExcludeBody(src) {
  const start = src.search(/exclude:\s*\[/);
  if (start === -1) throw new Error('exclude array not found in vitest.config.ci.ts');
  const open = src.indexOf('[', start);
  let depth = 0;
  let quote = null;
  for (let i = open; i < src.length; i++) {
    const ch = src[i];
    if (quote) {
      if (ch === '\\') { i++; continue; } // escaped char — skip the next one
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; continue; }
    if (ch === '/' && src[i + 1] === '/') {
      const nl = src.indexOf('\n', i);
      if (nl === -1) break; // comment runs to EOF — no closing bracket ahead
      i = nl; // the loop's i++ lands just after the newline
      continue;
    }
    if (ch === '[') depth++;
    else if (ch === ']') {
      depth--;
      if (depth === 0) return src.slice(open + 1, i);
    }
  }
  throw new Error('unbalanced brackets in the exclude array of vitest.config.ci.ts');
}

/**
 * Active entries = quoted string literals in the array body, ignoring //
 * comments — layout-independent (W2, #2639: the previous one-quoted-string-
 * per-line match silently dropped entries written on a shared line, with a
 * leading comma, or in double quotes).
 */
export function parseExcludeSrc(src) {
  const body = extractExcludeBody(src);
  const active = [];
  let quote = null;
  let current = '';
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (quote) {
      if (ch === '\\') {
        current += ch + (body[++i] ?? '');
        continue;
      }
      if (ch === quote) {
        active.push(current);
        current = '';
        quote = null;
        continue;
      }
      current += ch;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; continue; }
    if (ch === '/' && body[i + 1] === '/') {
      const nl = body.indexOf('\n', i);
      if (nl === -1) break;
      i = nl;
    }
    // any other non-string, non-comment content (commas, whitespace, spread
    // operators) is ignored — spread would silently widen the census, which
    // the balanced-bracket scan surfaces for manual review instead.
  }
  return active;
}

/**
 * Parse the exclude array of vitest.config.ci.ts.
 */
export function parseCiExclusions(configPath = CONFIG) {
  const src = fs.readFileSync(configPath, 'utf8');
  const active = parseExcludeSrc(src);

  const testFileEntries = active.filter((e) => TEST_FILE_RE.test(e));
  const dirGlobEntries = active.filter(
    (e) => !TEST_FILE_RE.test(e) && e.startsWith('tests/') && e.endsWith('/**')
  );
  const structuralEntries = active.filter(
    (e) => !TEST_FILE_RE.test(e) && !dirGlobEntries.includes(e)
  );
  const ghostEntries = testFileEntries.filter((e) => !fs.existsSync(path.join(ROOT, e)));

  const headerCounts = parseHeaderCounts(src);
  return {
    totalActive: active.length,
    testFileEntries,
    dirGlobEntries,
    structuralEntries,
    ghostEntries,
    headerCounts,
  };
}

/** Extract the declared counts from the config header comment. */
export function parseHeaderCounts(src = fs.readFileSync(CONFIG, 'utf8')) {
  const m = src.match(HEADER_RE);
  if (!m) return null;
  return { testFiles: Number(m[1]), dirGlobs: Number(m[2]) };
}

/**
 * Parse the justification registry of docs/CI-EXCLUSIONS-CENSUS.md: the table
 * under "## Registre des justifications", one row per declared exclusion —
 * `entry` | tracking issue | return condition. Layout-independent like the
 * exclude parser (any column width); the first cell must be the entry alone,
 * in backticks. Anything else in the section's tables is a malformed row.
 */
export function parseJustificationRegistry(censusSrc = fs.readFileSync(CENSUS, 'utf8')) {
  const heading = censusSrc.match(REGISTRY_HEADING_RE);
  if (!heading) return { found: false, rows: [], malformedRows: [] };
  const from = heading.index + heading[0].length;
  const rest = censusSrc.slice(from);
  const nextSection = rest.search(NEXT_SECTION_RE);
  const section = nextSection === -1 ? rest : rest.slice(0, nextSection);
  const firstLine = censusSrc.slice(0, from).split('\n').length;

  const rows = [];
  const malformedRows = [];
  section.split('\n').forEach((text, offset) => {
    const line = text.trim();
    if (!line.startsWith('|')) return;
    const cells = line.replace(/^\|/, '').replace(/\|$/, '').split('|').map((cell) => cell.trim());
    if (cells.every((cell) => /^:?-{3,}:?$/.test(cell))) return; // header separator
    const entry = cells[0]?.match(/^`([^`]+)`$/)?.[1];
    if (!entry && /^entr[ée]e$/i.test(cells[0] ?? '')) return; // column headers
    const where = { line: firstLine + offset, text: line };
    if (!entry || cells.length !== 3) malformedRows.push(where);
    else rows.push({ entry, issueCell: cells[1], condition: cells[2], line: where.line });
  });
  return { found: true, rows, malformedRows };
}

/** At least one repo-qualified reference, and no bare `#N` left beside it. */
const hasTrackingIssue = (cell) => {
  const refs = cell.match(QUALIFIED_ISSUE_RE) ?? [];
  return refs.length > 0 && !BARE_ISSUE_RE.test(cell.replace(QUALIFIED_ISSUE_RE, ''));
};

/** A stated condition, not a placeholder: "non", "statu quo", "idem", a dash… */
const hasReturnCondition = (cell) =>
  !PLACEHOLDER_RE.test(cell.trim()) && cell.trim().length >= MIN_CONDITION_LENGTH;

/**
 * Cross the exclude array with the registry: which declared exclusions are
 * justified, and what is wrong with the others. Structural entries are not
 * test exclusions and need no row, as in the canonical count.
 */
export function auditJustifications(
  exclusions = parseCiExclusions(),
  registry = parseJustificationRegistry()
) {
  const declared = [...exclusions.testFileEntries, ...exclusions.dirGlobEntries];
  const justified = [];
  const missingRow = [];
  const duplicateRow = [];
  for (const entry of declared) {
    const rows = registry.rows.filter((row) => row.entry === entry);
    if (rows.length === 0) missingRow.push(entry);
    else if (rows.length > 1) duplicateRow.push({ entry, lines: rows.map((row) => row.line) });
    else if (hasTrackingIssue(rows[0].issueCell) && hasReturnCondition(rows[0].condition)) {
      justified.push(entry);
    }
  }
  const declaredRows = registry.rows.filter((row) => declared.includes(row.entry));
  const problem = (rows) =>
    rows.map(({ entry, issueCell, condition, line }) => ({ entry, issueCell, condition, line }));
  return {
    registryFound: registry.found,
    declared,
    justified,
    missingRow,
    staleRow: problem(registry.rows.filter((row) => !declared.includes(row.entry))),
    duplicateRow,
    noIssue: problem(declaredRows.filter((row) => !hasTrackingIssue(row.issueCell))),
    noCondition: problem(declaredRows.filter((row) => !hasReturnCondition(row.condition))),
    malformedRow: registry.malformedRows,
  };
}

/** Effective measure: files/tests collected by unit config but not by CI. */
function collectEffective() {
  const vitestBin = resolveDependency('vitest', 'vitest.mjs');
  const list = (config) =>
    execFileSync(
      process.execPath,
      [vitestBin, 'list', '--config', config],
      { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }
    )
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);

  const unit = list('vitest.config.unit.ts');
  const ci = list('vitest.config.ci.ts');
  const fileOf = (line) => line.split(' > ')[0];
  const unitFiles = new Set(unit.map(fileOf));
  const ciFiles = new Set(ci.map(fileOf));
  const deltaFiles = [...unitFiles].filter((f) => !ciFiles.has(f)).sort();
  const skippedTests = unit.length - ci.length;
  return {
    unitFiles: unitFiles.size,
    ciFiles: ciFiles.size,
    deltaFiles,
    skippedTests,
  };
}

function report({ json = false, collect = false } = {}) {
  const c = parseCiExclusions();
  const declared = { testFiles: c.testFileEntries.length, dirGlobs: c.dirGlobEntries.length };
  const drift =
    !c.headerCounts ||
    c.headerCounts.testFiles !== declared.testFiles ||
    c.headerCounts.dirGlobs !== declared.dirGlobs;
  const audit = fs.readFileSync(CONFIG, 'utf8').match(AUDIT_RE);
  const effective = collect ? collectEffective() : null;
  const justification = auditJustifications();
  const problems = {
    missingRow: justification.missingRow,
    staleRow: justification.staleRow.map(({ entry }) => entry),
    duplicateRow: justification.duplicateRow,
    noIssue: justification.noIssue.map(({ entry, issueCell }) => ({ entry, issueCell })),
    noCondition: justification.noCondition.map(({ entry, condition }) => ({ entry, condition })),
    malformedRow: justification.malformedRow.map(({ line }) => line),
  };
  const unjustified =
    !justification.registryFound || Object.values(problems).some((list) => list.length > 0);

  if (json) {
    console.log(
      JSON.stringify(
        {
          declared,
          structuralEntries: c.structuralEntries.length,
          totalActiveEntries: c.totalActive,
          headerCounts: c.headerCounts,
          headerDrift: drift,
          ghostEntries: c.ghostEntries,
          lastAudit: audit ? { date: audit[1], issue: `#${audit[2]}` } : null,
          justification: {
            registryFound: justification.registryFound,
            declared: justification.declared.length,
            justified: justification.justified.length,
            problems,
          },
          effective,
        },
        null,
        2
      )
    );
  } else {
    console.log(`CI exclusion census — vitest.config.ci.ts`);
    console.log(`  test-file entries      : ${declared.testFiles}`);
    console.log(`  tests-directory globs  : ${declared.dirGlobs}`);
    console.log(`  structural entries     : ${c.structuralEntries.length} (not test exclusions)`);
    console.log(`  header declares        : ${c.headerCounts ? `${c.headerCounts.testFiles} + ${c.headerCounts.dirGlobs}` : 'NOT FOUND'}`);
    console.log(`  header drift           : ${drift ? 'YES — update the header' : 'none'}`);
    console.log(`  ghost entries          : ${c.ghostEntries.length}${c.ghostEntries.length ? ' ' + JSON.stringify(c.ghostEntries) : ''}`);
    console.log(`  justified entries      : ${justification.justified.length}/${justification.declared.length} (registry row: tracking issue + return condition)`);
    if (!justification.registryFound) {
      console.log(`    registry missing      : no "## Registre des justifications" section in docs/CI-EXCLUSIONS-CENSUS.md`);
    }
    for (const [name, list] of Object.entries(problems)) {
      if (list.length) console.log(`    ${name.padEnd(21)} : ${JSON.stringify(list)}`);
    }
    if (audit) console.log(`  last audit             : ${audit[1]} (#${audit[2]})`);
    if (effective) {
      console.log(`  effective (vitest list diff, unit vs CI):`);
      console.log(`    files collected unit=${effective.unitFiles} ci=${effective.ciFiles}`);
      console.log(`    skipped in CI       : ${effective.deltaFiles.length} files / ${effective.skippedTests} tests`);
    }
  }
  const failed = drift || c.ghostEntries.length > 0 || unjustified;
  if (failed && !json) {
    console.error('\nFAIL: fix the header counts, remove ghost entries, and/or give every declared exclusion');
    console.error('a row in the "Registre des justifications" of docs/CI-EXCLUSIONS-CENSUS.md');
    console.error('(tracking issue + return condition — tests/unit/ci-exclusion-justification.test.ts).');
  }
  process.exit(failed ? 1 : 0);
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const args = process.argv.slice(2);
  if (args.includes('--json') || args.includes('--collect')) {
    report({ json: args.includes('--json'), collect: args.includes('--collect') });
  } else {
    report({});
  }
}
