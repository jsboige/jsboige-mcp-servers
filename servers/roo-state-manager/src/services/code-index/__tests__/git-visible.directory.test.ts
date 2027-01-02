/**
 * #6075: the disk and git on a FOLDER a `directory_prefix` named.
 *
 * `fileUnderRoot` is written for files and answers `false` for a folder; a prefix names a
 * folder. These tests read a REAL repository and a REAL disk (see
 * git-visible.named-path.test.ts): a mocked `git check-ignore` would prove that the code
 * calls what it says, not that the answer it reads is git's. The real git is wrapped, its
 * calls recorded: the path it is asked about is asserted. One stat is a stand-in, in one
 * test, for a disk that distinguishes case.
 */
import { describe, test, expect, beforeAll, afterAll, vi } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

vi.mock('fs', async (importOriginal) => {
	const actual = await importOriginal<typeof import('fs')>();
	return { ...actual, statSync: vi.fn(actual.statSync) };
});

vi.mock('child_process', async (importOriginal) => {
	const actual = await importOriginal<typeof import('child_process')>();
	return { ...actual, execFile: vi.fn(actual.execFile) };
});

import { execFile } from 'child_process';
import { probeDirectoryOnDisk, statNamedPath } from '../git-visible.js';

let root: string;

/** The paths git was asked to rule on, one array of arguments per call. */
const ignoreAsks = (): string[][] => vi.mocked(execFile).mock.calls.map(([, args]) => args as string[]).filter((args) => args.includes('check-ignore'));

beforeAll(() => {
	root = mkdtempSync(join(tmpdir(), 'git-visible-directory-'));
	execFileSync('git', ['-C', root, 'init'], { stdio: 'ignore' });
	writeFileSync(join(root, '.gitignore'), '.tmp/\nTemp-Census/\n');
	writeFileSync(join(root, 'README.md'), '# readme\n');
	mkdirSync(join(root, '.tmp', 'census'), { recursive: true });
	writeFileSync(join(root, '.tmp', 'census', 'notes.md'), 'notes\n');
	mkdirSync(join(root, 'empty'), { recursive: true });
	mkdirSync(join(root, 'Temp-Census'), { recursive: true });
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe('probeDirectoryOnDisk (#6075)', () => {
	test('a folder git ignores is on the disk, and git says so when it is asked about the folder', async () => {
		// the file lookup was written for files: the same path is no file to it
		expect(statNamedPath([root], '.tmp/census')).toBe('absent');
		vi.mocked(execFile).mockClear();
		expect(await probeDirectoryOnDisk(root, ['.tmp', 'census'])).toEqual({ stat: 'folder', git_ignored: true });
		expect(ignoreAsks()).toEqual([['-C', root, 'check-ignore', '-q', '--', '.tmp/census']]);
	});

	test('a folder git does not ignore is on the disk', async () => {
		expect(await probeDirectoryOnDisk(root, ['empty'])).toEqual({ stat: 'folder', git_ignored: false });
	});

	test('a path that is nowhere is absent, and a file is no folder', async () => {
		vi.mocked(execFile).mockClear();
		expect(await probeDirectoryOnDisk(root, ['nowhere'])).toEqual({ stat: 'absent', git_ignored: null });
		expect(await probeDirectoryOnDisk(root, ['readme.md'])).toEqual({ stat: 'absent', git_ignored: null });
		// nothing is there: git is not asked
		expect(ignoreAsks()).toEqual([]);
	});

	test('what cannot be looked for is not looked for: a dotted segment, no segment', async () => {
		expect(await probeDirectoryOnDisk(root, ['..', 'elsewhere'])).toEqual({ stat: 'not_checked', git_ignored: null });
		expect(await probeDirectoryOnDisk(root, ['...', 'elsewhere'])).toEqual({ stat: 'not_checked', git_ignored: null });
		expect(await probeDirectoryOnDisk(root, [])).toEqual({ stat: 'not_checked', git_ignored: null });
	});

	test('under a root that is not a repository the folder is found, and git does not answer', async () => {
		const other = mkdtempSync(join(tmpdir(), 'git-visible-directory-other-'));
		try {
			mkdirSync(join(other, 'folder'));
			expect(await probeDirectoryOnDisk(other, ['folder'])).toEqual({ stat: 'folder', git_ignored: null });
		} finally {
			rmSync(other, { recursive: true, force: true });
		}
	});

	test('on a disk that distinguishes case the folder is read by segment, and git is asked for the spelling the disk holds', async () => {
		// the spelling the reader holds is refused by the stat; the real disk answers the other
		const refused = join(root, 'temp-census');
		expect(readdirSync(root)).toContain('Temp-Census');
		const { statSync: realStat } = await vi.importActual<typeof import('fs')>('fs');
		const stat = vi.mocked(statSync);
		stat.mockImplementation(((path: unknown) => {
			if (path === refused) throw Object.assign(new Error('ENOENT: no such spelling'), { code: 'ENOENT' });
			return realStat(path as string);
		}) as any);
		vi.mocked(execFile).mockClear();
		try {
			expect(await probeDirectoryOnDisk(root, ['temp-census'])).toEqual({ stat: 'folder', git_ignored: true });
		} finally {
			stat.mockImplementation(realStat);
		}
		expect(ignoreAsks()).toEqual([['-C', root, 'check-ignore', '-q', '--', 'Temp-Census']]);
	});
});
