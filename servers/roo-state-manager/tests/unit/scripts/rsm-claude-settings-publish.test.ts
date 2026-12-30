/**
 * jsboige/claudish#1136: the daily, model-free publication of the masked
 * `claude-settings` snapshot. The decision is pure; the run is exercised for
 * real, in a child process, against a fixture build that stands in for the
 * served one (no store, no network, no real settings file).
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptUrl = new URL('../../../scripts/rsm-claude-settings-publish.mjs', import.meta.url);
const { dailyVersion, publicationDue, parseArgs } = await import(scriptUrl.href);

const NOW = Date.parse('2026-12-30T21:00:00Z');

describe('publicationDue', () => {
	it('is due when nothing proves the seat fresh', () => {
		expect(publicationDue(undefined, 12, NOW)).toBe(true);
		expect(publicationDue('not a date', 12, NOW)).toBe(true);
		expect(publicationDue('2027-01-02T00:00:00Z', 12, NOW)).toBe(true);
	});

	it('is due from the threshold on, not before', () => {
		expect(publicationDue('2026-12-30T09:00:00Z', 12, NOW)).toBe(true);
		expect(publicationDue('2026-12-30T09:00:01Z', 12, NOW)).toBe(false);
	});
});

describe('dailyVersion', () => {
	it('is accepted by the semver guard of the tool (#4010)', () => {
		expect(dailyVersion(NOW)).toBe('2026.12.30-daily');
		// The guard of src/tools/roosync/config.ts, word for word.
		expect(dailyVersion(Date.parse('2027-01-02T00:00:00Z'))).toMatch(/^\d+\.\d+\.\d+(-[0-9A-Za-z.+-]+)?$/);
	});
});

describe('parseArgs', () => {
	it('refuses what it does not know instead of running for real', () => {
		expect(parseArgs(['--dryrun']).error).toContain('--dryrun');
		expect(parseArgs(['--max-age-hours', 'soon']).error).toBeDefined();
		expect(parseArgs(['--max-age-hours', '6', '--dry-run'])).toMatchObject({ maxAgeHours: 6, dryRun: true, force: false });
	});
});

describe('run against a fixture build', () => {
	let root: string;
	let state: string;

	const run = (args: string[] = [], env: Record<string, string> = {}) => {
		const child = spawnSync(process.execPath, [path.join(root, 'scripts', 'rsm-claude-settings-publish.mjs'), ...args], {
			encoding: 'utf-8',
			env: { ...process.env, ROOSYNC_SHARED_PATH: path.join(root, 'shared'), ROOSYNC_MACHINE_ID: 'myia-fixture', FIXTURE_STATE: state, ...env },
		});
		const calls = fs.existsSync(`${state}.calls`) ? fs.readFileSync(`${state}.calls`, 'utf-8').trim().split('\n').map((l) => JSON.parse(l)) : [];
		return { code: child.status, out: child.stdout, err: child.stderr, calls };
	};

	beforeEach(() => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), 'settings-publish-'));
		state = path.join(root, 'collected-at.txt');
		const real = path.dirname(fileURLToPath(scriptUrl));
		fs.mkdirSync(path.join(root, 'scripts', 'lib'), { recursive: true });
		fs.copyFileSync(path.join(real, 'rsm-claude-settings-publish.mjs'), path.join(root, 'scripts', 'rsm-claude-settings-publish.mjs'));
		fs.copyFileSync(path.join(real, 'lib', 'resolve-build-dir.mjs'), path.join(root, 'scripts', 'lib', 'resolve-build-dir.mjs'));
		fs.mkdirSync(path.join(root, 'build', 'services'), { recursive: true });
		fs.mkdirSync(path.join(root, 'build', 'tools', 'roosync'), { recursive: true });
		fs.writeFileSync(path.join(root, 'build', 'package.json'), '{"type":"module"}');
		fs.writeFileSync(
			path.join(root, 'build', 'services', 'ClaudeSettingsService.js'),
			`import fs from 'node:fs';
export async function findLatestClaudeSettingsSnapshot() {
  const f = process.env.FIXTURE_STATE;
  return fs.existsSync(f) ? { found: true, collectedAt: fs.readFileSync(f, 'utf-8') } : { found: false };
}`
		);
		fs.writeFileSync(
			path.join(root, 'build', 'tools', 'roosync', 'config.js'),
			`import fs from 'node:fs';
export async function roosyncConfig(args) {
  fs.appendFileSync(process.env.FIXTURE_STATE + '.calls', JSON.stringify(args) + '\\n');
  if (process.env.FIXTURE_MODE === 'throw') throw new Error('store unreachable');
  if (process.env.FIXTURE_MODE !== 'lost' && !args.dryRun) fs.writeFileSync(process.env.FIXTURE_STATE, new Date().toISOString());
  return { status: 'success' };
}`
		);
	});

	afterEach(() => {
		fs.rmSync(root, { recursive: true, force: true });
	});

	it('publishes a seat that never published, through the tool path', () => {
		const r = run();
		expect(r.err).toBe('');
		expect(r.code).toBe(0);
		expect(JSON.parse(r.out)).toMatchObject({ ok: true, published: true, machineId: 'myia-fixture', previous: null });
		expect(r.calls).toHaveLength(1);
		expect(r.calls[0]).toMatchObject({ action: 'publish', targets: ['claude-settings'], machineId: 'myia-fixture', dryRun: false });
	});

	it('leaves a fresh seat alone, and --force overrides it', () => {
		fs.writeFileSync(state, new Date(Date.now() - 3_600_000).toISOString());
		const fresh = run();
		expect(fresh.code).toBe(0);
		expect(JSON.parse(fresh.out)).toMatchObject({ published: false, reason: 'fresh' });
		expect(fresh.calls).toHaveLength(0);
		expect(run(['--force']).calls).toHaveLength(1);
	});

	it('is red when the reader does not find what was published', () => {
		fs.writeFileSync(state, '2026-12-01T00:00:00Z');
		const r = run([], { FIXTURE_MODE: 'lost' });
		expect(r.code).toBe(1);
		expect(r.err).toContain('2026-12-01T00:00:00Z');
	});

	it('is red when the tool throws, and names why', () => {
		const r = run([], { FIXTURE_MODE: 'throw' });
		expect(r.code).toBe(1);
		expect(r.err).toContain('store unreachable');
	});

	it('writes nothing in a dry run, and refuses an unknown argument before any call', () => {
		const dry = run(['--dry-run']);
		expect(dry.code).toBe(0);
		expect(JSON.parse(dry.out)).toMatchObject({ published: false, reason: 'dry-run' });
		expect(fs.existsSync(state)).toBe(false);
		fs.rmSync(`${state}.calls`);
		const unknown = run(['--dryrun']);
		expect(unknown.code).toBe(2);
		expect(unknown.calls).toHaveLength(0);
	});
});
