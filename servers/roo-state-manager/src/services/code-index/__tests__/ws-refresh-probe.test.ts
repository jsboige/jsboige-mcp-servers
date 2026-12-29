import { describe, expect, test } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
// @ts-expect-error The independent Node CLI is plain JavaScript.
import { busyMsAfter, divergenceSince, evaluateRefresh, formatVerdict, leaseStaleMs } from '../../../../scripts/probe-ws-refresh.mjs';
import { WS_REFRESH_LEASE_STALE_MS } from '../ws-refresh-loop.js';

const indexed = 'a'.repeat(40);
const middle = 'b'.repeat(40);
const head = 'c'.repeat(40);
const now = Date.parse('2026-12-22T12:00:00Z');
const base = {
  armed: true, lease: { pid: 123, timestamp: now },
  state: { indexed_head: indexed, announced_delay_s: 120 }, head,
  reflog: `${head}\tHEAD@{2026-12-22T11:59:00Z}\n${middle}\tHEAD@{2026-12-22T11:55:00Z}\n${indexed}\tHEAD@{2026-12-22T11:00:00Z}\n`,
  now, staleMs: 900_000, factor: 3, isAlive: () => true,
};

describe('independent ws-refresh probe', () => {
  test('reads dates emitted by an actual git reflog', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ws-probe-git-'));
    const git = (...args: string[]) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' }).trim();
    try {
      git('init', '-q');
      writeFileSync(join(dir, 'fixture'), 'first');
      git('add', 'fixture');
      git('commit', '-qm', 'first');
      const first = git('rev-parse', 'HEAD');
      writeFileSync(join(dir, 'fixture'), 'second');
      git('commit', '-qam', 'second');
      const second = git('rev-parse', 'HEAD');
      const reflog = git('reflog', 'show', '--date=iso-strict', '--format=%H%x09%gd', 'HEAD');
      expect(divergenceSince(reflog, first, second)).toBeGreaterThan(Date.now() - 60_000);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  test('uses the first HEAD movement after the indexed commit', () => {
    expect(divergenceSince(base.reflog, indexed, head)).toBe(Date.parse('2026-12-22T11:55:00Z'));
    expect(evaluateRefresh(base)).toEqual({ code: 0, reason: 'within-delay' });
    expect(evaluateRefresh({ ...base, now: now + 61_000 })).toEqual({ code: 2, reason: 'no-progress' });
  });
  test('reports unchanged HEAD as current even if the state file is old', () => {
    expect(evaluateRefresh({ ...base, head: indexed, reflog: '' })).toEqual({ code: 0, reason: 'current' });
  });
  test('distinguishes no lease, dead holder and stale live holder', () => {
    expect(evaluateRefresh({ ...base, lease: null })).toEqual({ code: 2, reason: 'no-lease' });
    expect(evaluateRefresh({ ...base, isAlive: () => false })).toEqual({ code: 2, reason: 'dead-holder' });
    expect(evaluateRefresh({ ...base, lease: { pid: 123, timestamp: now - 900_001 } })).toEqual({ code: 2, reason: 'stale-live-holder' });
  });
  test('invalid lease is a fault and holder diagnostics include the path and PID', () => {
    const invalid = evaluateRefresh({ ...base, lease: {} });
    expect(invalid).toEqual({ code: 2, reason: 'invalid-lease' });
    expect(formatVerdict(invalid, '/seat/lease', {}, base.state, head)).toContain('pid=unknown lease=/seat/lease');
    const stale = evaluateRefresh({ ...base, lease: { pid: 123, timestamp: now - 900_001 } });
    expect(formatVerdict(stale, '/seat/lease', base.lease, base.state, head)).toContain('pid=123 lease=/seat/lease');
    const stalled = evaluateRefresh({ ...base, now: now + 61_000 });
    expect(formatVerdict(stalled, '/seat/lease', base.lease, base.state, head)).toContain(`indexed=${indexed.slice(0, 12)} head=${head.slice(0, 12)}`);
  });
  test('missing indexed head in reflog is undetermined, never green or no-progress', () => {
    expect(evaluateRefresh({ ...base, reflog: `${head}\tHEAD@{2026-12-22T11:00:00Z}\n` })).toEqual({ code: 3, reason: 'indexed-head-not-in-reflog' });
    expect(evaluateRefresh({ ...base, state: null })).toEqual({ code: 3, reason: 'missing-indexed-head-or-head' });
  });
  // #5655: passes run one at a time, so a workspace queued behind another's
  // catch-up is not stalled. Divergence at 11:55, allowed delay 6 min, now 12:10.
  describe('time the loop spent on other workspaces', () => {
    const since = Date.parse('2026-12-22T11:55:00Z');
    const later = { ...base, now: now + 600_000, lease: { pid: 123, timestamp: now + 600_000 } };
    const inFlight = { run_started_at: '2026-12-22T11:50:00Z' };
    const run = (from: string, to: string) => ({ run_started_at: null, last_run: { started_at: from, finished_at: to } });

    test('counts only what overlaps the wait', () => {
      expect(busyMsAfter([inFlight], since, later.now)).toBe(900_000);
      expect(busyMsAfter([run('2026-12-22T11:50:00Z', '2026-12-22T12:00:00Z')], since, later.now)).toBe(300_000);
      expect(busyMsAfter([run('2026-12-22T11:00:00Z', '2026-12-22T11:30:00Z')], since, later.now)).toBe(0);
      expect(busyMsAfter([null, {}, { last_run: null }], since, later.now)).toBe(0);
    });

    test('a queued workspace stays within delay; an idle loop does not excuse it', () => {
      expect(evaluateRefresh(later)).toEqual({ code: 2, reason: 'no-progress' });
      expect(evaluateRefresh({ ...later, others: [inFlight] })).toEqual({ code: 0, reason: 'within-delay' });
      expect(evaluateRefresh({ ...later, others: [run('2026-12-22T11:55:00Z', '2026-12-22T12:05:00Z')] }))
        .toEqual({ code: 0, reason: 'within-delay' });
      expect(evaluateRefresh({ ...later, others: [run('2026-12-22T11:00:00Z', '2026-12-22T11:30:00Z')] }))
        .toEqual({ code: 2, reason: 'no-progress' });
    });
  });
  test('a recent first move is within the allowed delay', () => {
    const reflog = `${head}\tHEAD@{2026-12-22T11:59:00Z}\n${indexed}\tHEAD@{2026-12-22T10:00:00Z}\n`;
    expect(evaluateRefresh({ ...base, reflog })).toEqual({ code: 0, reason: 'within-delay' });
  });

  // #2502: the probe and the loop share ONE threshold — the same file, not two
  // literals to keep in sync by hand.
  describe('the shared stale threshold', () => {
    const serverRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');

    test('the probe reads the very threshold the loop module uses', () => {
      expect(leaseStaleMs(serverRoot)).toBe(WS_REFRESH_LEASE_STALE_MS);
      expect(WS_REFRESH_LEASE_STALE_MS).toBe(15 * 60 * 1000);
    });

    test('an unreadable threshold is undetermined, never a guessed value', () => {
      expect(leaseStaleMs(join(serverRoot, 'no-such-directory'))).toBeNull();
      const dir = mkdtempSync(join(tmpdir(), 'ws-probe-threshold-'));
      const file = join(dir, 'src', 'services', 'code-index', 'ws-refresh-lease.json');
      try {
        expect(leaseStaleMs(dir)).toBeNull();
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, 'not json');
        expect(leaseStaleMs(dir)).toBeNull();
        writeFileSync(file, JSON.stringify({ staleMs: 0 }));
        expect(leaseStaleMs(dir)).toBeNull();
        writeFileSync(file, JSON.stringify({ staleMs: 900_000 }));
        expect(leaseStaleMs(dir)).toBe(900_000);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
});
