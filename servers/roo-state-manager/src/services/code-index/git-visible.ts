/**
 * #4352 (a3): the git-visible file list of a workspace, in one place.
 *
 * Zoo lists files with ripgrep, which honours `.gitignore`; a disk walk does not.
 * Measured on ai-01, 25/10: the walk finds 10,856 candidate files under
 * D:/roo-extensions, git sees 7,604, and 7,017 of the 7,018 files indexed in
 * ws-59e7574de63c6e62 are among those 7,604 (none under a gitignored `build-*`
 * dir). Both readers of that list — the coverage denominator of `codebase_search`
 * and the supplement index selection — must agree on what "git-visible" means,
 * so the two git calls live here and nowhere else.
 */
import { execFile } from 'child_process';
import { existsSync } from 'fs';
import { join } from 'path';

/**
 * Tracked files plus untracked-but-not-ignored files, as `git ls-files` prints
 * them: workspace-relative, forward slashes. Empty array = git ran but sees
 * nothing; `null` = not a git workspace (or git unavailable) — the caller decides
 * what to do, and must not read `null` as "no files".
 *
 * Submodule contents are NOT recursed into (`--recurse-submodules` is omitted on
 * purpose by default): each submodule is its own repository with its own remote,
 * so it gets its own `sup-` collection instead of being folded into the parent's.
 * `git ls-files` then lists the gitlink path alone, which has no extension and is
 * filtered out downstream by `classifyZooPath`.
 */
export function listGitVisiblePaths(
	workspaceRoot: string,
	options: { includeSubmodules?: boolean } = {},
): Promise<string[] | null> {
	const git = (args: string[]) => new Promise<string>((resolveOut, reject) => {
		execFile(
			'git',
			['-C', workspaceRoot, ...args],
			{ maxBuffer: 64 * 1024 * 1024, timeout: 20_000, windowsHide: true },
			(err, stdout) => (err ? reject(err) : resolveOut(String(stdout))),
		);
	});
	return (async () => {
		try {
			const recursive = options.includeSubmodules ? ['--recurse-submodules'] : [];
			const tracked = await git(['ls-files', ...recursive, '-z']);
			const untracked = await git(['ls-files', '--others', '--exclude-standard', '-z']);
			const seen = new Set<string>();
			for (const p of `${tracked}\0${untracked}`.split('\0')) {
				if (p) seen.add(p);
			}
			return [...seen];
		} catch {
			return null;
		}
	})();
}

/**
 * #2609 (lever A'): the first-hand submodules whose files belong to the parent's
 * `ws-` population. Only a listed gitlink that is POPULATED counts — an unpopulated
 * one is an empty directory, and `git -C` on it resolves to the parent repository.
 * `roo-code` / `zoo-code` are not listed: they are reference checkouts.
 */
export const WS_WRITER_FIRST_HAND_SUBMODULES: readonly string[] = ['mcps/internal'];

/**
 * #2609: the population of the parent's `ws-` writer, in one list for its three
 * readers (the writer, the supplement selection, the coverage denominator):
 * the parent's git-visible files, then those of each populated first-hand
 * submodule, prefixed with the submodule path (`mcps/internal/...`) — the form
 * the stored points already carry. `null` = the parent is not a git workspace.
 * A submodule that cannot be listed contributes nothing.
 */
export async function listWsWriterPopulationPaths(workspaceRoot: string): Promise<string[] | null> {
	const own = await listGitVisiblePaths(workspaceRoot);
	if (own === null) return null;
	const paths = [...own];
	for (const sub of WS_WRITER_FIRST_HAND_SUBMODULES) {
		if (!own.includes(sub)) continue;
		const root = join(workspaceRoot, sub);
		if (!existsSync(join(root, '.git'))) continue;
		const inner = await listGitVisiblePaths(root);
		if (inner === null) continue;
		for (const p of inner) paths.push(`${sub}/${p}`);
	}
	return paths;
}

/**
 * #6080: the tracked files that hold `word` as a whole word, same spelling and same
 * population roots as `listWsWriterPopulationPaths` (the parent, then each populated
 * first-hand submodule). Empty array = git read everything and found nothing; `null` = one
 * of the reads failed or ran out of time, so neither absence nor rarity is established.
 */
export async function listFilesHoldingWord(workspaceRoot: string, word: string, timeoutMs: number): Promise<string[] | null> {
	const grep = (root: string) => new Promise<string[] | null>((resolveOut) => {
		execFile(
			'git',
			['-C', root, 'grep', '-l', '-I', '-z', '-w', '-F', '-e', word],
			{ maxBuffer: 64 * 1024 * 1024, timeout: timeoutMs, windowsHide: true },
			// git grep exits 1 when nothing matches: an answer, not a failure.
			(err, stdout) => resolveOut(err ? ((err as { code?: unknown }).code === 1 ? [] : null) : String(stdout).split('\0').filter(Boolean)),
		);
	});
	const subs = WS_WRITER_FIRST_HAND_SUBMODULES.filter((sub) => existsSync(join(workspaceRoot, sub, '.git')));
	const lists = await Promise.all([
		grep(workspaceRoot),
		...subs.map(async (sub) => (await grep(join(workspaceRoot, sub)))?.map((path) => `${sub}/${path}`) ?? null),
	]);
	return lists.some((list) => list === null) ? null : (lists as string[][]).flat();
}

/**
 * The files of the workspace's DEFAULT branch, read from the remote-tracking
 * ref — `origin/<default>`.
 *
 * #5885: a file absent from the disk may be absent only from the CHECKED-OUT
 * branch (a switch, a worktree, a sparse checkout). The default branch is the
 * one that says whether the file still exists in the project at all. The
 * orphan GC purges a file only when it is absent from the disk AND from here.
 *
 * `null` = the default branch cannot be established (no remote, no fetched
 * ref, git unavailable). It is NOT "an empty branch": a branch that cannot be
 * read proves nothing, so the caller keeps every file it cannot refute.
 */
export async function listDefaultBranchPaths(workspaceRoot: string): Promise<DefaultBranchFiles | null> {
	const git = (args: string[]) => new Promise<string>((resolveOut, reject) => {
		execFile(
			'git',
			['-C', workspaceRoot, ...args],
			{ maxBuffer: 64 * 1024 * 1024, timeout: 20_000, windowsHide: true },
			(err, stdout) => (err ? reject(err) : resolveOut(String(stdout))),
		);
	});
	// `origin/HEAD` is the remote's own answer — the ref it points at is the
	// default branch. When it answers it is the ONLY candidate: falling back to
	// a guessed name could read a STALE `origin/main` while the real default is
	// `origin/trunk`, and call a file "absent" that the default branch holds
	// (#5885 review). When it does not answer (a clone without it), the usual
	// names are tried below.
	let pinned: string | null = null;
	try {
		const head = (await git(['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD'])).trim();
		// `symbolic-ref` prints `refs/remotes/origin/main`: strip the prefix whole,
		// leaving `origin/main`. `replace(/^refs\/remotes\//, 'origin/')` used to
		// yield `origin/origin/main` — a ref that never exists, so origin/HEAD was
		// never read and the loop always fell through to the guessed names.
		if (head) pinned = head.replace(/^refs\/remotes\//, '');
	} catch {
		// no origin/HEAD — the fallbacks below answer or none does
	}
	const candidates: string[] = pinned
		? [pinned]
		: ['origin/main', 'origin/master', 'origin/develop'];
	for (const ref of candidates) {
		try {
			await git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
		} catch {
			continue; // the ref does not exist here
		}
		try {
			// `ls-tree -r -z` (with the modes, not `--name-only`): a gitlink is a
			// `160000 commit` entry, and its FILES are not in this tree at all —
			// they live in the submodule's own repository. The paths under a
			// gitlink are therefore not "absent from the default branch": they
			// are simply not answerable here.
			//
			// `-z` is required for the paths: without it git QUOTES any path that
			// is not plain ASCII (`"docs/\303\251t\303\251.md"`), which equals no
			// stored path — an accented file the default branch holds read as
			// absent (measured on ai-01, 29/12: 11 paths on CoursIA, 2 on Epita,
			// 1 on roo-extensions). With `-z` the paths are raw and NUL-separated:
			// no trim, no unquote.
			const out = await git(['ls-tree', '-r', '-z', ref]);
			const paths = new Set<string>();
			const gitlinks = new Set<string>();
			for (const entry of out.split('\0')) {
				const tab = entry.indexOf('\t');
				if (tab < 0) continue;
				const meta = entry.slice(0, tab).split(/\s+/);
				const path = entry.slice(tab + 1);
				if (!path) continue;
				if (meta[0] === '160000') gitlinks.add(path);
				else paths.add(path);
			}
			return { ref, paths, gitlinks };
		} catch {
			// the tree cannot be read — try the next candidate (none when pinned)
		}
	}
	return null;
}

/** The default branch of a workspace: its ref and the paths it holds. */
export interface DefaultBranchFiles {
	/** The remote-tracking ref the files were read from (`origin/main`). */
	ref: string;
	/** The paths of that tree, forward-slash, workspace-relative. */
	paths: Set<string>;
	/**
	 * The gitlinks of that tree (the submodule paths, `160000 commit`). The
	 * files UNDER a gitlink are not in this tree: they belong to the
	 * submodule's own repository, so their absence here proves nothing.
	 */
	gitlinks: Set<string>;
}

/** The `origin` URL of a workspace, or null when there is none (not a repo, no remote). */
export function readOriginUrl(workspaceRoot: string): Promise<string | null> {
	return new Promise((resolveOut) => {
		execFile(
			'git',
			['-C', workspaceRoot, 'config', '--get', 'remote.origin.url'],
			{ timeout: 10_000, windowsHide: true },
			(err, stdout) => resolveOut(err ? null : String(stdout).trim() || null),
		);
	});
}
