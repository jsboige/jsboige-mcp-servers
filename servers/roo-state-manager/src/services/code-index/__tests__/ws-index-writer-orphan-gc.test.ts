/**
 * #5885 — the ORPHAN content GC of the ws writer.
 *
 * The writer's own GC only reaches the files it holds a CACHE POINT for. The
 * corpus Zoo left behind carries content points and no cache point — 1 052
 * dead files on CoursIA (ai-01, 27/12) — and since Zoo was stopped on the
 * fleet nobody purges them any more.
 *
 * The proof that such a file is GONE is TWO absences: absent from the disk
 * AND absent from the default branch. A file missing only from the
 * checked-out branch is there.
 *
 * The witnesses below, one by one:
 *
 *  - THE WITNESS: a content file without a cache point, absent from the disk
 *    and from the default branch, is PURGED — and it is NOT purged on the
 *    pre-#5885 code (the red witness: the points stay);
 *  - THE BRANCHED FILE: absent from the disk but PRESENT on the default
 *    branch is KEPT — its points stay;
 *  - THE THRESHOLD: above the refusal threshold the pass refuses, says so in
 *    `warnings`, and purges nothing;
 *  - THE DRY RUN: it renders the count and a sample of the paths, and
 *    deletes nothing;
 *  - THE KILL-SWITCH: with it off, a write pass purges nothing (the first
 *    real pass waits for the `[REPAIRED]` of myia-ai-01:qdrant);
 *  - THE UNREADABLE BRANCH: a workspace whose default branch cannot be read
 *    proves nothing — nothing is purged;
 *  - THE UNPOPULATED SUBMODULE: files under a gitlink absent from the disk
 *    are kept (they belong to another repository);
 *  - THE MANAGED FILES: a file the writer indexed is never an orphan.
 */
import { describe, test, expect, afterAll, afterEach } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, unlinkSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
	joinZooWriterPath,
	toNativeRel,
	runWsIndexWriter,
	wsWriterCachePointId,
	type WsIndexWriterDeps,
} from '../ws-index-writer.js';
import { parseZooMarkdownContent, toZooPointPayload, zooPointId } from '../zoo-parity.js';
import { listDefaultBranchPaths } from '../git-visible.js';
import type { QdrantLike } from '../supplement-index.js';

const PREFIX = 'd:\\test\\ws';
const COLLECTION = 'ws-aaaaaaaaaaaaaaaa';
const MODEL = 'test-embedding-model';

/** A short document: one block, enough to own a content point. */
const SMALL = '# Small\n\n' + 'a content line for the small document\n'.repeat(4);
/** The file that is gone from everywhere: disk AND default branch. */
const ORPHAN = 'docs/orphan.md';
/** The file that is gone from the disk only: the default branch still holds it. */
const BRANCHED = 'docs/branched.md';
/** Five live files: they raise the denominator of the share under the threshold. */
const LIVE = ['docs/live-1.md', 'docs/live-2.md', 'docs/live-3.md', 'docs/live-4.md', 'docs/live-5.md'];
/** A file under a gitlink (a submodule), absent from the disk. */
const SUB_FILE = 'vendor/lib/a.md';
/** An accented file the default branch holds while it is absent from the disk. */
const ACCENTED = 'docs/été.md';

// ── A minimal in-memory Qdrant ───────────────────────────────────────────────

class FakeQdrant implements QdrantLike {
	points = new Map<string, { vector: number[]; payload: any }>();
	deleted: string[] = [];

	async getCollection() {
		return {
			points_count: this.points.size,
			config: { params: { vectors: { size: 4, distance: 'Cosine' } } },
			payload_schema: {},
		};
	}

	async retrieve(_name: string, body: any) {
		const ids: string[] = body?.ids ?? [];
		return ids.filter((id) => this.points.has(id)).map((id) => ({ id, payload: this.points.get(id)!.payload }));
	}

	async scroll(_name: string, body: any) {
		const must: any[] = body?.filter?.must ?? [];
		const mustNot: any[] = body?.filter?.must_not ?? [];
		const matches = (payload: any) =>
			must.every((m: any) => String(payload?.[m.key]) === String(m.match?.value))
			&& mustNot.every((m: any) => String(payload?.[m.key]) !== String(m.match?.value));
		const points = [...this.points.entries()]
			.filter(([, p]) => matches(p.payload))
			.map(([id, p]) => ({ id, payload: p.payload }));
		return { points: points.slice(0, body?.limit ?? 1000), next_page_offset: null };
	}

	async upsert(_name: string, body: any) {
		for (const p of body?.points ?? []) this.points.set(String(p.id), { vector: p.vector, payload: p.payload });
	}

	async delete(_name: string, body: any) {
		const ids: string[] = body?.points ?? [];
		this.deleted.push(...ids.map(String));
		for (const id of ids) this.points.delete(String(id));
	}

	async count(_name: string, body: any) {
		const must: any[] = body?.filter?.must ?? [];
		const mustNot: any[] = body?.filter?.must_not ?? [];
		const matches = (payload: any) =>
			must.every((m: any) => String(payload?.[m.key]) === String(m.match?.value))
			&& mustNot.every((m: any) => String(payload?.[m.key]) !== String(m.match?.value));
		return { count: [...this.points.values()].filter((p) => matches(p.payload)).length };
	}
}

/**
 * A collection whose read of the orphan's points FAILS — the purge read is the
 * only call that asks a filePath filter with no payload (`with_payload: false`),
 * so the failure lands there and nowhere else (#5885 review).
 */
class ReadFailsOnOrphan extends FakeQdrant {
	purgeReads = 0;

	async scroll(name: string, body: any) {
		const value = String(body?.filter?.must?.[0]?.match?.value ?? '');
		if (body?.with_payload === false && value.includes('orphan')) {
			this.purgeReads++;
			throw new Error('simulated read failure during the orphan purge');
		}
		return super.scroll(name, body);
	}
}

/** Seeds content points whose payload carries the path EXACTLY as given (no native conversion). */
function seedPointsStoredAs(fake: FakeQdrant, storedPath: string, content: string): string[] {
	const blocks = parseZooMarkdownContent(joinZooWriterPath(PREFIX, storedPath), content);
	const ids: string[] = [];
	for (const b of blocks) {
		const id = zooPointId(b.segmentHash);
		fake.points.set(id, { vector: [0.5, 0.5, 0.5, 0.5], payload: toZooPointPayload(b, storedPath) });
		ids.push(id);
	}
	return ids;
}

/** Seeds Zoo-shaped content points for a file — the corpus the writer inherits. */
function seedContentPoints(fake: FakeQdrant, relPath: string, content: string): string[] {
	const relNative = toNativeRel(relPath);
	const blocks = parseZooMarkdownContent(joinZooWriterPath(PREFIX, relNative), content);
	const ids: string[] = [];
	for (const b of blocks) {
		const id = zooPointId(b.segmentHash);
		fake.points.set(id, { vector: [0.5, 0.5, 0.5, 0.5], payload: toZooPointPayload(b, relNative) });
		ids.push(id);
	}
	return ids;
}

// ── The git fixture ─────────────────────────────────────────────────────────

const tempDirs: string[] = [];

function git(root: string, args: string[]): void {
	execFileSync('git', ['-C', root, ...args], { stdio: 'ignore', windowsHide: true });
}

/**
 * A workspace that is a git repository, with three populations:
 *  - LIVE: on the disk and on the default branch;
 *  - BRANCHED: on the default branch, gone from the disk (a switch, a worktree);
 *  - ORPHAN: gone from the disk AND from the default branch (the file is really gone).
 */
function makeGitWorkspace(): { root: string; listFiles: () => Promise<string[]> } {
	const root = mkdtempSync(join(tmpdir(), 'ws-Orphan-'));
	tempDirs.push(root);
	git(root, ['init', '-q']);
	git(root, ['config', 'user.email', 'ws-writer@example.invalid']);
	git(root, ['config', 'user.name', 'ws writer']);
	git(root, ['checkout', '-q', '-b', 'main']);
	mkdirSync(join(root, 'docs'), { recursive: true });
	for (const rel of [...LIVE, BRANCHED, ORPHAN]) writeFileSync(join(root, rel), SMALL);
	git(root, ['add', '-A']);
	git(root, ['commit', '-qm', 'initial']);
	// The orphan is deleted AND committed: it is gone from the default branch too.
	unlinkSync(join(root, ORPHAN));
	git(root, ['add', '-A']);
	git(root, ['commit', '-qm', 'remove the orphan']);
	// The branched file is deleted from the disk only: the branch still holds it.
	unlinkSync(join(root, BRANCHED));
	// Publish the branch as the remote-tracking default (no remote needed).
	git(root, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
	git(root, ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main']);
	return { root, listFiles: () => Promise.resolve([...LIVE]) };
}

/** A workspace that is NOT a git repository: the default branch cannot be read. */
function makePlainWorkspace(): { root: string; listFiles: () => Promise<string[]> } {
	const root = mkdtempSync(join(tmpdir(), 'ws-Orphan-Plain-'));
	tempDirs.push(root);
	mkdirSync(join(root, 'docs'), { recursive: true });
	for (const rel of LIVE) writeFileSync(join(root, rel), SMALL);
	return { root, listFiles: () => Promise.resolve([...LIVE]) };
}

/**
 * A workspace whose default branch holds a GITLINK that is not populated on
 * the disk (a fresh clone, before `submodule update`): every file under it is
 * absent from the disk, and none of them is in this repository's tree.
 */
function makeGitlinkWorkspace(): { root: string; listFiles: () => Promise<string[]> } {
	const child = mkdtempSync(join(tmpdir(), 'ws-Orphan-Child-'));
	tempDirs.push(child);
	git(child, ['init', '-q']);
	git(child, ['config', 'user.email', 'ws-writer@example.invalid']);
	git(child, ['config', 'user.name', 'ws writer']);
	writeFileSync(join(child, 'a.md'), SMALL);
	git(child, ['add', '-A']);
	git(child, ['commit', '-qm', 'child']);
	const childSha = execFileSync('git', ['-C', child, 'rev-parse', 'HEAD'], { encoding: 'utf8', windowsHide: true }).trim();

	const root = mkdtempSync(join(tmpdir(), 'ws-Orphan-Link-'));
	tempDirs.push(root);
	git(root, ['init', '-q']);
	git(root, ['config', 'user.email', 'ws-writer@example.invalid']);
	git(root, ['config', 'user.name', 'ws writer']);
	git(root, ['checkout', '-q', '-b', 'main']);
	mkdirSync(join(root, 'docs'), { recursive: true });
	for (const rel of LIVE) writeFileSync(join(root, rel), SMALL);
	git(root, ['add', '-A']);
	git(root, ['commit', '-qm', 'initial']);
	// The gitlink alone, no .gitmodules: `vendor/lib` is a `160000 commit` entry.
	git(root, ['update-index', '--add', '--cacheinfo', `160000,${childSha},vendor/lib`]);
	git(root, ['commit', '-qm', 'add the gitlink']);
	git(root, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
	git(root, ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main']);
	return { root, listFiles: () => Promise.resolve([...LIVE]) };
}

/**
 * A repository whose remote-tracking default is `origin/trunk` while a STALE
 * `origin/main` still exists. `origin/HEAD` is the only authority on which ref
 * is the default branch: reading the stale `origin/main` called `docs/new.md`
 * absent from the default branch while trunk holds it (#5885 review).
 */
function makeTrunkWorkspace(): string {
	const root = mkdtempSync(join(tmpdir(), 'ws-Orphan-Trunk-'));
	tempDirs.push(root);
	git(root, ['init', '-q']);
	git(root, ['config', 'user.email', 'ws-writer@example.invalid']);
	git(root, ['config', 'user.name', 'ws writer']);
	git(root, ['checkout', '-q', '-b', 'main']);
	mkdirSync(join(root, 'docs'), { recursive: true });
	writeFileSync(join(root, 'docs/old.md'), SMALL);
	git(root, ['add', '-A']);
	git(root, ['commit', '-qm', 'old main']);
	const staleMain = execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8', windowsHide: true }).trim();
	git(root, ['checkout', '-q', '-b', 'trunk']);
	writeFileSync(join(root, 'docs/new.md'), SMALL);
	git(root, ['add', '-A']);
	git(root, ['commit', '-qm', 'trunk only file']);
	git(root, ['update-ref', 'refs/remotes/origin/trunk', 'HEAD']);
	git(root, ['update-ref', 'refs/remotes/origin/main', staleMain]);
	git(root, ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/trunk']);
	return root;
}

/**
 * A workspace whose default branch holds `docs/été.md` while the file is absent
 * from the disk (another branch is checked out): the branch proves it exists.
 * Without `ls-tree -z` git QUOTES the accented path and the file reads as
 * absent (#5885 review).
 */
function makeAccentedWorkspace(): { root: string; listFiles: () => Promise<string[]> } {
	const root = mkdtempSync(join(tmpdir(), 'ws-Orphan-Accent-'));
	tempDirs.push(root);
	git(root, ['init', '-q']);
	git(root, ['config', 'user.email', 'ws-writer@example.invalid']);
	git(root, ['config', 'user.name', 'ws writer']);
	git(root, ['checkout', '-q', '-b', 'main']);
	mkdirSync(join(root, 'docs'), { recursive: true });
	for (const rel of LIVE) writeFileSync(join(root, rel), SMALL);
	writeFileSync(join(root, ACCENTED), SMALL);
	git(root, ['add', '-A']);
	git(root, ['commit', '-qm', 'initial']);
	unlinkSync(join(root, ACCENTED)); // absent from the disk only — the branch holds it
	git(root, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
	git(root, ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main']);
	return { root, listFiles: () => Promise.resolve([...LIVE]) };
}

afterAll(() => {
	for (const dir of tempDirs) {
		try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
	}
});

afterEach(() => {
	delete process.env.WS_WRITER_ORPHAN_GC;
	delete process.env.WS_WRITER_ORPHAN_GC_SHARE;
	delete process.env.WS_WRITER_ORPHAN_GC_MAX;
});

function depsFor(fake: FakeQdrant, root: string, listFiles: () => Promise<string[]>): WsIndexWriterDeps {
	return {
		client: fake,
		workspaceRoot: root,
		writer: 'web2:roo-extensions',
		hashPathPrefix: PREFIX,
		embeddingModelId: MODEL,
		embeddingEndpoint: 'embed.internal',
		collection: COLLECTION,
		listFiles,
		sleep: async () => {},
		embed: async (texts: string[]) => texts.map(() => [0.1, 0.2, 0.3, 0.4]),
	};
}

/** The inherited corpus: the live files, the branched file and the orphan. */
function seedCorpus(fake: FakeQdrant): { orphanIds: string[]; branchedIds: string[] } {
	const orphanIds = seedContentPoints(fake, ORPHAN, SMALL);
	const branchedIds = seedContentPoints(fake, BRANCHED, SMALL);
	for (const rel of LIVE) seedContentPoints(fake, rel, SMALL);
	return { orphanIds, branchedIds };
}

// ── The witnesses ───────────────────────────────────────────────────────────

describe('the orphan content GC (#5885)', () => {
	test('THE WITNESS — a file absent from the disk AND from the default branch is purged', async () => {
		const ws = makeGitWorkspace();
		const fake = new FakeQdrant();
		const { orphanIds, branchedIds } = seedCorpus(fake);
		process.env.WS_WRITER_ORPHAN_GC = '1';

		const report = await runWsIndexWriter({ ...depsFor(fake, ws.root, ws.listFiles), dryRun: false });

		// The BEHAVIOUR first: the orphan's content points are gone. On the
		// pre-#5885 code this is where the witness goes red (the points stay).
		for (const id of orphanIds) expect(fake.points.has(id)).toBe(false);
		expect(report.orphan_files_detected).toBe(1);
		expect(report.orphan_files_purged).toBe(1);
		expect(report.orphan_purge_sample).toEqual([ORPHAN]);
		// the branched file is still there: the branch holds it
		for (const id of branchedIds) expect(fake.points.has(id)).toBe(true);
	});

	test('THE BRANCHED FILE — absent from the disk but present on the default branch is KEPT', async () => {
		const ws = makeGitWorkspace();
		const fake = new FakeQdrant();
		const { branchedIds } = seedCorpus(fake);
		process.env.WS_WRITER_ORPHAN_GC = '1';

		const report = await runWsIndexWriter({ ...depsFor(fake, ws.root, ws.listFiles), dryRun: false });

		expect(report.orphan_purge_sample).not.toContain(BRANCHED);
		for (const id of branchedIds) expect(fake.points.has(id)).toBe(true);
	});

	test('THE THRESHOLD — above the refusal threshold the pass refuses, says so, and purges nothing', async () => {
		const ws = makeGitWorkspace();
		const fake = new FakeQdrant();
		const { orphanIds } = seedCorpus(fake);
		process.env.WS_WRITER_ORPHAN_GC = '1';
		process.env.WS_WRITER_ORPHAN_GC_SHARE = '0.1'; // 1 of 7 files = 14 % > 10 %

		const report = await runWsIndexWriter({ ...depsFor(fake, ws.root, ws.listFiles), dryRun: false });

		expect(report.orphan_gc_status).toBe('refused');
		expect(report.orphan_files_purged).toBe(0);
		expect(report.warnings.join('\n')).toMatch(/orphan_gc_refused/);
		for (const id of orphanIds) expect(fake.points.has(id)).toBe(true);
	});

	test('THE DRY RUN — it renders the count and a sample, and deletes nothing', async () => {
		const ws = makeGitWorkspace();
		const fake = new FakeQdrant();
		const { orphanIds } = seedCorpus(fake);

		const report = await runWsIndexWriter(depsFor(fake, ws.root, ws.listFiles));

		expect(report.status).toBe('dry_run');
		expect(report.orphan_files_detected).toBe(1);
		expect(report.orphan_files_purged).toBe(0);
		expect(report.orphan_purge_sample).toEqual([ORPHAN]);
		for (const id of orphanIds) expect(fake.points.has(id)).toBe(true);
	});

	test('THE KILL-SWITCH — with it off, a write pass purges nothing', async () => {
		const ws = makeGitWorkspace();
		const fake = new FakeQdrant();
		const { orphanIds } = seedCorpus(fake);

		const report = await runWsIndexWriter({ ...depsFor(fake, ws.root, ws.listFiles), dryRun: false });

		expect(report.orphan_files_purged ?? 0).toBe(0);
		for (const id of orphanIds) expect(fake.points.has(id)).toBe(true);
	});

	test('THE UNREADABLE BRANCH — a workspace that is not a repository proves nothing', async () => {
		const ws = makePlainWorkspace();
		const fake = new FakeQdrant();
		const { orphanIds } = seedCorpus(fake);
		process.env.WS_WRITER_ORPHAN_GC = '1';

		const report = await runWsIndexWriter({ ...depsFor(fake, ws.root, ws.listFiles), dryRun: false });

		expect(report.orphan_gc_status).toBe('unavailable');
		expect(report.orphan_files_purged).toBe(0);
		expect(report.warnings.join('\n')).toMatch(/orphan_gc_unavailable/);
		for (const id of orphanIds) expect(fake.points.has(id)).toBe(true);
	});

	test('THE UNPOPULATED SUBMODULE — files under a gitlink absent from the disk are KEPT', async () => {
		const ws = makeGitlinkWorkspace();
		const fake = new FakeQdrant();
		const subIds = seedContentPoints(fake, SUB_FILE, SMALL);
		for (const rel of LIVE) seedContentPoints(fake, rel, SMALL);
		process.env.WS_WRITER_ORPHAN_GC = '1';

		const report = await runWsIndexWriter({ ...depsFor(fake, ws.root, ws.listFiles), dryRun: false });

		expect(report.warnings.join('\n')).toMatch(/orphan_gc_gitlink_kept/);
		expect(report.orphan_purge_sample ?? []).not.toContain(SUB_FILE);
		for (const id of subIds) expect(fake.points.has(id)).toBe(true);
	});

	test.skipIf(process.platform !== 'win32' && process.platform !== 'darwin')(
		'THE GITLINK CASE — on a case-insensitive filesystem a case variant still sits under the gitlink',
		async () => {
			const ws = makeGitlinkWorkspace();
			const fake = new FakeQdrant();
			// Stored with a case the gitlink `vendor/lib` does not spell: on Windows
			// and macOS it is the same path, and the gitlink comparison must say so.
			const variant = 'VENDOR/LIB/a.md';
			const subIds = seedContentPoints(fake, variant, SMALL);
			for (const rel of LIVE) seedContentPoints(fake, rel, SMALL);
			process.env.WS_WRITER_ORPHAN_GC = '1';

			const report = await runWsIndexWriter({ ...depsFor(fake, ws.root, ws.listFiles), dryRun: false });

			expect(report.warnings.join('\n')).toMatch(/orphan_gc_gitlink_kept/);
			expect(report.orphan_purge_sample ?? []).not.toContain(variant);
			for (const id of subIds) expect(fake.points.has(id)).toBe(true);
		}
	);

	test('THE DEFAULT BRANCH — the fallback names the ref it read, and a non-repository answers nothing', async () => {
		// A repository whose remote-tracking default is `origin/master` (no origin/HEAD).
		const root = mkdtempSync(join(tmpdir(), 'ws-Orphan-Master-'));
		tempDirs.push(root);
		git(root, ['init', '-q']);
		git(root, ['config', 'user.email', 'ws-writer@example.invalid']);
		git(root, ['config', 'user.name', 'ws writer']);
		git(root, ['checkout', '-q', '-b', 'master']);
		mkdirSync(join(root, 'docs'), { recursive: true });
		writeFileSync(join(root, 'docs/a.md'), SMALL);
		git(root, ['add', '-A']);
		git(root, ['commit', '-qm', 'initial']);
		git(root, ['update-ref', 'refs/remotes/origin/master', 'HEAD']);

		const branch = await listDefaultBranchPaths(root);
		expect(branch?.ref).toBe('origin/master');
		expect(branch?.paths.has('docs/a.md')).toBe(true);
		expect(branch?.gitlinks.size).toBe(0);

		// A directory that is not a repository: nothing can be read, nothing is proven.
		const plain = mkdtempSync(join(tmpdir(), 'ws-Orphan-NoGit-'));
		tempDirs.push(plain);
		expect(await listDefaultBranchPaths(plain)).toBeNull();
	});

	test('THE MANAGED FILES ARE NOT ORPHANS — a file the writer indexed keeps its points', async () => {
		const ws = makeGitWorkspace();
		const fake = new FakeQdrant();
		seedCorpus(fake);
		process.env.WS_WRITER_ORPHAN_GC = '1';

		// A first pass indexes the live files and writes their cache points.
		await runWsIndexWriter({ ...depsFor(fake, ws.root, ws.listFiles), dryRun: false });
		for (const rel of LIVE) expect(fake.points.has(wsWriterCachePointId(rel))).toBe(true);

		// The second pass finds no orphan among them: the managed set is excluded.
		const second = await runWsIndexWriter({ ...depsFor(fake, ws.root, ws.listFiles), dryRun: false });
		expect(second.orphan_purge_sample).not.toContain(LIVE[0]);
	});

	test('THE PINNED DEFAULT BRANCH — origin/HEAD names origin/trunk while a stale origin/main exists', async () => {
		const root = makeTrunkWorkspace();

		const branch = await listDefaultBranchPaths(root);

		expect(branch?.ref).toBe('origin/trunk');
		expect(branch?.paths.has('docs/new.md')).toBe(true);

		// origin/HEAD answers but points at a ref that cannot be read: no guessed
		// name is tried behind its back — nothing is proven (null), not the stale main.
		git(root, ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/gone']);
		expect(await listDefaultBranchPaths(root)).toBeNull();
	});

	test('THE ACCENTED FILE — present on the default branch, absent from the disk, is KEPT', async () => {
		const ws = makeAccentedWorkspace();
		const branch = await listDefaultBranchPaths(ws.root);
		expect(branch?.paths.has(ACCENTED)).toBe(true);

		const fake = new FakeQdrant();
		const accentedIds = seedContentPoints(fake, ACCENTED, SMALL);
		for (const rel of LIVE) seedContentPoints(fake, rel, SMALL);
		process.env.WS_WRITER_ORPHAN_GC = '1';

		const report = await runWsIndexWriter({ ...depsFor(fake, ws.root, ws.listFiles), dryRun: false });

		expect(report.orphan_files_detected).toBe(0);
		expect(report.orphan_files_purged).toBe(0);
		for (const id of accentedIds) expect(fake.points.has(id)).toBe(true);
	});

	test('A PURGE READ FAILURE IS A WARNING — the cache points written by the pass stand', async () => {
		const ws = makeGitWorkspace();
		const fake = new ReadFailsOnOrphan();
		const { orphanIds } = seedCorpus(fake);
		process.env.WS_WRITER_ORPHAN_GC = '1';

		const report = await runWsIndexWriter({ ...depsFor(fake, ws.root, ws.listFiles), dryRun: false });

		expect(fake.purgeReads).toBeGreaterThan(0);
		expect(report.warnings.join('\n')).toMatch(/orphan_gc_purge_failed/);
		// "did not run to completion", never "nothing was deleted": a delete batch of
		// up to 500 points may already have gone before the failure (review, ai-01).
		expect(report.warnings.join('\n')).toMatch(/did not run to completion/);
		expect(report.orphan_files_purged).toBe(0);
		expect(report.status).not.toBe('failed');
		// the cache points of the files this pass wrote are there
		for (const rel of LIVE) expect(fake.points.has(wsWriterCachePointId(rel))).toBe(true);
		// the orphan's points were NOT deleted by the failed purge
		for (const id of orphanIds) expect(fake.points.has(id)).toBe(true);
	});

	test('THE PLAN IS NOT THE FACT — a planned file with no point found is not counted as purged', async () => {
		const ws = makeGitWorkspace();
		const fake = new FakeQdrant();
		const { orphanIds } = seedCorpus(fake);
		// A second orphan whose content point was stored in the forward-slash
		// form: the plan sees it (toPosixPath) but the purge reads the native form.
		const posixOrphan = 'docs/posix-orphan.md';
		const posixIds = seedPointsStoredAs(fake, posixOrphan, SMALL);
		process.env.WS_WRITER_ORPHAN_GC = '1';
		process.env.WS_WRITER_ORPHAN_GC_SHARE = '0.5'; // 2 of 8 files = 25 % > the default 20 %

		const report = await runWsIndexWriter({ ...depsFor(fake, ws.root, ws.listFiles), dryRun: false });

		expect(report.orphan_files_detected).toBe(2);
		expect(report.orphan_files_purged).toBe(1);
		expect(report.warnings.join('\n')).toMatch(/orphan_gc_no_points/);
		for (const id of orphanIds) expect(fake.points.has(id)).toBe(false);
		for (const id of posixIds) expect(fake.points.has(id)).toBe(true);
	});
});
