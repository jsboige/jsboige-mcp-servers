/**
 * CI exclusion justification-guard (roo-extensions#5343, volet C of #5338).
 *
 * Twin of the "Registre des justifications" table in
 * docs/CI-EXCLUSIONS-CENSUS.md. The drift-guard (ci-exclusion-drift-guard.test.ts)
 * pins HOW MANY entries the exclude array declares; this guard pins WHY each
 * one exists — a declared exclusion is acceptable only with an open tracking
 * issue and a condition of return. An exclusion added without its row turns
 * CI red.
 *
 * FAILS when:
 *  - an active entry of vitest.config.ci.ts has no row,
 *  - a row's issue cell carries no repo-qualified reference (a bare `#N` names
 *    different objects in roo-extensions and jsboige-mcp-servers),
 *  - a row's return condition is missing, too short to state anything, or a
 *    placeholder,
 *  - a row is stale (its entry left the exclude array) or duplicated.
 *
 * Structural entries (node_modules, build, …) are hygiene, not test
 * exclusions: out of scope here as in the canonical count.
 */
import { describe, it, expect } from 'vitest';
import {
  auditJustifications,
  parseJustificationRegistry,
} from '../../scripts/count-ci-exclusions.mjs';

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

  it('every row names a repo-qualified tracking issue', () => {
    expect(
      audit.noIssue,
      "issue cell must carry roo-extensions#N or mcp-servers#N — a bare #N names different objects in the two repos"
    ).toEqual([]);
  });

  it('every row states a return condition', () => {
    expect(
      audit.noCondition,
      'return condition missing, too short to state anything, or a placeholder ("non", "statu quo", "idem", a dash)'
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
