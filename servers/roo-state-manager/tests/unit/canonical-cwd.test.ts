/**
 * Canonical cwd for vitest runs (roo-extensions#5318).
 *
 * Two blocks:
 * - the decision table of `adoptCanonicalCwd` — every argument is injected, so
 *   these tests never move the real cwd of the worker and Linux CI exercises
 *   the same table;
 * - a tripwire: every `vitest.config*.ts` of the package must reach
 *   `adoptCanonicalCwd()` at load, itself or through the config it imports.
 */
import { describe, expect, it, vi } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { adoptCanonicalCwd } from '../setup/canonical-cwd.js';

const packageDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

describe('adoptCanonicalCwd', () => {
  it('re-spells a lower-case drive letter (the failing cell of #5318: junction x d:)', () => {
    const chdir = vi.fn();
    const adopted = adoptCanonicalCwd('d:\\wt\\pkg', () => 'D:\\wt\\pkg', chdir, 'win32');
    expect(adopted).toBe('D:\\wt\\pkg');
    expect(chdir).toHaveBeenCalledTimes(1);
    expect(chdir).toHaveBeenCalledWith('D:\\wt\\pkg');
  });

  it('follows a junction target on the same drive', () => {
    const chdir = vi.fn();
    const adopted = adoptCanonicalCwd('d:\\alias\\pkg', () => 'D:\\real\\pkg', chdir, 'win32');
    expect(adopted).toBe('D:\\real\\pkg');
    expect(chdir).toHaveBeenCalledWith('D:\\real\\pkg');
  });

  it('leaves an already-canonical cwd alone', () => {
    const chdir = vi.fn();
    expect(adoptCanonicalCwd('D:\\wt\\pkg', (p) => p, chdir, 'win32')).toBeNull();
    expect(chdir).not.toHaveBeenCalled();
  });

  it('is inert off Windows: the realpath is not even consulted', () => {
    const realpath = vi.fn();
    const chdir = vi.fn();
    expect(adoptCanonicalCwd('/srv/pkg', realpath, chdir, 'linux')).toBeNull();
    expect(realpath).not.toHaveBeenCalled();
    expect(chdir).not.toHaveBeenCalled();
  });

  it('keeps the cwd when it cannot be resolved', () => {
    const chdir = vi.fn();
    const realpath = vi.fn(() => {
      throw new Error('ENOENT');
    });
    expect(adoptCanonicalCwd('Z:\\gone', realpath, chdir, 'win32')).toBeNull();
    expect(chdir).not.toHaveBeenCalled();
  });

  // The cwd is re-spelled, never relocated to another drive.
  it.each([
    ['a subst drive', 'x:\\pkg', 'C:\\real\\pkg'],
    ['a cross-drive junction', 'd:\\alias\\pkg', 'E:\\real\\pkg'],
    ['a mapped drive resolved to UNC', 'z:\\pkg', '\\\\server\\share\\pkg'],
  ])('does not move the cwd to another drive (%s)', (_case, cwd, canonical) => {
    const chdir = vi.fn();
    expect(adoptCanonicalCwd(cwd, () => canonical, chdir, 'win32')).toBeNull();
    expect(chdir).not.toHaveBeenCalled();
  });
});

describe('vitest configs adopt a canonical cwd', () => {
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
    const call = text.search(/^adoptCanonicalCwd\(\)\s*;?\s*$/m);
    return call !== -1 && text.includes("from './tests/setup/canonical-cwd.js'") && call < text.indexOf('export default');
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

  it.each(configs())('%s reaches adoptCanonicalCwd() at load', (name) => {
    expect(reaches(name)).toBe(true);
  });
});
