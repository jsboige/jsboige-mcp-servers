/**
 * #6075: the disk and git on a path a query named.
 *
 * The git-visible listing (#4352) does not hold the files git ignores, so a name that
 * resolves to nothing there may still be a file: a `.tmp/` folder, build output. These
 * tests read a REAL repository and a REAL disk: a mocked `git check-ignore` would prove
 * that the code calls what it says, not that the answer it reads is git's. One stat is a
 * stand-in, in one test: a disk that distinguishes case is read on a seat whose disk
 * answers any spelling.
 */
import { describe, test, expect, beforeAll, afterAll, vi } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { probeNamedPathOnDisk, statNamedPath } from '../git-visible.js';

// the real stat by default: the disk answers for real in every test but one
vi.mock('fs', async (importOriginal) => {
	const actual = await importOriginal<typeof import('fs')>();
	return { ...actual, statSync: vi.fn(actual.statSync) };
});

let root: string;

beforeAll(() => {
	root = mkdtempSync(join(tmpdir(), 'git-visible-named-path-'));
	execFileSync('git', ['-C', root, 'init'], { stdio: 'ignore' });
	writeFileSync(join(root, '.gitignore'), '.tmp/\n');
	mkdirSync(join(root, '.tmp'), { recursive: true });
	writeFileSync(join(root, '.tmp', '34937_table_lot5.md'), 'lot 5\n');
	writeFileSync(join(root, 'README.md'), '# readme\n');
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe('statNamedPath / probeNamedPathOnDisk (#6075)', () => {
	test('a file git ignores is on the disk, and git says so', async () => {
		expect(statNamedPath([root], '.tmp/34937_table_lot5.md')).toBe('file');
		expect(await probeNamedPathOnDisk([root], '.tmp/34937_table_lot5.md'))
			.toEqual({ stat: 'file', root, git_ignored: true });
	});

	test('a file git lists is not ignored', async () => {
		expect(await probeNamedPathOnDisk([root], 'README.md'))
			.toEqual({ stat: 'file', root, git_ignored: false });
	});

	test('the name is lowercased by the reader: the disk still answers for it', () => {
		expect(statNamedPath([root], 'readme.md')).toBe('file');
	});

	test('on a disk that distinguishes case, each folder is read for the other spellings: same answer', async () => {
		mkdirSync(join(root, 'DL-08-Fr'), { recursive: true });
		writeFileSync(join(root, 'DL-08-Fr', 'ReadMe.md'), '# readme\n');
		// the disk's own spellings, read once: the stat below answers these alone
		const spellings = (folder: string, prefix: string): string[] =>
			readdirSync(folder, { withFileTypes: true })
				.filter((entry) => entry.name !== '.git')
				.flatMap((entry) => (entry.isDirectory() ? spellings(join(folder, entry.name), `${prefix}${entry.name}/`) : [`${prefix}${entry.name}`]));
		const disk = new Set(spellings(root, ''));
		const { statSync: realStat } = await vi.importActual<typeof import('fs')>('fs');
		const stat = vi.mocked(statSync);
		stat.mockImplementation(((path: unknown) => {
			const relative = String(path).slice(root.length).replace(/\\/g, '/').replace(/^\//, '');
			if (!disk.has(relative)) throw Object.assign(new Error('ENOENT: no such spelling'), { code: 'ENOENT' });
			return realStat(path);
		}) as any);
		try {
			// the name as the reader lowercases it; the folder as the query spells it, or lowercased too
			expect(statNamedPath([root], 'readme.md')).toBe('file');
			expect(statNamedPath([root], 'dl-08-fr/readme.md')).toBe('file');
			expect(statNamedPath([root], 'DL-08-FR/readme.md')).toBe('file');
			// absent stays absent: the file, or its folder
			expect(statNamedPath([root], 'dl-08-fr/nope.md')).toBe('absent');
			expect(statNamedPath([root], 'nope/readme.md')).toBe('absent');
		} finally {
			stat.mockImplementation(realStat);
		}
	});

	test('a path that is nowhere is absent, and git is not asked about it', async () => {
		expect(statNamedPath([root], 'nope.md')).toBe('absent');
		expect(await probeNamedPathOnDisk([root], 'nope.md'))
			.toEqual({ stat: 'absent', root: null, git_ignored: null });
	});

	test('what cannot be looked for is not looked for: a wildcard, a `..` segment, no root', () => {
		expect(statNamedPath([root], '.tmp/*.md')).toBe('not_checked');
		// the root is a boundary: a dotted segment never leaves it
		expect(statNamedPath([root], '../outside.md')).toBe('not_checked');
		expect(statNamedPath([root], 'a/../../outside.md')).toBe('not_checked');
		expect(statNamedPath([root], '.../outside.md')).toBe('not_checked');
		// a dotfile is a name, not a dotted segment
		expect(statNamedPath([root], '.gitignore')).toBe('file');
		expect(statNamedPath([], 'README.md')).toBe('not_checked');
	});

	test('the first root that holds the file wins', async () => {
		const other = mkdtempSync(join(tmpdir(), 'git-visible-other-'));
		try {
			writeFileSync(join(other, 'README.md'), '# other\n');
			const probe = await probeNamedPathOnDisk([other, root], 'README.md');
			expect(probe.root).toBe(other);
			expect(probe.git_ignored).toBeNull(); // not a repository: git did not answer
		} finally {
			rmSync(other, { recursive: true, force: true });
		}
	});
});
