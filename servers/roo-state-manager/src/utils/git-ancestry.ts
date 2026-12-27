/**
 * The git ancestry of a checkout — a trunk helper, owned by neither tool domain.
 *
 * Two readers share one walk, one on each side of the #2190 V/C boundary, which
 * is why the module lives under `src/utils/` and not under `services/code-index/`:
 *   - #5825 (conversations side): `listGitAncestors`, the roots whose `ws-*`
 *     collection can serve a path that owns none — reached through the seat
 *     adapter `services/code-index/git-ancestry.ts`;
 *   - #5232 (vibesync side): `resolveMainCloneOf`, the main clone a workstation
 *     path belongs to, for the dashboard author normalisation (decision ai-01
 *     27/12, volet `lane-path-author`) — reached by `tools/roosync/dashboard.ts`.
 * `src/utils/` is trunk in both boundary instruments
 * (`tests/unit/tool-domain-boundary.test.ts`,
 * `tests/unit/architecture/vibesync-boundary.test.ts`): a vibesync tool must not
 * import the code-index engine, and that edge is not allowlisted.
 *
 * #5825 — the git ancestry of a checkout: the roots whose `ws-*` collection can
 * serve a path that owns none.
 *
 * The `ws-*` collection is keyed on a PATH hash, and two kinds of checkout have a
 * parent that hash cannot see:
 *   - a linked worktree (`git worktree add`) has the main worktree of the SAME
 *     repository: same layout, so the requested root's files sit at the same
 *     relative paths there (the path prefix is empty) — only the branch may differ;
 *   - a submodule has the superproject that lists it, and the parent's ws-writer
 *     population already carries the submodule's files under `<submodule>/…`
 *     (WS_WRITER_FIRST_HAND_SUBMODULES) — the path prefix is the submodule's path.
 *
 * Measured on the #5564 corpus (po-2026, 25/12/2026): 5 of 66 codebase_search
 * calls answered `collection_not_found` for exactly this reason — a worktree of
 * mcps/internal (p37, p45) and mcps/internal itself (p61, p62, p66) — while the
 * same query on the main clone returned its target.
 *
 * Read-only (`rev-parse` and `config --get` only) and fail-open everywhere: no
 * git, not a repository, a timeout or an unreadable answer yields NO ancestor —
 * the reader then keeps its honest diagnostic, never a guessed one. A plain
 * subdirectory of a repository is deliberately NOT an ancestor: the supplement
 * corpus is keyed on the remote and holds paths relative to the repository root,
 * which a subdirectory request could not rewrite honestly.
 */
import { execFile } from 'child_process';
import { realpathSync } from 'fs';
import { basename, dirname, isAbsolute, relative, resolve } from 'path';

export type GitAncestorRelation = 'worktree' | 'submodule';

export interface GitAncestor {
	/** Absolute root of the ancestor checkout, forward slashes. */
	root: string;
	/** `worktree`: root is the main worktree of the same repository. `submodule`: root is the superproject listing it. */
	relation: GitAncestorRelation;
	/**
	 * The requested root's location inside `root` (forward slashes, no trailing
	 * slash) — '' when the requested root has the same layout as `root`.
	 */
	pathPrefix: string;
	/** The chain from the requested root down to (and including) this ancestor, e.g. "worktree of D:/dev/repo". */
	via: string[];
}

/**
 * Bounds each git fork — a hung git must never hold a search past its own
 * deadline. An invalid (NaN/≤0) value falls back to the default: a NaN bound
 * would time out every fork at once and silently disarm the whole resolution.
 */
export function resolveGitAncestryTimeoutMs(raw: string | undefined): number {
	const t = Number.parseInt(raw ?? '5000', 10);
	return Number.isFinite(t) && t > 0 ? t : 5000;
}
/**
 * The ancestry of a path does not change under a search: cached per root, like
 * the supplement name. `0` is the kill-switch; an invalid value falls back to the
 * default (an env typo must not silently disable the cache).
 */
export function resolveGitAncestryCacheTtlMs(raw: string | undefined): number {
	const t = Number.parseInt(raw ?? '300000', 10);
	if (!Number.isFinite(t) || t < 0) return 300000;
	return t;
}
/** worktree → main → superproject → its own main is already one more hop than the fleet shows. */
const MAX_HOPS = 4;

const ancestryCache = new Map<string, { value: GitAncestor[]; expiresAt: number }>();

/** Test hook — clears the per-root ancestry cache. */
export function clearGitAncestryCache(): void {
	ancestryCache.clear();
}

/** A git answer, or null when git could not answer (fail-open) or the budget is spent. */
function git(root: string, args: string[], budgetMs?: number): Promise<string | null> {
	const perCall = resolveGitAncestryTimeoutMs(process.env.GIT_ANCESTRY_TIMEOUT_MS);
	const timeoutMs = budgetMs === undefined ? perCall : Math.min(perCall, budgetMs);
	if (timeoutMs <= 0) return Promise.resolve(null);
	return new Promise((resolveOut) => {
		execFile(
			'git',
			['-C', root, ...args],
			{ timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
			(err, stdout) => resolveOut(err ? null : String(stdout)),
		);
	});
}

/** Forward slashes, absolute — the form the reader hashes and reports. */
export function normalizeGitRoot(path: string): string {
	return resolve(path).replace(/\\/g, '/');
}

/** Comparison key of a path: forward slashes, lowercase on Windows (case-insensitive filesystem). */
function pathKey(path: string): string {
	const normalized = normalizeGitRoot(path);
	return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

/**
 * The key of a path as the FILESYSTEM spells it: git echoes the long name of a
 * directory a caller may hold under an 8.3 or a linked spelling (a CI temp
 * directory, a symlinked /tmp). A path that cannot be resolved keeps its own key.
 */
function canonicalKey(path: string): string {
	try {
		return pathKey(realpathSync.native(path));
	} catch {
		return pathKey(path);
	}
}

/**
 * The ancestry's time budget: `left()` is what remains before the caller's
 * deadline (undefined = unbounded). A hung git fork is cut at the smaller of its
 * own bound and the remaining budget, and the walk stops when nothing remains.
 */
interface AncestryBudget {
	left(): number | undefined;
}

const UNBOUNDED: AncestryBudget = { left: () => undefined };

function budgetUntil(deadlineAt: number | undefined): AncestryBudget {
	if (deadlineAt === undefined) return UNBOUNDED;
	return { left: () => deadlineAt - Date.now() };
}

/** The superproject's working-tree root when `root` is a submodule checkout; null otherwise. */
async function superprojectRoot(root: string, budget: AncestryBudget): Promise<string | null> {
	const out = await git(root, ['rev-parse', '--show-superproject-working-tree'], budget.left());
	const value = out?.trim();
	return value ? normalizeGitRoot(value) : null;
}

/**
 * The main worktree of the repository `root` belongs to — null when `root` IS the
 * main worktree. A linked worktree is the one case where `--git-dir` (its own,
 * under `<gitdir>/worktrees/<name>`) differs from `--git-common-dir` (the shared one).
 *
 * The main worktree's PATH is read from `core.worktree`, relative to the common
 * dir, and only then from the common dir itself (`<main>/.git`): `worktree list`
 * is NOT usable here — for a submodule it names the main worktree by its GIT DIR
 * (`<super>/.git/modules/<name>`), measured on git 2.50 with exactly the topology
 * of the issue (a worktree of mcps/internal).
 */
async function mainWorktreeRoot(root: string, budget: AncestryBudget): Promise<string | null> {
	const [gitDir, commonDir] = await Promise.all([
		git(root, ['rev-parse', '--git-dir'], budget.left()),
		git(root, ['rev-parse', '--git-common-dir'], budget.left()),
	]);
	if (gitDir === null || commonDir === null) return null;
	const common = resolve(root, commonDir.trim());
	if (pathKey(resolve(root, gitDir.trim())) === pathKey(common)) return null;
	const coreWorktree = await git(root, ['config', '--get', 'core.worktree'], budget.left());
	const configured = coreWorktree?.trim();
	if (configured) return normalizeGitRoot(resolve(common, configured));
	if (basename(common) === '.git') return normalizeGitRoot(dirname(common));
	return null;
}

async function computeGitAncestors(workspaceRoot: string, budget: AncestryBudget): Promise<GitAncestor[]> {
	const ancestors: GitAncestor[] = [];
	const via: string[] = [];
	const seen = new Set<string>();
	let current = normalizeGitRoot(workspaceRoot);
	seen.add(pathKey(current));
	let pathPrefix = '';

	// Only a checkout ROOT has ancestors. From a subdirectory git still answers for
	// the checkout above it: `<linked worktree>/docs` resolved to the main worktree
	// with an EMPTY prefix, so the whole repository was served under paths said to
	// be relative to `docs` (measured on the review of this change). A path git does
	// not name as a top level — a subdirectory, or a spelling git does not echo
	// (junction, substituted drive) — keeps the reader's honest diagnostic.
	const topLevel = await git(current, ['rev-parse', '--show-toplevel'], budget.left());
	if (topLevel === null || !topLevel.trim() || canonicalKey(topLevel.trim()) !== canonicalKey(current)) return ancestors;

	for (let hop = 0; hop < MAX_HOPS; hop++) {
		const left = budget.left();
		if (left !== undefined && left <= 0) break;
		const superRoot = await superprojectRoot(current, budget);
		if (superRoot !== null) {
			if (seen.has(pathKey(superRoot))) break;
			const rel = relative(superRoot, current).replace(/\\/g, '/');
			// A superproject that does not contain the checkout is no usable ancestor.
			if (!rel || rel.startsWith('..') || isAbsolute(rel)) break;
			pathPrefix = pathPrefix ? `${rel}/${pathPrefix}` : rel;
			via.push(`submodule of ${superRoot}`);
			ancestors.push({ root: superRoot, relation: 'submodule', pathPrefix, via: [...via] });
			seen.add(pathKey(superRoot));
			current = superRoot;
			continue;
		}
		const mainRoot = await mainWorktreeRoot(current, budget);
		if (mainRoot !== null) {
			if (seen.has(pathKey(mainRoot))) break;
			via.push(`worktree of ${mainRoot}`);
			ancestors.push({ root: mainRoot, relation: 'worktree', pathPrefix, via: [...via] });
			seen.add(pathKey(mainRoot));
			current = mainRoot;
			continue;
		}
		break;
	}
	return ancestors;
}

/**
 * The ancestors of a checkout, NEAREST FIRST: the ones whose collection the reader
 * should try after the requested root's own hash ladder misses. Empty when the
 * root is a main worktree of a top-level repository, or when git cannot say (or
 * did not answer within `deadlineAt`, the caller's budget in epoch ms).
 */
export async function listGitAncestors(workspaceRoot: string, options: { deadlineAt?: number } = {}): Promise<GitAncestor[]> {
	const key = pathKey(workspaceRoot);
	const cached = ancestryCache.get(key);
	if (cached && cached.expiresAt > Date.now()) return cached.value.map(a => ({ ...a, via: [...a.via] }));
	const value = await computeGitAncestors(workspaceRoot, budgetUntil(options.deadlineAt));
	// A walk cut by the deadline is NOT an answer — it is not cached either.
	const ttlMs = resolveGitAncestryCacheTtlMs(process.env.GIT_ANCESTRY_CACHE_TTL_MS);
	if (ttlMs > 0 && (options.deadlineAt === undefined || options.deadlineAt > Date.now())) {
		ancestryCache.set(key, { value, expiresAt: Date.now() + ttlMs });
	}
	return value.map(a => ({ ...a, via: [...a.via] }));
}

/**
 * #5232 — the main clone a workstation path belongs to, for the dashboard
 * author normalisation (decision ai-01 27/12, volet `lane-path-author`).
 *
 * Where `listGitAncestors` answers « which `ws-*` collection can serve this
 * checkout », this answers « which workspace NAME does this path belong to »:
 * the checkout holding `path` (its top level, reached from a subdirectory as
 * well), then the same ancestry (#5825) — the topmost ancestor when there is
 * one (a linked worktree, a submodule, a worktree of a submodule), otherwise
 * the checkout itself as a main clone. `null` when `path` is not inside any
 * repository (or git cannot say, or the budget is spent): the caller keeps the
 * path as it is.
 */
export interface GitMainClone {
	/** Absolute root of the main clone (or of the topmost superproject), forward slashes. */
	root: string;
	/** `worktree` / `submodule`: the checkout resolves to that ancestor; `main-clone`: the checkout is one. */
	relation: GitAncestorRelation | 'main-clone';
	/** The chain from the requested checkout down to `root` (empty for a main clone). */
	via: string[];
}

export async function resolveMainCloneOf(path: string, options: { deadlineAt?: number } = {}): Promise<GitMainClone | null> {
	const budget = budgetUntil(options.deadlineAt);
	const topLevel = await git(normalizeGitRoot(path), ['rev-parse', '--show-toplevel'], budget.left());
	const value = topLevel?.trim();
	if (!value) return null;
	const checkoutRoot = normalizeGitRoot(value);
	const ancestors = await listGitAncestors(checkoutRoot, options);
	const left = budget.left();
	// A walk cut by the deadline is NOT an answer: a partial chain must not pass
	// for a main clone (the caller keeps its path untouched).
	if (left !== undefined && left <= 0) return null;
	if (ancestors.length > 0) {
		const top = ancestors[ancestors.length - 1];
		return { root: top.root, relation: top.relation, via: [...top.via] };
	}
	return { root: checkoutRoot, relation: 'main-clone', via: [] };
}
