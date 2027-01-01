/**
 * roo-extensions#5655 — several workspaces watched by one host.
 *
 * `WS_INDEX_REFRESH_WORKSPACE` and `WS_INDEX_REFRESH_HASH_PREFIX` each take a
 * `;`-separated list, paired by position. One value is a list of one, so a
 * single-workspace seat is unchanged, down to its state file.
 */
import { createHash } from 'crypto';
import { basename, dirname, join, resolve } from 'path';
import {
	defaultWsRefreshStatePath,
	readWsRefreshState,
	writeWsRefreshState,
	type WsRefreshCheckDeps,
	type WsRefreshLoopConfig,
} from './ws-refresh-loop.js';
import { CODE_CHUNKER } from './cover-chunker.js';
import type { WsIndexWriterReport } from './ws-index-writer.js';

export interface WsRefreshTarget {
	workspaceRoot: string;
	hashPathPrefix: string;
}

/** Case-, separator- and trailing-slash-insensitive on Windows. Mirrored in scripts/probe-ws-refresh.mjs. */
function workspaceKey(workspaceRoot: string): string {
	const full = resolve(workspaceRoot);
	return process.platform === 'win32' ? full.toLowerCase() : full;
}

function splitList(value: string | undefined): string[] {
	return (value ?? '').split(';').map((entry) => entry.trim()).filter(Boolean);
}

/** The watched workspaces as the host env declares them; `error` means none is watched. */
export function parseWsRefreshTargets(env: NodeJS.ProcessEnv): { targets: WsRefreshTarget[]; error?: string } {
	const workspaces = splitList(env.WS_INDEX_REFRESH_WORKSPACE);
	const prefixes = splitList(env.WS_INDEX_REFRESH_HASH_PREFIX);
	const refuse = (error: string) => ({ targets: [], error });
	if (!workspaces.length || !prefixes.length) {
		return refuse('WS_INDEX_REFRESH_WORKSPACE/WS_INDEX_REFRESH_HASH_PREFIX manquant');
	}
	if (workspaces.length !== prefixes.length) {
		return refuse(
			`${workspaces.length} workspace(s) pour ${prefixes.length} préfixe(s) : ` +
			'les deux listes « ; » se correspondent position par position',
		);
	}
	if (new Set(workspaces.map(workspaceKey)).size !== workspaces.length) {
		return refuse('un même workspace est listé deux fois dans WS_INDEX_REFRESH_WORKSPACE');
	}
	return { targets: workspaces.map((workspaceRoot, i) => ({ workspaceRoot, hashPathPrefix: prefixes[i] })) };
}

/** One state file per workspace; a single watched workspace keeps the historical file. */
export function wsRefreshStatePathFor(
	workspaceRoot: string,
	watched: number,
	legacyPath: string = defaultWsRefreshStatePath(),
): string {
	if (watched <= 1) return legacyPath;
	const key = workspaceKey(workspaceRoot);
	const digest = createHash('sha1').update(key).digest('hex').slice(0, 8);
	return join(dirname(legacyPath), `ws-refresh-state.${basename(key)}-${digest}.json`);
}

/**
 * The state follows its workspace when the list changes shape (one ↔ several):
 * the freshest record naming this workspace moves to the path it is now read
 * from, so an open [DEGRADED] escalation is still closed by the loop.
 */
export function adoptWsRefreshState(
	workspaceRoot: string,
	statePath: string,
	legacyPath: string = defaultWsRefreshStatePath(),
): void {
	const key = workspaceKey(workspaceRoot);
	const [freshest] = [legacyPath, wsRefreshStatePathFor(workspaceRoot, 2, legacyPath)]
		.flatMap((path) => {
			const state = readWsRefreshState(path);
			return state && workspaceKey(state.workspace_root) === key ? [{ path, state }] : [];
		})
		.sort((a, b) => String(b.state.updated_at).localeCompare(String(a.state.updated_at)));
	if (freshest && freshest.path !== statePath) writeWsRefreshState(statePath, freshest.state);
}

/**
 * roo-extensions#5821 — the `sup-` collection (Zoo blind spots: `.ps1`, `.mjs`,
 * `.sql`, hidden dirs…) was a write-once snapshot: nothing refreshed it after
 * the first manual `index_code_supplement`. When armed, the refresh loop runs
 * one more check per workspace for it.
 *
 * `off` (default) | `own` | `true` (= `own`) | `takeover`.
 */
export type SupplementRefreshMode = 'off' | 'own' | 'takeover';

export function parseSupplementRefreshMode(env: NodeJS.ProcessEnv): SupplementRefreshMode {
	const raw = (env.WS_INDEX_REFRESH_SUPPLEMENT ?? '').trim().toLowerCase();
	if (raw === 'true' || raw === 'own') return 'own';
	if (raw === 'takeover') return 'takeover';
	return 'off';
}

/** Same naming rule as `wsRefreshStatePathFor`, under the supplement file name. */
export function supplementRefreshStatePathFor(
	workspaceRoot: string,
	watched: number,
	legacyPath: string = defaultWsRefreshStatePath(),
): string {
	const dir = dirname(legacyPath);
	if (watched <= 1) return join(dir, 'supplement-refresh-state.json');
	const key = workspaceKey(workspaceRoot);
	const digest = createHash('sha1').update(key).digest('hex').slice(0, 8);
	return join(dir, `supplement-refresh-state.${basename(key)}-${digest}.json`);
}

export interface SupplementRefreshDecision {
	arm: boolean;
	takeover: boolean;
	reason?: string;
}

/**
 * ONE writer per collection (#4352, enforced by the sentinel record):
 * - `own` refreshes only a `sup-` this seat already writes (or an absent one, which it then claims);
 * - `takeover` is the named ownership decision that moves the sentinel to this seat;
 * - a `sup-` written by another lane is never touched on `own`.
 */
export function decideSupplementRefresh(input: {
	mode: SupplementRefreshMode;
	seatWriter: string;
	sentinelWriter: string | null;
}): SupplementRefreshDecision {
	if (input.mode === 'off') return { arm: false, takeover: false, reason: 'WS_INDEX_REFRESH_SUPPLEMENT désactivé' };
	if (input.mode === 'takeover') return { arm: true, takeover: true };
	if (input.sentinelWriter === null || input.sentinelWriter === input.seatWriter) {
		return { arm: true, takeover: false };
	}
	return {
		arm: false,
		takeover: false,
		reason:
			`le supplément est écrit par ${input.sentinelWriter}, pas par ${input.seatWriter} — ` +
			'`WS_INDEX_REFRESH_SUPPLEMENT=takeover` pour en reprendre l\'écriture sur ce siège',
	};
}

export interface WsRefreshWiring {
	pollSeconds: number;
	writerIdentity: (workspaceRoot: string) => string;
	runWriter: (target: WsRefreshTarget & { writer: string }) => Promise<WsIndexWriterReport>;
	signal?: (writer: string) => WsRefreshCheckDeps['signal'];
	log: (message: string) => void;
	/** Test seam; defaults to the per-seat state file. */
	legacyStatePath?: string;
}

/**
 * The loop configuration for the declared targets: one check per workspace, and
 * the adoption of each workspace's state once the host lease is held. The host
 * only injects the writer, the signal and the logger.
 */
export function buildWsRefreshLoopConfig(targets: WsRefreshTarget[], wiring: WsRefreshWiring): WsRefreshLoopConfig {
	const legacyPath = wiring.legacyStatePath ?? defaultWsRefreshStatePath();
	const checks = targets.map(({ workspaceRoot, hashPathPrefix }) => {
		const writer = wiring.writerIdentity(workspaceRoot);
		const tag = `[${workspaceRoot}]`;
		return {
			workspaceRoot,
			writer,
			hashPathPrefix,
			chunker: CODE_CHUNKER,
			pollSeconds: wiring.pollSeconds,
			statePath: wsRefreshStatePathFor(workspaceRoot, targets.length, legacyPath),
			runWriter: () => wiring.runWriter({ workspaceRoot, hashPathPrefix, writer }),
			signal: wiring.signal?.(writer),
			log: (message: string) =>
				wiring.log(targets.length > 1 && !message.endsWith(tag) ? `${message} ${tag}` : message),
		};
	});
	const [first, ...moreWorkspaces] = checks;
	return {
		...first,
		moreWorkspaces,
		// Best effort: the historical file names a single workspace, so at most one
		// record moves. One that cannot be read or moved stays where it is (the
		// loop logs the failure), and its open escalation is then closed by hand.
		onLeaseHeld: () => checks.forEach((check) => adoptWsRefreshState(check.workspaceRoot, check.statePath, legacyPath)),
	};
}
