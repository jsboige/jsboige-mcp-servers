/**
 * #4736 P3 — the guarded incremental ws-* writer (services/code-index/ws-index-writer.ts).
 *
 * The issue's acceptance criterion, verbatim: "une 2ᵉ lane est refusée. Pour un
 * fichier modifié, le delta est égal au nombre de nouveaux blocs, les anciens
 * points sont supprimés, et la configuration de la collection reste inchangée."
 * Every guard here has a mutation check — flip the guard, the test fails:
 *
 *  - PREFIX VALIDATION: a wrong absolute prefix refuses the run (twin-id gate);
 *  - SINGLE WRITER: a foreign sentinel refuses the write, only an explicit
 *    takeover gets past, and takeover does NOT cross a model change;
 *  - BOOTSTRAP (#5197): explicit opt-in creates the missing PRIMARY collection,
 *    copies a unique sibling vector config or probes the embedder, refuses a
 *    foreign writer, a probe error or an existing corpus; dry run writes nothing;
 *  - DRY RUN DEFAULT: a dry run writes nothing at all (no sentinel even);
 *  - WRITE FIRST, COLLECT BY ID (#4938): a modified file ends up owning exactly
 *    its new blocks — old orphaned ids gone, shared ids never deleted,
 *    points_count delta = new − old, config untouched;
 *  - CACHE HIT REQUIRES CONTENT (#4938): a cache entry at the current hash but
 *    with no content point is replanned (non-exact count, `exact: false`), and
 *    a failed batch leaves the file its OLD points and no cache;
 *  - THE COUNT NEEDS ITS PAYLOAD INDEXES (#4938): a write pass that is about to
 *    count creates the two `keyword` indexes first (once), a count that would
 *    answer the collection total for every path is never trusted, a dry run
 *    creates nothing, a later pass re-creates nothing;
 *  - INCREMENTAL: a second run over unchanged files embeds nothing (hash cache);
 *  - GC: a managed file deleted from disk has its points AND cache point removed.
 *
 * Id parity itself (the formulas) is pinned by zoo-parity.test.ts with literal
 * hashes; here the stored points are seeded through the same port, which is
 * exactly what the writer replays — the subject is the writer's bookkeeping.
 */
import { describe, test, expect, afterAll, afterEach, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, statSync, unlinkSync, utimesSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { createHash } from 'crypto';
import {
	ensureCacheCheckPayloadIndexes,
	hasCacheCheckPayloadIndexes,
	joinZooWriterPath,
	toNativeRel,
	validateHashPathPrefix,
	readWsWriterRecord,
	claimWsWriter,
	runWsIndexWriter,
	describeErrorWithCause,
	isFetchFailedError,
	CACHE_CONTENT_CHECK_FETCH_RETRIES,
	CACHE_CONTENT_CHECK_FETCH_RETRY_DELAY_MS,
	WS_WRITER_SENTINEL_ID,
	WS_WRITER_CACHE_FLUSH_EVERY_BATCHES,
	WS_WRITER_RECUT_BATCH_BLOCKS,
	wsWriterCachePointId,
	MAX_WS_WRITER_FILE_BYTES,
	type WsIndexWriterDeps,
} from '../ws-index-writer.js';
import {
	parseZooMarkdownContent,
	toZooPointPayload,
	zooPointId,
} from '../zoo-parity.js';
import { getWorkspaceCollectionName, type WorkspaceCollectionProbe } from '../collection-naming.js';
import { CODE_CHUNKER, NOTEBOOK_CHUNKER, notebookLine } from '../cover-chunker.js';
import type { QdrantLike } from '../supplement-index.js';
import { HostCannotWriteError } from '../host-cannot-write-error.js';

const PREFIX = 'd:\\test\\ws';
const COLLECTION = 'ws-aaaaaaaaaaaaaaaa';
const MODEL = 'test-embedding-model';

// A parse that throws, on the files a test names.
const parseFailsOn = vi.hoisted(() => new Set<string>());
vi.mock('../zoo-code-parser.js', async (original) => {
	const actual = await original<typeof import('../zoo-code-parser.js')>();
	return {
		...actual,
		parseZooCodeContent: async (...args: Parameters<typeof actual.parseZooCodeContent>) => {
			if ([...parseFailsOn].some((rel) => args[0].endsWith(rel))) throw new Error('grammar lost');
			return actual.parseZooCodeContent(...args);
		},
	};
});

// ── A minimal in-memory Qdrant with payload filtering ────────────────────────

class FakeWsQdrant implements QdrantLike {
	collections = new Map<string, {
		size: number;
		distance: string;
		points: Map<string, { vector: number[]; payload: any }>;
		/** #4938 — field → index data_type; empty like a collection that never had one. */
		payloadSchema: Record<string, string>;
	}>();
	upsertCalls: Array<{ collection: string; points: any[] }> = [];
	deleteCalls: Array<{ collection: string; ids: string[] }> = [];
	createCalls: Array<{ collection: string; body: any }> = [];
	/** #4938 — every index creation, count, write and delete in call order. */
	ops: string[] = [];
	/** #4938 — every count request as received (the tests pin `exact: false`). */
	countCalls: Array<{ collection: string; body: any }> = [];
	/** #4938 — every createPayloadIndex request as received. */
	createPayloadIndexCalls: Array<{ collection: string; body: any }> = [];
	countInFlight = 0;
	countMaxInFlight = 0;

	constructor(seed: Record<string, { size?: number; distance?: string; payloadSchema?: Record<string, string> }> = {}) {
		for (const [name, cfg] of Object.entries(seed)) {
			this.collections.set(name, {
				size: cfg.size ?? 4,
				distance: cfg.distance ?? 'Cosine',
				points: new Map(),
				payloadSchema: { ...(cfg.payloadSchema ?? {}) },
			});
		}
	}

	private col(name: string) {
		const c = this.collections.get(name);
		if (!c) throw new Error(`collection ${name} not found`);
		return c;
	}

	async getCollection(name: string) {
		const c = this.col(name);
		return {
			points_count: c.points.size,
			config: { params: { vectors: { size: c.size, distance: c.distance } } },
			// REAL shape: one entry per indexed field (`data_type`, `points`); `{}` when none.
			payload_schema: Object.fromEntries(
				Object.entries(c.payloadSchema).map(([field, dataType]) => [field, { data_type: dataType, points: 0 }]),
			),
		};
	}

	async getCollections() {
		return { collections: [...this.collections.keys()].map((name) => ({ name })) };
	}

	async createCollection(name: string, body: any) {
		this.createCalls.push({ collection: name, body });
		this.collections.set(name, {
			size: body?.vectors?.size ?? 0,
			distance: body?.vectors?.distance ?? 'Cosine',
			points: new Map(),
			payloadSchema: {},
		});
	}

	/**
	 * #4938 — `createPayloadIndex` as the pinned SDK returns it: the envelope
	 * unwrapped, a bare `{ operation_id, status }`. The fake has no update
	 * queue, so the index is BUILT when the call answers (what `wait: true`
	 * guarantees); the next `getCollection` shows it.
	 */
	async createPayloadIndex(name: string, body: any) {
		const c = this.col(name);
		this.createPayloadIndexCalls.push({ collection: name, body });
		const field = String(body?.field_name);
		c.payloadSchema[field] = String(body?.field_schema);
		this.ops.push(`index:${field}`);
		return { operation_id: this.createPayloadIndexCalls.length, status: 'completed' };
	}

	async retrieve(name: string, body: any) {
		const c = this.col(name);
		const ids: string[] = body?.ids ?? [];
		// REAL client shape (@qdrant/js-client-rest 1.16.2, ms#1789 review):
		// the SDK UNWRAPS the HTTP envelope (`qdrant-client.js` returns
		// `response.data.result`), so `retrieve` answers a BARE ARRAY of points
		// and `scroll` answers `{ points, next_page_offset }` — NOT the raw
		// `{ result: ... }` envelope a fetch/curl probe would show. The earlier
		// fake answered `{ points }` (a shape the live client never produces)
		// and its correction `{ result: [...] }` (the RAW HTTP shape, also not
		// what the SDK returns): both fictions "verified" a guard that
		// production left blind (#4736 P4: three passes, zero skips). A fake
		// must be written from the pinned SDK's measured return, not from the
		// code it doubles — and the hash-cache/sentinel tests below fail if
		// responsePoints ever stops accepting the bare array.
		return ids.filter((id) => c.points.has(id)).map((id) => ({ id, payload: c.points.get(id)!.payload }));
	}

	async scroll(name: string, body: any) {
		const c = this.col(name);
		const must: any[] = body?.filter?.must ?? [];
		const mustNot: any[] = body?.filter?.must_not ?? [];
		const hasId: string[] | null = must.find((m: any) => Array.isArray(m?.has_id))?.has_id ?? null;
		const matches = (payload: any) =>
			must.every((m: any) => Array.isArray(m?.has_id) || String(payload?.[m.key]) === String(m.match?.value))
			&& mustNot.every((m: any) => String(payload?.[m.key]) !== String(m.match?.value));
		const points = [...c.points.entries()]
			.filter(([id]) => !hasId || hasId.includes(id))
			.filter(([, p]) => matches(p.payload))
			.map(([id, p]) => ({ id, payload: p.payload }));
		return { points: points.slice(0, body?.limit ?? 1000), next_page_offset: null };
	}

	async upsert(name: string, body: any) {
		const c = this.col(name);
		const points: any[] = body?.points ?? [];
		this.upsertCalls.push({ collection: name, points });
		for (const p of points) {
			c.points.set(String(p.id), { vector: p.vector, payload: p.payload });
			this.ops.push(`upsert:${p.id}`);
		}
	}

	async delete(name: string, body: any) {
		const c = this.col(name);
		const ids: string[] = body?.points ?? [];
		this.deleteCalls.push({ collection: name, ids });
		for (const id of ids) {
			c.points.delete(id);
			this.ops.push(`delete:${id}`);
		}
	}

	/**
	 * #4938 — `count` as the pinned SDK returns it (`@qdrant/js-client-rest`
	 * unwraps the envelope: a bare `{ count }`). The fake answers the true
	 * number whatever `exact` says — it has no cardinality estimator; what the
	 * tests pin is the REQUEST (`exact: false`, never `true`: #4928). It yields
	 * to the event loop so a batch's requests overlap, like real IO does.
	 */
	async count(name: string, body: any) {
		const c = this.col(name);
		this.countCalls.push({ collection: name, body });
		this.ops.push(`count:${body?.filter?.must?.[0]?.match?.value}`);
		this.countInFlight++;
		this.countMaxInFlight = Math.max(this.countMaxInFlight, this.countInFlight);
		try {
			await new Promise<void>((resolve) => setImmediate(resolve));
			const must: any[] = body?.filter?.must ?? [];
			const mustNot: any[] = body?.filter?.must_not ?? [];
			const matches = (payload: any) =>
				must.every((m: any) => String(payload?.[m.key]) === String(m.match?.value))
				&& mustNot.every((m: any) => String(payload?.[m.key]) !== String(m.match?.value));
			return { count: [...c.points.values()].filter((p) => matches(p.payload)).length };
		} finally {
			this.countInFlight--;
		}
	}
}

/** Seeds Zoo-shaped stored points for a file, under the given prefix. */
function seedZooPoints(fake: FakeWsQdrant, collection: string, prefix: string, relPath: string, content: string): string[] {
	const c = fake.collections.get(collection)!;
	const blocks = parseZooMarkdownContent(joinZooWriterPath(prefix, toNativeRel(relPath)), content);
	const relNative = toNativeRel(relPath);
	const ids: string[] = [];
	for (const b of blocks) {
		const id = zooPointId(b.segmentHash);
		c.points.set(id, { vector: [0.5, 0.5, 0.5, 0.5], payload: toZooPointPayload(b, relNative) });
		ids.push(id);
	}
	return ids;
}

/** Zoo blocks of a file as the writer would compute them — the expected new state. */
function expectedBlocks(prefix: string, relPath: string, content: string) {
	return parseZooMarkdownContent(joinZooWriterPath(prefix, toNativeRel(relPath)), content);
}

function unresolvedProbe(workspaceRoot: string, sibling: string): WorkspaceCollectionProbe {
	const variant = {
		name: sibling, exists: true, points_count: 0,
		vectors: { size: 4, distance: 'Cosine' }, payload_fields: {},
	};
	return {
		workspace: workspaceRoot,
		primary: 'ws-' + createHash('sha256').update(workspaceRoot).digest('hex').slice(0, 16),
		variants: [variant], existing: [variant],
		hash_resolution: { collection: sibling, basis: 'points' },
		content_match: { candidates_total: 1, candidates_scanned: 1, match: null },
		resolved: null, resolved_by: 'none', resolved_vectors: null, resolved_payload_fields: null,
		git_ancestry: null,
		writes: 'none',
	};
}

/**
 * #5825 — the probe of a path that owns no collection but reaches one through a
 * git ancestor (its main worktree, its superproject): another checkout's corpus,
 * whose paths are relative to THAT root.
 */
function ancestorOnlyProbe(workspaceRoot: string, ancestorRoot: string): WorkspaceCollectionProbe {
	const ancestor = { root: ancestorRoot, relation: 'submodule' as const, path_prefix: 'mcps/internal', via: [`submodule of ${ancestorRoot}`] };
	return {
		workspace: workspaceRoot,
		primary: getWorkspaceCollectionName(workspaceRoot),
		variants: [], existing: [],
		hash_resolution: { collection: null, basis: 'points' },
		content_match: null,
		resolved: 'ws-ancestor', resolved_by: 'git-ancestor',
		resolved_vectors: { size: 4, distance: 'Cosine' }, resolved_payload_fields: null,
		git_ancestry: { ancestors: [ancestor], match: { ...ancestor, resolved: 'ws-ancestor', resolved_by: 'hash' } },
		writes: 'none',
	};
}

// ── Workspace fixture ─────────────────────────────────────────────────────────

const tempDirs: string[] = [];

/**
 * #5210 — carries an uppercase ON PURPOSE. The primary collection is hashed from
 * the RAW root (`getWorkspaceCollectionName`, no case change) while
 * `nonServedSibling` hashes its lowercase spelling: a root with no uppercase has no
 * sibling — its "sibling" IS the primary. With the former lowercase prefix, the
 * Linux root `/tmp/ws-writer-<6 random chars>` was uppercase-free in ≈4 %
 * ((36/62)^6) of the draws, and the sibling test failed at random there.
 */
const WORKSPACE_PREFIX = 'ws-Writer-';

function makeWorkspace(files: Record<string, string>): { root: string; listFiles: () => Promise<string[]> } {
	const root = mkdtempSync(join(tmpdir(), WORKSPACE_PREFIX));
	tempDirs.push(root);
	const paths: string[] = [];
	for (const [rel, content] of Object.entries(files)) {
		mkdirSync(join(root, rel, '..'), { recursive: true });
		writeFileSync(join(root, rel), content);
		paths.push(rel);
	}
	paths.sort();
	return { root, listFiles: () => Promise.resolve([...paths]) };
}

/**
 * #5210 — the non-served sibling of a workspace root: the collection of its
 * LOWERCASE spelling, a ladder variant the reader probes but does not serve when
 * empty. The precondition of a sibling test is that it differs from the primary;
 * an all-lowercase root is refused here. Run anyway, bootstrap meets its own
 * primary as "an existing non-served sibling" and refuses to recreate it.
 */
function nonServedSibling(root: string): string {
	const sibling = 'ws-' + createHash('sha256').update(root.toLowerCase()).digest('hex').slice(0, 16);
	if (sibling === getWorkspaceCollectionName(root)) {
		throw new Error(`fixture root has no lowercase sibling spelling (no uppercase in it): ${root} (#5210)`);
	}
	return sibling;
}

/** Markdown that yields several blocks: headers split sections, each ≥ MIN chars. */
const DOC_V1 = '# Title\n\n' + 'alpha line of content for the first section\n'.repeat(6)
	+ '## Part Two\n\n' + 'beta line of content for the second section\n'.repeat(6);
const DOC_V2 = '# Title (edited)\n\n' + 'alpha line rewritten for the first section\n'.repeat(8)
	+ '## Part Two\n\n' + 'beta line rewritten for the second section\n'.repeat(8)
	+ '## Part Three\n\n' + 'gamma line of a brand new third section\n'.repeat(6);

afterAll(() => {
	for (const dir of tempDirs) {
		try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
	}
});

function baseDeps(overrides: Partial<WsIndexWriterDeps> & { client: FakeWsQdrant; workspaceRoot: string }): WsIndexWriterDeps & { embedLog: string[][] } {
	const embedLog: string[][] = [];
	const embed = async (texts: string[]) => {
		embedLog.push(texts);
		return texts.map(() => [0.1, 0.2, 0.3, 0.4]);
	};
	const deps = {
		writer: 'web1:roo-extensions',
		hashPathPrefix: PREFIX,
		embeddingModelId: MODEL,
		embeddingEndpoint: 'embed.internal',
		collection: COLLECTION,
		embed,
		sleep: async () => {},
		...overrides,
	};
	(deps as any).embedLog = embedLog;
	return deps as WsIndexWriterDeps & { embedLog: string[][] };
}

// ── Path join ─────────────────────────────────────────────────────────────────

describe('joinZooWriterPath', () => {
	test('prefix + native relative path, backslash-joined', () => {
		expect(joinZooWriterPath('d:\\dev\\roo-extensions', 'docs\\a.md')).toBe('d:\\dev\\roo-extensions\\docs\\a.md');
	});

	test('a trailing separator on the prefix is tolerated, never doubled', () => {
		expect(joinZooWriterPath('d:\\dev\\roo-extensions\\', 'docs\\a.md')).toBe('d:\\dev\\roo-extensions\\docs\\a.md');
		expect(joinZooWriterPath('d:/dev/roo-extensions/', 'docs\\a.md')).toBe('d:\\dev\\roo-extensions\\docs\\a.md');
	});
});

// ── Prefix validation (the twin-id gate) ──────────────────────────────────────

describe('validateHashPathPrefix (#4736 P3)', () => {
	test('verifies stored points under the historical prefix', async () => {
		const fake = new FakeWsQdrant({ [COLLECTION]: {} });
		seedZooPoints(fake, COLLECTION, PREFIX, 'docs/a.md', DOC_V1);
		const result = await validateHashPathPrefix(fake, COLLECTION, PREFIX);
		expect(result.verified).toBeGreaterThan(0);
		expect(result.sampled).toBe(result.verified); // every 5-field point recomputes
		expect(result.verified_sample?.filePath).toBe('docs\\a.md');
	});

	test('a wrong prefix verifies nothing', async () => {
		const fake = new FakeWsQdrant({ [COLLECTION]: {} });
		seedZooPoints(fake, COLLECTION, PREFIX, 'docs/a.md', DOC_V1);
		const result = await validateHashPathPrefix(fake, COLLECTION, 'x:\\elsewhere');
		expect(result.verified).toBe(0);
	});

	test('an arbitrary foreign hash is sampled but never verified (sha256 is not an accident)', async () => {
		const fake = new FakeWsQdrant({ [COLLECTION]: {} });
		seedZooPoints(fake, COLLECTION, PREFIX, 'docs/a.md', DOC_V1);
		fake.collections.get(COLLECTION)!.points.set('foreign-id', {
			vector: [0, 0, 0, 0],
			payload: { filePath: 'docs\\other.md', codeChunk: 'x'.repeat(120), startLine: 1, endLine: 2, segmentHash: 'deadbeef' },
		});
		const result = await validateHashPathPrefix(fake, COLLECTION, PREFIX);
		expect(result.verified).toBeGreaterThan(0);
		expect(result.sampled).toBe(result.verified + 1);
	});

	test('one hand-computed sha256 proves the formula itself (not just self-consistency)', async () => {
		const fake = new FakeWsQdrant({ [COLLECTION]: {} });
		const content = 'x'.repeat(120);
		const abs = joinZooWriterPath(PREFIX, 'docs\\formula.md');
		const expectedHash = createHash('sha256')
			.update(`${abs}-1-2-${content.length}-${content.slice(0, 100)}`)
			.digest('hex');
		fake.collections.get(COLLECTION)!.points.set('manual-id', {
			vector: [0, 0, 0, 0],
			payload: { filePath: 'docs\\formula.md', codeChunk: content, startLine: 1, endLine: 2, segmentHash: expectedHash },
		});
		const result = await validateHashPathPrefix(fake, COLLECTION, PREFIX);
		expect(result.verified).toBe(1);
	});
});

// ── The sibling precondition (#5210) ──────────────────────────────────────────

describe('nonServedSibling (#5210)', () => {
	test('refuses an all-lowercase root: it has no sibling spelling — its sibling IS the primary', () => {
		const ws = makeWorkspace({ 'docs/a.md': DOC_V1 });
		// The Linux draw that made the sibling test flaky, forced on any OS: the real
		// root with every uppercase removed.
		const lowercaseRoot = ws.root.toLowerCase();
		expect(() => nonServedSibling(lowercaseRoot)).toThrow(/no lowercase sibling spelling .*#5210/);
	});

	test('accepts the Linux root whatever the mkdtemp draw: the prefix alone carries the uppercase', () => {
		// `/tmp/` carries no uppercase and the draw `ab12cd` neither: the prefix is
		// the only uppercase left — the shape that failed ≈4 % of the Linux runs.
		const drawRoot = join('/tmp', WORKSPACE_PREFIX + 'ab12cd');
		expect(nonServedSibling(drawRoot)).not.toBe(getWorkspaceCollectionName(drawRoot));
	});
});

// ── The writer run ────────────────────────────────────────────────────────────

describe('runWsIndexWriter (#4736 P3)', () => {
	test('refuses when no served collection resolves without bootstrap: true', async () => {
		const ws = makeWorkspace({ 'docs/a.md': DOC_V1 });
		const fake = new FakeWsQdrant(); // ZERO collections
		const deps = baseDeps({ client: fake, workspaceRoot: ws.root });
		delete (deps as any).collection; // force the probe path
		await expect(runWsIndexWriter(deps)).rejects.toThrow(/NEVER bootstraps/);
		expect(fake.createCalls).toHaveLength(0);
		expect(fake.upsertCalls).toHaveLength(0);
	});

	test('#5825 — refuses a collection reached only through a git ancestor: another checkout\'s corpus is never this path\'s write target', async () => {
		const ws = makeWorkspace({ 'docs/a.md': DOC_V1 });
		const fake = new FakeWsQdrant();
		const deps = baseDeps({ client: fake, workspaceRoot: ws.root, probeCollections: async () => ancestorOnlyProbe(ws.root, 'X:/super') });
		delete (deps as any).collection;
		await expect(runWsIndexWriter(deps)).rejects.toThrow(/never a write target for this path/);
		expect(fake.createCalls).toHaveLength(0);
		expect(fake.upsertCalls).toHaveLength(0);
	});

	test('#5825 — with bootstrap, a git-ancestor-only probe creates THIS path\'s own collection, never writes into the ancestor\'s', async () => {
		const ws = makeWorkspace({ 'docs/a.md': DOC_V1 });
		const primary = getWorkspaceCollectionName(ws.root);
		const fake = new FakeWsQdrant();
		const deps = baseDeps({ client: fake, workspaceRoot: ws.root, listFiles: ws.listFiles, bootstrap: true, probeCollections: async () => ancestorOnlyProbe(ws.root, 'X:/super') });
		delete (deps as any).collection;
		const report = await runWsIndexWriter({ ...deps, dryRun: false });
		expect(report.collection).toBe(primary);
		expect(fake.createCalls).toEqual([{ collection: primary, body: { vectors: { size: 4, distance: 'Cosine' } } }]);
		expect(fake.upsertCalls.every(c => c.collection === primary)).toBe(true);
	});

	test('BOOTSTRAP dry run plans the primary collection but writes nothing (#5197)', async () => {
		const ws = makeWorkspace({ 'docs/a.md': DOC_V1 });
		const fake = new FakeWsQdrant();
		const deps = baseDeps({ client: fake, workspaceRoot: ws.root, listFiles: ws.listFiles, bootstrap: true });
		delete (deps as any).collection;
		const report = await runWsIndexWriter(deps);
		expect(report.status).toBe('dry_run');
		expect(report.collection).toMatch(/^ws-[0-9a-f]{16}$/);
		expect(report.collection_exists).toBe(false);
		expect(report.created_collection).toBe(false);
		expect(report.vector_config).toEqual({ size: 4, distance: 'Cosine' });
		expect(fake.createCalls).toHaveLength(0);
		expect(fake.upsertCalls).toHaveLength(0);
		expect(fake.deleteCalls).toHaveLength(0);
		expect((deps as any).embedLog).toHaveLength(1); // dimension probe only
	});

	test('BOOTSTRAP creates the primary collection and claims it without any sibling template', async () => {
		const ws = makeWorkspace({ 'docs/a.md': DOC_V1 });
		const primary = 'ws-' + createHash('sha256').update(ws.root).digest('hex').slice(0, 16);
		const fake = new FakeWsQdrant();
		const deps = baseDeps({ client: fake, workspaceRoot: ws.root, listFiles: ws.listFiles, bootstrap: true });
		delete (deps as any).collection;
		const report = await runWsIndexWriter({ ...deps, dryRun: false });
		expect(report.collection).toBe(primary);
		expect(report.created_collection).toBe(true);
		expect(report.collection_exists).toBe(true);
		expect(fake.createCalls).toEqual([{ collection: primary, body: { vectors: { size: 4, distance: 'Cosine' } } }]);
		expect(report.points_written).toBeGreaterThan(0);
		expect((await readWsWriterRecord(fake, primary))?.writer).toBe('web1:roo-extensions');
		expect((deps as any).embedLog).toContainEqual(['bootstrap collection dimension probe']);
	});

	test('BOOTSTRAP mirrors a non-served EMPTY sibling vector config without a dimension probe', async () => {
		const ws = makeWorkspace({ 'docs/a.md': DOC_V1 });
		const sibling = nonServedSibling(ws.root);
		const fake = new FakeWsQdrant({ [sibling]: { size: 4, distance: 'Cosine' } });
		const deps = baseDeps({ client: fake, workspaceRoot: ws.root, listFiles: ws.listFiles, bootstrap: true });
		delete (deps as any).collection;
		const report = await runWsIndexWriter({ ...deps, dryRun: false });
		expect(report.vector_config).toEqual({ size: 4, distance: 'Cosine' });
		expect(report.created_collection).toBe(true);
		expect((deps as any).embedLog).not.toContainEqual(['bootstrap collection dimension probe']);
	});

	test('BOOTSTRAP refuses a foreign writer on an existing non-served sibling', async () => {
		const ws = makeWorkspace({ 'docs/a.md': DOC_V1 });
		const workspaceRoot = 'D:/5197-bootstrap/writer';
		const sibling = 'ws-' + createHash('sha256').update('d:\\5197-bootstrap\\writer').digest('hex').slice(0, 16);
		const fake = new FakeWsQdrant({ [sibling]: {} });
		fake.collections.get(sibling)!.points.set(WS_WRITER_SENTINEL_ID, {
			vector: [0, 0, 0, 0],
			payload: { writer: 'web2:roo-extensions', since: '2026-12-07T00:00:00Z', collection: sibling },
		});
		const deps = baseDeps({ client: fake, workspaceRoot, listFiles: ws.listFiles, bootstrap: true,
			probeCollections: async () => unresolvedProbe(workspaceRoot, sibling) });
		delete (deps as any).collection;
		await expect(runWsIndexWriter({ ...deps, dryRun: false })).rejects.toThrow(/foreign writer on the path/);
		expect(fake.createCalls).toHaveLength(0);
		expect(fake.upsertCalls).toHaveLength(0);
	});

	test('BOOTSTRAP refuses an undecidable variant probe — an error is not absence', async () => {
		const ws = makeWorkspace({ 'docs/a.md': DOC_V1 });
		const fake = new FakeWsQdrant();
		const realGet = fake.getCollection.bind(fake);
		let probes = 0;
		(fake as any).getCollection = async (name: string) => {
			probes++;
			if (probes === 2) throw new Error('Request Timeout');
			return realGet(name);
		};
		const deps = baseDeps({ client: fake, workspaceRoot: ws.root, listFiles: ws.listFiles, bootstrap: true });
		delete (deps as any).collection;
		await expect(runWsIndexWriter({ ...deps, dryRun: false })).rejects.toThrow(/cannot prove .* absent/);
		expect(fake.createCalls).toHaveLength(0);
	});

	test('BOOTSTRAP refuses an existing non-empty corpus — no twin collection', async () => {
		const ws = makeWorkspace({ 'docs/a.md': DOC_V1 });
		const workspaceRoot = 'D:/5197-bootstrap/corpus';
		const sibling = 'ws-' + createHash('sha256').update('d:\\5197-bootstrap\\corpus').digest('hex').slice(0, 16);
		const fake = new FakeWsQdrant({ [sibling]: {} });
		seedZooPoints(fake, sibling, PREFIX, 'docs/a.md', DOC_V1);
		const deps = baseDeps({ client: fake, workspaceRoot, listFiles: ws.listFiles, bootstrap: true,
			probeCollections: async () => {
				const probe = unresolvedProbe(workspaceRoot, sibling);
				probe.existing[0].points_count = 2;
				probe.variants[0].points_count = 2;
				return probe;
			} });
		delete (deps as any).collection;
		await expect(runWsIndexWriter({ ...deps, dryRun: false })).rejects.toThrow(/existing corpus/);
		expect(fake.createCalls).toHaveLength(0);
	});

	test('BOOTSTRAP refuses a sibling whose point count is unknown — unknown is not empty', async () => {
		const ws = makeWorkspace({ 'docs/a.md': DOC_V1 });
		const workspaceRoot = 'D:/5197-bootstrap/unknown-count';
		const sibling = 'ws-' + createHash('sha256').update('d:\\5197-bootstrap\\unknown-count').digest('hex').slice(0, 16);
		const fake = new FakeWsQdrant({ [sibling]: {} });
		const deps = baseDeps({ client: fake, workspaceRoot, listFiles: ws.listFiles, bootstrap: true,
			probeCollections: async () => {
				const probe = unresolvedProbe(workspaceRoot, sibling);
				probe.existing[0].points_count = null;
				probe.variants[0].points_count = null;
				return probe;
			} });
		delete (deps as any).collection;
		await expect(runWsIndexWriter({ ...deps, dryRun: false })).rejects.toThrow(/unknown count is not zero/);
		expect(fake.createCalls).toHaveLength(0);
		expect(fake.upsertCalls).toHaveLength(0);
	});

	test('BOOTSTRAP without an eligible file creates no empty collection', async () => {
		const ws = makeWorkspace({ 'docs/a.md': DOC_V1 });
		const fake = new FakeWsQdrant();
		const deps = baseDeps({ client: fake, workspaceRoot: ws.root, listFiles: async () => [], bootstrap: true });
		delete (deps as any).collection;
		await expect(runWsIndexWriter({ ...deps, dryRun: false })).rejects.toThrow(/without an eligible file/);
		expect(fake.createCalls).toHaveLength(0);
		expect(fake.upsertCalls).toHaveLength(0);
	});

	// roo-extensions#6127 — three workspaces had a primary collection with 0 points: the
	// search served nothing, and bootstrap refused because the collection existed.
	describe('BOOTSTRAP on a primary collection that exists with 0 points (roo-extensions#6127)', () => {
		const setup = (files: Record<string, string>, cfg: { size?: number } = {}) => {
			const ws = makeWorkspace(files);
			const primary = getWorkspaceCollectionName(ws.root);
			const fake = new FakeWsQdrant({ [primary]: cfg });
			const deps = baseDeps({ client: fake, workspaceRoot: ws.root, listFiles: ws.listFiles, bootstrap: true });
			delete (deps as any).collection;
			return { ws, primary, fake, deps };
		};

		test('fills it: nothing is created, the points and the sentinel land there', async () => {
			const { primary, fake, deps } = setup({ 'docs/a.md': DOC_V1 });
			const report = await runWsIndexWriter({ ...deps, dryRun: false });
			expect(report.collection).toBe(primary);
			expect(report.created_collection).toBe(false);
			expect(report.collection_exists).toBe(true);
			expect(report.points_written).toBeGreaterThan(0);
			expect(report.warnings.some(w => w.includes('exists with 0 points'))).toBe(true);
			expect(fake.createCalls).toHaveLength(0);
			expect(fake.upsertCalls.length).toBeGreaterThan(0);
			expect(fake.upsertCalls.every(c => c.collection === primary)).toBe(true);
			expect((await readWsWriterRecord(fake, primary))?.writer).toBe('web1:roo-extensions');
		});

		test('a dry run names it and writes nothing', async () => {
			const { primary, fake, deps } = setup({ 'docs/a.md': DOC_V1 });
			const report = await runWsIndexWriter(deps);
			expect(report.status).toBe('dry_run');
			expect(report.collection).toBe(primary);
			expect(report.collection_exists).toBe(true);
			expect(fake.ops).toHaveLength(0);
			expect(fake.createCalls).toHaveLength(0);
			expect(fake.upsertCalls).toHaveLength(0);
		});

		test('without bootstrap it is still refused', async () => {
			const { fake, deps } = setup({ 'docs/a.md': DOC_V1 });
			await expect(runWsIndexWriter({ ...deps, bootstrap: false, dryRun: false })).rejects.toThrow(/NEVER bootstraps/);
			expect(fake.upsertCalls).toHaveLength(0);
		});

		test('refuses when its vectors have another size than the embeddings of this run', async () => {
			const { fake, deps } = setup({ 'docs/a.md': DOC_V1 }, { size: 8 });
			await expect(runWsIndexWriter({ ...deps, dryRun: false })).rejects.toThrow(/holds 8d vectors while this run embeds in 4d/);
			expect(fake.upsertCalls).toHaveLength(0);
		});

		test('without an eligible file it stays empty: the sentinel alone would make it look populated', async () => {
			const { primary, fake, deps } = setup({ 'docs/a.md': DOC_V1 });
			await expect(runWsIndexWriter({ ...deps, listFiles: async () => [], dryRun: false })).rejects.toThrow(/refuses to fill .* without an eligible file/);
			expect(fake.upsertCalls).toHaveLength(0);
			expect(fake.collections.get(primary)!.points.size).toBe(0);
		});
	});

	test('refuses on an unvalidated prefix before writing anything', async () => {
		const ws = makeWorkspace({ 'docs/a.md': DOC_V1 });
		const fake = new FakeWsQdrant({ [COLLECTION]: {} });
		seedZooPoints(fake, COLLECTION, PREFIX, 'docs/a.md', DOC_V1);
		const deps = baseDeps({ client: fake, workspaceRoot: ws.root, hashPathPrefix: 'x:\\wrong', listFiles: ws.listFiles });
		await expect(runWsIndexWriter(deps)).rejects.toThrow(/prefix validation failed/);
		expect(fake.upsertCalls).toHaveLength(0);
		expect(fake.deleteCalls).toHaveLength(0);
	});

	test('A REFUSAL NAMES NO CORPUS THAT WAS NOT READ (#5637) — and states the name check and case sensitivity', async () => {
		// Argumentum's measured case: points written under d:\Dev\Argumentum, refusal
		// raised under a wrong prefix; the old message pinned the constant
		// 'd:\dev\roo-extensions' whatever the collection, which ai-01:Argumentum
		// read as "this collection belongs to roo-extensions".
		const argumentum = 'ws-1f03edf4aabc67c8';
		const ws = makeWorkspace({ 'docs/a.md': DOC_V1 });
		const fake = new FakeWsQdrant({ [argumentum]: {} });
		seedZooPoints(fake, argumentum, 'd:\\Dev\\Argumentum', 'docs/a.md', DOC_V1);
		const deps = baseDeps({ client: fake, workspaceRoot: ws.root, hashPathPrefix: 'd:\\dev\\Argumentum', listFiles: ws.listFiles, collection: argumentum });
		let message = '';
		await runWsIndexWriter(deps).catch(e => { message = String(e?.message ?? e); });
		expect(message).toMatch(/prefix validation failed/);
		expect(message.toLowerCase()).not.toContain('roo-extensions');
		expect(message).toContain(`sha256(prefix)[0:16] gives ${getWorkspaceCollectionName('d:\\dev\\Argumentum')}`);
		expect(message).toContain(`(this collection: ${argumentum})`);
		expect(message).toContain('!= this collection name');
		expect(message).toContain('the prefix is case-sensitive');
		expect(fake.upsertCalls).toHaveLength(0);
	});

	test('dry run (the default) writes nothing — no sentinel, no point, no embedding', async () => {
		const ws = makeWorkspace({ 'docs/a.md': DOC_V2 });
		const fake = new FakeWsQdrant({ [COLLECTION]: {} });
		const oldIds = seedZooPoints(fake, COLLECTION, PREFIX, 'docs/a.md', DOC_V1);
		const deps = baseDeps({ client: fake, workspaceRoot: ws.root, listFiles: ws.listFiles });
		const report = await runWsIndexWriter(deps);
		expect(report.dry_run).toBe(true);
		expect(report.status).toBe('dry_run');
		expect(report.files_to_index).toBe(1);
		expect(report.prefix_validation.verified).toBeGreaterThan(0);
		expect(fake.upsertCalls).toHaveLength(0);
		expect(fake.deleteCalls).toHaveLength(0);
		expect(fake.collections.get(COLLECTION)!.points.size).toBe(oldIds.length);
		expect((deps as any).embedLog).toHaveLength(0);
	});

	test('MODIFIED FILE — old points purged, delta = new blocks, config unchanged (the criterion)', async () => {
		const ws = makeWorkspace({ 'docs/a.md': DOC_V2 });
		const fake = new FakeWsQdrant({ [COLLECTION]: { size: 4 } });
		const oldIds = seedZooPoints(fake, COLLECTION, PREFIX, 'docs/a.md', DOC_V1);
		const before = fake.collections.get(COLLECTION)!.points.size;
		const configBefore = JSON.stringify({ ...(await fake.getCollection(COLLECTION)).config });

		const deps = baseDeps({ client: fake, workspaceRoot: ws.root, listFiles: ws.listFiles });
		const report = await runWsIndexWriter({ ...deps, dryRun: false });

		expect(report.status).toBe('success');
		expect(report.points_deleted).toBe(oldIds.length);
		const newBlocks = expectedBlocks(PREFIX, 'docs/a.md', DOC_V2);
		expect(report.points_written).toBe(newBlocks.length);
		// delta on CONTENT points = new blocks minus purged old ones; the raw
		// points.size delta additionally carries the two bookkeeping points
		// (sentinel + cache, asserted further below).
		const after = fake.collections.get(COLLECTION)!.points.size;
		expect(after - before).toBe(newBlocks.length - oldIds.length + 2);
		// old ids gone, new ids present with Zoo's payload shape (native separators)
		const colPoints = fake.collections.get(COLLECTION)!.points;
		for (const id of oldIds) expect(colPoints.has(id)).toBe(false);
		for (const b of newBlocks) {
			const id = zooPointId(b.segmentHash);
			expect(colPoints.has(id)).toBe(true);
			expect(colPoints.get(id)!.payload.filePath).toBe('docs\\a.md');
			expect(colPoints.get(id)!.payload.segmentHash).toBe(b.segmentHash);
		}
		// the file owns EXACTLY its new blocks (plus the two bookkeeping points)
		const filePointIds = [...colPoints.values()].filter((p) => p.payload.filePath === 'docs\\a.md').length;
		expect(filePointIds).toBe(newBlocks.length);
		// config unchanged: never created, never reconfigured
		expect(fake.createCalls).toHaveLength(0);
		expect(JSON.stringify({ ...(await fake.getCollection(COLLECTION)).config })).toBe(configBefore);
		// sentinel + cache point landed
		expect(colPoints.has(WS_WRITER_SENTINEL_ID)).toBe(true);
		expect(colPoints.has(wsWriterCachePointId('docs/a.md'))).toBe(true);
		// embedded exactly the new blocks, all in the collection's dimension
		expect((deps as any).embedLog.flat()).toHaveLength(newBlocks.length);
		for (const call of fake.upsertCalls) {
			for (const p of call.points) expect(p.vector).toHaveLength(4);
		}
	});

	test('SECOND LANE refused; explicit takeover proceeds and records the previous owner', async () => {
		const ws = makeWorkspace({ 'docs/a.md': DOC_V1 });
		const fake = new FakeWsQdrant({ [COLLECTION]: {} });
		const deps = baseDeps({ client: fake, workspaceRoot: ws.root, listFiles: ws.listFiles });
		await runWsIndexWriter({ ...deps, dryRun: false });
		expect((await readWsWriterRecord(fake, COLLECTION))?.writer).toBe('web1:roo-extensions');

		const lane2 = baseDeps({ client: fake, workspaceRoot: ws.root, listFiles: ws.listFiles, writer: 'web2:roo-extensions' });
		await expect(runWsIndexWriter({ ...lane2, dryRun: false })).rejects.toThrow(/written by web1:roo-extensions/);

		const took = await runWsIndexWriter({ ...lane2, dryRun: false, takeover: true });
		expect(took.status).toBe('success'); // all unchanged → nothing to write
		const record = await readWsWriterRecord(fake, COLLECTION);
		expect(record?.writer).toBe('web2:roo-extensions');
		expect(record?.takenOverFrom).toBe('web1:roo-extensions');
	});

	test('UNCHANGED second run embeds nothing and writes no point (hash cache; retrieve = SDK bare array — fails if only `{ result: [...] }` is handled)', async () => {
		const ws = makeWorkspace({ 'docs/a.md': DOC_V1 });
		const fake = new FakeWsQdrant({ [COLLECTION]: {} });
		const deps = baseDeps({ client: fake, workspaceRoot: ws.root, listFiles: ws.listFiles });
		await runWsIndexWriter({ ...deps, dryRun: false });
		const afterFirst = fake.collections.get(COLLECTION)!.points.size;

		const second = baseDeps({ client: fake, workspaceRoot: ws.root, listFiles: ws.listFiles });
		const report = await runWsIndexWriter({ ...second, dryRun: false });
		expect(report.files_skipped_unchanged).toBe(1);
		expect(report.files_to_index).toBe(0);
		expect(report.points_deleted).toBe(0);
		expect(report.points_written).toBe(0);
		expect((second as any).embedLog).toHaveLength(0);
		// sentinel re-claim overwrites the same id: DELTA 0 on points_count
		expect(fake.collections.get(COLLECTION)!.points.size).toBe(afterFirst);
	});

	test('an embedding-model switch is refused — takeover does not cross a model change', async () => {
		const ws = makeWorkspace({ 'docs/a.md': DOC_V1 });
		const fake = new FakeWsQdrant({ [COLLECTION]: {} });
		const deps = baseDeps({ client: fake, workspaceRoot: ws.root, listFiles: ws.listFiles });
		await runWsIndexWriter({ ...deps, dryRun: false });

		const switched = baseDeps({ client: fake, workspaceRoot: ws.root, listFiles: ws.listFiles, embeddingModelId: 'another-model' });
		await expect(runWsIndexWriter({ ...switched, dryRun: false })).rejects.toThrow(/refuses/);
		await expect(runWsIndexWriter({ ...switched, dryRun: false, takeover: true })).rejects.toThrow(/refuses/);
		// said as such: the refresh loop then leaves its seat to another host (roo-extensions#6086)
		const elsewhere = { ...deps, embeddingEndpoint: 'other.internal', dryRun: false };
		await expect(runWsIndexWriter(elsewhere)).rejects.toBeInstanceOf(HostCannotWriteError);
	});

	test('wrong-dimension vectors are refused per batch (no foreign space in a served collection)', async () => {
		const ws = makeWorkspace({ 'docs/a.md': DOC_V2 });
		const fake = new FakeWsQdrant({ [COLLECTION]: { size: 4 } });
		const oldIds = seedZooPoints(fake, COLLECTION, PREFIX, 'docs/a.md', DOC_V1);
		const deps = baseDeps({ client: fake, workspaceRoot: ws.root, listFiles: ws.listFiles });
		const run = {
			...deps,
			dryRun: false,
			embed: async (texts: string[]) => texts.map(() => [0.1, 0.2]), // 2d into a 4d collection
		};
		const report = await runWsIndexWriter(run as any);
		expect(report.status).toBe('failed');
		expect(report.batches_failed).toBeGreaterThan(0);
		expect(report.points_written).toBe(0);
		expect(report.warnings.some((w) => /wrong dimension/.test(w))).toBe(true);
		// nothing NEW landed: every content point still present belongs to the
		// generation seeded above. Since #4938 the write comes first and the
		// collection of the old generation after, so a refused batch leaves the
		// file its previous points instead of emptying it.
		expect(oldIds.length).toBeGreaterThan(0);
		for (const [id, p] of fake.collections.get(COLLECTION)!.points) {
			if (p.payload.type === 'metadata') continue;
			if (!oldIds.includes(String(id))) throw new Error('a content point was written despite the dimension refusal');
		}
	});

	test('DELETED FILE — a managed file gone from disk has points AND cache point removed', async () => {
		const ws = makeWorkspace({ 'docs/keep.md': DOC_V1, 'docs/gone.md': DOC_V1 });
		const fake = new FakeWsQdrant({ [COLLECTION]: {} });
		const deps = baseDeps({ client: fake, workspaceRoot: ws.root, listFiles: ws.listFiles });
		await runWsIndexWriter({ ...deps, dryRun: false });
		const goneIds = expectedBlocks(PREFIX, 'docs/gone.md', DOC_V1).map((b) => zooPointId(b.segmentHash));
		expect(fake.collections.get(COLLECTION)!.points.has(wsWriterCachePointId('docs/gone.md'))).toBe(true);

		unlinkSync(join(ws.root, 'docs/gone.md'));
		ws.listFiles = () => Promise.resolve(['docs/keep.md']);
		const second = baseDeps({ client: fake, workspaceRoot: ws.root, listFiles: ws.listFiles });
		const report = await runWsIndexWriter({ ...second, dryRun: false });
		expect(report.files_removed).toBe(1);
		const points = fake.collections.get(COLLECTION)!.points;
		for (const id of goneIds) expect(points.has(id)).toBe(false);
		expect(points.has(wsWriterCachePointId('docs/gone.md'))).toBe(false);
		expect(points.has(wsWriterCachePointId('docs/keep.md'))).toBe(true);
		expect(points.has(WS_WRITER_SENTINEL_ID)).toBe(true);
	});

	// ── Review round 2 (ai-01, 15/11) — the four reproduced defects ──────────

	test('PARTIAL WRITE — a file with a failed batch is NEVER cached (it used to be, and the next run skipped it)', async () => {
		const ws = makeWorkspace({ 'docs/a.md': DOC_V1 });
		const fake = new FakeWsQdrant({ [COLLECTION]: { size: 4 } });
		const blocks = expectedBlocks(PREFIX, 'docs/a.md', DOC_V1);
		expect(blocks.length).toBeGreaterThan(1); // the fixture must span ≥2 batches

		let calls = 0;
		const flaky = async (texts: string[]) => {
			calls++;
			if (calls === 2) throw new Error('Request Timeout'); // transient on batch 2
			return texts.map(() => [0.1, 0.2, 0.3, 0.4]);
		};
		const first = baseDeps({ client: fake, workspaceRoot: ws.root, listFiles: ws.listFiles });
		const report = await runWsIndexWriter({ ...first, dryRun: false, batchSize: 1, embed: flaky });

		expect(report.status).toBe('partial');
		expect(report.batches_failed).toBe(1);
		expect(report.points_written).toBeGreaterThan(0);
		expect(report.points_written).toBeLessThan(blocks.length);
		// the decisive assertion: no cache point for a file that lost a batch
		expect(fake.collections.get(COLLECTION)!.points.has(wsWriterCachePointId('docs/a.md'))).toBe(false);

		// next run must RE-INDEX the file (not skip it as "unchanged") and finish it
		const second = baseDeps({ client: fake, workspaceRoot: ws.root, listFiles: ws.listFiles });
		const rerun = await runWsIndexWriter({ ...second, dryRun: false });
		expect(rerun.files_skipped_unchanged).toBe(0);
		expect(rerun.files_to_index).toBe(1);
		// #5671 — only the lost batch is embedded again; the blocks that landed are reused
		expect(rerun.points_written).toBe(blocks.length - report.points_written);
		expect(rerun.chunks_reused).toBe(report.points_written);
		expect(rerun.files_indexed).toBe(1);
		for (const b of blocks) expect(fake.collections.get(COLLECTION)!.points.has(zooPointId(b.segmentHash))).toBe(true);
		expect(fake.collections.get(COLLECTION)!.points.has(wsWriterCachePointId('docs/a.md'))).toBe(true);
	});

	test('CHUNK CAP — applied to WHOLE FILES before the purge: an excluded file keeps its points', async () => {
		const ws = makeWorkspace({ 'docs/a.md': DOC_V1, 'docs/b.md': DOC_V1 });
		const fake = new FakeWsQdrant({ [COLLECTION]: { size: 4 } });
		const first = baseDeps({ client: fake, workspaceRoot: ws.root, listFiles: ws.listFiles });
		await runWsIndexWriter({ ...first, dryRun: false });

		// both files change, but the budget only covers the first one's new blocks
		writeFileSync(join(ws.root, 'docs/a.md'), DOC_V2);
		writeFileSync(join(ws.root, 'docs/b.md'), DOC_V2);
		const aNew = expectedBlocks(PREFIX, 'docs/a.md', DOC_V2);
		const bOld = expectedBlocks(PREFIX, 'docs/b.md', DOC_V1);
		const bOldIds = bOld.map((b) => zooPointId(b.segmentHash));
		expect(bOldIds.every((id) => fake.collections.get(COLLECTION)!.points.has(id))).toBe(true);

		const second = baseDeps({ client: fake, workspaceRoot: ws.root, listFiles: ws.listFiles, maxChunks: aNew.length });
		const report = await runWsIndexWriter({ ...second, dryRun: false });

		expect(report.truncated).toBe(true);
		expect(report.points_written).toBe(aNew.length);
		// a.md fully rewritten; b.md untouched by the purge (its old points survive)
		const points = fake.collections.get(COLLECTION)!.points;
		expect(bOldIds.every((id) => points.has(id))).toBe(true);
		// and b's cache point still carries the OLD hash → the next run re-plans it
		const bCache = points.get(wsWriterCachePointId('docs/b.md'));
		expect(bCache?.payload.fileHash).toBe(
			createHash('sha256').update(DOC_V1).digest('hex'),
		);
	});

	test('PREFIX READ ERROR — a failed scroll refuses; it is not "nothing to twin"', async () => {
		const ws = makeWorkspace({ 'docs/a.md': DOC_V1 });
		const fake = new FakeWsQdrant({ [COLLECTION]: { size: 4 } });
		(fake as any).scroll = async () => { throw new Error('Request Timeout'); };
		const deps = baseDeps({ client: fake, workspaceRoot: ws.root, listFiles: ws.listFiles });
		await expect(runWsIndexWriter({ ...deps, dryRun: false })).rejects.toThrow(/cannot read .* to validate the hash-path prefix/);
		expect(fake.upsertCalls).toHaveLength(0);
	});

	test('SENTINEL READ ERROR — a failed read refuses; it is not "no writer"', async () => {
		const ws = makeWorkspace({ 'docs/a.md': DOC_V1 });
		const fake = new FakeWsQdrant({ [COLLECTION]: { size: 4 } });
		seedZooPoints(fake, COLLECTION, PREFIX, 'docs/a.md', DOC_V1); // prefix gate passes via scroll
		(fake as any).retrieve = async () => { throw new Error('Request Timeout'); };
		const deps = baseDeps({ client: fake, workspaceRoot: ws.root, listFiles: ws.listFiles });
		await expect(runWsIndexWriter({ ...deps, dryRun: false })).rejects.toThrow(/cannot read the ws-writer sentinel/);
		expect(fake.upsertCalls).toHaveLength(0);
	});

	test('EMPTY COLLECTION — inconclusive (read, zero verifiable points), proceeds WITH the promised warning', async () => {
		const ws = makeWorkspace({ 'docs/a.md': DOC_V1 });
		const fake = new FakeWsQdrant({ [COLLECTION]: { size: 4 } }); // really read, zero points
		const deps = baseDeps({ client: fake, workspaceRoot: ws.root, listFiles: ws.listFiles });
		const report = await runWsIndexWriter(deps); // dry run
		expect(report.status).toBe('dry_run');
		expect(report.prefix_validation.read_error).toBeUndefined();
		expect(report.prefix_validation).toMatchObject({ verified: 0, sampled: 0 });
		expect(report.warnings.some((w) => /could NOT be validated/.test(w))).toBe(true);
	});

	test('PURGE READ ERROR — refuses instead of skipping the stale purge (a skipped purge duplicates)', async () => {
		const ws = makeWorkspace({ 'docs/a.md': DOC_V1 });
		const fake = new FakeWsQdrant({ [COLLECTION]: { size: 4 } });
		const realScroll = fake.scroll.bind(fake);
		(fake as any).scroll = async (name: string, body: any) => {
			if (body?.filter?.must?.some((m: any) => m?.key === 'filePath')) throw new Error('Request Timeout');
			return realScroll(name, body);
		};
		const deps = baseDeps({ client: fake, workspaceRoot: ws.root, listFiles: ws.listFiles });
		await expect(runWsIndexWriter({ ...deps, dryRun: false })).rejects.toThrow(/refusing to skip the stale purge/);
		// the sentinel claim may land before the purge, but no CONTENT point may
		for (const call of fake.upsertCalls) {
			for (const p of call.points) expect(p.payload.type).toBe('metadata');
		}
	});

	test('CACHE READ ERROR — refuses instead of re-indexing blind', async () => {
		const ws = makeWorkspace({ 'docs/a.md': DOC_V1 });
		const fake = new FakeWsQdrant({ [COLLECTION]: { size: 4 } });
		const realScroll = fake.scroll.bind(fake);
		(fake as any).scroll = async (name: string, body: any) => {
			if (body?.filter?.must?.some((m: any) => m?.key === 'source')) throw new Error('Request Timeout');
			return realScroll(name, body);
		};
		const deps = baseDeps({ client: fake, workspaceRoot: ws.root, listFiles: ws.listFiles });
		await expect(runWsIndexWriter({ ...deps, dryRun: false })).rejects.toThrow(/refusing to re-index blind/);
		expect(fake.upsertCalls).toHaveLength(0);
	});

	test('non-eligible markdown (hidden dir) and oversized files are skipped, not adopted', async () => {
		const ws = makeWorkspace({ '.hidden/notes.md': DOC_V1 });
		writeFileSync(join(ws.root, 'big.md'), 'x'.repeat(MAX_WS_WRITER_FILE_BYTES + 1));
		const files = ['.hidden/notes.md', 'big.md'];
		ws.listFiles = () => Promise.resolve(files);
		const fake = new FakeWsQdrant({ [COLLECTION]: {} });
		const deps = baseDeps({ client: fake, workspaceRoot: ws.root, listFiles: ws.listFiles });
		const report = await runWsIndexWriter({ ...deps, dryRun: false });
		expect(report.files_considered).toBe(0);
		expect(report.files_to_index).toBe(0);
		expect(report.warnings.some((w) => /over \d+ bytes skipped/.test(w))).toBe(true);
		expect((deps as any).embedLog).toHaveLength(0);
	});
});

// ── #4938 — a cache hit is trusted only while content exists; write, then collect ──

/** Same LINE COUNT as DOC_V1's first section, so the Part Two block keeps its
 * start/end pair — and therefore its Zoo segmentHash — across the edit. */
const DOC_V1_BETA_SAME = '# Title (edited)\n\n' + 'alpha line rewritten for the first section\n'.repeat(6)
	+ '## Part Two\n\n' + 'beta line of content for the second section\n'.repeat(6);

describe('runWsIndexWriter (#4938) — cache hit without content, write-then-collect', () => {
	afterEach(() => { delete process.env.WS_WRITER_CACHE_CONTENT_CHECK; });

	test('A CACHE HIT WITH NO CONTENT POINT IS REPLANNED — the measured 269-file hole', async () => {
		const ws = makeWorkspace({ 'docs/a.md': DOC_V1, 'docs/b.md': DOC_V1 });
		const fake = new FakeWsQdrant({ [COLLECTION]: {} });
		const first = baseDeps({ client: fake, workspaceRoot: ws.root, listFiles: ws.listFiles });
		await runWsIndexWriter({ ...first, dryRun: false });

		// Reproduce the measured state on a.md: the cache entry still carries the
		// hash of the CURRENT file, its content points are gone (the purge-then-
		// write window, or a filePath purge issued by another seat).
		const aBlocks = expectedBlocks(PREFIX, 'docs/a.md', DOC_V1);
		const col = fake.collections.get(COLLECTION)!.points;
		for (const b of aBlocks) col.delete(zooPointId(b.segmentHash));
		const bIds = expectedBlocks(PREFIX, 'docs/b.md', DOC_V1).map((b) => zooPointId(b.segmentHash));
		const sizeBeforeSecond = col.size;

		const second = baseDeps({ client: fake, workspaceRoot: ws.root, listFiles: ws.listFiles });
		const report = await runWsIndexWriter({ ...second, dryRun: false });

		// the run closes the hole itself, and says so
		expect(report.cache_check_indexed).toBe(true);
		expect(report.cache_hit_without_content).toBe(1);
		expect(report.warnings.some((w) => /cache_hit_without_content/.test(w))).toBe(true);
		expect(report.files_to_index).toBe(1);
		expect(report.files_skipped_unchanged).toBe(1);
		expect(report.points_written).toBe(aBlocks.length);
		expect((second as any).embedLog.flat()).toHaveLength(aBlocks.length);
		for (const b of aBlocks) expect(col.has(zooPointId(b.segmentHash))).toBe(true);
		for (const id of bIds) expect(col.has(id)).toBe(true);
		// a.md's cache point was overwritten in place: the net delta is a.md's blocks
		expect(col.size).toBe(sizeBeforeSecond + aBlocks.length);
		// the verification is a non-exact count per skipped file — never `exact: true` (#4928)
		expect(fake.countCalls).toHaveLength(2);
		for (const call of fake.countCalls) {
			expect(call.body?.exact).toBe(false);
			expect(call.body?.filter?.must_not).toEqual([{ key: 'type', match: { value: 'metadata' } }]);
		}

		// and the journal returns to zero once the content is back
		const third = baseDeps({ client: fake, workspaceRoot: ws.root, listFiles: ws.listFiles });
		const after = await runWsIndexWriter({ ...third, dryRun: false });
		expect(after.cache_hit_without_content).toBe(0);
		expect(after.files_skipped_unchanged).toBe(2);
		expect(after.points_written).toBe(0);
	});

	test('A FAILED EMBEDDING BATCH leaves the file its OLD points and no cache — neither empty nor trusted', async () => {
		const ws = makeWorkspace({ 'docs/a.md': DOC_V2 });
		const fake = new FakeWsQdrant({ [COLLECTION]: { size: 4 } });
		const oldIds = seedZooPoints(fake, COLLECTION, PREFIX, 'docs/a.md', DOC_V1);
		const newIds = expectedBlocks(PREFIX, 'docs/a.md', DOC_V2).map((b) => zooPointId(b.segmentHash));
		expect(oldIds.every((id) => !newIds.includes(id))).toBe(true); // fixture: two disjoint generations

		const deps = baseDeps({ client: fake, workspaceRoot: ws.root, listFiles: ws.listFiles });
		const report = await runWsIndexWriter({
			...deps, dryRun: false,
			embed: async () => { throw new Error('embedding endpoint down'); },
		});

		expect(report.status).toBe('failed');
		expect(report.points_written).toBe(0);
		expect(report.points_deleted).toBe(0);
		const points = fake.collections.get(COLLECTION)!.points;
		// not empty: the previous generation is intact (it used to be purged first)
		for (const id of oldIds) expect(points.has(id)).toBe(true);
		for (const id of newIds) expect(points.has(id)).toBe(false);
		// and no cache: the next run RE-PLANS the file instead of skipping it
		expect(points.has(wsWriterCachePointId('docs/a.md'))).toBe(false);
		const second = baseDeps({ client: fake, workspaceRoot: ws.root, listFiles: ws.listFiles });
		const rerun = await runWsIndexWriter({ ...second, dryRun: false });
		expect(rerun.files_skipped_unchanged).toBe(0);
		expect(rerun.files_to_index).toBe(1);
	});

	test('WRITE FIRST, THEN COLLECT BY ID — a shared block is never deleted, an orphaned one always is', async () => {
		const ws = makeWorkspace({ 'docs/a.md': DOC_V1_BETA_SAME });
		const fake = new FakeWsQdrant({ [COLLECTION]: { size: 4 } });
		const oldIds = seedZooPoints(fake, COLLECTION, PREFIX, 'docs/a.md', DOC_V1);
		const newBlocks = expectedBlocks(PREFIX, 'docs/a.md', DOC_V1_BETA_SAME);
		const newIds = newBlocks.map((b) => zooPointId(b.segmentHash));
		const shared = oldIds.filter((id) => newIds.includes(id));
		const orphaned = oldIds.filter((id) => !newIds.includes(id));
		// the fixture must exercise both halves, or the test proves nothing
		expect(shared.length).toBeGreaterThan(0);
		expect(orphaned.length).toBeGreaterThan(0);

		const deps = baseDeps({ client: fake, workspaceRoot: ws.root, listFiles: ws.listFiles });
		const report = await runWsIndexWriter({ ...deps, dryRun: false });

		expect(report.status).toBe('success');
		const points = fake.collections.get(COLLECTION)!.points;
		for (const id of newIds) expect(points.has(id)).toBe(true);
		for (const id of orphaned) expect(points.has(id)).toBe(false);
		for (const id of shared) expect(points.has(id)).toBe(true);
		expect(report.points_deleted).toBe(orphaned.length);
		// the shared ids were never in a delete call
		for (const call of fake.deleteCalls) {
			for (const id of call.ids) expect(shared).not.toContain(id);
		}
		// #5671 — the shared block is identical: kept as it is, never sent again
		expect(report.chunks_reused).toBe(shared.length);
		expect(report.points_written).toBe(newIds.length - shared.length);
		for (const id of shared) expect(fake.ops).not.toContain(`upsert:${id}`);
		// ORDER: every new block landed before the first old-only id was collected
		const lastUpsert = Math.max(...newIds.map((id) => fake.ops.lastIndexOf(`upsert:${id}`)));
		const firstOrphanDelete = Math.min(...orphaned.map((id) => fake.ops.indexOf(`delete:${id}`)));
		expect(lastUpsert).toBeGreaterThanOrEqual(0);
		expect(firstOrphanDelete).toBeGreaterThan(lastUpsert);
	});

	test('KILL-SWITCH =0 — the blind skip is restored and no count is issued', async () => {
		const ws = makeWorkspace({ 'docs/a.md': DOC_V1 });
		const fake = new FakeWsQdrant({ [COLLECTION]: {} });
		const first = baseDeps({ client: fake, workspaceRoot: ws.root, listFiles: ws.listFiles });
		await runWsIndexWriter({ ...first, dryRun: false });
		const col = fake.collections.get(COLLECTION)!.points;
		for (const b of expectedBlocks(PREFIX, 'docs/a.md', DOC_V1)) col.delete(zooPointId(b.segmentHash));

		process.env.WS_WRITER_CACHE_CONTENT_CHECK = '0';
		const second = baseDeps({ client: fake, workspaceRoot: ws.root, listFiles: ws.listFiles });
		const report = await runWsIndexWriter({ ...second, dryRun: false });
		expect(report.files_skipped_unchanged).toBe(1);
		expect(report.files_to_index).toBe(0);
		expect(report.cache_hit_without_content).toBe(0);
		expect(report.cache_check_indexed).toBeNull(); // the check had nothing to decide
		expect(fake.countCalls).toHaveLength(0);
	});

	test('A COUNT THAT CANNOT ANSWER REFUSES THE RUN — it is not permission to trust the cache', async () => {
		const ws = makeWorkspace({ 'docs/a.md': DOC_V1 });
		const fake = new FakeWsQdrant({ [COLLECTION]: {} });
		const first = baseDeps({ client: fake, workspaceRoot: ws.root, listFiles: ws.listFiles });
		await runWsIndexWriter({ ...first, dryRun: false });
		const upsertsBefore = fake.upsertCalls.length;
		const deletesBefore = fake.deleteCalls.length;

		(fake as any).count = async () => { throw new Error('Request Timeout'); };
		const second = baseDeps({ client: fake, workspaceRoot: ws.root, listFiles: ws.listFiles });
		await expect(runWsIndexWriter({ ...second, dryRun: false })).rejects.toThrow(/refusing to trust a cache hit blind/);
		// the refusal lands before the sentinel claim and before any write
		expect(fake.upsertCalls).toHaveLength(upsertsBefore);
		expect(fake.deleteCalls).toHaveLength(deletesBefore);
	});

	test('A FETCH FAILED COUNT IS RETRIED ONCE — the cut kept-alive socket answers on the next try', async () => {
		const ws = makeWorkspace({ 'docs/a.md': DOC_V1 });
		const fake = new FakeWsQdrant({ [COLLECTION]: {} });
		const first = baseDeps({ client: fake, workspaceRoot: ws.root, listFiles: ws.listFiles });
		await runWsIndexWriter({ ...first, dryRun: false });
		dropContentPoints(fake, 'docs/a.md', DOC_V1);

		const sleeps: number[] = [];
		const originalCount = fake.count.bind(fake);
		let attempts = 0;
		(fake as any).count = async (name: string, body: any) => {
			attempts++;
			if (attempts === 1) {
				throw Object.assign(new TypeError('fetch failed'), {
					cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }),
				});
			}
			return originalCount(name, body);
		};
		const second = baseDeps({
			client: fake, workspaceRoot: ws.root, listFiles: ws.listFiles,
			sleep: async (ms) => { sleeps.push(ms); },
		});
		const report = await runWsIndexWriter({ ...second, dryRun: false });

		expect(report.cache_hit_without_content).toBe(1);
		expect(report.files_skipped_unchanged).toBe(0);
		expect(attempts).toBe(1 + CACHE_CONTENT_CHECK_FETCH_RETRIES);
		expect(sleeps).toEqual([CACHE_CONTENT_CHECK_FETCH_RETRY_DELAY_MS]);
	});

	test('A SECOND FETCH FAILED REFUSES THE RUN AND NAMES THE CAUSE — the transport reason reaches the message', async () => {
		const ws = makeWorkspace({ 'docs/a.md': DOC_V1 });
		const fake = new FakeWsQdrant({ [COLLECTION]: {} });
		const first = baseDeps({ client: fake, workspaceRoot: ws.root, listFiles: ws.listFiles });
		await runWsIndexWriter({ ...first, dryRun: false });
		const upsertsBefore = fake.upsertCalls.length;
		const deletesBefore = fake.deleteCalls.length;

		let attempts = 0;
		const original = Object.assign(new TypeError('fetch failed'), {
			cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }),
		});
		(fake as any).count = async () => {
			attempts++;
			throw original;
		};
		const second = baseDeps({ client: fake, workspaceRoot: ws.root, listFiles: ws.listFiles });
		let caught: unknown;
		try {
			await runWsIndexWriter({ ...second, dryRun: false });
		} catch (err) {
			caught = err;
		}
		expect(caught).toBeInstanceOf(Error);
		expect((caught as Error).message).toMatch(/refusing to trust a cache hit blind/);
		expect((caught as Error).message).toMatch(/fetch failed — cause: other side closed \[UND_ERR_SOCKET\]/);
		// the transport error itself is kept as `cause`, not only rendered in the text
		expect((caught as Error).cause).toBe(original);
		// one attempt + the single retry, no more
		expect(attempts).toBe(1 + CACHE_CONTENT_CHECK_FETCH_RETRIES);
		expect(fake.upsertCalls).toHaveLength(upsertsBefore);
		expect(fake.deleteCalls).toHaveLength(deletesBefore);
	});

	test('A NON-TRANSPORT ERROR IS NOT RETRIED — only fetch failed gets the second attempt', async () => {
		const ws = makeWorkspace({ 'docs/a.md': DOC_V1 });
		const fake = new FakeWsQdrant({ [COLLECTION]: {} });
		const first = baseDeps({ client: fake, workspaceRoot: ws.root, listFiles: ws.listFiles });
		await runWsIndexWriter({ ...first, dryRun: false });

		let attempts = 0;
		(fake as any).count = async () => { attempts++; throw new Error('Request Timeout'); };
		const second = baseDeps({ client: fake, workspaceRoot: ws.root, listFiles: ws.listFiles });
		await expect(runWsIndexWriter({ ...second, dryRun: false })).rejects.toThrow(/Request Timeout/);
		expect(attempts).toBe(1);
	});
});

// ── #5671 — a block already stored identically is reused, not embedded again ──

describe('runWsIndexWriter (roo-extensions#5671) — identical stored blocks are reused', () => {
	test('INHERITED CORPUS — the first pass over an unchanged corpus embeds nothing, and caches every file', async () => {
		const ws = makeWorkspace({ 'docs/a.md': DOC_V1, 'docs/b.md': DOC_V2 });
		const fake = new FakeWsQdrant({ [COLLECTION]: {} });
		const inherited = [
			...seedZooPoints(fake, COLLECTION, PREFIX, 'docs/a.md', DOC_V1),
			...seedZooPoints(fake, COLLECTION, PREFIX, 'docs/b.md', DOC_V2),
		];
		const first = baseDeps({ client: fake, workspaceRoot: ws.root, listFiles: ws.listFiles });
		const report = await runWsIndexWriter({ ...first, dryRun: false });

		expect(report.status).toBe('success');
		expect(report.files_to_index).toBe(2);
		expect(report.files_indexed).toBe(2);
		expect(report.chunks_reused).toBe(inherited.length);
		expect(report.points_written).toBe(0);
		expect(report.chunks_embedded).toBe(0);
		expect(report.points_deleted).toBe(0);
		expect((first as any).embedLog).toHaveLength(0);
		// the inherited points were neither rewritten nor collected
		const points = fake.collections.get(COLLECTION)!.points;
		for (const id of inherited) {
			expect(points.has(id)).toBe(true);
			expect(fake.ops).not.toContain(`upsert:${id}`);
		}

		// and the next pass skips both files
		const second = baseDeps({ client: fake, workspaceRoot: ws.root, listFiles: ws.listFiles });
		const after = await runWsIndexWriter({ ...second, dryRun: false });
		expect(after.files_skipped_unchanged).toBe(2);
		expect(after.files_to_index).toBe(0);
	});

	test('SAME ID, OTHER CONTENT — an edit the segment hash cannot see is embedded and replaces the point', async () => {
		// The hash covers the path, the lines, the length and the first 100
		// characters: a same-length edit past them keeps the id.
		const edited = DOC_V1.replace(/second section\n$/, 'SECOND section\n');
		expect(edited).not.toBe(DOC_V1);
		const stored = expectedBlocks(PREFIX, 'docs/a.md', DOC_V1);
		const current = expectedBlocks(PREFIX, 'docs/a.md', edited);
		expect(current.map((b) => b.segmentHash)).toEqual(stored.map((b) => b.segmentHash)); // fixture: same ids
		const changed = current.filter((b, i) => b.content !== stored[i].content);
		expect(changed).toHaveLength(1);

		const ws = makeWorkspace({ 'docs/a.md': edited });
		const fake = new FakeWsQdrant({ [COLLECTION]: {} });
		seedZooPoints(fake, COLLECTION, PREFIX, 'docs/a.md', DOC_V1);
		const deps = baseDeps({ client: fake, workspaceRoot: ws.root, listFiles: ws.listFiles });
		const report = await runWsIndexWriter({ ...deps, dryRun: false });

		expect((deps as any).embedLog.flat()).toEqual([changed[0].content]);
		expect(report.points_written).toBe(1);
		expect(report.chunks_reused).toBe(current.length - 1);
		expect(report.points_deleted).toBe(0);
		const point = fake.collections.get(COLLECTION)!.points.get(zooPointId(changed[0].segmentHash))!;
		expect(point.payload.codeChunk).toBe(changed[0].content);
	});

	test('A STORED POINT WITHOUT CONTENT IS NOT TRUSTED — the block is embedded', async () => {
		const ws = makeWorkspace({ 'docs/a.md': DOC_V1 });
		const fake = new FakeWsQdrant({ [COLLECTION]: {} });
		const ids = seedZooPoints(fake, COLLECTION, PREFIX, 'docs/a.md', DOC_V1);
		delete fake.collections.get(COLLECTION)!.points.get(ids[0])!.payload.codeChunk;
		const deps = baseDeps({ client: fake, workspaceRoot: ws.root, listFiles: ws.listFiles });
		const report = await runWsIndexWriter({ ...deps, dryRun: false });
		expect(report.points_written).toBe(1);
		expect(report.chunks_reused).toBe(ids.length - 1);
	});

	test('EVERY EMBED LOST — partial when a reused file was finished, failed when no file was', async () => {
		const ws = makeWorkspace({ 'docs/a.md': DOC_V1, 'docs/new.md': DOC_V2 });
		const fake = new FakeWsQdrant({ [COLLECTION]: {} });
		seedZooPoints(fake, COLLECTION, PREFIX, 'docs/a.md', DOC_V1);
		const embed = async () => { throw new Error('Request Timeout'); };
		const first = baseDeps({ client: fake, workspaceRoot: ws.root, listFiles: ws.listFiles, embed });
		const report = await runWsIndexWriter({ ...first, dryRun: false });
		expect(report.batches_failed).toBeGreaterThan(0);
		expect(report.points_written).toBe(0);
		expect(report.files_indexed).toBe(1);
		expect(report.status).toBe('partial');
		const points = fake.collections.get(COLLECTION)!.points;
		expect(points.has(wsWriterCachePointId('docs/a.md'))).toBe(true);
		expect(points.has(wsWriterCachePointId('docs/new.md'))).toBe(false);

		// second pass: a.md is skipped, only the lost file is left and it is lost again
		const second = baseDeps({ client: fake, workspaceRoot: ws.root, listFiles: ws.listFiles, embed });
		const after = await runWsIndexWriter({ ...second, dryRun: false });
		expect(after.files_skipped_unchanged).toBe(1);
		expect(after.files_indexed).toBe(0);
		expect(after.status).toBe('failed');
	});
});

describe('runWsIndexWriter (roo-extensions#6082) — a code file cut by another chunker is cut again', () => {
	const code = (name: string): string => Array.from({ length: 3 }, (_, k) =>
		`export function ${name}${k}(input: string): string {\n${`\tinput = input.trim() + '${name}${k}';\n`.repeat(20)}\treturn input;\n}\n`).join('\n');
	const INDEXED = { [COLLECTION]: { size: 4, payloadSchema: { filePath: 'keyword', type: 'keyword' } } };

	test('CHANGED FILES FIRST, THEN THE ONES ONLY CUT AGAIN; the old blocks go, markdown is left alone', async () => {
		const ws = makeWorkspace({ 'a.ts': code('alpha'), 'b.ts': code('beta'), 'docs/c.md': DOC_V1, 'z.ts': code('zeta') });
		const fake = new FakeWsQdrant(INDEXED);
		const pass = async (over: Partial<WsIndexWriterDeps> = {}) => {
			const deps = baseDeps({ client: fake, workspaceRoot: ws.root, listFiles: ws.listFiles });
			const report = await runWsIndexWriter({ ...deps, dryRun: false, ...over });
			return { report, embedded: (deps as any).embedLog.flat() as string[] };
		};
		await pass();
		const points = fake.collections.get(COLLECTION)!.points;
		const cacheOf = (rel: string) => points.get(wsWriterCachePointId(rel))!.payload;
		expect(cacheOf('a.ts').chunker).toBe(CODE_CHUNKER);
		expect('chunker' in cacheOf('docs/c.md')).toBe(false);

		// what an older build left: no chunker in the cache, and blocks of its own cut
		for (const rel of ['a.ts', 'b.ts']) {
			delete cacheOf(rel).chunker;
			points.set(`old-${rel}`, { vector: [1, 0, 0, 0], payload: { filePath: rel, codeChunk: 'return input;', startLine: 22, endLine: 22 } });
		}
		writeFileSync(join(ws.root, 'z.ts'), code('omega'));

		const forecast = (await pass({ dryRun: true })).report;
		expect([forecast.files_to_index, forecast.files_to_recut, forecast.files_skipped_unchanged]).toEqual([3, 2, 1]);

		// room for one file: the one somebody changed, though its name comes last
		const first = await pass({ maxFiles: 1 });
		expect([first.report.truncated, first.report.files_recut_left]).toEqual([false, 2]);
		expect(first.embedded.length).toBeGreaterThan(0);
		expect(first.embedded.every((text) => text.includes('omega'))).toBe(true);
		expect(points.has('old-a.ts')).toBe(true);

		const second = await pass();
		expect([second.report.files_to_index, second.report.files_to_recut, second.report.files_recut_left]).toEqual([2, 2, 0]);
		expect(points.has('old-a.ts') || points.has('old-b.ts')).toBe(false);
		expect(cacheOf('b.ts').chunker).toBe(CODE_CHUNKER);

		const third = await pass();
		expect([third.report.files_to_index, third.report.files_to_recut, third.report.files_skipped_unchanged]).toEqual([0, 0, 4]);
	});

	/** A workspace indexed by an older build: blocks of its own cut, no chunker in the cache points. */
	async function olderCorpus(files: Record<string, string>) {
		// the markdown file keeps its points: they are what the prefix check samples
		const ws = makeWorkspace({ ...files, 'docs/keep.md': DOC_V1 });
		const fake = new FakeWsQdrant(INDEXED);
		const run = (over: Partial<WsIndexWriterDeps> = {}) =>
			runWsIndexWriter({ ...baseDeps({ client: fake, workspaceRoot: ws.root, listFiles: ws.listFiles }), dryRun: false, ...over });
		await run();
		const points = fake.collections.get(COLLECTION)!.points;
		for (const rel of Object.keys(files)) {
			delete points.get(wsWriterCachePointId(rel))!.payload.chunker;
			for (const point of points.values()) {
				if (point.payload.filePath === rel && typeof point.payload.codeChunk === 'string') point.payload.codeChunk = 'older cut';
			}
		}
		return { ws, fake, run, chunkerOf: (rel: string) => points.get(wsWriterCachePointId(rel))!.payload.chunker };
	}

	test('ONE PASS CUTS A BOUNDED NUMBER OF BLOCKS AGAIN, and says how many files are left', async () => {
		const { run, chunkerOf } = await olderCorpus({ 'a.ts': code('alpha'), 'b.ts': code('beta'), 'c.ts': code('gamma') });
		// each file holds more blocks than the budget: one goes through per pass, never none
		const left: number[] = [];
		for (let pass = 0; pass < 3; pass++) {
			const report = await run({ maxRecutChunks: 1 });
			expect([report.status, report.truncated, report.files_indexed]).toEqual(['success', false, 1]);
			left.push(report.files_recut_left);
		}
		expect(left).toEqual([2, 1, 0]);
		expect(['a.ts', 'b.ts', 'c.ts'].map(chunkerOf)).toEqual([CODE_CHUNKER, CODE_CHUNKER, CODE_CHUNKER]);
	});

	test('A FILE THAT NEVER PARSES is not counted as left, nor takes the turn of a large one — the passes would never end', async () => {
		const { run, chunkerOf } = await olderCorpus({ 'a.ts': code('alpha'), 'b.ts': code('beta') });
		parseFailsOn.add('a.ts');
		try {
			const report = await run({ maxRecutChunks: 1 });
			expect(report.warnings.some((w) => w.startsWith('a.ts: parse failed'))).toBe(true);
			expect([report.files_recut_left, chunkerOf('a.ts'), chunkerOf('b.ts')]).toEqual([0, undefined, CODE_CHUNKER]);
		} finally {
			parseFailsOn.clear();
		}
	});

	test('THE SERVICE IS LEFT FREE half of the time by these batches, and by these only', async () => {
		const { ws, run } = await olderCorpus({ 'a.ts': code('alpha'), 'b.ts': code('beta') });
		writeFileSync(join(ws.root, 'b.ts'), code('omega'));
		const batches: { changed: boolean; ms: number; pause?: number }[] = [];
		await run({
			batchSize: 1,
			throttleMs: 5,
			embed: async (texts) => {
				const start = Date.now();
				await new Promise((resolve) => setTimeout(resolve, 30));
				batches.push({ changed: texts.every((t) => t.includes('omega')), ms: Date.now() - start });
				return texts.map(() => [0.1, 0.2, 0.3, 0.4]);
			},
			sleep: async (ms) => { batches[batches.length - 1].pause = ms; },
		});
		const paused = batches.filter((b) => b.pause !== undefined);
		expect(paused.filter((b) => b.changed).every((b) => b.pause === 5)).toBe(true);
		const recut = paused.filter((b) => !b.changed);
		expect(recut.length).toBeGreaterThan(0);
		expect(recut.every((b) => b.pause! >= b.ms - 1)).toBe(true);
		expect(batches.findIndex((b) => !b.changed)).toBe(batches.filter((b) => b.changed).length);
	});

	test('A SEARCH WAITS FOR A SHORT BATCH: blocks cut again go eight at a time, changed ones a full batch, never together', async () => {
		const many = (name: string) => Array.from({ length: 10 }, (_, i) => code(`${name}${i}`)).join('\n\n');
		const { ws, run } = await olderCorpus({ 'a.ts': many('alpha'), 'b.ts': many('beta') });
		writeFileSync(join(ws.root, 'b.ts'), many('omega'));
		const sizes: { changed: boolean[]; size: number }[] = [];
		const report = await run({
			batchSize: 12,
			throttleMs: 0,
			embed: async (texts) => {
				sizes.push({ changed: [...new Set(texts.map((t) => t.includes('omega')))], size: texts.length });
				return texts.map(() => [0.1, 0.2, 0.3, 0.4]);
			},
		});
		expect(sizes.every((s) => s.changed.length === 1)).toBe(true);
		const changed = sizes.filter((s) => s.changed[0]).map((s) => s.size);
		const recut = sizes.filter((s) => !s.changed[0]).map((s) => s.size);
		expect(changed.length).toBeGreaterThan(1);
		expect(recut.length).toBeGreaterThan(1);
		expect(changed.slice(0, -1).every((n) => n === 12)).toBe(true);
		expect(recut.slice(0, -1).every((n) => n === WS_WRITER_RECUT_BATCH_BLOCKS)).toBe(true);
		expect([...changed, ...recut].reduce((a, n) => a + n, 0)).toBe(report.chunks_embedded);
	});

	test('SHORTER BATCHES DO NOT WRITE THE CACHE MORE OFTEN: the flush interval is counted in blocks', async () => {
		const files = Object.fromEntries(Array.from({ length: 24 }, (_, i) => [`f${i}.ts`, code(`name${i}`)]));
		const { fake, run } = await olderCorpus(files);
		const before = fake.upsertCalls.length;
		const report = await run({ batchSize: 12, throttleMs: 0, sleep: async () => {} });
		expect(report.batches).toBeGreaterThan(WS_WRITER_CACHE_FLUSH_EVERY_BATCHES);
		expect(report.chunks_embedded).toBeLessThan(WS_WRITER_CACHE_FLUSH_EVERY_BATCHES * 12);
		const cacheUpserts = fake.upsertCalls.slice(before).filter((call) => call.points.every((p) => p.payload?.source === 'rsm-ws-writer-cache'));
		expect(cacheUpserts.length).toBe(1);
	});
});

describe('runWsIndexWriter (roo-extensions#6085) — notebooks', () => {
	const notebook = (source: string, output = ''): string => JSON.stringify({
		cells: [
			{ cell_type: 'markdown', source: '# Title of the notebook' },
			{ cell_type: 'code', source, outputs: [{ output_type: 'stream', text: output }] },
		],
		metadata: { language_info: { name: 'python' } },
	});
	const cell = (name: string): string => `def ${name}(x):\n    return x + 1  # one line of python for ${name}`;
	const INDEXED = { [COLLECTION]: { size: 4, payloadSchema: { filePath: 'keyword', type: 'keyword' } } };

	function corpus(files: Record<string, string>) {
		const ws = makeWorkspace({ ...files, 'docs/keep.md': DOC_V1 });
		const fake = new FakeWsQdrant(INDEXED);
		const points = () => fake.collections.get(COLLECTION)!.points;
		return {
			ws,
			points,
			pass: async (over: Partial<WsIndexWriterDeps> = {}) => {
				const deps = baseDeps({ client: fake, workspaceRoot: ws.root, listFiles: ws.listFiles });
				const report = await runWsIndexWriter({ ...deps, dryRun: false, ...over });
				return { report, embedded: (deps as any).embedLog.flat() as string[] };
			},
			cacheOf: (rel: string) => points().get(wsWriterCachePointId(rel))?.payload,
			contentOf: (rel: string) => [...points().values()].map((p) => p.payload).filter((p) => p.filePath === toNativeRel(rel) && p.type !== 'metadata'),
		};
	}

	test('ITS CELLS ARE SERVED, its outputs are not, whatever they weigh', async () => {
		const { pass, cacheOf, contentOf } = corpus({ 'ML/a.ipynb': notebook(cell('train'), 'OUTPUT'.repeat(MAX_WS_WRITER_FILE_BYTES / 4)) });
		const { report } = await pass();
		expect([report.status, report.files_failed, report.files_recut_left]).toEqual(['success', [], 0]);
		const [block] = contentOf('ML/a.ipynb');
		expect(contentOf('ML/a.ipynb')).toHaveLength(1);
		expect(block.codeChunk).toBe(`# Title of the notebook\n\n${cell('train')}`);
		expect([block.startLine, block.endLine]).toEqual([notebookLine(0, 1), notebookLine(1, 2)]);
		expect(cacheOf('ML/a.ipynb').chunker).toBe(NOTEBOOK_CHUNKER);
	});

	test('NEVER INDEXED, IT COMES AFTER THE CHANGED FILES and within the budget of the files cut again', async () => {
		const files = { 'a.ipynb': notebook(cell('alpha')), 'b.ipynb': notebook(cell('beta')), 'z.md': DOC_V2 };
		const { pass, cacheOf } = corpus(files);
		const first = await pass({ maxRecutChunks: 1, batchSize: 1 });
		expect([first.report.files_to_index, first.report.files_to_recut, first.report.files_recut_left, first.report.truncated]).toEqual([4, 2, 1, false]);
		expect(first.embedded[first.embedded.length - 1]).toContain('def alpha');
		expect(first.embedded.slice(0, -1).some((text) => text.includes('def '))).toBe(false);
		const second = await pass({ maxRecutChunks: 1 });
		expect([second.report.files_recut_left, cacheOf('b.ipynb').chunker]).toEqual([0, NOTEBOOK_CHUNKER]);
	});

	test('UNCHANGED, IT IS NOT READ AGAIN; changed, it is cut again before the backlog', async () => {
		const { ws, pass, cacheOf, contentOf } = corpus({ 'a.ipynb': notebook(cell('alpha')) });
		const abs = join(ws.root, 'a.ipynb');
		const write = (name: string, second: number): void => {
			writeFileSync(abs, notebook(cell(name)));
			utimesSync(abs, second, second);
		};
		write('alpha', 1_700_000_000);
		await pass();

		// same size and same date: the pass does not open it, so it cannot see this
		write('omega', 1_700_000_000);
		expect(cacheOf('a.ipynb').fileStamp).toBe(`${statSync(abs).size}-1700000000000`);
		const same = await pass();
		expect([same.report.files_to_index, same.report.files_skipped_unchanged, same.embedded]).toEqual([0, 2, []]);

		write('omega', 1_700_000_060);
		const changed = await pass();
		expect([changed.report.files_to_index, changed.report.files_to_recut]).toEqual([1, 0]);
		expect(contentOf('a.ipynb').map((p) => p.codeChunk)).toEqual([expect.stringContaining('def omega')]);

		// only its date moved: read, and found unchanged
		write('omega', 1_700_000_120);
		const touched = await pass();
		expect([touched.report.files_to_index, touched.embedded]).toEqual([0, []]);
	});

	test('A FILE THAT IS NOT A NOTEBOOK keeps what the index holds and does not keep the passes going', async () => {
		const { ws, pass, contentOf } = corpus({ 'a.ipynb': notebook(cell('alpha')) });
		await pass();
		writeFileSync(join(ws.root, 'a.ipynb'), '<<<<<<< HEAD\n{"cells": []}');
		const { report } = await pass();
		expect(report.warnings.some((w) => w.startsWith('a.ipynb: parse failed'))).toBe(true);
		expect([report.files_recut_left, contentOf('a.ipynb').length]).toEqual([0, 1]);
	});

	test('OFF WITH THE CODE: WS_WRITER_CODE_INDEXING=0 leaves the notebooks out', async () => {
		const { pass } = corpus({ 'a.ipynb': notebook(cell('alpha')) });
		vi.stubEnv('WS_WRITER_CODE_INDEXING', '0');
		try {
			expect((await pass()).report.files_considered).toBe(1);
		} finally {
			vi.unstubAllEnvs();
		}
	});
});

describe('runWsIndexWriter (roo-extensions#5443) — the stale-purge read after the parse phase', () => {
	/** Step 9's read of a changed file: the only scroll keyed on filePath that asks `codeChunk` alone (#5671). */
	const isPurgeRead = (body: any) => body?.filter?.must?.[0]?.key === 'filePath'
		&& JSON.stringify(body?.with_payload) === '{"include":["codeChunk"]}';
	const cutSocket = () =>
		Object.assign(new TypeError('fetch failed'), {
			cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }),
		});

	/** A first run indexes the file, then the file changes: the next run has one purge read to do. */
	async function indexedThenChanged() {
		const ws = makeWorkspace({ 'docs/a.md': DOC_V1 });
		const fake = new FakeWsQdrant({ [COLLECTION]: {} });
		const first = baseDeps({ client: fake, workspaceRoot: ws.root, listFiles: ws.listFiles });
		await runWsIndexWriter({ ...first, dryRun: false });
		writeFileSync(join(ws.root, 'docs/a.md'), DOC_V2);
		return { fake, ws };
	}

	test('THE FIRST QDRANT READ AFTER THE PARSE PHASE WAITS ONE EVENT-LOOP TURN — a socket Qdrant closed during the phase is not reused', async () => {
		const { fake, ws } = await indexedThenChanged();
		let turnTaken = false;
		const originalUpsert = fake.upsert.bind(fake);
		(fake as any).upsert = async (name: string, body: any) => {
			setImmediate(() => { turnTaken = true; });
			return originalUpsert(name, body);
		};
		let turnAtPurgeRead: boolean | undefined;
		const originalScroll = fake.scroll.bind(fake);
		(fake as any).scroll = async (name: string, body: any) => {
			if (isPurgeRead(body) && turnAtPurgeRead === undefined) turnAtPurgeRead = turnTaken;
			return originalScroll(name, body);
		};

		await runWsIndexWriter({ ...baseDeps({ client: fake, workspaceRoot: ws.root, listFiles: ws.listFiles }), dryRun: false });

		// The sentinel claim (step 8) schedules the marker; the parse phase that
		// follows is synchronous, so only the deliberate turn can have run it.
		expect(turnAtPurgeRead).toBe(true);
	});

	test('A FETCH FAILED ON THE STALE-PURGE READ IS RETRIED ONCE — a close landing during the turn answers on the next try', async () => {
		const { fake, ws } = await indexedThenChanged();
		let attempts = 0;
		const originalScroll = fake.scroll.bind(fake);
		(fake as any).scroll = async (name: string, body: any) => {
			if (isPurgeRead(body)) {
				attempts++;
				if (attempts === 1) throw cutSocket();
			}
			return originalScroll(name, body);
		};
		const sleeps: number[] = [];

		const report = await runWsIndexWriter({
			...baseDeps({
				client: fake, workspaceRoot: ws.root, listFiles: ws.listFiles,
				sleep: async (ms) => { sleeps.push(ms); },
			}),
			dryRun: false,
		});

		expect(report.files_indexed).toBe(1);
		expect(attempts).toBe(1 + CACHE_CONTENT_CHECK_FETCH_RETRIES);
		expect(sleeps).toEqual([CACHE_CONTENT_CHECK_FETCH_RETRY_DELAY_MS]);
	});

	test('A SECOND FETCH FAILED ON THE STALE-PURGE READ REFUSES THE RUN AND NAMES THE CAUSE — the old generation stays', async () => {
		const { fake, ws } = await indexedThenChanged();
		const pointsBefore = fake.collections.get(COLLECTION)!.points.size;
		const deletesBefore = fake.deleteCalls.length;
		let attempts = 0;
		const originalScroll = fake.scroll.bind(fake);
		(fake as any).scroll = async (name: string, body: any) => {
			if (isPurgeRead(body)) { attempts++; throw cutSocket(); }
			return originalScroll(name, body);
		};
		let caught: unknown;
		try {
			await runWsIndexWriter({ ...baseDeps({ client: fake, workspaceRoot: ws.root, listFiles: ws.listFiles }), dryRun: false });
		} catch (err) {
			caught = err;
		}

		expect(caught).toBeInstanceOf(Error);
		expect((caught as Error).message).toMatch(/cannot read existing points of .*refusing to skip the stale purge/);
		expect((caught as Error).message).toMatch(/fetch failed — cause: other side closed \[UND_ERR_SOCKET\]/);
		expect(attempts).toBe(1 + CACHE_CONTENT_CHECK_FETCH_RETRIES);
		// nothing of the new generation written, nothing of the old one deleted
		expect(fake.collections.get(COLLECTION)!.points.size).toBe(pointsBefore);
		expect(fake.deleteCalls).toHaveLength(deletesBefore);
	});

	test('A NON-TRANSPORT ERROR ON THE STALE-PURGE READ IS NOT RETRIED', async () => {
		const { fake, ws } = await indexedThenChanged();
		let attempts = 0;
		const sleeps: number[] = [];
		const originalScroll = fake.scroll.bind(fake);
		(fake as any).scroll = async (name: string, body: any) => {
			if (isPurgeRead(body)) { attempts++; throw new Error('Request Timeout'); }
			return originalScroll(name, body);
		};

		await expect(runWsIndexWriter({
			...baseDeps({
				client: fake, workspaceRoot: ws.root, listFiles: ws.listFiles,
				sleep: async (ms) => { sleeps.push(ms); },
			}),
			dryRun: false,
		})).rejects.toThrow(/Request Timeout[\s\S]*refusing to skip the stale purge/);
		expect(attempts).toBe(1);
		expect(sleeps).toEqual([]);
	});
});

describe('describeErrorWithCause / isFetchFailedError — the transport reason under `cause`', () => {
	test('renders the code, the cause chain and an AggregateError members', () => {
		const agg = new AggregateError(
			[
				Object.assign(new Error('connect ECONNREFUSED 10.0.0.1:6333'), { code: 'ECONNREFUSED' }),
				Object.assign(new Error('connect EHOSTUNREACH 10.0.0.2:6333'), { code: 'EHOSTUNREACH' }),
			],
			'all addresses failed',
		);
		const top = Object.assign(new TypeError('fetch failed'), { cause: agg });
		const text = describeErrorWithCause(top);
		expect(text).toContain('fetch failed');
		expect(text).toContain('all addresses failed');
		expect(text).toContain('ECONNREFUSED');
		expect(text).toContain('EHOSTUNREACH');
	});

	test('a plain error keeps the previous rendering', () => {
		expect(describeErrorWithCause('boom')).toBe('boom');
		expect(describeErrorWithCause(new Error('Request Timeout'))).toBe('Request Timeout');
	});

	test('isFetchFailedError sees a nested fetch failed cause and ignores other errors', () => {
		expect(isFetchFailedError(new TypeError('fetch failed'))).toBe(true);
		expect(isFetchFailedError(Object.assign(new Error('socket closed'), { cause: new TypeError('fetch failed') }))).toBe(true);
		expect(isFetchFailedError('fetch failed')).toBe(true);
		expect(isFetchFailedError(new Error('Request Timeout'))).toBe(false);
	});
});

// ── #4938 — the count decides nothing without its payload indexes ────────────

/** Reproduces the measured hole on one file: its cache entry keeps the CURRENT
 * hash while its content points are gone. */
function dropContentPoints(fake: FakeWsQdrant, relPath: string, content: string): void {
	const col = fake.collections.get(COLLECTION)!.points;
	for (const b of expectedBlocks(PREFIX, relPath, content)) col.delete(zooPointId(b.segmentHash));
}

describe('runWsIndexWriter (#4938) — the count needs its payload indexes', () => {
	afterEach(() => { delete process.env.WS_WRITER_CACHE_CONTENT_CHECK; });

	test('A WRITE PASS CREATES THE TWO INDEXES BEFORE IT COUNTS — a collection that has none', async () => {
		const ws = makeWorkspace({ 'docs/a.md': DOC_V1, 'docs/b.md': DOC_V1 });
		const fake = new FakeWsQdrant({ [COLLECTION]: {} });
		const first = baseDeps({ client: fake, workspaceRoot: ws.root, listFiles: ws.listFiles });
		await runWsIndexWriter({ ...first, dryRun: false });
		// a pass with nothing to verify makes no schema gesture at all
		expect(fake.createPayloadIndexCalls).toHaveLength(0);
		dropContentPoints(fake, 'docs/a.md', DOC_V1);

		const second = baseDeps({ client: fake, workspaceRoot: ws.root, listFiles: ws.listFiles });
		const report = await runWsIndexWriter({ ...second, dryRun: false });

		expect(fake.createPayloadIndexCalls.map((c) => [c.collection, c.body?.field_name, c.body?.field_schema, c.body?.wait])).toEqual([
			[COLLECTION, 'filePath', 'keyword', true],
			[COLLECTION, 'type', 'keyword', true],
		]);
		// both created BEFORE the counts that depend on them
		const firstCount = fake.ops.findIndex((op) => op.startsWith('count:'));
		expect(firstCount).toBeGreaterThan(0);
		expect(firstCount).toBeGreaterThan(fake.ops.lastIndexOf('index:filePath'));
		expect(firstCount).toBeGreaterThan(fake.ops.lastIndexOf('index:type'));
		// with the indexes in place the count discriminates: the hole is seen and closed
		expect(report.cache_check_indexed).toBe(true);
		expect(report.cache_hit_without_content).toBe(1);
		expect(report.files_to_index).toBe(1);
		expect(report.files_skipped_unchanged).toBe(1);
	});

	test('NO INDEX, NO TRUST — a count answering the collection total for every path validates nothing', async () => {
		const ws = makeWorkspace({ 'docs/a.md': DOC_V1, 'docs/b.md': DOC_V1 });
		const fake = new FakeWsQdrant({ [COLLECTION]: {} });
		const first = baseDeps({ client: fake, workspaceRoot: ws.root, listFiles: ws.listFiles });
		await runWsIndexWriter({ ...first, dryRun: false });
		dropContentPoints(fake, 'docs/a.md', DOC_V1);
		// The engine's measured behaviour WITHOUT a payload index: the non-exact
		// count answers the same estimate for every filter (web1, 28/11).
		let unindexedCounts = 0;
		(fake as any).count = async () => { unindexedCounts++; return { count: 169_003 }; };
		// and the indexes cannot be created
		(fake as any).createPayloadIndex = async () => { throw new Error('Request Timeout'); };

		const second = baseDeps({ client: fake, workspaceRoot: ws.root, listFiles: ws.listFiles });
		const report = await runWsIndexWriter({ ...second, dryRun: false });

		expect(report.status).toBe('success');
		expect(report.cache_check_indexed).toBe(false);
		expect(report.warnings.some((w) => w.startsWith('cache_check_unindexed'))).toBe(true);
		// no count was trusted — none was even issued
		expect(unindexedCounts).toBe(0);
		// no verdict on the content: no file is skipped on its cache entry, none is called an orphan
		expect(report.cache_hit_without_content).toBe(0);
		expect(report.files_skipped_unchanged).toBe(0);
		expect(report.files_to_index).toBe(2);
	});

	test('A WRONG-TYPED INDEX IS NOT AN INDEX — `text` on filePath is neither trusted by a dry run nor left alone by a write pass', async () => {
		const ws = makeWorkspace({ 'docs/a.md': DOC_V1, 'docs/b.md': DOC_V1 });
		// both fields ARE indexed — filePath with the wrong type: a count filtering
		// on it answers the estimate exactly like an unindexed field (review Hermes)
		const fake = new FakeWsQdrant({ [COLLECTION]: { payloadSchema: { filePath: 'text', type: 'keyword' } } });
		const first = baseDeps({ client: fake, workspaceRoot: ws.root, listFiles: ws.listFiles });
		await runWsIndexWriter({ ...first, dryRun: false });
		expect(fake.createPayloadIndexCalls).toHaveLength(0); // nothing to verify yet
		dropContentPoints(fake, 'docs/a.md', DOC_V1);

		// a dry run trusts only what the info read shows: not both `keyword` → no count
		const dry = baseDeps({ client: fake, workspaceRoot: ws.root, listFiles: ws.listFiles });
		const dryReport = await runWsIndexWriter(dry);
		expect(dryReport.cache_check_indexed).toBe(false);
		expect(fake.createPayloadIndexCalls).toHaveLength(0);
		expect(fake.countCalls).toHaveLength(0);
		expect(dryReport.warnings.some((w) => w.startsWith('cache_check_unindexed'))).toBe(true);

		// a write pass asks for the wrong-typed field only — `type` is confirmed by
		// the read and is not asked for again — then trusts the counts it guards
		const write = baseDeps({ client: fake, workspaceRoot: ws.root, listFiles: ws.listFiles });
		const report = await runWsIndexWriter({ ...write, dryRun: false });
		expect(fake.createPayloadIndexCalls.map((c) => [c.body?.field_name, c.body?.field_schema, c.body?.wait]))
			.toEqual([['filePath', 'keyword', true]]);
		expect(report.cache_check_indexed).toBe(true);
		expect(report.warnings.some((w) => w.startsWith('cache_check_unindexed'))).toBe(false);
		expect(report.cache_hit_without_content).toBe(1);
		expect(report.files_to_index).toBe(1);
	});

	test('"ALREADY EXISTS" ON ANOTHER TYPE CONFIRMS NOTHING — the pass stays untrusted and issues no count', async () => {
		const ws = makeWorkspace({ 'docs/a.md': DOC_V1, 'docs/b.md': DOC_V1 });
		const fake = new FakeWsQdrant({ [COLLECTION]: { payloadSchema: { filePath: 'text', type: 'keyword' } } });
		const first = baseDeps({ client: fake, workspaceRoot: ws.root, listFiles: ws.listFiles });
		await runWsIndexWriter({ ...first, dryRun: false });
		dropContentPoints(fake, 'docs/a.md', DOC_V1);
		// a server that keeps its `text` index and answers "already exists" to the
		// `keyword` request has said nothing about a keyword index
		(fake as any).createPayloadIndex = async () => { throw new Error('index already exists'); };

		const second = baseDeps({ client: fake, workspaceRoot: ws.root, listFiles: ws.listFiles });
		const report = await runWsIndexWriter({ ...second, dryRun: false });

		expect(report.status).toBe('success');
		expect(report.cache_check_indexed).toBe(false);
		expect(report.warnings.some((w) => w.startsWith('cache_check_unindexed'))).toBe(true);
		expect(fake.countCalls).toHaveLength(0);
		expect(report.cache_hit_without_content).toBe(0);
		expect(report.files_to_index).toBe(2);
	});

	test('A DRY RUN CREATES NOTHING — it trusts the counts only when the info read already shows both indexes', async () => {
		const ws = makeWorkspace({ 'docs/a.md': DOC_V1, 'docs/b.md': DOC_V1 });
		const fake = new FakeWsQdrant({ [COLLECTION]: {} });
		const first = baseDeps({ client: fake, workspaceRoot: ws.root, listFiles: ws.listFiles });
		await runWsIndexWriter({ ...first, dryRun: false });
		dropContentPoints(fake, 'docs/a.md', DOC_V1);
		const upsertsBefore = fake.upsertCalls.length;
		const deletesBefore = fake.deleteCalls.length;

		// unindexed collection: a dry run will not create the indexes → nothing is trusted
		const dry = baseDeps({ client: fake, workspaceRoot: ws.root, listFiles: ws.listFiles });
		const report = await runWsIndexWriter(dry);
		expect(report.dry_run).toBe(true);
		expect(fake.createPayloadIndexCalls).toHaveLength(0);
		expect(fake.countCalls).toHaveLength(0);
		expect(report.cache_check_indexed).toBe(false);
		expect(report.warnings.some((w) => w.startsWith('cache_check_unindexed'))).toBe(true);
		expect(report.files_skipped_unchanged).toBe(0);
		expect(report.files_to_index).toBe(2);
		expect(fake.upsertCalls).toHaveLength(upsertsBefore);
		expect(fake.deleteCalls).toHaveLength(deletesBefore);

		// the next write pass creates them…
		const write = baseDeps({ client: fake, workspaceRoot: ws.root, listFiles: ws.listFiles });
		await runWsIndexWriter({ ...write, dryRun: false });
		expect(fake.createPayloadIndexCalls).toHaveLength(2);

		// …and from then on a dry run trusts the counts it reads, creating nothing
		const dryAgain = baseDeps({ client: fake, workspaceRoot: ws.root, listFiles: ws.listFiles });
		const report2 = await runWsIndexWriter(dryAgain);
		expect(fake.createPayloadIndexCalls).toHaveLength(2);
		// the write pass counted twice, this dry run counted twice more
		expect(fake.countCalls).toHaveLength(4);
		expect(report2.cache_check_indexed).toBe(true);
		expect(report2.warnings.some((w) => w.startsWith('cache_check_unindexed'))).toBe(false);
		expect(report2.files_skipped_unchanged).toBe(2);
		expect(report2.files_to_index).toBe(0);
	});

	test('IDEMPOTENT — a later pass neither re-creates the indexes nor raises anything', async () => {
		const ws = makeWorkspace({ 'docs/a.md': DOC_V1, 'docs/b.md': DOC_V1 });
		const fake = new FakeWsQdrant({ [COLLECTION]: {} });
		const first = baseDeps({ client: fake, workspaceRoot: ws.root, listFiles: ws.listFiles });
		await runWsIndexWriter({ ...first, dryRun: false });
		dropContentPoints(fake, 'docs/a.md', DOC_V1);
		const second = baseDeps({ client: fake, workspaceRoot: ws.root, listFiles: ws.listFiles });
		await runWsIndexWriter({ ...second, dryRun: false });
		expect(fake.createPayloadIndexCalls).toHaveLength(2);

		// a second pass that counts: the info read shows both → no creation call,
		// no error, and the counts still decide
		dropContentPoints(fake, 'docs/a.md', DOC_V1);
		const third = baseDeps({ client: fake, workspaceRoot: ws.root, listFiles: ws.listFiles });
		const report = await runWsIndexWriter({ ...third, dryRun: false });
		expect(report.status).toBe('success');
		expect(fake.createPayloadIndexCalls).toHaveLength(2);
		expect(report.cache_check_indexed).toBe(true);
		expect(report.cache_hit_without_content).toBe(1);
		expect(report.warnings.some((w) => w.startsWith('cache_check_unindexed'))).toBe(false);
		// and the hole is really closed
		const col = fake.collections.get(COLLECTION)!.points;
		for (const b of expectedBlocks(PREFIX, 'docs/a.md', DOC_V1)) expect(col.has(zooPointId(b.segmentHash))).toBe(true);
	});

	test('"ALREADY EXISTS" IS A SUCCESS — any other failure, a missing createPayloadIndex, or one missing field is not', async () => {
		const alreadyThere = { createPayloadIndex: vi.fn(async () => { throw new Error('index already exists'); }) };
		expect(await ensureCacheCheckPayloadIndexes(alreadyThere as any, 'ws-x'))
			.toEqual({ ensured: true, fields_failed: [], fields_called: ['filePath', 'type'] });

		const unreachable = { createPayloadIndex: vi.fn(async () => { throw new Error('Request Timeout'); }) };
		expect(await ensureCacheCheckPayloadIndexes(unreachable as any, 'ws-x'))
			.toEqual({ ensured: false, fields_failed: ['filePath', 'type'], fields_called: ['filePath', 'type'] });

		// the field that failed is the one reported — the other is not re-asked for
		const half = {
			createPayloadIndex: vi.fn(async (_c: string, body: any) => {
				if (body.field_name === 'type') throw new Error('boom');
				return { status: 'completed' };
			}),
		};
		expect(await ensureCacheCheckPayloadIndexes(half as any, 'ws-x'))
			.toEqual({ ensured: false, fields_failed: ['type'], fields_called: ['filePath', 'type'] });

		expect(await ensureCacheCheckPayloadIndexes({} as any, 'ws-x'))
			.toEqual({ ensured: false, fields_failed: ['filePath', 'type'], fields_called: [] });

		// …and only while the read gives no evidence of another type: on a field the
		// read shows as `text`, "already exists" describes the wrong index
		expect(await ensureCacheCheckPayloadIndexes(alreadyThere as any, 'ws-x', { filePath: 'text', type: 'keyword' }))
			.toEqual({ ensured: false, fields_failed: ['filePath'], fields_called: ['filePath'] });
		// unknown read (null): "already exists" stays the success it always was
		expect(await ensureCacheCheckPayloadIndexes(alreadyThere as any, 'ws-x', null))
			.toEqual({ ensured: true, fields_failed: [], fields_called: ['filePath', 'type'] });

		// a field the read already confirms as `keyword` is not asked for again
		expect(await ensureCacheCheckPayloadIndexes(alreadyThere as any, 'ws-x', { type: 'keyword' }))
			.toEqual({ ensured: true, fields_failed: [], fields_called: ['filePath'] });
		const uncalled = { createPayloadIndex: vi.fn(async () => { throw new Error('must not be called'); }) };
		expect(await ensureCacheCheckPayloadIndexes(uncalled as any, 'ws-x', { filePath: 'keyword', type: 'keyword' }))
			.toEqual({ ensured: true, fields_failed: [], fields_called: [] });
		expect(uncalled.createPayloadIndex).not.toHaveBeenCalled();

		// the schema read: unknown is not "none", BOTH fields are needed, and each
		// must be the `keyword` index the count needs — not another type
		expect(hasCacheCheckPayloadIndexes(null)).toBe(false);
		expect(hasCacheCheckPayloadIndexes({})).toBe(false);
		expect(hasCacheCheckPayloadIndexes({ filePath: 'keyword' })).toBe(false);
		expect(hasCacheCheckPayloadIndexes({ type: 'keyword', codeChunk: 'text' })).toBe(false);
		// the two payloads Hermes measured on head 85809506, trusted until this change
		expect(hasCacheCheckPayloadIndexes({ filePath: 'text', type: 'keyword' })).toBe(false);
		expect(hasCacheCheckPayloadIndexes({ filePath: 'integer', type: 'bool' })).toBe(false);
		expect(hasCacheCheckPayloadIndexes({ filePath: 'keyword', type: 'keyword' })).toBe(true);
	});
});

// ── claimWsWriter direct contract ─────────────────────────────────────────────

describe('claimWsWriter (#4736 P3)', () => {
	test('a foreign owner refuses without takeover; an explicit one records the previous owner', async () => {
		const fake = new FakeWsQdrant({ [COLLECTION]: {} });
		await claimWsWriter(fake, COLLECTION, 'lane-a', { hashPathPrefix: PREFIX, vector: [0, 0, 0, 0] });
		await expect(
			claimWsWriter(fake, COLLECTION, 'lane-b', { hashPathPrefix: PREFIX, vector: [0, 0, 0, 0] }),
		).rejects.toThrow(/lane-a/);
		await claimWsWriter(fake, COLLECTION, 'lane-b', { hashPathPrefix: PREFIX, vector: [0, 0, 0, 0], takeover: true });
		expect((await readWsWriterRecord(fake, COLLECTION))?.takenOverFrom).toBe('lane-a');
	});
});

// ── #5694 — cache points written in batches as the run goes, not once at the end ──

/** #5694 — a markdown document with one `## Section` per requested block. */
function manySections(sections: number, tag: string): string {
	return Array.from({ length: sections }, (_, i) =>
		`## Section ${tag} ${i}\n\n` + `content line ${tag} ${i} long enough to clear the block minimum\n`.repeat(3),
	).join('\n');
}

describe('runWsIndexWriter (roo-extensions#5694) — cache points flushed in batches', () => {
	const FILES: Record<string, string> = Object.fromEntries(
		Array.from({ length: 12 }, (_, i) => [`docs/f${String(i).padStart(2, '0')}.md`, DOC_V1]),
	);
	const NAMES = Object.keys(FILES).sort();
	const BLOCKS_PER_FILE = expectedBlocks(PREFIX, 'docs/f00.md', DOC_V1).length;
	const FLUSHED_AT_8 = 8 / BLOCKS_PER_FILE;
	// A collection whose cache-check indexes already exist (the measured dry runs
	// under #4938 counted cache hits): a dry run trusts a cache point only when the
	// `filePath` / `type` keyword indexes are there to verify its content (#4938).
	const INDEXED = { [COLLECTION]: { size: 4, payloadSchema: { filePath: 'keyword', type: 'keyword' } } };

	test('AN INTERRUPTED RUN KEEPS THE CACHE POINTS OF THE FILES IT COMPLETED — the next dry run skips them', async () => {
		expect(BLOCKS_PER_FILE).toBeGreaterThan(0);
		// the fixture must complete whole files at the first flush, or nothing is proven
		expect(Number.isInteger(FLUSHED_AT_8)).toBe(true);
		const completed = FLUSHED_AT_8;
		const ws = makeWorkspace(FILES);
		const fake = new FakeWsQdrant(INDEXED);
		let sleeps = 0;
		const deps = baseDeps({ client: fake, workspaceRoot: ws.root, listFiles: ws.listFiles });
		// one block per batch: the run dies right after the first flush's sleep
		await expect(runWsIndexWriter({
			...deps, dryRun: false, batchSize: 1,
			sleep: async () => {
				sleeps++;
				if (sleeps === WS_WRITER_CACHE_FLUSH_EVERY_BATCHES) throw new Error('interrupted');
			},
		})).rejects.toThrow(/interrupted/);

		const points = fake.collections.get(COLLECTION)!.points;
		for (let i = 0; i < NAMES.length; i++) {
			expect(points.has(wsWriterCachePointId(NAMES[i]))).toBe(i < completed);
		}
		const dry = baseDeps({ client: fake, workspaceRoot: ws.root, listFiles: ws.listFiles });
		const report = await runWsIndexWriter({ ...dry, dryRun: true });
		expect(report.cache_check_indexed).toBe(true);
		expect(report.files_skipped_unchanged).toBe(completed);
		expect(report.files_to_index).toBe(NAMES.length - completed);
	});

	test('AN INTERRUPTION BETWEEN TWO BATCHES OF THE SAME FILE leaves it NO cache point and its PREVIOUS blocks intact', async () => {
		const NEW_DOC = manySections(12, 'new');
		const newBlocks = expectedBlocks(PREFIX, 'docs/a.md', NEW_DOC);
		expect(newBlocks.length).toBe(12);
		const ws = makeWorkspace({ 'docs/a.md': NEW_DOC });
		const fake = new FakeWsQdrant(INDEXED);
		const oldIds = seedZooPoints(fake, COLLECTION, PREFIX, 'docs/a.md', DOC_V1);
		let sleeps = 0;
		const deps = baseDeps({ client: fake, workspaceRoot: ws.root, listFiles: ws.listFiles });
		// the file spans batches 1..12; the run dies between batch 8 and batch 9
		await expect(runWsIndexWriter({
			...deps, dryRun: false, batchSize: 1,
			sleep: async () => {
				sleeps++;
				if (sleeps === WS_WRITER_CACHE_FLUSH_EVERY_BATCHES) throw new Error('interrupted');
			},
		})).rejects.toThrow(/interrupted/);

		const points = fake.collections.get(COLLECTION)!.points;
		expect(points.has(wsWriterCachePointId('docs/a.md'))).toBe(false);
		for (const id of oldIds) expect(points.has(id)).toBe(true);
		for (const b of newBlocks.slice(0, 8)) expect(points.has(zooPointId(b.segmentHash))).toBe(true);
		for (const b of newBlocks.slice(8)) expect(points.has(zooPointId(b.segmentHash))).toBe(false);
		// and the next run re-plans the file instead of skipping it at 8 of 12 blocks
		const next = baseDeps({ client: fake, workspaceRoot: ws.root, listFiles: ws.listFiles });
		const rerun = await runWsIndexWriter({ ...next, dryRun: true });
		expect(rerun.files_skipped_unchanged).toBe(0);
		expect(rerun.files_to_index).toBe(1);
	});

	test('A DRY RUN MADE DURING THE RUN SEES files_to_index GOING DOWN', async () => {
		expect(Number.isInteger(FLUSHED_AT_8)).toBe(true);
		const perFlush = FLUSHED_AT_8;
		const ws = makeWorkspace(FILES);
		const fake = new FakeWsQdrant(INDEXED);
		const before = await runWsIndexWriter({
			...baseDeps({ client: fake, workspaceRoot: ws.root, listFiles: ws.listFiles }), dryRun: true,
		});
		expect(before.files_to_index).toBe(NAMES.length);
		let calls = 0;
		const snapshots = new Map<number, number>();
		const deps = baseDeps({ client: fake, workspaceRoot: ws.root, listFiles: ws.listFiles });
		const report = await runWsIndexWriter({
			...deps, dryRun: false, batchSize: 1,
			embed: async (texts: string[]) => {
				calls++;
				if (calls === 9 || calls === 17) {
					const d = await runWsIndexWriter({
						...baseDeps({ client: fake, workspaceRoot: ws.root, listFiles: ws.listFiles }), dryRun: true,
					});
					snapshots.set(calls, d.files_to_index);
				}
				return texts.map(() => [0.1, 0.2, 0.3, 0.4]);
			},
		});
		expect(report.status).toBe('success');
		expect(snapshots.get(9)).toBe(NAMES.length - perFlush);
		expect(snapshots.get(17)).toBe(NAMES.length - 2 * perFlush);
		expect(before.files_to_index).toBeGreaterThan(snapshots.get(9)!);
		expect(snapshots.get(9)!).toBeGreaterThan(snapshots.get(17)!);
	});

	test('THE COLLECTION OF A FILE COMES BEFORE ITS CACHE POINT, AND THE WRITES STAY BOUNDED BY THE NAMED INTERVAL', async () => {
		const NEW_DOC = manySections(2, 'new');
		const ws = makeWorkspace({ ...FILES, 'docs/f00.md': NEW_DOC });
		const fake = new FakeWsQdrant(INDEXED);
		const oldIds = seedZooPoints(fake, COLLECTION, PREFIX, 'docs/f00.md', DOC_V1);
		const newIds = expectedBlocks(PREFIX, 'docs/f00.md', NEW_DOC).map((b) => zooPointId(b.segmentHash));
		expect(oldIds.length).toBeGreaterThan(0);
		expect(oldIds.every((id) => !newIds.includes(id))).toBe(true);

		const deps = baseDeps({ client: fake, workspaceRoot: ws.root, listFiles: ws.listFiles });
		const report = await runWsIndexWriter({ ...deps, dryRun: false, batchSize: 1 });

		expect(report.status).toBe('success');
		const cacheUpserts = fake.upsertCalls.filter((c) => c.points.every((p) => p.payload?.source === 'rsm-ws-writer-cache'));
		const batches = report.batches;
		expect(batches).toBeGreaterThan(WS_WRITER_CACHE_FLUSH_EVERY_BATCHES);
		// bounded: one cache upsert per interval, never one per batch
		expect(cacheUpserts.length).toBeLessThanOrEqual(Math.ceil(batches / WS_WRITER_CACHE_FLUSH_EVERY_BATCHES));
		expect(cacheUpserts.length).toBeLessThan(batches);
		// #4938 order, now mid-run: the old generation goes before the cache point
		const firstDelete = fake.ops.findIndex((op) => oldIds.some((id) => op === `delete:${id}`));
		const cacheWrite = fake.ops.findIndex((op) => op === `upsert:${wsWriterCachePointId('docs/f00.md')}`);
		expect(firstDelete).toBeGreaterThan(-1);
		expect(cacheWrite).toBeGreaterThan(firstDelete);
	});

	test('A CACHE FLUSH THAT FAILS ONCE MID-RUN DOES NOT STOP THE RUN — the next flush writes the same files', async () => {
		const ws = makeWorkspace(FILES);
		const fake = new FakeWsQdrant(INDEXED);
		const deps = baseDeps({ client: fake, workspaceRoot: ws.root, listFiles: ws.listFiles });
		const upsert = fake.upsert.bind(fake);
		let cacheUpserts = 0;
		fake.upsert = async (collection, body) => {
			const isCache = body.points.every((p) => p.payload?.source === 'rsm-ws-writer-cache');
			if (isCache && ++cacheUpserts === 1) throw new TypeError('fetch failed');
			return upsert(collection, body);
		};
		const report = await runWsIndexWriter({ ...deps, dryRun: false, batchSize: 1 });

		// one dropped connection on a cache write is no worse than one failed batch
		expect(report.status).toBe('success');
		expect(report.points_written).toBe(NAMES.length * BLOCKS_PER_FILE);
		expect(cacheUpserts).toBeGreaterThan(1);
		const points = fake.collections.get(COLLECTION)!.points;
		for (const name of NAMES) expect(points.has(wsWriterCachePointId(name))).toBe(true);
		expect(report.warnings.some((w) => /cache flush/.test(w) && /fetch failed/.test(w))).toBe(true);
	});

	test('points_deleted COUNTS THE OLD GENERATIONS COLLECTED DURING THE RUN, EACH ONCE', async () => {
		const NEW_DOC = manySections(2, 'new');
		const ws = makeWorkspace(Object.fromEntries(NAMES.map((n) => [n, NEW_DOC])));
		const fake = new FakeWsQdrant(INDEXED);
		const oldIds = NAMES.flatMap((n) => seedZooPoints(fake, COLLECTION, PREFIX, n, DOC_V1));
		// the first flush collects, then loses its cache write: the retry must not count twice
		const upsert = fake.upsert.bind(fake);
		let cacheUpserts = 0;
		fake.upsert = async (collection, body) => {
			const isCache = body.points.every((p) => p.payload?.source === 'rsm-ws-writer-cache');
			if (isCache && ++cacheUpserts === 1) throw new TypeError('fetch failed');
			return upsert(collection, body);
		};
		const deps = baseDeps({ client: fake, workspaceRoot: ws.root, listFiles: ws.listFiles });
		const report = await runWsIndexWriter({ ...deps, dryRun: false, batchSize: 1 });

		expect(report.batches).toBeGreaterThan(WS_WRITER_CACHE_FLUSH_EVERY_BATCHES);
		const points = fake.collections.get(COLLECTION)!.points;
		for (const id of oldIds) expect(points.has(id)).toBe(false);
		expect(report.points_deleted).toBe(oldIds.length);
	});
});
