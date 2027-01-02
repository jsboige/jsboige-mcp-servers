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
import { existsSync, readdirSync, statSync, type Stats } from 'fs';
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
 * #6075: what a stat says about a path a query named, under the roots given in order.
 *
 * The git-visible listing (#4352) does not hold the files git ignores, so a name that
 * resolves to nothing there may still be a file: `.tmp/`, build output, an ignored
 * folder. The ignored files are NOT listed to find it — measured on web2, 01/01: one
 * `ls-files --others --ignored --exclude-standard` of roo-extensions takes 24 s and
 * returns 176,130 files — the path is stat'ed where the query spells it.
 *
 * `'not_checked'`: nothing was looked at — the path cannot be stat'ed (a wildcard, a `..`
 * segment), no root was given, or the disk did not let the stat through. It is NOT
 * "absent".
 */
export type NamedPathStat = 'file' | 'absent' | 'not_checked';

/**
 * A path to stat under a root as spelled: relative, plain segments, no wildcard. A segment
 * made of dots alone (`.`, `..`, `...`) is refused: the root is a boundary.
 */
const STATABLE_RELATIVE_PATH_RE = /^(?!\.+(?:\/|$))[\w.@-]+(?:\/(?!\.+(?:\/|$))[\w.@-]+)*$/;

/** A folder that is absent says so; any other failure of the read is not an absence. */
function isAbsentPathError(err: unknown): boolean {
	const code = (err as { code?: unknown }).code;
	return code === 'ENOENT' || code === 'ENOTDIR';
}

/**
 * A spelled path under `root` that `isWanted` accepts: its path as the DISK spells it
 * (forward slashes, root-relative) when it is there, `false` = none is, `null` = the disk
 * did not answer. The query lowercases a name, so once the stat of the spelled path has
 * said absent, each segment is looked for in its folder under the other spellings of its
 * case — a disk may distinguish them (Linux, WSL), and one folder is read by segment,
 * never the ignored files of the workspace.
 */
function locatedUnderRoot(root: string, relativePath: string, isWanted: (stats: Stats) => boolean): string | false | null {
	try {
		if (isWanted(statSync(join(root, relativePath)))) return relativePath;
	} catch (err) {
		if (!isAbsentPathError(err)) return null;
	}
	let candidate = root;
	const spelled: string[] = [];
	for (const segment of relativePath.split('/')) {
		let entries: string[];
		try {
			entries = readdirSync(candidate);
		} catch (err) {
			return isAbsentPathError(err) ? false : null;
		}
		const other = entries.find((entry) => entry.toLowerCase() === segment.toLowerCase());
		if (other === undefined) return false;
		spelled.push(other);
		candidate = join(candidate, other);
	}
	try {
		return isWanted(statSync(candidate)) ? spelled.join('/') : false;
	} catch (err) {
		return isAbsentPathError(err) ? false : null;
	}
}

/** A spelled path under `root`: `true` = a file is there, `false` = none is, `null` = the disk did not answer. */
function fileUnderRoot(root: string, relativePath: string): boolean | null {
	const found = locatedUnderRoot(root, relativePath, (stats) => stats.isFile());
	return found === null ? null : found !== false;
}

function locateNamedPath(roots: readonly string[], relativePath: string): { stat: NamedPathStat; root: string | null } {
	if (roots.length === 0 || !STATABLE_RELATIVE_PATH_RE.test(relativePath)) return { stat: 'not_checked', root: null };
	let unreadable = false;
	for (const root of roots) {
		const seen = fileUnderRoot(root, relativePath);
		if (seen === true) return { stat: 'file', root };
		if (seen === null) unreadable = true;
	}
	return unreadable ? { stat: 'not_checked', root: null } : { stat: 'absent', root: null };
}

/** #6075: is a file at `relativePath` under one of `roots` — read `NamedPathStat` first. */
export function statNamedPath(roots: readonly string[], relativePath: string): NamedPathStat {
	return locateNamedPath(roots, relativePath).stat;
}

/**
 * Does git ignore `relativePath` under `root`? `null` = git did not answer (not a
 * repository, a path inside a nested one): "not ignored" is then not established either.
 */
export function gitIgnoresPath(root: string, relativePath: string): Promise<boolean | null> {
	return new Promise((resolveOut) => {
		execFile(
			'git',
			['-C', root, 'check-ignore', '-q', '--', relativePath],
			{ timeout: 5_000, windowsHide: true },
			// git check-ignore exits 1 when nothing is ignored: an answer, not a failure.
			(err) => resolveOut(err ? ((err as { code?: unknown }).code === 1 ? false : null) : true),
		);
	});
}

/** #6075: the disk and git on a path a query named. `git_ignored` is read only under the root that holds the file. */
export interface NamedPathProbe {
	stat: NamedPathStat;
	/** The root the file was found under; null when none holds it or nothing was looked at. */
	root: string | null;
	/** `true` = git ignores the path there, `false` = it does not, `null` = not read or not answered. */
	git_ignored: boolean | null;
}

export async function probeNamedPathOnDisk(roots: readonly string[], relativePath: string): Promise<NamedPathProbe> {
	const { stat, root } = locateNamedPath(roots, relativePath);
	const git_ignored = root === null ? null : await gitIgnoresPath(root, relativePath);
	return { stat, root, git_ignored };
}

/**
 * #6075: what a stat says about a FOLDER a `directory_prefix` named, under one root.
 *
 * `'not_checked'`: nothing was looked at — no segment, a dotted segment (`..`: the root is
 * a boundary), or a disk that did not let the read through. It is NOT "absent".
 */
export type DirectoryStat = 'folder' | 'absent' | 'not_checked';

/** #6075: the disk and git on a folder a `directory_prefix` named. */
export interface DirectoryProbe {
	stat: DirectoryStat;
	/**
	 * `true` = git ignores the folder under the root, `false` = it does not, `null` = not
	 * read (no folder to ask of) or git did not answer.
	 */
	git_ignored: boolean | null;
}

/**
 * #6075: is a folder at `segments` under `root`, and does git ignore it there? The listing
 * the corpora are built from holds no file git ignores, so a prefix whose listing is empty
 * may still name a full folder (`.tmp/census-po2024`, po-2024). `fileUnderRoot` is written
 * for files and answers `false` for a folder: the folder is located for what it is. The
 * segments come as the reader lowercases them; git is asked for the path the disk
 * answered, and only when the folder is there. The ignored files are NOT listed (see
 * `NamedPathStat`).
 */
export async function probeDirectoryOnDisk(root: string, segments: readonly string[]): Promise<DirectoryProbe> {
	const relativePath = segments.join('/');
	const located = relativePath === '' || segments.some((segment) => /^\.+$/.test(segment))
		? null
		: locatedUnderRoot(root, relativePath, (stats) => stats.isDirectory());
	if (located === null) return { stat: 'not_checked', git_ignored: null };
	if (located === false) return { stat: 'absent', git_ignored: null };
	return { stat: 'folder', git_ignored: await gitIgnoresPath(root, located) };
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
