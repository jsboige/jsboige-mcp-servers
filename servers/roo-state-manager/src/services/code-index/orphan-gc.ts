/**
 * #5885 — the orphan content GC: the content points of files the writer never
 * indexed.
 *
 * The writer's own GC (step 7 of ws-index-writer.ts) only purges the files it
 * holds a CACHE POINT for. The corpus Zoo left behind carries content points
 * and no cache point — 1 052 dead files on CoursIA, 288 on Epita (ai-01, 27/12)
 * — and since Zoo was stopped on the fleet (08/11) nobody purges them any
 * more: they take room in the collection and in every search's candidate list
 * (a single CoursIA query filtered 57 dead paths after the fact).
 *
 * What this module does NOT do: ADOPT those files. Adoption would put content
 * Zoo never indexed into a served collection. It only DECIDES which of them
 * are provably gone and hands the list to the writer, which deletes their
 * points — after the writer has claimed the collection.
 *
 * The proof that a file is gone is TWO absences: absent from the disk AND
 * absent from the default branch of the repository. A file missing only from
 * the checked-out branch (a switch, a worktree, a sparse checkout) is not
 * gone: it is there, and purging it would empty a served collection of a file
 * the project still has.
 *
 * Everything here is READ-ONLY. The deletion belongs to the writer, which
 * orders it after its claim and after its write.
 */
import { existsSync, statSync } from 'fs';
import { join } from 'path';
import type { QdrantLike } from './supplement-index.js';
import { listDefaultBranchPaths } from './git-visible.js';

/**
 * The kill-switch of the orphan purge. `'1'` lets a WRITE pass delete the
 * content points of the provably-gone files; any other value (or absent)
 * leaves the collection alone — the plan is still computed and reported (a
 * dry run is a forecast, not a gesture), but nothing is deleted.
 *
 * It is OFF by default on purpose: the first real pass waits for the
 * `[REPAIRED]` of `myia-ai-01:qdrant` (the qdrant degradation of 27/12), and a
 * mass write on a served collection is not a decision a lane takes alone.
 */
export const WS_WRITER_ORPHAN_GC_ENV = 'WS_WRITER_ORPHAN_GC';

/** How many orphan files a single pass may purge (the rest wait for the next one). */
export const WS_WRITER_ORPHAN_GC_MAX_ENV = 'WS_WRITER_ORPHAN_GC_MAX';

/**
 * The share of the collection's content files a pass may purge at once. Above
 * it the pass REFUSES: a share that large is the signature of an unreadable
 * workspace root or an unmounted disk, not of a few deleted files.
 */
export const WS_WRITER_ORPHAN_GC_SHARE_ENV = 'WS_WRITER_ORPHAN_GC_SHARE';

/** Default per-pass cap (the measured dead corpus is 1 052 files on CoursIA). */
export const WS_WRITER_ORPHAN_GC_DEFAULT_MAX = 2000;

/** Default refusal threshold — a fifth of the collection's content files. */
export const WS_WRITER_ORPHAN_GC_DEFAULT_SHARE = 0.2;

/** How many paths the report carries as a sample. */
export const WS_WRITER_ORPHAN_GC_SAMPLE = 10;

/**
 * How many scroll pages the content-file scan may read (1 000 points each).
 * 500 pages = 500 000 points: the inherited CoursIA corpus carries ~440 000
 * content points, so one pass sees it whole. A collection bigger than that is
 * scanned in part and the plan says so (`orphan_gc_scan_truncated`).
 */
export const WS_WRITER_ORPHAN_GC_SCAN_PAGES = 500;

/**
 * The comparison key of a path. Windows and macOS filesystems are
 * case-INsensitive: a content point written as `Docs/A.md` and a branch path
 * written as `docs/a.md` are the same file, and a case-sensitive comparison
 * would call the second one absent.
 */
const CASE_INSENSITIVE_FS = process.platform === 'win32' || process.platform === 'darwin';

/** The key two paths are compared on. */
export function pathKey(path: string): string {
	return CASE_INSENSITIVE_FS ? path.toLowerCase() : path;
}

/** Whether the orphan purge may delete anything. */
export function isOrphanGcEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return env[WS_WRITER_ORPHAN_GC_ENV] === '1';
}

/** The per-pass cap (a positive integer, or the default). */
export function orphanGcMaxFiles(env: NodeJS.ProcessEnv = process.env): number {
	const raw = Number(env[WS_WRITER_ORPHAN_GC_MAX_ENV]);
	return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : WS_WRITER_ORPHAN_GC_DEFAULT_MAX;
}

/** The refusal threshold (a share in (0, 1], or the default). */
export function orphanGcMaxShare(env: NodeJS.ProcessEnv = process.env): number {
	const raw = Number(env[WS_WRITER_ORPHAN_GC_SHARE_ENV]);
	return Number.isFinite(raw) && raw > 0 && raw <= 1 ? raw : WS_WRITER_ORPHAN_GC_DEFAULT_SHARE;
}

/**
 * The forward-slash form of a stored path. The content points carry NATIVE
 * separators (`toNativeRel`), the git tree and the cache points carry
 * forward-slash ones — the two sets are only comparable in one convention.
 */
export function toPosixPath(path: string): string {
	return path.replace(/\\/g, '/');
}

/** The distinct content filePaths of a collection, read with a bounded scroll. */
export interface ContentFilePaths {
	/** The distinct paths, forward-slash. */
	paths: string[];
	/** The scan hit its page cap: the counts below are lower bounds. */
	truncated: boolean;
	/** The content points the scan read. */
	points: number;
}

/**
 * The distinct content filePaths of a collection.
 *
 * The metadata points (the writer's own cache points, the sentinel) are
 * excluded by the same clause every other read of the collection uses
 * (`must_not type=metadata`): a cache point is bookkeeping, not content.
 */
export async function listContentFilePaths(
	client: QdrantLike,
	collection: string,
	options: { maxPages?: number } = {},
): Promise<ContentFilePaths> {
	const out = new Set<string>();
	let points = 0;
	let truncated = false;
	if (typeof client.scroll !== 'function') return { paths: [], truncated: false, points: 0 };
	const maxPages = options.maxPages ?? WS_WRITER_ORPHAN_GC_SCAN_PAGES;
	let offset: any;
	for (let page = 0; page < maxPages; page++) {
		const res: any = await client.scroll(collection, {
			limit: 1000,
			...(offset !== undefined && offset !== null ? { offset } : {}),
			filter: { must_not: [{ key: 'type', match: { value: 'metadata' } }] },
			with_payload: { include: ['filePath'] },
			with_vector: false,
		});
		for (const p of res?.points ?? res?.result?.points ?? []) {
			points++;
			const filePath = p?.payload?.filePath;
			if (typeof filePath === 'string' && filePath) out.add(toPosixPath(filePath));
		}
		offset = res?.next_page_offset ?? res?.result?.next_page_offset;
		if (offset === undefined || offset === null) break;
		if (page === maxPages - 1) truncated = true;
	}
	return { paths: [...out], truncated, points };
}

/** What a pass would purge, and why it would not. */
export interface OrphanGcPlan {
	/**
	 * - `planned` — a list of provably-gone files was produced (possibly empty);
	 * - `refused` — the plan refused (unreadable root, share above the threshold);
	 * - `unavailable` — the default branch could not be read, so nothing is provable.
	 *
	 * Whether a pass ACTS on a planned list is the writer's decision (the
	 * kill-switch): this plan only says what is provably gone.
	 */
	status: 'planned' | 'refused' | 'unavailable';
	/** Content files without a cache point whose file is absent from the disk. */
	candidates: number;
	/** Of those, also absent from the default branch — the provably-gone ones. */
	purgeable: number;
	/** Absent from the disk but PRESENT on the default branch: kept (the branch is the truth). */
	kept_on_default_branch: number;
	/**
	 * Absent from the disk but UNDER A GITLINK: kept. The files of a submodule
	 * belong to its own repository, not to this tree — an unpopulated submodule
	 * would make every one of them look absent.
	 */
	kept_under_gitlink: number;
	/** The paths a pass may purge (capped by the per-pass cap). */
	purge: string[];
	/** A sample of the purgeable paths — what the report carries. */
	sample: string[];
	/** The distinct content filePaths seen — the denominator of the share. */
	content_files: number;
	/** `purgeable / content_files`. */
	share: number;
	/** The content scan hit its page cap: the counts are lower bounds. */
	truncated_scan: boolean;
	/** Why the plan refused or could not answer. */
	reason?: string;
	/** What the report must say about this plan. */
	warnings: string[];
}

/** The inputs of the plan. */
export interface OrphanGcPlanOptions {
	client: QdrantLike;
	collection: string;
	workspaceRoot: string;
	/** The files the writer manages (its cache points) — any separator convention. */
	managedPaths: Iterable<string>;
	/** The per-pass cap. */
	maxFiles?: number;
	/** The refusal threshold (a share). */
	maxShare?: number;
	/** The page cap of the content scan. */
	maxPages?: number;
}

/**
 * Which content files are provably gone — the plan. READ-ONLY: it writes
 * nothing and deletes nothing.
 *
 * A file is a candidate when it holds content points, holds NO cache point
 * (the writer never indexed it — the Zoo-era corpus) and is absent from the
 * disk. It is PURGEABLE only when the default branch does not hold it either.
 * Everything else is kept, and the plan says how many were kept.
 */
export async function planOrphanContentPurge(options: OrphanGcPlanOptions): Promise<OrphanGcPlan> {
	const maxFiles = options.maxFiles ?? WS_WRITER_ORPHAN_GC_DEFAULT_MAX;
	const maxShare = options.maxShare ?? WS_WRITER_ORPHAN_GC_DEFAULT_SHARE;
	const warnings: string[] = [];
	const plan: OrphanGcPlan = {
		status: 'planned',
		candidates: 0,
		purgeable: 0,
		kept_on_default_branch: 0,
		kept_under_gitlink: 0,
		purge: [],
		sample: [],
		content_files: 0,
		share: 0,
		truncated_scan: false,
		warnings,
	};

	const content = await listContentFilePaths(options.client, options.collection, { maxPages: options.maxPages });
	plan.content_files = content.paths.length;
	plan.truncated_scan = content.truncated;
	if (content.truncated) {
		warnings.push(
			`orphan_gc_scan_truncated: the content scan stopped at its page cap (${options.maxPages ?? WS_WRITER_ORPHAN_GC_SCAN_PAGES} ` +
			`pages) — the counts below are lower bounds, not the whole collection.`
		);
	}
	if (content.paths.length === 0) return plan;

	const managed = new Set<string>();
	for (const p of options.managedPaths) managed.add(pathKey(toPosixPath(p)));
	const orphans = content.paths.filter((p) => !managed.has(pathKey(p)));
	if (orphans.length === 0) return plan;

	// The workspace root itself: an unreadable root would make EVERY file look
	// absent, and the purge would empty the collection.
	let rootReadable = true;
	try {
		rootReadable = statSync(options.workspaceRoot).isDirectory();
	} catch {
		rootReadable = false;
	}
	if (!rootReadable) {
		plan.status = 'refused';
		plan.reason = `the workspace root ${options.workspaceRoot} is not a readable directory`;
		warnings.push(
			`orphan_gc_refused: ${plan.reason} — every file would look absent, so nothing is purged (#5885).`
		);
		return plan;
	}

	const absent = orphans.filter((p) => !existsSync(join(options.workspaceRoot, p)));
	plan.candidates = absent.length;
	if (absent.length === 0) return plan;

	const branch = await listDefaultBranchPaths(options.workspaceRoot);
	if (branch === null) {
		plan.status = 'unavailable';
		plan.reason = 'the default branch of the workspace cannot be read (no origin/<default> ref, or git unavailable)';
		warnings.push(
			`orphan_gc_unavailable: ${plan.reason} — absence from the disk alone proves nothing (a file may be ` +
			`missing only from the checked-out branch), so nothing is purged (#5885).`
		);
		return plan;
	}

	// The branch's paths, keyed the way two paths are compared on this platform.
	const branchPaths = new Set<string>();
	for (const p of branch.paths) branchPaths.add(pathKey(p));
	// A path under a gitlink is kept whatever this tree says: its files belong
	// to the submodule's own repository. An unpopulated submodule (a fresh
	// clone, before `submodule update`) would otherwise look like a mass deletion.
	// Both sides go through pathKey: on a case-insensitive filesystem a content
	// point stored as `Vendor/Lib/a.md` sits under the gitlink `vendor/lib`.
	const gitlinkKeys = [...branch.gitlinks].map(pathKey);
	const underGitlink = (p: string) => {
		const key = pathKey(p);
		for (const g of gitlinkKeys) {
			if (key === g || key.startsWith(`${g}/`)) return true;
		}
		return false;
	};
	const purgeable: string[] = [];
	for (const p of absent) {
		if (underGitlink(p)) plan.kept_under_gitlink++;
		else if (!branchPaths.has(pathKey(p))) purgeable.push(p);
	}
	plan.kept_on_default_branch = absent.length - purgeable.length - plan.kept_under_gitlink;
	plan.purgeable = purgeable.length;
	plan.share = content.paths.length > 0 ? purgeable.length / content.paths.length : 0;

	if (plan.kept_under_gitlink > 0) {
		warnings.push(
			`orphan_gc_gitlink_kept: ${plan.kept_under_gitlink} file(s) absent from the disk sit under a submodule ` +
			`and were kept — their absence is answerable only by the submodule's own repository (#5885).`
		);
	}

	if (plan.share > maxShare) {
		plan.status = 'refused';
		plan.reason =
			`${purgeable.length} of ${content.paths.length} content file(s) (${(plan.share * 100).toFixed(1)} %) would be ` +
			`purged, above the threshold of ${(maxShare * 100).toFixed(1)} %`;
		warnings.push(
			`orphan_gc_refused: ${plan.reason}. A share that large is the signature of an unreadable workspace root or ` +
			`an unmounted disk, not of deleted files — nothing is purged (#5885).`
		);
		return plan;
	}

	plan.purge = purgeable.slice(0, maxFiles);
	if (purgeable.length > plan.purge.length) {
		warnings.push(
			`orphan_gc_capped: ${purgeable.length} file(s) would be purged, the per-pass cap is ${maxFiles} — ` +
			`${purgeable.length - plan.purge.length} of them wait for the next pass (#5885).`
		);
	}
	plan.sample = plan.purge.slice(0, WS_WRITER_ORPHAN_GC_SAMPLE);
	return plan;
}
