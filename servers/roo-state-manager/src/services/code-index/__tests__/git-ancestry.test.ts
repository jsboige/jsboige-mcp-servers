/**
 * #5825 — the git ancestry of a checkout, on REAL temporary repositories.
 *
 * The function's whole point is to agree with what git says about a path, so
 * mocking git would test the mock. Topology built here:
 *
 *   inner                      source repository
 *   super                      repository with submodule `mcps/internal` (cloned from inner)
 *   super/mcps/internal        a true submodule checkout  (the issue's second case)
 *   wt-sub                     a linked worktree OF THE SUBMODULE (the issue's first case,
 *                              `D:/Dev/wt-5341-descriptions-lot4`)
 *   wt-super                   a linked worktree of the superproject
 *   plain                      not a repository
 *
 * Contracts guarded here:
 *  1. a main worktree of a top-level repository has no ancestor;
 *  2. a submodule's ancestor is its superproject, prefixed with the submodule path;
 *  3. a worktree's ancestor is the main worktree, unprefixed;
 *  4. a worktree of a submodule chains both, nearest first, with ONE composed prefix;
 *  5. not a repository / a missing path / no git → no ancestor, never a throw;
 *  6. the env bounds refuse to turn a typo into an off switch.
 */
import { describe, test, expect, afterAll, beforeEach } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import {
	clearGitAncestryCache,
	listGitAncestors,
	normalizeGitRoot,
	resolveGitAncestryCacheTtlMs,
	resolveGitAncestryTimeoutMs,
	resolveMainCloneOf,
} from '../git-ancestry.js';

const git = (cwd: string, args: string[]): string =>
	execFileSync('git', ['-C', cwd, '-c', 'user.email=unit@test.invalid', '-c', 'user.name=unit', '-c', 'core.autocrlf=false', ...args], {
		encoding: 'utf-8',
		stdio: ['ignore', 'pipe', 'pipe'],
	}).trim();

function makeRepo(dir: string, files: Record<string, string>): string {
	execFileSync('git', ['init', '-q', dir]);
	for (const [rel, content] of Object.entries(files)) {
		const abs = join(dir, rel);
		mkdirSync(join(abs, '..'), { recursive: true });
		writeFileSync(abs, content);
	}
	git(dir, ['add', '-A']);
	git(dir, ['commit', '-q', '-m', 'init']);
	return dir;
}

const tmp = mkdtempSync(join(tmpdir(), 'rsm-5825-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const inner = makeRepo(join(tmp, 'inner'), { 'README.md': '# inner', 'src/a.ts': 'export 1;' });
const superRepo = makeRepo(join(tmp, 'super'), { 'README.md': '# super', 'docs/x.md': 'x' });
git(superRepo, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', inner, 'mcps/internal']);
git(superRepo, ['commit', '-q', '-m', 'submodule', '--allow-empty']);
const sub = join(superRepo, 'mcps', 'internal');
git(sub, ['worktree', 'add', '-q', '-b', 'wt-sub', join(tmp, 'wt-sub')]);
git(superRepo, ['worktree', 'add', '-q', '-b', 'wt-super', join(tmp, 'wt-super')]);
const plain = join(tmp, 'plain');
mkdirSync(plain);

beforeEach(() => clearGitAncestryCache());

describe('#5825 — listGitAncestors', () => {
	test('1. a main worktree of a top-level repository has no ancestor', async () => {
		await expect(listGitAncestors(superRepo)).resolves.toEqual([]);
	});

	test('2. a submodule resolves to its superproject, prefixed with the submodule path', async () => {
		const ancestors = await listGitAncestors(sub);
		expect(ancestors).toHaveLength(1);
		expect(ancestors[0].relation).toBe('submodule');
		expect(ancestors[0].root).toBe(normalizeGitRoot(superRepo));
		expect(ancestors[0].pathPrefix).toBe('mcps/internal');
		expect(ancestors[0].via).toEqual([`submodule of ${normalizeGitRoot(superRepo)}`]);
	});

	test('3. a linked worktree resolves to the main worktree, unprefixed', async () => {
		const ancestors = await listGitAncestors(join(tmp, 'wt-super'));
		expect(ancestors).toHaveLength(1);
		expect(ancestors[0].relation).toBe('worktree');
		expect(ancestors[0].root).toBe(normalizeGitRoot(superRepo));
		expect(ancestors[0].pathPrefix).toBe('');
	});

	test('4. a worktree of a submodule chains both ancestors, nearest first, with ONE composed prefix (the issue case)', async () => {
		const ancestors = await listGitAncestors(join(tmp, 'wt-sub'));
		expect(ancestors.map(a => [a.relation, a.root, a.pathPrefix])).toEqual([
			['worktree', normalizeGitRoot(sub), ''],
			['submodule', normalizeGitRoot(superRepo), 'mcps/internal'],
		]);
		expect(ancestors[1].via).toEqual([
			`worktree of ${normalizeGitRoot(sub)}`,
			`submodule of ${normalizeGitRoot(superRepo)}`,
		]);
	});

	test('5. not a repository, a missing path or a missing git → no ancestor, never a throw', async () => {
		await expect(listGitAncestors(plain)).resolves.toEqual([]);
		await expect(listGitAncestors(join(tmp, 'does-not-exist'))).resolves.toEqual([]);
		const previousPath = process.env.PATH;
		process.env.PATH = join(tmp, 'no-git-here');
		try {
			await expect(listGitAncestors(sub)).resolves.toEqual([]);
		} finally {
			process.env.PATH = previousPath;
		}
	});

	test('6. a subdirectory is not a checkout root: no ancestor, whatever checkout sits above it', async () => {
		// git answers from a subdirectory for the checkout above it: `<worktree>/docs`
		// used to resolve to the main worktree with an EMPTY prefix.
		await expect(listGitAncestors(join(tmp, 'wt-super', 'docs'))).resolves.toEqual([]);
		await expect(listGitAncestors(join(sub, 'src'))).resolves.toEqual([]);
		await expect(listGitAncestors(join(superRepo, 'docs'))).resolves.toEqual([]);
	});

	test('the result is a copy: a caller cannot mutate the cached ancestry', async () => {
		const first = await listGitAncestors(sub);
		first[0].pathPrefix = 'tampered';
		first[0].via.push('tampered');
		const second = await listGitAncestors(sub);
		expect(second[0].pathPrefix).toBe('mcps/internal');
		expect(second[0].via).toEqual([`submodule of ${normalizeGitRoot(superRepo)}`]);
	});
});

describe('#5825 — env bounds', () => {
	test('an unparsable or non-positive timeout falls back to the default', () => {
		expect(resolveGitAncestryTimeoutMs(undefined)).toBe(5000);
		expect(resolveGitAncestryTimeoutMs('abc')).toBe(5000);
		expect(resolveGitAncestryTimeoutMs('0')).toBe(5000);
		expect(resolveGitAncestryTimeoutMs('-3')).toBe(5000);
		expect(resolveGitAncestryTimeoutMs('1200')).toBe(1200);
	});

	test('a negative or unparsable TTL falls back to the default; 0 is the explicit kill-switch', () => {
		expect(resolveGitAncestryCacheTtlMs(undefined)).toBe(300000);
		expect(resolveGitAncestryCacheTtlMs('nope')).toBe(300000);
		expect(resolveGitAncestryCacheTtlMs('-1')).toBe(300000);
		expect(resolveGitAncestryCacheTtlMs('0')).toBe(0);
		expect(resolveGitAncestryCacheTtlMs('60000')).toBe(60000);
	});
});

describe('#5232 — resolveMainCloneOf', () => {
	test('a main clone is its own main clone', async () => {
		await expect(resolveMainCloneOf(superRepo)).resolves.toEqual({
			root: normalizeGitRoot(superRepo),
			relation: 'main-clone',
			via: [],
		});
	});

	test('a linked worktree resolves to the main worktree', async () => {
		await expect(resolveMainCloneOf(join(tmp, 'wt-super'))).resolves.toEqual({
			root: normalizeGitRoot(superRepo),
			relation: 'worktree',
			via: [`worktree of ${normalizeGitRoot(superRepo)}`],
		});
	});

	test('a submodule resolves to its superproject', async () => {
		await expect(resolveMainCloneOf(sub)).resolves.toEqual({
			root: normalizeGitRoot(superRepo),
			relation: 'submodule',
			via: [`submodule of ${normalizeGitRoot(superRepo)}`],
		});
	});

	test('a worktree of a submodule resolves to the topmost ancestor, with the whole chain in via', async () => {
		await expect(resolveMainCloneOf(join(tmp, 'wt-sub'))).resolves.toEqual({
			root: normalizeGitRoot(superRepo),
			relation: 'submodule',
			via: [
				`worktree of ${normalizeGitRoot(sub)}`,
				`submodule of ${normalizeGitRoot(superRepo)}`,
			],
		});
	});

	test('a subdirectory resolves to the main clone above its checkout (unlike listGitAncestors)', async () => {
		await expect(resolveMainCloneOf(join(superRepo, 'docs'))).resolves.toMatchObject({ root: normalizeGitRoot(superRepo), relation: 'main-clone' });
		await expect(resolveMainCloneOf(join(tmp, 'wt-super', 'docs'))).resolves.toMatchObject({ root: normalizeGitRoot(superRepo), relation: 'worktree' });
		await expect(resolveMainCloneOf(join(sub, 'src'))).resolves.toMatchObject({ root: normalizeGitRoot(superRepo), relation: 'submodule' });
	});

	test('a path outside any repository, a missing path or a spent budget yields null, never a throw', async () => {
		await expect(resolveMainCloneOf(plain)).resolves.toBeNull();
		await expect(resolveMainCloneOf(join(tmp, 'does-not-exist'))).resolves.toBeNull();
		await expect(resolveMainCloneOf(superRepo, { deadlineAt: Date.now() - 1 })).resolves.toBeNull();
	});
});
