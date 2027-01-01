/**
 * #4736 P4 — the post-commit refresh loop and its observability.
 *
 * Issue criterion, verbatim: "après un commit, une requête de référence rend le
 * nouveau symbole dans `codebase_search`, et les résultats périmés disparaissent,
 * dans un délai annoncé."
 *
 * P3 delivered the guarded incremental writer (`runWsIndexWriter`) but nothing
 * RUNS it: a ws-* collection only refreshes when a human calls index_code_ws.
 * This module is the missing trigger — a background loop on the writer seat
 * that polls the workspace's git HEAD and runs one incremental writer pass each
 * time it changes. The delta work itself is the writer's (hash-cache skip,
 * purge-before-upsert, deleted-file GC), so a refresh costs only the changed
 * files' embeddings, never the corpus.
 *
 * Design decisions (all mirroring the reconcile daemons the host already runs):
 *
 *  - TRIGGER = HEAD change only. Uncommitted edits are intentionally NOT a
 *    trigger: the criterion says "après un commit", and polling the working
 *    tree would re-embed on every save. A dirty tree is picked up by the next
 *    commit (or a manual index_code_ws run).
 *  - OPT-IN per seat: the loop starts ONLY when the host env arms it
 *    (WS_INDEX_REFRESH_WORKSPACE etc.). Exactly one seat is the writer — the
 *    sentinel already refuses a second one, and the loop must not even try.
 *  - FAILURE ≠ DEATH: a refused run (foreign writer, embedding outage, wrong
 *    prefix) records the error, does NOT advance `indexed_head`, and backs off
 *    exponentially — the next tick retries the same commit, which is cheap:
 *    files whose blocks all landed are cached and skipped.
 *  - 'partial' runs do NOT advance `indexed_head` either: a partially-written
 *    commit is not "served", and the retry only re-embeds the missing batches.
 *  - A TRUNCATED pass is a 'success' for the writer (every block it planned
 *    landed) but not for the loop: the per-pass block cap left files out. The
 *    commit stays "not served" and the next tick goes on where the pass stopped,
 *    without backoff; a pass cut short with nothing indexed is a failure.
 *  - ANNOUNCED DELAY: the SLO is derived, never declared out of thin air —
 *    `announced_delay_s = poll_seconds + ceil(last successful run seconds)`.
 *    A commit becomes served at worst one poll after it lands, plus one
 *    incremental run. With several watched workspaces (#5655) the last run
 *    time of each of the others is added, since a commit can wait behind them.
 *    That figure is a snapshot: another workspace's catch-up can exceed it, so
 *    `run_started_at` marks the pass in flight and the independent probe
 *    credits a queued workspace with the time the loop spent elsewhere.
 *    `last_refresh_ms` measures detection→served so the SLO is checkable
 *    against reality.
 *  - STATE = a local JSON file (atomic tmp+rename), per seat: the loop only
 *    runs on the writer seat, and the observability read (`ws_refresh_status`)
 *    is served by that seat's host. It survives host restarts.
 *  - ONE LOOP PER HOST (review ms#1782, blocker B2): the module singleton only
 *    bounds one PROCESS, and a machine runs N RSM host processes (one per
 *    Claude session) — each would start a loop with the SAME writer string,
 *    which the sentinel cannot tell apart. A machine-level file lease
 *    (PID + heartbeat, fail-closed, serialized dead-holder takeover) closes
 *    that: the first starter holds it, the
 *    others refuse to start, a dead holder is stolen by PID probe, and a loop
 *    that loses the lease mid-flight self-disarms instead of writing alongside.
 *  - DEGRADED SIGNAL (roo-extensions#5443): from WS_REFRESH_DEGRADED_AFTER_FAILURES
 *    failed runs on, the loop escalates through an injected `signal` sink (the
 *    host wires it to the dashboard) and closes the escalation itself on the
 *    first full success. Before this, 99 consecutive failures stayed in the
 *    state file and nobody read them.
 */
import { execFile } from 'child_process';
import { existsSync, readFileSync, renameSync, writeFileSync, mkdirSync, unlinkSync } from 'fs';
import { homedir } from 'os';
import { dirname, join } from 'path';
import { isProcessAlive } from '../pid-liveness.js';
import { HostCannotWriteError } from './host-cannot-write-error.js';
import { withWsRefreshMutex } from './ws-refresh-mutex.js';
// Node links a JSON module only with its import attribute: without it the
// compiled loop dies at load (tests/unit/ws-refresh-loop-compiled.test.ts).
import leaseThreshold from './ws-refresh-lease.json' with { type: 'json' };

// ── State ─────────────────────────────────────────────────────────────────────

export interface WsRefreshRunRecord {
	started_at: string;
	finished_at: string;
	/** The commit this run indexed. */
	head: string;
	status: 'success' | 'partial' | 'failed';
	files_indexed: number;
	files_removed: number;
	points_written: number;
	points_deleted: number;
	/**
	 * #5671 — blocks already stored under the same id with the same content:
	 * neither embedded nor upserted. Absent on a run written before the field
	 * existed, so a reader must not take its absence for a count of zero.
	 */
	chunks_reused?: number;
	elapsed_ms: number;
	/** The per-pass block cap left files out: the next tick goes on. */
	truncated?: boolean;
	error?: string;
}

export interface WsRefreshState {
	workspace_root: string;
	writer: string;
	poll_seconds: number;
	/** The commit currently indexed (null = none yet). Advances ONLY on a full success. */
	indexed_head: string | null;
	last_run: WsRefreshRunRecord | null;
	last_error: string | null;
	consecutive_failures: number;
	/** Epoch-ms before which the loop must not retry (backoff), 0 = immediate. */
	retry_not_before_ms: number;
	/** The SLO: poll_seconds + ceil(last successful run seconds). Derived each run. */
	announced_delay_s: number | null;
	/** detection→served of the last successful refresh, in ms. */
	last_refresh_ms: number | null;
	/** Set while a writer pass over this workspace is in flight; null/absent otherwise. */
	run_started_at?: string | null;
	updated_at: string;
	/**
	 * The chunker that cut every code file of the collection. Another one, or none,
	 * means files are still to be cut again: a pass runs although HEAD did not move
	 * (roo-extensions#6082).
	 */
	chunker?: string | null;
	/** The open `[DEGRADED]` escalation of the current failure episode; null/absent = none. */
	degraded_escalation?: WsRefreshEscalation | null;
}

export interface WsRefreshEscalation {
	/** messageId of the `[DEGRADED]` post — the `scope:` of the `[REPAIRED]` that closes it. */
	message_id: string;
	/** null until the `[DEGRADED]` post landed (retried every tick until it does). */
	degraded_posted_at: string | null;
	repaired_posted_at: string | null;
}

export function defaultWsRefreshStatePath(): string {
	return join(homedir(), '.roo-state-manager', 'ws-refresh-state.json');
}

export function readWsRefreshState(statePath: string): WsRefreshState | null {
	try {
		const raw = readFileSync(statePath, 'utf8');
		const parsed = JSON.parse(raw);
		if (typeof parsed?.workspace_root !== 'string') return null;
		return parsed as WsRefreshState;
	} catch {
		return null; // absent or unreadable → no state yet, not an error
	}
}

/** Atomic write (tmp + rename) — a torn state file must never replace a good one. */
export function writeWsRefreshState(statePath: string, state: WsRefreshState): void {
	mkdirSync(dirname(statePath), { recursive: true });
	const tmp = `${statePath}.tmp`;
	writeFileSync(tmp, JSON.stringify(state, null, '\t'), 'utf8');
	renameSync(tmp, statePath);
}

// ── Backoff ───────────────────────────────────────────────────────────────────

/**
 * Exponential, capped: poll × 2^min(failures, 4), never past 1 h. One failed
 * run doubles the wait, five quadruple×16 — a persistent outage (embedding
 * endpoint down, foreign writer) then retries hourly instead of every poll.
 */
export function wsRefreshBackoffSeconds(consecutiveFailures: number, pollSeconds: number): number {
	if (consecutiveFailures <= 0) return 0;
	const exp = Math.min(consecutiveFailures, 4);
	return Math.min(pollSeconds * 2 ** exp, 3600);
}

// ── Degraded signal (roo-extensions#5443) ─────────────────────────────────────

/**
 * Consecutive failed runs after which the loop escalates. A single failure is
 * already retried in-run (ms#2222) and backs off for hours: at poll 120 s the
 * backoff before the 12th failure alone sums to 4 h 44 min.
 */
export const WS_REFRESH_DEGRADED_AFTER_FAILURES = 12;

/** Dashboard-messageId safe ([A-Za-z0-9._:-], ≤128 chars), unique per failure episode. */
export function wsRefreshDegradedMessageId(writer: string, openedIso: string, kind: RefreshCheckKind = 'ws'): string {
	const slug = writer.toLowerCase().replace(/[^a-z0-9._:-]+/g, '-').slice(-64);
	const prefix = kind === 'supplement' ? 'sup-refresh-degraded' : 'ws-refresh-degraded';
	return `${prefix}-${slug}-${openedIso.slice(0, 19).replace(/[-:]/g, '')}Z`;
}

// ── Host lease (review ms#1782, blocker B2) ──────────────────────────────────

/**
 * Machine-level lease so "one loop per host" means per HOST, not per Node
 * process. Same contention shape as the Worker A leader lock (#3661): file
 * under the state dir, `{pid, timestamp}`, renewed on every tick AND while a
 * writer pass is in flight (the tick heartbeat alone goes silent for the whole
 * duration of a pass — a pass can exceed the stale threshold: measured 19 min
 * catch-up on web1 vs a 15 min steal window, which is exactly the "second host
 * steals mid-pass" window the ms#1782 review flagged), fail-closed on any
 * unexpected error, and serialized dead-holder takeover after a PID probe.
 * An old heartbeat alone never proves that a living holder is dead — but it
 * does prove the holder stopped renewing, and that (not the PID probe) is
 * what releases a lease whose PID was recycled; see tryTakeOverWsRefreshLease.
 *
 * SYNC fs on purpose: the whole loop module writes its state synchronously,
 * and `stop()` must release the lease before process.exit() in the shutdown
 * path — a fire-and-forget async unlink would race it.
 */
/**
 * The single stale threshold, shared with the independent probe
 * (scripts/probe-ws-refresh.mjs reads this very file). One definition, one
 * value: a lease older than 15 minutes proves its holder stopped renewing.
 */
export const WS_REFRESH_LEASE_STALE_MS = leaseThreshold.staleMs;

export function defaultWsRefreshLeasePath(): string {
	return join(homedir(), '.roo-state-manager', 'ws-refresh-loop.lock');
}

interface WsRefreshLeaseFile {
	pid: number;
	timestamp: number;
}

export interface WsRefreshLeaseOptions {
	/** Default `~/.roo-state-manager/ws-refresh-loop.lock`. */
	leasePath?: string;
	/** Optional takeover diagnostic, emitted only after the new lease is created. */
	log?: (message: string) => void;
}

/**
 * Acquire a new host lease or renew our own. Foreign or malformed leases are
 * never overwritten here; dead-holder takeover uses the serialized path.
 */
export function tryAcquireWsRefreshLease(options: WsRefreshLeaseOptions = {}): boolean {
	const leasePath = options.leasePath ?? defaultWsRefreshLeasePath();
	const payload: WsRefreshLeaseFile = { pid: process.pid, timestamp: Date.now() };
	const write = JSON.stringify(payload);
	try {
		mkdirSync(dirname(leasePath), { recursive: true });
		// 'wx' — the single atomic serialization point of the election.
		writeFileSync(leasePath, write, { flag: 'wx' });
		return true;
	} catch (error: any) {
		if (error?.code !== 'EEXIST') return false; // unreadable dir etc. — fail-closed
	}
	let existing: WsRefreshLeaseFile | null = null;
	try {
		const parsed = JSON.parse(readFileSync(leasePath, 'utf8'));
		if (typeof parsed?.pid === 'number') existing = parsed;
	} catch {
		/* A malformed lease remains untouched: its holder is unknown. */
	}
	if (existing) {
		if (existing.pid === process.pid) {
			// Our own lease from the previous tick → renew (the heartbeat).
			try {
				// Write beside the lease, then replace it atomically; a failed write
				// must not truncate the last valid holder record.
				const tmp = `${leasePath}.${process.pid}.tmp`;
				writeFileSync(tmp, write);
				renameSync(tmp, leasePath);
				return true;
			} catch {
				return false;
			}
		}
		// Foreign leases are never overwritten here, even when the holder is
		// dead. A contender must use the serialized asynchronous takeover path.
		return false;
	}
	// Malformed leases also require serialized takeover.
	return false;
}

/**
 * A lease whose heartbeat is older than the stale threshold: its holder has
 * stopped renewing it. The holder renews on EVERY tick and every staleMs/3
 * while a pass is in flight, so an age beyond the threshold proves the holder
 * is gone or hung — not that it is merely busy.
 *
 * A non-finite timestamp proves nothing: the lease is then treated as fresh
 * (fail-closed), never as stale.
 */
export function isWsRefreshLeaseStale(
	existing: { timestamp?: number } | null,
	staleMs: number = WS_REFRESH_LEASE_STALE_MS,
	now: number = Date.now(),
): boolean {
	if (!existing || typeof existing.timestamp !== 'number' || !Number.isFinite(existing.timestamp) || existing.timestamp <= 0) return false;
	return now - existing.timestamp > staleMs;
}

/**
 * Attempt a dead-holder takeover under the process-owned mutex. The existing
 * holder is re-read inside the critical section; a living PID is displaced
 * ONLY when its lease is stale (a recycled PID — see below).
 * The retry controller calls this after synchronous acquisition fails.
 *
 * The PID probe alone cannot decide: `isProcessAlive` proves that SOME process
 * holds the PID, not that it is the process that wrote the lock, and PIDs are
 * recycled (pid-liveness.ts says so in its own reserve). A lease left behind
 * by a crashed writer whose PID was later reused therefore wedged the loop
 * FOREVER: the probe said "alive", the takeover refused, the retry controller
 * retried every 15-30 s, and no pass ever ran again. The age of the heartbeat
 * is the net that catches what the probe cannot see: the holder renews every
 * tick and every staleMs/3 during a pass, so a lease older than the threshold
 * proves the holder stopped renewing — the same verdict the independent
 * probe already renders as 'stale-live-holder' (scripts/probe-ws-refresh.mjs).
 */
export async function tryTakeOverWsRefreshLease(options: WsRefreshLeaseOptions = {}): Promise<boolean> {
	const leasePath = options.leasePath ?? defaultWsRefreshLeasePath();
	try {
		const acquired = await withWsRefreshMutex(leasePath, () => {
			let existing: WsRefreshLeaseFile | null = null;
			try {
				const parsed = JSON.parse(readFileSync(leasePath, 'utf8'));
				if (typeof parsed?.pid === 'number' && Number.isInteger(parsed.pid) && parsed.pid > 0) existing = parsed;
			} catch { /* An absent or malformed file is handled below. */ }
			let holderAlive = false;
			if (existing) {
				if (existing.pid === process.pid) return false;
				holderAlive = isProcessAlive(existing.pid);
				// A living holder with a FRESH lease is never displaced. A living
				// holder with a STALE lease stopped renewing: the PID was recycled.
				if (holderAlive && !isWsRefreshLeaseStale(existing)) return false;
			} else if (existsSync(leasePath)) {
				// No trustworthy PID: age cannot prove that the creator is dead.
				return false;
			}
			if (existsSync(leasePath)) unlinkSync(leasePath);
			writeFileSync(leasePath, JSON.stringify({ pid: process.pid, timestamp: Date.now() }), { flag: 'wx' });
			if (existing) {
				const age = Number.isFinite(existing.timestamp) ? `${Math.max(0, Date.now() - existing.timestamp)}ms` : 'unknown';
				const why = holderAlive ? 'stale-live-holder' : 'dead-holder';
				try { options.log?.(`[WsRefresh] took over reason=${why} pid=${existing.pid} age=${age}`); } catch { /* Logging must not invalidate ownership. */ }
			}
			return true;
		});
		return acquired === true;
	} catch {
		return false; // fail closed on errors or competing exclusive creation
	}
}

/** Release on clean stop, only if the lease carries OUR pid — never throws. */
export function releaseWsRefreshLeaseIfOurs(options: WsRefreshLeaseOptions = {}): boolean {
	const leasePath = options.leasePath ?? defaultWsRefreshLeasePath();
	try {
		const parsed = JSON.parse(readFileSync(leasePath, 'utf8'));
		if (typeof parsed?.pid !== 'number' || parsed.pid !== process.pid) return false;
		unlinkSync(leasePath);
		return true;
	} catch {
		return false;
	}
}

// ── HEAD reading ──────────────────────────────────────────────────────────────

/** `git rev-parse HEAD` of the workspace — null when git fails (no repo, no git). */
export function readGitHead(workspaceRoot: string): Promise<string | null> {
	return new Promise((resolve) => {
		execFile(
			'git',
			['-C', workspaceRoot, 'rev-parse', 'HEAD'],
			{ timeout: 10_000, windowsHide: true },
			(err, stdout) => resolve(err ? null : String(stdout).trim() || null),
		);
	});
}

// ── One check ─────────────────────────────────────────────────────────────────

/**
 * What the loop reads from ONE writer pass. Both writers it can drive return it:
 * `WsIndexWriterReport` (the `ws-` collection) and `SupplementIndexReport` (the
 * `sup-` collection, roo-extensions#5821) — same status vocabulary, same counts.
 */
export interface RefreshPassReport {
	status: 'success' | 'partial' | 'failed' | 'dry_run';
	files_indexed?: number;
	files_removed?: number;
	points_written?: number;
	points_deleted?: number;
	/** #5671 — blocks reused instead of embedded; the writer reports the count. */
	chunks_reused?: number;
	elapsed_ms?: number;
	truncated?: boolean;
	/** Files whose content is served, still to be cut again by the current chunker. */
	files_recut_left?: number;
	files_failed?: { path: string; error: string }[];
	warnings?: string[];
}

/** Which corpus a check refreshes — the escalation label and messageId follow it. */
export type RefreshCheckKind = 'ws' | 'supplement';

export interface WsRefreshCheckDeps {
	workspaceRoot: string;
	writer: string;
	hashPathPrefix: string;
	pollSeconds: number;
	/** Default 'ws'. A 'supplement' check keeps its own state file and escalation ids. */
	kind?: RefreshCheckKind;
	/** The chunker this host cuts code with; absent = the corpus has a single cut. */
	chunker?: string;
	/**
	 * One guarded writer pass over the workspace. Injected by the host so this
	 * module stays free of the qdrant/embedding chains (same pattern as the
	 * dashboard reconcile daemon, which cannot import the tool module either).
	 */
	runWriter: () => Promise<RefreshPassReport>;
	/**
	 * Posts the degraded signal (injected like runWriter: the loop module stays
	 * free of the dashboard chain). Absent = the loop never escalates.
	 */
	signal?: (signal: WsRefreshSignal) => Promise<void>;
	statePath?: string;
	/** Run time of the other watched workspaces, which a commit can wait behind (#5655). */
	waitBehindMs?: () => number;
	readHead?: (workspaceRoot: string) => Promise<string | null>;
	now?: () => { iso: string; ms: number };
	log?: (message: string) => void;
}

export interface WsRefreshSignal {
	kind: 'degraded' | 'repaired';
	/** The escalation's messageId — the `scope:` a `[REPAIRED]` must carry. */
	messageId: string;
	state: Readonly<WsRefreshState>;
}

export interface WsRefreshCheckResult {
	ran: boolean;
	reason: 'no-head' | 'unchanged' | 'backoff' | 'refreshed' | 'truncated' | 'run-failed' | 'host-cannot-write';
	head: string | null;
	state: WsRefreshState;
}

/**
 * How long a host that gave the loop up stays away from it. The others ask for
 * the lease every 15-30 s; alone on the machine, it tries again after this.
 */
export const WS_REFRESH_HOST_HOLD_OFF_MS = 30 * 60_000;

function refreshLogLabel(kind: RefreshCheckKind | undefined): string {
	return kind === 'supplement' ? 'SupRefresh' : 'WsRefresh';
}

/**
 * At-least-once on purpose: the escalation id is persisted BEFORE its first
 * post (a crash never re-opens one episode under a second id), every post is
 * retried on the next tick until it lands, and only a full success closes it.
 * A signal that throws never breaks the loop's own bookkeeping.
 */
async function settleDegradedEscalation(
	deps: WsRefreshCheckDeps,
	statePath: string,
	state: WsRefreshState,
	now: () => { iso: string; ms: number },
	log: (message: string) => void,
): Promise<void> {
	if (!deps.signal) return;
	const label = refreshLogLabel(deps.kind);
	const persist = () => writeWsRefreshState(statePath, state);
	if (state.consecutive_failures >= WS_REFRESH_DEGRADED_AFTER_FAILURES && !state.degraded_escalation) {
		state.degraded_escalation = {
			message_id: wsRefreshDegradedMessageId(state.writer, now().iso, deps.kind),
			degraded_posted_at: null,
			repaired_posted_at: null,
		};
		persist();
	}
	const escalation = state.degraded_escalation;
	if (!escalation) return;
	try {
		if (!escalation.degraded_posted_at) {
			if (state.consecutive_failures < WS_REFRESH_DEGRADED_AFTER_FAILURES) {
				// Recovered before the post landed: nothing is open, nothing to close.
				state.degraded_escalation = null;
				persist();
				return;
			}
			await deps.signal({ kind: 'degraded', messageId: escalation.message_id, state });
			escalation.degraded_posted_at = now().iso;
			persist();
		}
		if (state.consecutive_failures === 0) {
			await deps.signal({ kind: 'repaired', messageId: escalation.message_id, state });
			state.degraded_escalation = null;
			persist();
		}
	} catch (error) {
		log(
			`[${label}] ${escalation.degraded_posted_at ? 'repaired' : 'degraded'} signal not posted, retry next tick: ` +
			`${error instanceof Error ? error.message : String(error)}`
		);
	}
}

export async function checkWsRefreshOnce(deps: WsRefreshCheckDeps): Promise<WsRefreshCheckResult> {
	const statePath = deps.statePath ?? defaultWsRefreshStatePath();
	const readHead = deps.readHead ?? readGitHead;
	const now = deps.now ?? (() => ({ iso: new Date().toISOString(), ms: Date.now() }));
	const log = deps.log ?? (() => {});
	const label = refreshLogLabel(deps.kind);

	const persisted = readWsRefreshState(statePath);
	const state: WsRefreshState = persisted ?? {
		workspace_root: deps.workspaceRoot,
		writer: deps.writer,
		poll_seconds: deps.pollSeconds,
		indexed_head: null,
		last_run: null,
		last_error: null,
		consecutive_failures: 0,
		retry_not_before_ms: 0,
		announced_delay_s: null,
		last_refresh_ms: null,
		updated_at: now().iso,
		degraded_escalation: null,
	};
	// Config drift (poll cadence) must not outlive the file it was written with.
	state.workspace_root = deps.workspaceRoot;
	state.writer = deps.writer;
	state.poll_seconds = deps.pollSeconds;
	// One pass at a time: a marker found here is left over (final write lost).
	if (state.run_started_at) {
		state.run_started_at = null;
		writeWsRefreshState(statePath, state);
	}

	const head = await readHead(deps.workspaceRoot);
	if (head === null) {
		const message = `cannot read HEAD of ${deps.workspaceRoot} (no git repo / git unavailable) — loop stays idle`;
		if (state.last_error !== message) {
			state.last_error = message;
			state.updated_at = now().iso;
			writeWsRefreshState(statePath, state);
			log(`[${label}] ${message}`);
		}
		return { ran: false, reason: 'no-head', head: null, state };
	}

	const sameCut = deps.chunker === undefined || state.chunker === deps.chunker;
	if (state.indexed_head === head && sameCut) {
		await settleDegradedEscalation(deps, statePath, state, now, log);
		return { ran: false, reason: 'unchanged', head, state };
	}

	const nowMs = now().ms;
	if (state.retry_not_before_ms > nowMs) {
		await settleDegradedEscalation(deps, statePath, state, now, log);
		return { ran: false, reason: 'backoff', head, state };
	}

	const detectedMs = nowMs;
	const startedIso = now().iso;
	const headMoved = state.indexed_head !== head;
	log(
		headMoved
			? `[${label}] HEAD ${head.slice(0, 10)} != indexed ${state.indexed_head?.slice(0, 10) ?? 'none'} — incremental run`
			: `[${label}] HEAD ${head.slice(0, 10)} served, files left to cut again with ${deps.chunker}`
	);
	try {
		state.run_started_at = startedIso;
		try {
			writeWsRefreshState(statePath, state);
		} catch (error) {
			// The marker only informs the probe — never a reason to skip the pass.
			log(`[${label}] in-flight marker not written: ${error instanceof Error ? error.message : String(error)}`);
		}
		const report = await deps.runWriter();
		state.run_started_at = null;
		const finished = now();
		const truncated = report.status === 'success' && report.truncated === true;
		const stuck = truncated && !report.files_indexed && !report.files_removed;
		const run: WsRefreshRunRecord = {
			started_at: startedIso,
			finished_at: finished.iso,
			head,
			// 'dry_run' cannot come from the loop (dryRun: false) but a
			// miswired injected writer returning one has written NOTHING —
			// the commit is not served, so it counts as a failure here.
			status: !stuck && (report.status === 'success' || report.status === 'partial') ? report.status : 'failed',
			files_indexed: report.files_indexed ?? 0,
			files_removed: report.files_removed ?? 0,
			points_written: report.points_written ?? 0,
			points_deleted: report.points_deleted ?? 0,
			// #5671 — the state file carries the reused blocks too: the caller
			// reads how much of the corpus was left alone, not only what was written.
			chunks_reused: report.chunks_reused ?? 0,
			elapsed_ms: report.elapsed_ms ?? 0,
			...(truncated ? { truncated: true } : {}),
		};
		state.last_run = run;
		if (truncated && !stuck) {
			state.consecutive_failures = 0;
			state.retry_not_before_ms = 0;
			state.last_error = null;
			state.updated_at = finished.iso;
			writeWsRefreshState(statePath, state);
			log(
				`[${label}] ${head.slice(0, 10)} partly served: ${run.files_indexed} file(s) indexed before the ` +
				`per-pass cap — the next tick goes on`
			);
			await settleDegradedEscalation(deps, statePath, state, now, log);
			return { ran: true, reason: 'truncated', head, state };
		}
		if (report.status === 'success' && !stuck) {
			// Only a full success advances the indexed HEAD — partial keeps the
			// commit "not served", and the retry only re-embeds the missing
			// batches (files whose blocks all landed are hash-cached).
			state.indexed_head = head;
			const recutLeft = report.files_recut_left ?? 0;
			if (deps.chunker !== undefined) state.chunker = recutLeft > 0 ? null : deps.chunker;
			state.consecutive_failures = 0;
			state.retry_not_before_ms = 0;
			state.last_error = null;
			// Detection→served is about a commit: a pass that only cuts files again has none.
			if (headMoved) state.last_refresh_ms = finished.ms - detectedMs;
			state.announced_delay_s =
					deps.pollSeconds + Math.ceil(((report.elapsed_ms ?? 0) + (deps.waitBehindMs?.() ?? 0)) / 1000);
			state.updated_at = finished.iso;
			writeWsRefreshState(statePath, state);
			log(
				`[${label}] ${head.slice(0, 10)} served in ${finished.ms - detectedMs} ms ` +
				`(${run.files_indexed} file(s) indexed, ${run.points_deleted} stale point(s) purged` +
				`${recutLeft > 0 ? `, ${recutLeft} left to cut again` : ''}) — ` +
				`announced delay now ${state.announced_delay_s} s`
			);
			await settleDegradedEscalation(deps, statePath, state, now, log);
			return { ran: true, reason: 'refreshed', head, state };
		}
		// 'partial', 'failed' or stuck at the cap — do NOT advance indexed_head.
		state.consecutive_failures += 1;
		state.retry_not_before_ms = now().ms + wsRefreshBackoffSeconds(state.consecutive_failures, deps.pollSeconds) * 1000;
		state.last_error = stuck
			? 'run stopped at the per-pass cap with no file indexed: the next file holds more blocks than one pass allows'
			: `run ${report.status}: ${report.files_failed?.map((f) => `${f.path} (${f.error})`).join('; ') || report.warnings?.slice(0, 3).join('; ') || 'no detail'}`;
		state.updated_at = finished.iso;
		writeWsRefreshState(statePath, state);
		log(`[${label}] run ${run.status} on ${head.slice(0, 10)} — retry in ${wsRefreshBackoffSeconds(state.consecutive_failures, deps.pollSeconds)} s`);
		await settleDegradedEscalation(deps, statePath, state, now, log);
		return { ran: true, reason: 'run-failed', head, state };
	} catch (error) {
		state.run_started_at = null;
		const finished = now();
		const message = error instanceof Error ? error.message : String(error);
		const hostCannotWrite = error instanceof HostCannotWriteError;
		state.consecutive_failures += 1;
		// The next host must not wait for a refusal that was not about it.
		const backoffS = hostCannotWrite ? 0 : wsRefreshBackoffSeconds(state.consecutive_failures, deps.pollSeconds);
		state.retry_not_before_ms = hostCannotWrite ? 0 : finished.ms + backoffS * 1000;
		state.last_error = message;
		state.updated_at = finished.iso;
		writeWsRefreshState(statePath, state);
		log(
			`[${label}] run refused/failed on ${head.slice(0, 10)}: ${message} — ` +
			(hostCannotWrite ? 'left to another host of this machine' : `retry in ${backoffS} s`)
		);
		await settleDegradedEscalation(deps, statePath, state, now, log);
		return { ran: true, reason: hostCannotWrite ? 'host-cannot-write' : 'run-failed', head, state };
	}
}

// ── The loop ──────────────────────────────────────────────────────────────────

let activeLoop: { stop: () => void } | null = null;
let retryingLoop: { stop: () => void } | null = null;
let startingRetryLoop = false;

/** Whether a refresh loop runs in this host — surfaced by ws_refresh_status. */
export function isWsRefreshLoopRunning(): boolean {
	return activeLoop !== null;
}

export interface WsRefreshLoopConfig extends WsRefreshCheckDeps {
	/**
	 * Further workspaces watched by this loop (#5655): same host lease, one pass
	 * after the other, one state file each (distinct `statePath` required).
	 */
	moreWorkspaces?: WsRefreshCheckDeps[];
	/** Runs once the host lease is held, before the first tick. */
	onLeaseHeld?: () => void;
	/** First check delay (default 30 s) — do not race host startup. */
	initialDelayMs?: number;
	/** Test seam isolating the lease from any real loop on the machine. */
	leasePath?: string;
	/** Test seam for the stale threshold (production: WS_REFRESH_LEASE_STALE_MS). */
	leaseStaleMs?: number;
	/** Test seams for the one-shot scheduler. */
	schedule?: (fn: () => void, ms: number) => any;
	cancel?: (handle: any) => void;
	/**
	 * Test seams for the MID-RUN lease renewal scheduler — deliberately SEPARATE
	 * from `schedule`: the poll queue's "empty while a run is in flight" is a
	 * pinned invariant (no overlapping runs), and a renewal must not appear in
	 * it as a phantom next-poll.
	 */
	renewalSchedule?: (fn: () => void, ms: number) => any;
	renewalCancel?: (handle: any) => void;
	/** Test seams for host lease acquisition retries. */
	retrySchedule?: (fn: () => void, ms: number) => any;
	retryCancel?: (handle: any) => void;
}

/**
 * Starts the poll loop. One loop per HOST, enforced at TWO levels:
 *
 *  - in-process: the module singleton refuses a second start;
 *  - per-host: the file lease (review ms#1782, B2) — N RSM host processes on
 *    one machine each see only their own `activeLoop`, so the singleton alone
 *    would let all of them poll and run the writer with the SAME writer
 *    string, which the sentinel cannot refuse. The lease is acquired here,
 *    renewed at the TOP of every tick, AND renewed DURING a writer pass every
 *    stale-threshold/3 (a pass can outlive the threshold — the ms#1782 review
 *    follow-up); a renewal failure (another live process owns it) self-disarms
 *    this loop instead of writing alongside it — mid-run too, at pass settle.
 *
 * Self-scheduling on purpose, NOT setInterval: a refresh run can take minutes
 * (embedding batches), and a fixed interval would pile overlapping runs on the
 * shared endpoint. The next poll is armed only after the previous check — run
 * included — has settled.
 */
export function startWsRefreshLoop(
	config: WsRefreshLoopConfig,
	onLeaseLost?: (holdOffMs?: number) => void,
): { stop: () => void } {
	if (activeLoop !== null || (retryingLoop !== null && !startingRetryLoop)) {
		throw new Error('a ws refresh loop is already active in this host — one loop per host (#4736 P4)');
	}
	const leaseOptions: WsRefreshLeaseOptions = { leasePath: config.leasePath };
	if (!tryAcquireWsRefreshLease(leaseOptions)) {
		throw new Error(
			`the ws-refresh HOST lease is held by another process on this machine ` +
			`(${config.leasePath ?? defaultWsRefreshLeasePath()}) — only one loop per HOST (#4736 P4, review B2)`
		);
	}
	try {
		config.onLeaseHeld?.();
	} catch (error) {
		config.log?.(`[WsRefresh] state adoption failed: ${error instanceof Error ? error.message : String(error)}`);
	}
	const targets: WsRefreshCheckDeps[] = [config, ...(config.moreWorkspaces ?? [])];
	// No pass runs yet, so an in-flight marker found now was left by a host that
	// died mid-pass. All are dropped before the first one starts: the probe would
	// otherwise credit that time to the workspaces queued behind it.
	for (const target of targets) {
		const statePath = target.statePath ?? defaultWsRefreshStatePath();
		const state = readWsRefreshState(statePath);
		if (!state?.run_started_at) continue;
		try {
			writeWsRefreshState(statePath, { ...state, run_started_at: null });
		} catch (error) {
			config.log?.(`[WsRefresh] stale in-flight marker not cleared: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	const lastRunMs =(target: WsRefreshCheckDeps) =>
		readWsRefreshState(target.statePath ?? defaultWsRefreshStatePath())?.last_run?.elapsed_ms ?? 0;
	const checkDeps = targets.length === 1 ? targets : targets.map((target) => ({
		...target,
		waitBehindMs: () => targets.reduce((sum, other) => (other === target ? sum : sum + lastRunMs(other)), 0),
	}));
	const schedule = config.schedule ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
	const cancel = config.cancel ?? ((handle: any) => clearTimeout(handle));
	const renewSchedule = config.renewalSchedule ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
	const renewCancel = config.renewalCancel ?? ((handle: any) => clearTimeout(handle));
	const pollMs = Math.max(10_000, config.pollSeconds * 1000);
	// Mid-run renewal cadence: a third of the probe's stale threshold, so a
	// healthy long pass refreshes its heartbeat before the alarm becomes due.
	const renewalMs = Math.max(1_000, Math.floor((config.leaseStaleMs ?? WS_REFRESH_LEASE_STALE_MS) / 3));
	let stopped = false;
	let handle: any = null;
	let renewalHandle: any = null;
	let passInFlight = false;
	let leaseLostMidRun = false;
	/** Self-rearming one-shot that keeps the lease fresh while a pass runs. */
	const armRenewal = () => {
		renewalHandle = renewSchedule(() => {
			renewalHandle = null;
			// Renew through a pending stop while the uncancellable pass runs;
			// a late callback after settlement must not re-acquire the lease.
			if (!passInFlight) return;
			if (!tryAcquireWsRefreshLease(leaseOptions)) {
				leaseLostMidRun = true;
				config.log?.('[WsRefresh] host lease lost mid-run — this loop will disarm when the pass settles');
				return; // no re-arm — the seat is no longer ours
			}
			armRenewal();
		}, renewalMs);
	};
	const loop: { stop: () => void } = {
		stop: () => {
			stopped = true;
			if (handle !== null) cancel(handle);
			// An in-flight writer cannot be cancelled. Keep its lease and singleton
			// until it settles; renewal continues while stop is pending.
			if (!passInFlight) {
				if (renewalHandle !== null) {
					renewCancel(renewalHandle);
					renewalHandle = null;
				}
				releaseWsRefreshLeaseIfOurs(leaseOptions);
				if (activeLoop === loop) activeLoop = null;
			}
		},
	};
	const tick = async () => {
		if (stopped) return;
		// Lease renewal = the heartbeat. A failure means another live process
		// owns the loop seat: disarm THIS one rather than double-polling. The
		// lease is NOT released here — it is no longer ours to release.
		if (!tryAcquireWsRefreshLease(leaseOptions)) {
			config.log?.('[WsRefresh] host lease lost to another process — this loop disarms itself');
			stopped = true;
			if (handle !== null) cancel(handle);
			if (activeLoop === loop) activeLoop = null;
			onLeaseLost?.();
			return;
		}
		leaseLostMidRun = false;
		let hostCannotWrite = false;
		try {
			passInFlight = true;
			armRenewal();
			for (const [index, deps] of checkDeps.entries()) {
				if (index > 0) {
					// A stop or a lost lease ends the round: no new pass starts.
					if (stopped || leaseLostMidRun) break;
					if (!tryAcquireWsRefreshLease(leaseOptions)) {
						leaseLostMidRun = true;
						break;
					}
				}
				try {
					const result = await checkWsRefreshOnce(deps);
					if (result.reason === 'host-cannot-write') hostCannotWrite = true;
				} catch (error) {
					// checkWsRefreshOnce already catches its own writer errors; this
					// belt is for the seams themselves (state file unwritable…), and
					// keeps one workspace from holding back the others (#5655).
					(deps.log ?? config.log)?.(
						`[WsRefresh] tick crashed: ${error instanceof Error ? error.message : String(error)} [${deps.workspaceRoot}]`
					);
				}
			}
		} finally {
			passInFlight = false;
			if (renewalHandle !== null) {
				renewCancel(renewalHandle);
				renewalHandle = null;
			}
			if (stopped) {
				releaseWsRefreshLeaseIfOurs(leaseOptions);
				if (activeLoop === loop) activeLoop = null;
			}
		}
		// Keeping the loop would freeze every index of the machine for as long as
		// this session stays open, with able hosts waiting for the lease.
		if (!stopped && !leaseLostMidRun && hostCannotWrite) {
			config.log?.('[WsRefresh] this host is configured for another embedding space — the loop is left to another host');
			stopped = true;
			releaseWsRefreshLeaseIfOurs(leaseOptions);
			if (activeLoop === loop) activeLoop = null;
			onLeaseLost?.(WS_REFRESH_HOST_HOLD_OFF_MS);
			return;
		}
		// The lease was stolen WHILE the pass ran: the pass result stands (the
		// writer's own guards bounded it), but this loop disarms instead of
		// double-polling with the new holder — same posture as a top-of-tick
		// loss, deferred to pass settle because a run cannot be aborted.
		if (!stopped && leaseLostMidRun) {
			config.log?.('[WsRefresh] pass settled after a lost lease — loop disarmed');
			stopped = true;
			if (handle !== null) cancel(handle);
			if (activeLoop === loop) activeLoop = null;
			onLeaseLost?.();
			return;
		}
		if (!stopped) handle = schedule(tick, pollMs);
	};
	handle = schedule(tick, config.initialDelayMs ?? 30_000);
	activeLoop = loop;
	return loop;
}

/** Start an armed host and retry lease contention with bounded jitter. */
export function startWsRefreshLoopWithRetry(config: WsRefreshLoopConfig): { stop: () => void } {
	if (retryingLoop || activeLoop) throw new Error('a ws refresh loop is already active in this host');
	let stopped = false;
	let acquiring = false;
	let timer: any = null;
	const scheduleRetry = config.retrySchedule ?? ((fn: () => void, ms: number) => {
		const handle = setTimeout(fn, ms);
		handle.unref?.();
		return handle;
	});
	const cancelRetry = config.retryCancel ?? ((handle: any) => clearTimeout(handle));
	let running: { stop: () => void } | null = null;
	const leaseOptions = { leasePath: config.leasePath, log: config.log };
	const retry = (holdOffMs = 0) => {
		if (stopped) return;
		// Bounded 15–30 s per round; no unbounded retry rate or synchronized herd.
		timer = scheduleRetry(() => { timer = null; void attempt(); }, holdOffMs + 15_000 + Math.floor(Math.random() * 15_001));
	};
	const attempt = async () => {
		if (stopped) return;
		if (!tryAcquireWsRefreshLease(leaseOptions)) {
			acquiring = true;
			const acquired = await tryTakeOverWsRefreshLease(leaseOptions);
			acquiring = false;
			if (stopped) {
				if (acquired) releaseWsRefreshLeaseIfOurs(leaseOptions);
				if (retryingLoop === controller) retryingLoop = null;
				return;
			}
			if (!acquired) { retry(); return; }
		}
		if (stopped) {
			releaseWsRefreshLeaseIfOurs(leaseOptions);
			return;
		}
		try {
			startingRetryLoop = true;
			running = startWsRefreshLoop(config, (holdOffMs) => { running = null; retry(holdOffMs); });
		} catch (error) {
			releaseWsRefreshLeaseIfOurs(leaseOptions);
			config.log?.(`[WsRefresh] start failed: ${error instanceof Error ? error.message : String(error)}`);
			retry();
		} finally {
			startingRetryLoop = false;
		}
	};
	const controller = {
		stop: () => {
			stopped = true;
			if (timer !== null) {
				cancelRetry(timer);
				timer = null;
			}
			running?.stop();
			if (!acquiring && retryingLoop === controller) retryingLoop = null;
		},
	};
	retryingLoop = controller;
	void attempt();
	return controller;
}

/** Stops the loop (host shutdown). Safe when not running. */
export function stopWsRefreshLoop(): void {
	if (retryingLoop) retryingLoop.stop();
	if (activeLoop) activeLoop.stop();
}
