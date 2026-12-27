/**
 * #4886 (iii), roo-extensions #5852 — the two seat adapters that KEEP seat
 * knowledge: `src/config/server-config.ts` and `src/utils/shared-state-path.ts`.
 *
 * THE CONTRACT (decision (b), an assumed boundary):
 *   - `@vibesync/core` owns the `ServerConfig` shape and the four constant
 *     tables; the seat `config/server-config.ts` adds `SERVER_CONFIG` (the
 *     version read from THIS server's package.json) and `createMcpServer`
 *     (the MCP SDK, which the trunk does not depend on), and holds back
 *     `SERVER_NAME` and `createServerConfig` (the trunk's own constructors);
 *   - `@vibesync/core/utils/shared-state-path.ts` owns the resolution and the
 *     fail-closed error; the seat `utils/shared-state-path.ts` adds NO export.
 *     What it keeps is an import-time seam: `registerDotenvFallback` with a
 *     reader for THIS seat's `.env` (#1628), so the seat's `.env` location
 *     moves with neither the trunk nor its tests, and every caller of the
 *     historical path gets the registration without touching an import site;
 *   - the members listed in SEAT_ADAPTERS are the ones that stay server-side:
 *     this file is the list. A member added, removed or renamed in either
 *     adapter without changing the list fails here;
 *   - the re-exported trunk bindings are the trunk's own (identity-equal, no
 *     shadow copy), and the runtime surface of each adapter is exactly the
 *     trunk's minus what the trunk holds back, plus the listed seat members.
 *
 * Why a boundary rather than a pure adapter (option (a) of #5852): the seam IS
 * the pattern the trunk was built with for seat knowledge (grains 4 and 5;
 * `services/openai` does the same for the seat `.env` root). Making the files
 * pure re-exports would move the registration out of the only module every
 * caller already imports and put the `.env` location back at an import site.
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import ts from 'typescript';
import * as seatConfig from '../../../src/config/server-config.js';
import * as coreConfig from '@vibesync/core/config/server-config';
import * as seatShared from '../../../src/utils/shared-state-path.js';
import * as coreShared from '@vibesync/core/utils/shared-state-path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

interface SeatAdapterContract {
  /** Seat-relative path of the adapter (the historical path callers import). */
  path: string;
  /** The trunk module the adapter re-exports. */
  trunk: string;
  /** Runtime members the seat ADDS or KEEPS beyond the trunk. The list is the decision (#5852). */
  seatMembers: string[];
  /** Trunk runtime members that do NOT travel through this adapter. */
  heldBackTrunkMembers: string[];
  /** How the trunk's own bindings travel through the adapter. */
  trunkReexports: { star: true } | { values: string[]; types: string[] };
  /** Packages the seat-side code imports that the trunk does not depend on. */
  seatDependencies: string[];
  /** The import-time seam kept by the adapter, when it has one. */
  importTimeSeam?: { callee: string; reader: string };
}

const SEAT_ADAPTERS: SeatAdapterContract[] = [
  {
    path: 'src/config/server-config.ts',
    trunk: '@vibesync/core/config/server-config',
    seatMembers: ['SERVER_CONFIG', 'createMcpServer'],
    heldBackTrunkMembers: ['SERVER_NAME', 'createServerConfig'],
    trunkReexports: {
      values: ['CACHE_CONFIG', 'INDEXING_CONFIG', 'OUTPUT_CONFIG', 'ANTI_LEAK_CONFIG'],
      types: ['ServerConfig'],
    },
    seatDependencies: ['@modelcontextprotocol/sdk/server/index.js'],
  },
  {
    path: 'src/utils/shared-state-path.ts',
    trunk: '@vibesync/core/utils/shared-state-path',
    seatMembers: [],
    heldBackTrunkMembers: [],
    trunkReexports: { star: true },
    seatDependencies: ['fs', 'url', 'path'],
    importTimeSeam: { callee: 'registerDotenvFallback', reader: 'readFromDotenv' },
  },
];

interface ParsedAdapter {
  /** Runtime exports declared here (`export const|let|function|class|enum`). */
  ownRuntimeExports: string[];
  /** Type-only exports declared here (`export interface|type`). */
  ownTypeExports: string[];
  /** `export { a, b }` / `export type { X }` — names re-exported (locally or from a module). */
  reexportedValues: string[];
  reexportedTypes: string[];
  /** `export * from '<trunk>'` modules. */
  starReexports: string[];
  /** Names imported from the declared trunk module. */
  importedFromTrunk: string[];
  /** Modules imported (package specifiers only, not relative). */
  packageImports: string[];
  /** Top-level functions declared here (exported or not). */
  localFunctions: string[];
  /** Top-level expression statements that call a named function. */
  topLevelCalls: Array<{ callee: string; firstArgument: string | null }>;
}

function parseAdapter(file: string, text: string): ParsedAdapter {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const out: ParsedAdapter = {
    ownRuntimeExports: [],
    ownTypeExports: [],
    reexportedValues: [],
    reexportedTypes: [],
    starReexports: [],
    importedFromTrunk: [],
    packageImports: [],
    localFunctions: [],
    topLevelCalls: [],
  };

  for (const stmt of source.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
      const moduleName = stmt.moduleSpecifier.text;
      if (!moduleName.startsWith('.')) out.packageImports.push(moduleName);
      const clause = stmt.importClause;
      if (!clause) continue;
      if (clause.name) out.importedFromTrunk.push(clause.name.text);
      const bindings = clause.namedBindings;
      if (bindings && ts.isNamedImports(bindings)) {
        for (const el of bindings.elements) out.importedFromTrunk.push(el.name.text);
      }
      continue;
    }
    if (ts.isExportDeclaration(stmt)) {
      const moduleName = stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)
        ? stmt.moduleSpecifier.text
        : null;
      if (!stmt.exportClause) {
        if (moduleName) out.starReexports.push(moduleName);
        continue;
      }
      if (ts.isNamedExports(stmt.exportClause)) {
        for (const el of stmt.exportClause.elements) {
          const typeOnly = stmt.isTypeOnly || el.isTypeOnly;
          if (typeOnly) out.reexportedTypes.push(el.name.text);
          else out.reexportedValues.push(el.name.text);
        }
      }
      continue;
    }
    if (ts.isExportAssignment(stmt)) {
      out.ownRuntimeExports.push('default');
      continue;
    }
    const modifiers = ts.canHaveModifiers(stmt) ? ts.getModifiers(stmt) : undefined;
    const isExported = modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword) ?? false;
    if (ts.isVariableStatement(stmt)) {
      if (!isExported) continue;
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name)) out.ownRuntimeExports.push(decl.name.text);
      }
      continue;
    }
    if (ts.isFunctionDeclaration(stmt)) {
      if (stmt.name && !isExported) out.localFunctions.push(stmt.name.text);
      if (stmt.name && isExported) out.ownRuntimeExports.push(stmt.name.text);
      continue;
    }
    if (ts.isClassDeclaration(stmt) && isExported) {
      out.ownRuntimeExports.push(stmt.name ? stmt.name.text : 'default');
      continue;
    }
    if (ts.isEnumDeclaration(stmt) && isExported) {
      out.ownRuntimeExports.push(stmt.name.text);
      continue;
    }
    if ((ts.isInterfaceDeclaration(stmt) || ts.isTypeAliasDeclaration(stmt)) && isExported) {
      out.ownTypeExports.push(stmt.name.text);
      continue;
    }
    if (
      ts.isExpressionStatement(stmt)
      && ts.isCallExpression(stmt.expression)
      && ts.isIdentifier(stmt.expression.expression)
    ) {
      const arg = stmt.expression.arguments[0];
      out.topLevelCalls.push({
        callee: stmt.expression.expression.text,
        firstArgument: arg && ts.isIdentifier(arg) ? arg.text : null,
      });
    }
  }

  return out;
}

/** The drift between an adapter's source and its listed contract: [] when the list holds. */
function contractViolations(contract: SeatAdapterContract, text: string): string[] {
  const adapter = parseAdapter(contract.path, text);
  const violations: string[] = [];
  const sameSet = (a: string[], b: string[]) =>
    a.length === b.length && [...a].sort().join('\u0000') === [...b].sort().join('\u0000');

  if (!sameSet(adapter.ownRuntimeExports, contract.seatMembers)) {
    violations.push(
      `${contract.path}: seat-side runtime exports are [${adapter.ownRuntimeExports.join(', ')}], the list says [${contract.seatMembers.join(', ')}]`,
    );
  }
  if (adapter.ownTypeExports.length > 0) {
    violations.push(`${contract.path}: seat-side type exports [${adapter.ownTypeExports.join(', ')}] are not in the list`);
  }
  if ('star' in contract.trunkReexports) {
    if (!sameSet(adapter.starReexports, [contract.trunk])) {
      violations.push(`${contract.path}: expected 'export * from ${contract.trunk}', got [${adapter.starReexports.join(', ')}]`);
    }
    if (adapter.reexportedValues.length > 0 || adapter.reexportedTypes.length > 0) {
      violations.push(`${contract.path}: extra named re-exports [${[...adapter.reexportedValues, ...adapter.reexportedTypes].join(', ')}]`);
    }
  } else {
    if (!sameSet(adapter.reexportedValues, contract.trunkReexports.values)) {
      violations.push(
        `${contract.path}: trunk value re-exports are [${adapter.reexportedValues.join(', ')}], the list says [${contract.trunkReexports.values.join(', ')}]`,
      );
    }
    if (!sameSet(adapter.reexportedTypes, contract.trunkReexports.types)) {
      violations.push(
        `${contract.path}: trunk type re-exports are [${adapter.reexportedTypes.join(', ')}], the list says [${contract.trunkReexports.types.join(', ')}]`,
      );
    }
    if (adapter.starReexports.length > 0) {
      violations.push(`${contract.path}: unexpected star re-export [${adapter.starReexports.join(', ')}]`);
    }
  }
  // A re-exported name must be the trunk's binding, never a shadow copy declared here.
  const reexportedNames = 'star' in contract.trunkReexports
    ? []
    : [...contract.trunkReexports.values, ...contract.trunkReexports.types];
  for (const name of reexportedNames) {
    if (!adapter.importedFromTrunk.includes(name)) {
      violations.push(`${contract.path}: ${name} is re-exported but not imported from ${contract.trunk}`);
    }
  }
  // The seat-side dependencies are part of the boundary: one vanishing is a decision too.
  for (const dep of contract.seatDependencies) {
    if (!adapter.packageImports.includes(dep)) {
      violations.push(`${contract.path}: seat dependency ${dep} is no longer imported`);
    }
  }
  if (contract.importTimeSeam) {
    const seamCalls = adapter.topLevelCalls.filter(c => c.callee === contract.importTimeSeam!.callee);
    if (seamCalls.length !== 1) {
      violations.push(`${contract.path}: expected exactly one import-time ${contract.importTimeSeam.callee}(...) call, found ${seamCalls.length}`);
    } else if (seamCalls[0].firstArgument !== contract.importTimeSeam.reader) {
      violations.push(
        `${contract.path}: ${contract.importTimeSeam.callee} is called with ${seamCalls[0].firstArgument ?? 'a non-identifier'}, the list says ${contract.importTimeSeam.reader}`,
      );
    }
    if (!adapter.localFunctions.includes(contract.importTimeSeam.reader)) {
      violations.push(`${contract.path}: the reader ${contract.importTimeSeam.reader} is not declared here`);
    }
  } else if (adapter.topLevelCalls.length > 0) {
    violations.push(`${contract.path}: unexpected top-level calls [${adapter.topLevelCalls.map(c => c.callee).join(', ')}]`);
  }
  return violations;
}

function readAdapter(contract: SeatAdapterContract): string {
  return readFileSync(path.join(ROOT, contract.path), 'utf8');
}

describe('#4886 (iii) / #5852 — the two seat adapters that keep seat knowledge', () => {
  it('names the two adapter paths, and they exist', () => {
    expect(SEAT_ADAPTERS.map(a => a.path)).toEqual([
      'src/config/server-config.ts',
      'src/utils/shared-state-path.ts',
    ]);
    for (const contract of SEAT_ADAPTERS) {
      expect(existsSync(path.join(ROOT, contract.path)), contract.path).toBe(true);
    }
  });

  it('the members that stay server-side are exactly the listed ones (a member added or removed without the list fails)', () => {
    for (const contract of SEAT_ADAPTERS) {
      expect(contractViolations(contract, readAdapter(contract)), contract.path).toEqual([]);
    }
  });

  it('fails on a member added, removed or renamed without a change to the list', () => {
    const configContract = SEAT_ADAPTERS[0];
    const configText = readAdapter(configContract);
    // A member ADDED: a new export in the seat adapter is drift.
    const added = `${configText}\nexport const EXTRA_SEAT_MEMBER = 1;\n`;
    expect(contractViolations(configContract, added).join('\n')).toContain('EXTRA_SEAT_MEMBER');
    // A member REMOVED: the list still names it, the file no longer exports it.
    const removed = configText.replace('export function createMcpServer(', 'function createMcpServer(');
    expect(contractViolations(configContract, removed).join('\n')).toContain('createMcpServer');
    // The seam reader renamed: the import-time registration no longer points at the listed reader.
    const sharedContract = SEAT_ADAPTERS[1];
    const sharedText = readAdapter(sharedContract);
    const renamed = sharedText.replace('registerDotenvFallback(readFromDotenv)', 'registerDotenvFallback(readEnvFile)');
    expect(contractViolations(sharedContract, renamed).join('\n')).toContain('readEnvFile');
    // A second import-time seam call is drift too.
    const twice = `${sharedText}\nregisterDotenvFallback(readFromDotenv);\n`;
    expect(contractViolations(sharedContract, twice).join('\n')).toContain('exactly one import-time');
  });

  it('re-exports the trunk bindings themselves (identity, no shadow copy)', () => {
    expect(seatConfig.CACHE_CONFIG).toBe(coreConfig.CACHE_CONFIG);
    expect(seatConfig.INDEXING_CONFIG).toBe(coreConfig.INDEXING_CONFIG);
    expect(seatConfig.OUTPUT_CONFIG).toBe(coreConfig.OUTPUT_CONFIG);
    expect(seatConfig.ANTI_LEAK_CONFIG).toBe(coreConfig.ANTI_LEAK_CONFIG);
    const coreKeys = Object.keys(coreShared).sort();
    expect(Object.keys(seatShared).sort()).toEqual(coreKeys);
    const seatSharedAsRecord = seatShared as unknown as Record<string, unknown>;
    const coreSharedAsRecord = coreShared as unknown as Record<string, unknown>;
    for (const key of coreKeys) {
      expect(seatSharedAsRecord[key], `shared-state-path: ${key}`).toBe(coreSharedAsRecord[key]);
    }
  });

  it('each adapter\'s runtime surface is the trunk\'s minus what it holds back, plus the listed seat members', () => {
    const coreConfigKeys = Object.keys(coreConfig).sort();
    const expectedConfigKeys = [
      ...coreConfigKeys.filter(k => !SEAT_ADAPTERS[0].heldBackTrunkMembers.includes(k)),
      ...SEAT_ADAPTERS[0].seatMembers,
    ].sort();
    expect(Object.keys(seatConfig).sort()).toEqual(expectedConfigKeys);
    // And the trunk really carries the members the list says it holds back.
    for (const held of SEAT_ADAPTERS[0].heldBackTrunkMembers) {
      expect(coreConfigKeys, held).toContain(held);
      expect(Object.keys(seatConfig), held).not.toContain(held);
    }
    const expectedSharedKeys = [
      ...Object.keys(coreShared).filter(k => !SEAT_ADAPTERS[1].heldBackTrunkMembers.includes(k)),
      ...SEAT_ADAPTERS[1].seatMembers,
    ].sort();
    expect(Object.keys(seatShared).sort()).toEqual(expectedSharedKeys);
  });

  it('the seat config reads THIS server\'s version, and carries the MCP SDK', () => {
    const manifest = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as {
      version: string;
      name: string;
      dependencies?: Record<string, string>;
    };
    expect(seatConfig.SERVER_CONFIG.version).toBe(manifest.version);
    expect(seatConfig.SERVER_CONFIG.name).toBe(coreConfig.SERVER_NAME);
    const server = seatConfig.createMcpServer(seatConfig.SERVER_CONFIG);
    expect(typeof server.setRequestHandler).toBe('function');
    // The SDK is the seat's dependency: it is why createMcpServer stays here.
    expect(Object.keys(manifest.dependencies ?? {})).toContain('@modelcontextprotocol/sdk');
    const coreManifest = JSON.parse(
      readFileSync(path.join(ROOT, '..', '..', 'packages', 'vibesync-core', 'package.json'), 'utf8'),
    ) as { dependencies?: Record<string, string>; peerDependencies?: Record<string, string> };
    expect(coreManifest.dependencies ?? {}).not.toHaveProperty('@modelcontextprotocol/sdk');
    expect(coreManifest.peerDependencies ?? {}).not.toHaveProperty('@modelcontextprotocol/sdk');
  });
});
