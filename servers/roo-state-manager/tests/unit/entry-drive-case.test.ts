/**
 * Drive-letter case of the entry for vitest runs (roo-extensions#5318).
 *
 * Two blocks:
 * - the decision table of `adoptEntryDriveCase` — every argument is injected,
 *   so these tests never move the real cwd of the worker and Linux CI
 *   exercises the same table;
 * - a tripwire: every `vitest.config*.ts` of the package must reach
 *   `adoptEntryDriveCase()` at load, itself or through the config it imports.
 */
import { describe, expect, it, vi } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { adoptEntryDriveCase } from '../setup/entry-drive-case.js';

const packageDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/** The script `vitest run` enters, relative to the package it is run from. */
const ENTRY = 'node_modules\\vitest\\vitest.mjs';

describe('adoptEntryDriveCase', () => {
  // The failing cell of #5318: `npm --prefix d:/...` in a worktree whose `node_modules` is a junction.
  it('adopts the entry letter when the entry path crosses a junction (d: typed, D: entered)', () => {
    const chdir = vi.fn();
    const realpath = vi.fn((p: string): string => (p.endsWith(ENTRY) ? `D:\\real\\pkg\\${ENTRY}` : p));
    const adopted = adoptEntryDriveCase('d:\\wt\\pkg', `d:\\wt\\pkg\\${ENTRY}`, realpath, chdir, 'win32');
    expect(adopted).toBe('D:\\wt\\pkg');
    expect(chdir).toHaveBeenCalledTimes(1);
    expect(chdir).toHaveBeenCalledWith('D:\\wt\\pkg');
  });

  it('does the same in the mirror image (D: typed, d: entered)', () => {
    const chdir = vi.fn();
    const realpath = (p: string): string => (p.endsWith(ENTRY) ? `d:\\real\\pkg\\${ENTRY}` : p);
    expect(adoptEntryDriveCase('D:\\wt\\pkg', `D:\\wt\\pkg\\${ENTRY}`, realpath, chdir, 'win32')).toBe('d:\\wt\\pkg');
    expect(chdir).toHaveBeenCalledWith('d:\\wt\\pkg');
  });

  // The cell the first version of the PR broke: no junction on the entry path, the core stays `d:\`.
  it('leaves a lower-case cwd alone when the entry is lower-case too', () => {
    const chdir = vi.fn();
    expect(adoptEntryDriveCase('d:\\pkg', `d:\\pkg\\${ENTRY}`, (p) => p, chdir, 'win32')).toBeNull();
    expect(chdir).not.toHaveBeenCalled();
  });

  it('leaves an upper-case cwd alone when the entry is upper-case', () => {
    const chdir = vi.fn();
    expect(adoptEntryDriveCase('D:\\pkg', `D:\\pkg\\${ENTRY}`, (p) => p, chdir, 'win32')).toBeNull();
    expect(chdir).not.toHaveBeenCalled();
  });

  it('keeps the rest of the cwd exactly as typed', () => {
    const chdir = vi.fn();
    const realpath = (p: string): string => (p.endsWith(ENTRY) ? `D:\\REAL\\pkg\\${ENTRY}` : p);
    expect(adoptEntryDriveCase('d:\\real\\pkg', `D:\\REAL\\pkg\\${ENTRY}`, realpath, chdir, 'win32')).toBe(
      'D:\\real\\pkg',
    );
  });

  it('resolves the entry, never the cwd', () => {
    const realpath = vi.fn((p: string): string => p);
    const chdir = vi.fn();
    expect(adoptEntryDriveCase('d:\\pkg', `D:\\pkg\\${ENTRY}`, realpath, chdir, 'win32')).toBe('D:\\pkg');
    expect(realpath.mock.calls).toEqual([[`D:\\pkg\\${ENTRY}`]]);
  });

  it('is inert off Windows: nothing is resolved', () => {
    const realpath = vi.fn((p: string): string => p);
    const chdir = vi.fn();
    const entry = '/srv/pkg/node_modules/vitest/vitest.mjs';
    expect(adoptEntryDriveCase('/srv/pkg', entry, realpath, chdir, 'linux')).toBeNull();
    expect(realpath).not.toHaveBeenCalled();
    expect(chdir).not.toHaveBeenCalled();
  });

  it('is inert without an entry (programmatic API): nothing is resolved', () => {
    const realpath = vi.fn((p: string): string => p);
    const chdir = vi.fn();
    expect(adoptEntryDriveCase('d:\\pkg', null, realpath, chdir, 'win32')).toBeNull();
    expect(realpath).not.toHaveBeenCalled();
    expect(chdir).not.toHaveBeenCalled();
  });

  it('keeps the cwd when the entry cannot be resolved', () => {
    const chdir = vi.fn();
    const realpath = vi.fn((): string => {
      throw new Error('ENOENT');
    });
    expect(adoptEntryDriveCase('d:\\pkg', `D:\\pkg\\${ENTRY}`, realpath, chdir, 'win32')).toBeNull();
    expect(chdir).not.toHaveBeenCalled();
  });

  // Only the letter is adopted, never the drive: the cwd stays where it was put.
  it.each([
    ['a global install on another drive', 'd:\\pkg', `C:\\global\\${ENTRY}`],
    ['a cross-drive junction', 'd:\\alias\\pkg', `E:\\real\\pkg\\${ENTRY}`],
    ['a mapped drive resolved to UNC', 'z:\\pkg', `\\\\server\\share\\pkg\\${ENTRY}`],
    ['a UNC cwd', '\\\\server\\share\\pkg', `D:\\pkg\\${ENTRY}`],
    ['a UNC cwd and a UNC entry', '\\\\server\\share\\pkg', `\\\\server\\share\\pkg\\${ENTRY}`],
  ])('leaves the cwd alone (%s)', (_case, cwd, entered) => {
    const chdir = vi.fn();
    expect(adoptEntryDriveCase(cwd, entered, (p) => p, chdir, 'win32')).toBeNull();
    expect(chdir).not.toHaveBeenCalled();
  });
});

describe('vitest configs adopt the entry drive-letter case', () => {
  const CONFIG_NAME = /^vitest\.config(\.[a-z-]+)?\.ts$/;
  const BASE_IMPORT = /from '\.\/(vitest\.config(?:\.[a-z-]+)?)\.js'/;

  const configs = (): string[] =>
    readdirSync(packageDir)
      .filter((name) => CONFIG_NAME.test(name))
      .sort();
  const source = (name: string): string => readFileSync(path.join(packageDir, name), 'utf8');

  /** True when the config calls the helper at load, before its export is built. */
  const adopts = (name: string): boolean => {
    const text = source(name);
    const call = text.search(/^adoptEntryDriveCase\(\)\s*;?\s*$/m);
    return call !== -1 && text.includes("from './tests/setup/entry-drive-case.js'") && call < text.indexOf('export default');
  };

  /** True when the config adopts, or imports (transitively) a config that does. */
  const reaches = (name: string, visited = new Set<string>()): boolean => {
    const stem = name.replace(/\.ts$/, '');
    if (visited.has(stem)) return false;
    visited.add(stem);
    if (adopts(name)) return true;
    const base = source(name).match(BASE_IMPORT)?.[1];
    return base === undefined ? false : reaches(`${base}.ts`, visited);
  };

  it('is not vacuous: the package declares config files, the default one among them', () => {
    expect(configs()).toContain('vitest.config.ts');
  });

  it.each(configs())('%s reaches adoptEntryDriveCase() at load', (name) => {
    expect(reaches(name)).toBe(true);
  });
});
