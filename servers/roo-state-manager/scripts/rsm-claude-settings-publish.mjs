#!/usr/bin/env node
/**
 * jsboige/claudish#1136 — publish this seat's masked `claude-settings` snapshot
 * without a model, through the tool's own path
 * (`roosync_config action:"publish" targets:["claude-settings"]`).
 *
 * WHY: the publication was a gesture asked of an agent at each cycle, and it was
 * not made: on 28/12, 7 seats out of 9 showed a snapshot older than 24 h, up to
 * 8 days. `Bootstrap-AllInventories.ps1` already runs once a day on the nine
 * seats with no model (`Claude-InventoryCollector`); it calls this CLI after the
 * inventory, so no seat needs a new scheduled task.
 *
 * Nothing is collected or masked here: the served build does both. This file
 * only decides whether a publication is due, and re-reads what was published.
 *
 * Exit codes: 0 published, or already fresh (the JSON line says which) ·
 * 1 not published, or published but not readable back · 2 usage.
 *
 * Usage (from servers/roo-state-manager/):
 *   node scripts/rsm-claude-settings-publish.mjs [--max-age-hours 12] [--force] [--dry-run]
 *
 * The .env at servers/roo-state-manager/.env is auto-loaded (shared path,
 * machine id). No value of the settings is ever printed.
 */

import { readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolveBuildDir } from './lib/resolve-build-dir.mjs';

const DEFAULT_MAX_AGE_HOURS = 12;

/** `2026.12.30-daily`: plain semver, the only form the tool accepts (#4010). */
export function dailyVersion(now) {
  const d = new Date(now);
  return `${d.getUTCFullYear()}.${d.getUTCMonth() + 1}.${d.getUTCDate()}-daily`;
}

/**
 * Is a publication due? A missing snapshot, an unreadable date and a date in the
 * future are all due: none of them proves that the seat is fresh.
 */
export function publicationDue(collectedAt, maxAgeHours, now) {
  const at = Date.parse(collectedAt ?? '');
  if (!Number.isFinite(at) || at > now) return true;
  return now - at >= maxAgeHours * 3_600_000;
}

/** Parse the command line; returns `{ error }` on a contract violation. */
export function parseArgs(argv) {
  const options = { maxAgeHours: DEFAULT_MAX_AGE_HOURS, force: false, dryRun: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--force') options.force = true;
    else if (arg === '--dry-run') options.dryRun = true;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else if (arg === '--max-age-hours') {
      const value = Number(argv[++i]);
      if (!Number.isFinite(value) || value < 0) return { error: '--max-age-hours needs a number of hours, 0 or more' };
      options.maxAgeHours = value;
    } else return { error: `unknown argument: ${arg}` };
  }
  return options;
}

// Same zero-dependency loader as rsm-inventory-save.mjs.
function loadEnv(file) {
  let content;
  try {
    content = readFileSync(file, 'utf-8');
  } catch {
    return;
  }
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    const eq = trimmed.indexOf('=');
    if (!trimmed || trimmed.startsWith('#') || eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if (value.length > 1 && (value[0] === '"' || value[0] === "'") && value.endsWith(value[0])) value = value.slice(1, -1);
    if (!(key in process.env)) process.env[key] = value;
  }
}

const USAGE = 'Usage: node scripts/rsm-claude-settings-publish.mjs [--max-age-hours 12] [--force] [--dry-run]';

async function main(argv) {
  const options = parseArgs(argv);
  if (options.error) {
    console.error(`ERROR: ${options.error}\n${USAGE}`);
    return 2;
  }
  if (options.help) {
    console.log(`${USAGE}\n\nExit 0 published or already fresh · 1 not published, or not readable back · 2 usage.`);
    return 0;
  }

  const rsmRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  loadEnv(path.join(rsmRoot, '.env'));
  const sharedPath = process.env.ROOSYNC_SHARED_PATH;
  const machineId = process.env.ROOSYNC_MACHINE_ID || process.env.COMPUTERNAME?.toLowerCase();
  if (!sharedPath || !machineId) {
    console.error('ERROR: ROOSYNC_SHARED_PATH or the machine id is not set: nothing published');
    return 1;
  }

  const buildDir = resolveBuildDir(rsmRoot);
  const load = (rel) => import(pathToFileURL(path.join(buildDir, rel)).href);
  const { findLatestClaudeSettingsSnapshot } = await load('services/ClaudeSettingsService.js');

  const before = await findLatestClaudeSettingsSnapshot(sharedPath, machineId);
  if (!options.force && !publicationDue(before.collectedAt, options.maxAgeHours, Date.now())) {
    console.log(JSON.stringify({ ok: true, published: false, reason: 'fresh', machineId, collectedAt: before.collectedAt }));
    return 0;
  }

  const { roosyncConfig } = await load('tools/roosync/config.js');
  const startedAt = Date.now();
  const result = await roosyncConfig({
    action: 'publish',
    targets: ['claude-settings'],
    version: dailyVersion(startedAt),
    description: 'Daily snapshot, published without a model (jsboige/claudish#1136)',
    machineId,
    dryRun: options.dryRun,
  });
  if (result?.status !== 'success') {
    console.error(`ERROR: publication refused: ${result?.message ?? 'no status returned'}`);
    return 1;
  }
  if (options.dryRun) {
    console.log(JSON.stringify({ ok: true, published: false, reason: 'dry-run', machineId, previous: before.collectedAt ?? null }));
    return 0;
  }

  // What counts is what a reader now finds, not what the call returned.
  const after = await findLatestClaudeSettingsSnapshot(sharedPath, machineId);
  if (!after.found || !(Date.parse(after.collectedAt) >= startedAt - 1000)) {
    console.error(`ERROR: published, but the reader still finds collectedAt=${after.collectedAt ?? 'none'}`);
    return 1;
  }
  console.log(JSON.stringify({ ok: true, published: true, machineId, collectedAt: after.collectedAt, previous: before.collectedAt ?? null }));
  return 0;
}

// Node resolves links in import.meta.url, not in argv[1], and a Windows drive letter
// comes in either case: compared raw, a mismatch would do nothing and exit 0.
const entry = process.argv[1] ? pathToFileURL(realpathSync(process.argv[1])).href : '';
if (entry.toLowerCase() === import.meta.url.toLowerCase()) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err) => {
      console.error(`ERROR: publication failed: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    },
  );
}
