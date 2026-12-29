/** Independent, read-only ws-refresh liveness and progress probe (#5524). */
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'dotenv';

const result = (code, reason) => ({ code, reason });

/** Reflog is newest first; date the first movement after the indexed head. */
export function divergenceSince(reflog, indexedHead, currentHead) {
  const entries = reflog.trim().split(/\r?\n/).filter(Boolean).map(line => {
    const [sha, selector] = line.split('\t');
    const date = /^HEAD@\{(.+)\}$/.exec(selector ?? '')?.[1];
    return { sha, ms: Date.parse(date ?? '') };
  });
  if (!entries.length || entries[0].sha !== currentHead) return null;
  const index = entries.findIndex(entry => entry.sha === indexedHead);
  if (index <= 0 || !Number.isFinite(entries[index - 1].ms)) return null;
  return entries[index - 1].ms;
}

/**
 * Time after `since` the loop spent on other watched workspaces (#5655): passes
 * run one at a time, so a queued workspace is not late for it. Reads the pass in
 * flight (`run_started_at`), else the last finished one.
 */
export function busyMsAfter(others, since, now) {
  return others.reduce((total, other) => {
    const inFlight = Date.parse(other?.run_started_at ?? '');
    const start = Number.isFinite(inFlight) ? inFlight : Date.parse(other?.last_run?.started_at ?? '');
    const end = Number.isFinite(inFlight) ? now : Date.parse(other?.last_run?.finished_at ?? '');
    const busy = end - Math.max(start, since);
    return busy > 0 ? total + busy : total;
  }, 0);
}

/** Return a machine-readable verdict without modifying the workspace or state. */
export function evaluateRefresh({ armed, lease, state, head, reflog, now, staleMs, factor, isAlive, others = [] }) {
  if (!armed) return result(0, 'disabled');
  if (!lease) return result(2, 'no-lease');
  if (!Number.isInteger(lease.pid) || lease.pid <= 0 || !Number.isFinite(lease.timestamp)) return result(2, 'invalid-lease');
  if (!isAlive(lease.pid)) return result(2, 'dead-holder');
  if (now - lease.timestamp > staleMs) return result(2, 'stale-live-holder');
  if (!state?.indexed_head || !head) return result(3, 'missing-indexed-head-or-head');
  if (state.indexed_head === head) return result(0, 'current');
  if (!Number.isFinite(state.announced_delay_s) || state.announced_delay_s <= 0) return result(3, 'missing-announced-delay');
  const since = divergenceSince(reflog, state.indexed_head, head);
  if (since === null) return result(3, 'indexed-head-not-in-reflog');
  if (now - since - busyMsAfter(others, since, now) > factor * state.announced_delay_s * 1000) return result(2, 'no-progress');
  return result(0, 'within-delay');
}

/** Add actionable context without printing environment contents. */
export function formatVerdict(verdict, leasePath, lease, state, head) {
  const reason = verdict.reason;
  if (['no-lease', 'invalid-lease', 'dead-holder', 'stale-live-holder'].includes(reason)) {
    const pid = Number.isInteger(lease?.pid) && lease.pid > 0 ? lease.pid : 'unknown';
    return `ws-refresh ${reason} pid=${pid} lease=${leasePath}`;
  }
  if (reason === 'no-progress') {
    return `ws-refresh ${reason} indexed=${state.indexed_head.slice(0, 12)} head=${head.slice(0, 12)}`;
  }
  return `ws-refresh ${reason}`;
}

function readJson(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')); }
  catch (error) { return error.code === 'ENOENT' ? null : {}; }
}
function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; }
}

/** Same path as wsRefreshStatePathFor in ws-refresh-targets.ts (#5655). */
export function statePathFor(workspace, watched, legacyPath) {
  if (watched <= 1) return legacyPath;
  const full = resolve(workspace);
  const key = process.platform === 'win32' ? full.toLowerCase() : full;
  const digest = createHash('sha1').update(key).digest('hex').slice(0, 8);
  return join(dirname(legacyPath), `ws-refresh-state.${basename(key)}-${digest}.json`);
}

/** The worst code wins (a fault over undetermined over green); one line per workspace. */
export function combineVerdicts(verdicts) {
  if (verdicts.length === 1) return verdicts[0];
  const worst = [2, 3, 0].map(code => verdicts.find(v => v.code === code)).find(Boolean);
  return {
    code: worst.code,
    reason: worst.reason,
    message: verdicts.map(v => `${v.message} workspace=${v.workspace}`).join('\n'),
  };
}

function splitList(value) {
  return (value ?? '').split(';').map(entry => entry.trim()).filter(Boolean);
}

/**
 * The single stale threshold, shared with the loop module: the probe and
 * WS_REFRESH_LEASE_STALE_MS read the SAME file
 * (src/services/code-index/ws-refresh-lease.json). One definition, one value —
 * an unreadable file is undetermined, never a guessed threshold.
 */
export function leaseStaleMs(serverRoot) {
  try {
    const raw = readFileSync(join(serverRoot, 'src', 'services', 'code-index', 'ws-refresh-lease.json'), 'utf8');
    const ms = JSON.parse(raw)?.staleMs;
    return Number.isFinite(ms) && ms > 0 ? ms : null;
  } catch {
    return null;
  }
}

function probeWorkspace(workspace, state, others, leasePath, lease, factor, staleMs) {
  let head = null;
  let reflog = '';
  try {
    head = execFileSync('git', ['-C', workspace, 'rev-parse', 'HEAD'], { encoding: 'utf8', timeout: 10_000 }).trim();
    if (state?.indexed_head && state.indexed_head !== head) {
      reflog = execFileSync('git', ['-C', workspace, 'reflog', 'show', '--date=iso-strict', '--format=%H%x09%gd', 'HEAD'], { encoding: 'utf8', timeout: 10_000 });
    }
  } catch { /* Missing HEAD/reflog is reported as undetermined, never green. */ }
  const verdict = evaluateRefresh({ armed: true, lease, state, head, reflog, now: Date.now(), staleMs, factor, isAlive: alive, others });
  return { ...verdict, workspace, message: formatVerdict(verdict, leasePath, lease, state, head) };
}

export function main(args = process.argv.slice(2)) {
  const serverRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const envPath = args[0] ?? join(serverRoot, '.env');
  const factor = args[1] === undefined ? 3 : Number(args[1]);
  if (!Number.isFinite(factor) || factor <= 0) return result(3, 'invalid-factor');
  let env;
  try { env = parse(readFileSync(envPath)); } catch { return result(3, 'unreadable-env'); }
  if (env.WS_INDEX_REFRESH_ENABLED !== 'true') return result(0, 'disabled');
  const staleMs = leaseStaleMs(serverRoot);
  if (staleMs === null) return result(3, 'unreadable-lease-threshold');
  const workspaces = splitList(env.WS_INDEX_REFRESH_WORKSPACE);
  const prefixes = splitList(env.WS_INDEX_REFRESH_HASH_PREFIX);
  if (!workspaces.length || workspaces.length !== prefixes.length) return result(3, 'incomplete-config');
  const dir = join(homedir(), '.roo-state-manager');
  const leasePath = join(dir, 'ws-refresh-loop.lock');
  const lease = readJson(leasePath);
  const legacyPath = join(dir, 'ws-refresh-state.json');
  const states = workspaces.map(workspace => readJson(statePathFor(workspace, workspaces.length, legacyPath)));
  return combineVerdicts(workspaces.map((workspace, i) =>
    probeWorkspace(workspace, states[i], states.filter((_, j) => j !== i), leasePath, lease, factor, staleMs)));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const verdict = main();
  console.log(verdict.message ?? `ws-refresh ${verdict.reason}`);
  process.exitCode = verdict.code;
}
