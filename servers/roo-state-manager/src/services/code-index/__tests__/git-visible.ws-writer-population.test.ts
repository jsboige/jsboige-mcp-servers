/**
 * #2609 (lever A'): the parent's `ws-` writer population = the parent's git-visible
 * files + those of each POPULATED first-hand submodule, prefixed with its path.
 *
 * Real temporary repositories: the function's whole point is to agree with what git
 * lists, so mocking git would test the mock.
 *
 * Contracts guarded here:
 *  1. a populated listed gitlink contributes its files, prefixed;
 *  2. an unpopulated gitlink contributes nothing (guard 0: `git -C` would resolve
 *     to the parent — the parent's own files must not be duplicated under the prefix);
 *  3. a submodule that is not on the list never contributes (reference checkouts);
 *  4. a plain directory named like a listed submodule is not a gitlink: nothing;
 *  5. not a git workspace → null.
 */
import { describe, test, expect, afterAll } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdtempSync, existsSync, mkdirSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { listFilesHoldingWord, listWsWriterPopulationPaths } from '../git-visible.js';

const git = (cwd: string, args: string[]): string =>
	execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf-8' }).trim();

function makeRepo(dir: string, files: Record<string, string>): string {
	execFileSync('git', ['init', '-q', dir]);
	git(dir, ['config', 'user.email', 'unit@test.invalid']);
	git(dir, ['config', 'user.name', 'unit']);
	git(dir, ['config', 'core.autocrlf', 'false']);
	for (const [rel, content] of Object.entries(files)) {
		const abs = join(dir, rel);
		mkdirSync(join(abs, '..'), { recursive: true });
		writeFileSync(abs, content);
	}
	git(dir, ['add', '-A']);
	git(dir, ['commit', '-q', '-m', 'init']);
	return dir;
}

const tmp = mkdtempSync(join(tmpdir(), 'rsm-2609-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const inner = makeRepo(join(tmp, 'inner'), { 'README.md': '# inner', 'src/a.ts': 'export 1;' });
const innerHead = git(inner, ['rev-parse', 'HEAD']);

function makeParent(
	name: string,
	state: { gitlink: boolean; populated: boolean },
	sub = 'mcps/internal',
): string {
	const parent = makeRepo(join(tmp, name), { 'README.md': '# parent', 'docs/x.md': 'x' });
	if (state.gitlink) {
		git(parent, ['update-index', '--add', '--cacheinfo', `160000,${innerHead},${sub}`]);
		git(parent, ['commit', '-q', '-m', 'gitlink']);
	}
	if (state.populated) {
		execFileSync('git', ['clone', '-q', inner, join(parent, sub)]);
	} else {
		// an unpopulated submodule IS an empty directory: `git -C` on it
		// resolves to the parent repository (guard 0)
		mkdirSync(join(parent, sub), { recursive: true });
	}
	return parent;
}

describe('#2609 — listWsWriterPopulationPaths', () => {
	test('1. a populated first-hand submodule contributes its files, prefixed', async () => {
		const parent = makeParent('p1', { gitlink: true, populated: true });
		const paths = await listWsWriterPopulationPaths(parent);
		expect(paths).not.toBeNull();
		expect(paths).toContain('mcps/internal/README.md');
		expect(paths).toContain('mcps/internal/src/a.ts');
		// the gitlink path itself, as `git ls-files` prints it, is still there
		expect(paths).toContain('mcps/internal');
		expect(paths).toContain('docs/x.md');
		// no duplication of the parent's files under the prefix
		expect(paths).not.toContain('mcps/internal/docs/x.md');
	});

	test('2. an unpopulated gitlink contributes nothing (guard 0)', async () => {
		const parent = makeParent('p2', { gitlink: true, populated: false });
		const paths = await listWsWriterPopulationPaths(parent);
		expect(paths).toContain('mcps/internal');
		expect(paths?.filter((p) => p.startsWith('mcps/internal/'))).toEqual([]);
	});

	test('3. a populated gitlink that is not on the list (a reference checkout) never contributes', async () => {
		const parent = makeParent('p3', { gitlink: true, populated: true }, 'roo-code');
		const paths = await listWsWriterPopulationPaths(parent);
		expect(paths).toContain('roo-code');
		expect(paths?.filter((p) => p.startsWith('roo-code/'))).toEqual([]);
	});

	test('4. a populated directory that is not a gitlink contributes nothing', async () => {
		const parent = makeParent('p4', { gitlink: false, populated: true });
		const paths = await listWsWriterPopulationPaths(parent);
		expect(paths).not.toContain('mcps/internal/README.md');
	});

	test('5. not a git workspace → null', async () => {
		const empty = join(tmp, 'not-a-repo');
		expect(existsSync(empty)).toBe(false);
		expect(await listWsWriterPopulationPaths(empty)).toBeNull();
	});
});

describe('#6080 — listFilesHoldingWord', () => {
	const files = {
		'src/tail.py': 'def strip_quote_tail(x):\n    return x\n',
		'src/other.py': 'strip_quote_tails = 1\n',
		'docs/accentué.md': 'see strip_quote_tail\n',
	};

	test('the tracked files that hold the word as a whole word, paths unquoted', async () => {
		const repo = makeRepo(join(tmp, 'g1'), files);
		writeFileSync(join(repo, 'untracked.py'), 'strip_quote_tail');
		expect((await listFilesHoldingWord(repo, 'strip_quote_tail', 20_000))?.sort()).toEqual(['docs/accentué.md', 'src/tail.py']);
	});

	test('no match is an empty list, an unreadable root is null: absence is never guessed', async () => {
		const repo = makeRepo(join(tmp, 'g2'), files);
		expect(await listFilesHoldingWord(repo, 'no_such_word', 20_000)).toEqual([]);
		expect(await listFilesHoldingWord(join(tmp, 'not-a-repo'), 'strip_quote_tail', 20_000)).toBeNull();
	});

	test('a populated first-hand submodule is read too, prefixed', async () => {
		const parent = makeParent('g3', { gitlink: true, populated: true });
		expect(await listFilesHoldingWord(parent, 'export', 20_000)).toEqual(['mcps/internal/src/a.ts']);
	});
});
