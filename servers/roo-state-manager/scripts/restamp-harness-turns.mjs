#!/usr/bin/env node
/**
 * #5367 — host-wide catch-up: re-stamp `harness_turn_kind` on the points
 * written BEFORE the extraction stamp existed.
 *
 * Every Claude Code session the host has is re-extracted (no embedding, no
 * upsert) and the extraction's harness turns drive the same count-gated
 * `setPayload` the indexer runs at the end of every pass
 * (`restampHarnessTurnKinds`). Idempotent: an already-stamped point is not
 * matched again (`is_empty`), so re-running only pays the extraction.
 *
 * Selection: every `.jsonl` under `~/.claude/projects/`, freshest first —
 * `--limit N` bounds the sweep (resumable by re-running). `--task <id>`
 * restricts to the given task ids (repeatable).
 *
 * Safety: dry run by default — the write is intercepted and counted. `--apply`
 * writes. Exit 1 when any session failed to extract, so a scheduled run is
 * detectable; the failed session is named, the sweep continues.
 *
 * Usage:
 *   node scripts/restamp-harness-turns.mjs [--limit N] [--task claude-... ] [--apply]
 *
 * Requires build/ (run "npm run build" first). Loads .env automatically.
 */
import { readdir, stat } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import { resolveBuildDir } from './lib/resolve-build-dir.mjs';

function loadEnv(file) {
  let content;
  try {
    content = readFileSync(file, 'utf-8');
  } catch {
    return false;
  }
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (!(key in process.env)) process.env[key] = value;
  }
  return true;
}

const args = process.argv.slice(2);
const APPLY = args.includes('--apply');
const HELP = args.includes('--help') || args.includes('-h');
const limitIdx = args.indexOf('--limit');
const LIMIT = limitIdx !== -1 ? parseInt(args[limitIdx + 1], 10) : undefined;
const buildDirIdx = args.indexOf('--build-dir');
const BUILD_DIR_OVERRIDE = buildDirIdx !== -1 && args[buildDirIdx + 1] ? path.resolve(args[buildDirIdx + 1]) : undefined;
const onlyTasks = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--task' && args[i + 1]) onlyTasks.push(args[i + 1]);
}

if (HELP) {
  console.log(`Usage: node scripts/restamp-harness-turns.mjs [--limit N] [--task <taskId>]... [--apply]

  --limit N     Process at most N sessions (freshest first). Re-run to continue.
  --task <id>   Restrict to this task id (repeatable).
  --apply       Write the re-stamps. Without it: dry run (counts only).
  --build-dir D Import the server code from D instead of the published vintage
                (a build-out/ tree of an undeployed branch).

  --dry-run     Explicit no-op (default behaviour anyway).

Re-stamps harness_turn_kind on the points an earlier pass wrote, without
embedding anything. Requires build/ (run "npm run build" first). Loads .env
automatically.`);
  process.exit(0);
}

const RSM_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
loadEnv(path.join(RSM_ROOT, '.env'));
const buildUrl = (rel) => pathToFileURL(path.join(BUILD_DIR_OVERRIDE ?? resolveBuildDir(RSM_ROOT), rel)).href;

const { ClaudeStorageDetector } = await import(buildUrl('utils/claude-storage-detector.js'));
const { extractChunksFromClaudeSession, splitChunk } = await import(buildUrl('services/task-indexer/ChunkExtractor.js'));
const { restampHarnessTurnKinds } = await import(buildUrl('services/task-indexer/VectorIndexer.js'));
const { getQdrantClient } = await import(buildUrl('services/qdrant.js'));

// Mirrors VectorIndexer's MAX_CHUNK_SIZE — the re-stamp must describe the same
// parts the index pass splits into (a different cut would miss their hashes).
const SPLIT_SIZE = 800;

const sessions = [];
for (const location of await ClaudeStorageDetector.detectStorageLocations()) {
  const projectBasename = path.basename(location.projectPath);
  for (const file of await readdir(location.projectPath)) {
    if (!file.endsWith('.jsonl')) continue;
    const sessionUuid = file.replace(/\.jsonl$/, '');
    sessions.push({ taskId: `claude-${projectBasename}--${sessionUuid}`, file: path.join(location.projectPath, file) });
  }
}
const withMtime = await Promise.all(sessions.map(async (s) => ({ ...s, mtime: (await stat(s.file)).mtimeMs })));
withMtime.sort((a, b) => b.mtime - a.mtime);
let selected = onlyTasks.length > 0 ? withMtime.filter((s) => onlyTasks.includes(s.taskId)) : withMtime;
if (Number.isFinite(LIMIT) && LIMIT > 0) selected = selected.slice(0, LIMIT);
if (onlyTasks.length > 0) {
  const found = new Set(selected.map((s) => s.taskId));
  for (const wanted of onlyTasks) {
    if (!found.has(wanted)) console.warn(`[WARN] --task ${wanted}: no session file for this task id`);
  }
}

console.log(`[#5367] restamp sweep: ${selected.length}/${sessions.length} session(s), mode=${APPLY ? 'APPLY' : 'DRY-RUN'}`);

const qdrant = getQdrantClient();
const originalSetPayload = qdrant.setPayload.bind(qdrant);
if (!APPLY) {
  qdrant.setPayload = async () => ({ result: {} });
}

let withHarness = 0;
let stampedTotal = 0;
let errors = 0;
try {
  for (const s of selected) {
    try {
      const chunks = await extractChunksFromClaudeSession(s.taskId, s.file, {});
      const subChunks = [];
      for (const chunk of chunks) {
        if (!chunk.indexed) continue;
        for (const sub of splitChunk(chunk, SPLIT_SIZE)) {
          if (sub.content && sub.content.trim() !== '') subChunks.push({ chunk: sub });
        }
      }
      if (!subChunks.some((x) => x.chunk.harness_turn_kind)) continue;
      withHarness++;
      const result = await restampHarnessTurnKinds(subChunks);
      stampedTotal += result.stamped;
      console.log(`[#5367] ${APPLY ? 'stamped' : 'would stamp'} ${s.taskId}: ${result.messages} harness turn(s), ${result.stamped} point(s)`);
    } catch (err) {
      errors++;
      console.warn(`[SKIP] ${s.taskId}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
} finally {
  qdrant.setPayload = originalSetPayload;
}

console.log(`[#5367] sweep done: ${selected.length} session(s) scanned, ${withHarness} with harness turns, ${stampedTotal} point(s) ${APPLY ? 'stamped' : 'to stamp'}, ${errors} error(s)`);
process.exit(errors > 0 ? 1 : 0);
