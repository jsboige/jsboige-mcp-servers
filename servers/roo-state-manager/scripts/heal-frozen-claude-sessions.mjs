#!/usr/bin/env node
/**
 * #5266 — heal the Claude sessions whose end stopped being written to the
 * unified Postgres store.
 *
 * WHY: past the windowing threshold (#4352 g9) a Claude skeleton holds the head
 * and the tail of the transcript, and its rows were numbered from 0 — so every
 * row collided with a `seq` the store already held and the end of the session
 * froze at the moment it crossed the threshold, while the header kept moving.
 * The writer no longer drops those rows, but the sessions frozen BEFORE the fix
 * stay frozen until their missing end is written once: that is this script.
 *
 * It runs ON THE SEAT THAT HOLDS THE TRANSCRIPTS (one run per machine). For
 * every Claude session of `~/.claude/projects` it asks the store where the
 * session's rows end, keeps the ones whose header is at least --min-lag-hours
 * ahead of their last row, and writes what follows the last stored row in the
 * transcript — in file order, numbered past the stored top. Nothing stored is
 * ever rewritten.
 *
 * --task ID asks for ONE session by name (#5266): the lag floor is skipped and
 * the transcript is compared with the store, so a session whose header is late
 * too (its header as old as its last stored row — e.g. the header and the rows
 * were refused together) is healed when the transcript runs past it. The floor
 * stays on the whole-seat scan, where it saves reading thousands of files.
 *
 * rx#6061 — the same measure pass reads each session's announced count
 * (`conversations.msg_count`) against the rows the store holds (`max(seq)+1`,
 * an index lookup — never a `count(*)`): a skeleton read through a window wrote
 * its own count there (2 162 announced for 46 099 rows, ai-01, 01/01). The
 * under-announced headers are listed in both modes and raised only with
 * --apply, whatever the frozen state of the session; a session whose end was
 * healed gets its header raised with it.
 *
 * DRY-RUN BY DEFAULT: it plans and prints counts, it writes nothing.
 *
 * --fill-gaps (#5303) is a second mode, for ONE session: the store holds the
 * session's rows but with INNER holes (a rejected batch: 500 seqs missing
 * between two stored rows), which the end heal cannot reach — its anchor is the
 * stored top, past the holes. For each hole the script proves the span against
 * the transcript: the stored rows just below and just above must sit exactly N
 * rows apart, uniquely, over the WHOLE transcript; then those N rows are
 * written at the hole's seqs. Zero or several such spans write nothing — the
 * store has no delete and no update, so a wrong row would stay forever.
 *
 * --fill-gaps also fills a MISSING HEAD (#5355): when the store's lowest seq is
 * above 0, every seq under it is unwritten. Those rows are written once the row
 * stored at that lowest seq is proven to be the transcript's entry at that same
 * position, with the stored rows above it matching there too; an edge at
 * another position, repeated, or contradicted above writes nothing.
 *
 * --fill-blocks (#5616) is a THIRD mode, and it is a MEASUREMENT: the store
 * can hold a session's rows WITHOUT its middle — the `seq`s are contiguous and
 * nothing looks missing, the session is only SHORTER than its transcript (a
 * windowed skeleton kept the head and the tail, #4352 g9). --fill-gaps cannot
 * see that form: it fills absent `seq`s, and there are none. --fill-blocks
 * plans WHERE the missing blocks would go: how many rows, what they carry, what
 * an insertion would renumber, and which blocks cannot be proven.
 *
 * WITHOUT --apply IT WRITES NOTHING: it prints the plan of the blocks. THE
 * WRITE IS ITS OWN DECISION (the coordinator's, 25/12: "yes, the missing blocks
 * are written back into the store") and a mode of its own: --fill-blocks
 * --apply --backup-file <path> writes ONE session in ONE transaction, after
 * saving the session's rows to <path> (refused if that file exists), the plan
 * recomputed on the locked rows inside the transaction — any refused block or
 * accounting gap other than 0 writes nothing —, a session touched in the last
 * 24 h refused, the rows above each block renumbered, and the whole task read
 * back and compared before COMMIT. The module is
 * services/unified-store/write-block-backfill.js (#5616). --apply without
 * --backup-file is refused (exit 2), and so is --fill-blocks without --task.
 *
 * Usage (from servers/roo-state-manager/, after `npm run build`):
 *   node scripts/heal-frozen-claude-sessions.mjs                      # dry-run, every session
 *   node scripts/heal-frozen-claude-sessions.mjs --apply              # live
 *   node scripts/heal-frozen-claude-sessions.mjs --apply --limit 20   # the 20 most frozen first
 *   node scripts/heal-frozen-claude-sessions.mjs --task claude-<project>--<sessionUuid>
 *   node scripts/heal-frozen-claude-sessions.mjs --min-lag-hours 1 --max-rows 50000
 *   node scripts/heal-frozen-claude-sessions.mjs --fill-gaps --task claude-<project>--<sessionUuid>
 *   node scripts/heal-frozen-claude-sessions.mjs --fill-blocks --task claude-<project>--<sessionUuid>
 *   node scripts/heal-frozen-claude-sessions.mjs --fill-blocks --apply --task claude-<project>--<sessionUuid> --backup-file <path>
 *
 * Bounded on purpose: --limit sessions per run, --max-rows rows per session
 * (per hole in --fill-gaps mode), and --max-duration-seconds for an unattended
 * launch (#5320). The bound is read before every measure round trip and before
 * every healed session — never inside one session's heal. A run that crosses
 * it says what it left (sessions not reached, sessions not healed) and exits 3.
 * Every statement-timeout cut writes one progress line on stderr.
 * Re-running continues from the new stored top.
 *
 * The store is asked 200 sessions at a time. A slice that meets the pool's
 * statement timeout is cut in two until the store answers (#5302): a slow
 * session no longer costs its 199 neighbours their measure, and no bound has
 * to be raised for this script. The run says how many slices it cut.
 *
 * The .env at servers/roo-state-manager/.env is auto-loaded (UNIFIED_STORE_*).
 * Prints counts and task ids only — never a message's content.
 *
 * Exit code: 0 when the run did what it was asked; 1 when it could not measure
 * the store (`error`, in either mode) or, LIVE only, when a requested heal did
 * not happen (`write-failed`, `ambiguous-anchor`; in --fill-gaps mode a hole
 * not filled — `write-failed`, `ambiguous-gap`, `gap-unaligned`,
 * `context-unproven`, `gap-too-large`); 2 when nothing was run (including --fill-gaps without the
 * --task it requires, and a --max-duration-seconds that is not a number of
 * seconds); 3 when the run crossed --max-duration-seconds — nothing failed,
 * some sessions may be unmeasured or unhealed, and a re-run continues.
 * #5611: an error that stops the end heal before its last session (a transport
 * drop the per-session handling did not catch) also exits 1 — its result block
 * says what the run finished and names the session that was in flight.
 */

import { resolveBuildDir } from './lib/resolve-build-dir.mjs';
import { readFileSync } from 'fs';
import { fileURLToPath, pathToFileURL } from 'url';
import path from 'path';

// --- .env loader (identical to backfill-unified-store-claude.mjs; only KEY=VALUE) ---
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

// --- arg parsing ---
const args = process.argv.slice(2);
const HELP = args.includes('--help') || args.includes('-h');
const APPLY = args.includes('--apply');
const readOpt = (flag) => {
  const i = args.indexOf(flag);
  return i !== -1 ? args[i + 1] : undefined;
};
const intOpt = (flag) => {
  const raw = readOpt(flag);
  const value = Number.parseInt(raw ?? '', 10);
  return Number.isFinite(value) && value >= 0 ? value : undefined;
};
const LIMIT = intOpt('--limit');
const MAX_ROWS = intOpt('--max-rows');
const MIN_LAG = Number.parseFloat(readOpt('--min-lag-hours') ?? '');
const MIN_LAG_HOURS = Number.isFinite(MIN_LAG) && MIN_LAG >= 0 ? MIN_LAG : undefined;
const TASK = readOpt('--task');
// #5320 — a bound on the run for unattended launches (seconds): the run stops
// cleanly at the bound and says how many sessions it never reached. A value
// that is not a number of seconds is REFUSED below (exit 2): read as "no
// bound", it would silently remove the bound an unattended launch was given.
const MAX_DURATION_RAW = readOpt('--max-duration-seconds');
const MAX_DURATION_S = MAX_DURATION_RAW === undefined ? undefined : Number.parseFloat(MAX_DURATION_RAW);
const MAX_DURATION_INVALID = args.includes('--max-duration-seconds')
  && !(MAX_DURATION_RAW !== undefined && MAX_DURATION_RAW.trim() !== '' && Number.isFinite(MAX_DURATION_S) && MAX_DURATION_S >= 0);
// #5303 — the second mode: fill the INNER holes of one session's rows.
const FILL_GAPS = args.includes('--fill-gaps');
// #5616 — the third mode: MEASURE where the missing blocks of one session
// would go, and — with --apply and a --backup-file — WRITE them, one session
// in one transaction (write-block-backfill.js).
const FILL_BLOCKS = args.includes('--fill-blocks');
// #5616 — where the session's rows are saved BEFORE the first write of a
// --fill-blocks --apply run (created exclusively: never overwritten).
const BACKUP_FILE = readOpt('--backup-file');

if (HELP) {
  console.log(`Usage: node scripts/heal-frozen-claude-sessions.mjs [--apply] [--limit N] [--max-rows N] [--min-lag-hours H] [--task ID] [--max-duration-seconds S] [--fill-gaps] [--fill-blocks] [--backup-file PATH] [--help]

                DRY-RUN by default: plans and prints counts, writes nothing.
  --apply            Write the planned rows into the unified store.
  --limit N          At most N sessions this run (the most frozen first).
  --max-rows N       At most N rows per session (default 100000); in
                     --fill-gaps mode, per hole; in --fill-blocks --apply mode,
                     the cap on the rows ONE write may insert (default 1000 —
                     a big session is a deliberate choice: the run is refused
                     above the cap).
  --min-lag-hours H  Only sessions whose header is at least H hours ahead of
                     their last stored row (default 24). Not applied to a task
                     asked for by name with --task.
  --task ID          One session only (claude-<project>--<sessionUuid>): the
                     lag floor is skipped, the transcript is compared with the
                     store whatever its header says.
  --max-duration-seconds S
                     Stop cleanly after S seconds. The bound is read before
                     every measure round trip and before every healed session,
                     never inside one session's heal. A run that crosses it
                     says how many sessions it did not reach or heal, and
                     exits 3. NOT applied in --fill-gaps and --fill-blocks modes
                     (one session, one measurement).
  --fill-gaps        Fill the INNER holes of the store's rows for --task: the
                     seqs a rejected batch left missing between two stored rows
                     (the end heal cannot reach them). REQUIRES --task. Each
                     hole is filled only when the transcript proves the span
                     exactly N rows, uniquely, over the whole file. A missing
                     HEAD (the store's lowest seq above 0, #5355) is filled the
                     same way, proven by the row stored at that seq being the
                     transcript's entry at that position.
  --fill-blocks      MEASURE the missing BLOCKS of one session (#5616): the
                     store holds its rows without its middle, and the seqs are
                     contiguous, so --fill-gaps cannot see the form. Prints how
                     many blocks there are, how many rows they hold, what those
                     rows carry, what an insertion would renumber, and which
                     blocks cannot be proven. REQUIRES --task. DRY RUN unless
                     --apply: with --apply and --backup-file it WRITES the
                     blocks of that one session, in one transaction, after
                     saving the session's rows to the backup file and
                     recomputing the plan on the locked rows. Any refused
                     block, any accounting gap, a session touched in the last
                     24 h: nothing is written.
  --backup-file PATH Where the session's rows are saved (one JSON line each)
                     before the first write of --fill-blocks --apply. REQUIRED
                     with --fill-blocks --apply; the file is never overwritten.
  --help             Show this help.

Runs on the seat that holds the transcripts. Requires a fresh build ("npm run build").
Loads .env automatically. Re-running continues from the new stored top.`);
  process.exit(0);
}

// --fill-gaps is a one-session proof: without --task there is no span to prove.
if (FILL_GAPS && !TASK) {
  console.error('--fill-gaps fills the holes of ONE session: --task is required (claude-<project>--<sessionUuid>). Nothing was done.');
  process.exit(2);
}
// #5616 — --fill-blocks --apply writes, and it writes only what it can restore
// row by row: the session's rows are saved to --backup-file BEFORE the first
// write. Without that path the run is refused, not run unguarded.
if (FILL_BLOCKS && APPLY && (!BACKUP_FILE || BACKUP_FILE.trim() === '')) {
  console.error('--fill-blocks --apply writes the missing blocks: --backup-file <path> is required (the session\'s rows are saved there before the first write). Nothing was done.');
  process.exit(2);
}
// A flag that swallows the next flag as its value would save the rows to a
// file named after a flag: refused, not guessed.
if (BACKUP_FILE !== undefined && BACKUP_FILE.trim().startsWith('--')) {
  console.error(`--backup-file takes a path, not the flag "${BACKUP_FILE}" — nothing was done.`);
  process.exit(2);
}
if (FILL_BLOCKS && FILL_GAPS) {
  console.error('--fill-blocks and --fill-gaps are two different forms: pick one. Nothing was done.');
  process.exit(2);
}
if (FILL_BLOCKS && !TASK) {
  console.error('--fill-blocks measures ONE session: --task is required (claude-<project>--<sessionUuid>). Nothing was done.');
  process.exit(2);
}
// A bound that is not a number of seconds (or is negative) is refused before
// anything runs: taken as "no bound", it would silently leave an unattended
// launch without the bound it was given.
if (MAX_DURATION_INVALID) {
  console.error(`--max-duration-seconds takes a number of seconds (0 or more), not "${MAX_DURATION_RAW ?? ''}" — nothing was done.`);
  process.exit(2);
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RSM_ROOT = path.resolve(__dirname, '..'); // servers/roo-state-manager/
const envLoaded = loadEnv(path.join(RSM_ROOT, '.env'));

// Dynamic imports against the compiled build (vintage-aware via resolveBuildDir).
const buildUrl = (rel) => pathToFileURL(path.join(resolveBuildDir(RSM_ROOT), rel)).href;
const [{ ClaudeStorageDetector }, { healFrozenSessions, fillSeqGaps }, { getUnifiedStoreWriter }] = await Promise.all([
  import(buildUrl('utils/claude-storage-detector.js')),
  import(buildUrl('services/unified-store/heal-frozen-ends.js')),
  import(buildUrl('services/unified-store/writer-factory.js')),
]);

const writer = getUnifiedStoreWriter();
const writerKind = writer.constructor?.name ?? 'unknown';
const liveWriter = writerKind !== 'NullUnifiedStoreWriter';

console.log('=== Unified Store — heal of the frozen Claude session ends (#5266) ===');
console.log(`Mode: ${APPLY ? (liveWriter ? 'LIVE (--apply)' : 'NO-OP (the env gate is off: UNIFIED_STORE_DUAL_WRITE / UNIFIED_STORE_PG_URL)') : 'DRY RUN (nothing is written)'}`);
console.log(`.env: ${envLoaded ? 'loaded' : 'not found'} (${path.join(RSM_ROOT, '.env')})`);
console.log(`Writer: ${writerKind}`);
if (LIMIT !== undefined) console.log(`Limit: ${LIMIT} sessions`);
if (MAX_ROWS !== undefined) console.log(`Max rows per session: ${MAX_ROWS}`);
if (MAX_DURATION_S !== undefined) {
  // --fill-gaps is one session, proven whole: that mode never reaches the run
  // the bound applies to, and says so instead of listing an active bound.
  console.log(FILL_GAPS
    ? `Max duration: ${MAX_DURATION_S} s — NOT applied in --fill-gaps mode`
    : FILL_BLOCKS
      ? `Max duration: ${MAX_DURATION_S} s — NOT applied in --fill-blocks mode`
      : `Max duration: ${MAX_DURATION_S} s`);
}
console.log(`Min lag: ${MIN_LAG_HOURS ?? 24} h`);
if (TASK) console.log(`Task: ${TASK}`);
console.log('');

if (!liveWriter) {
  console.error('The store cannot be measured on this seat (no PG half): nothing was done.');
  process.exit(2);
}
if (APPLY) {
  console.log(FILL_GAPS
    ? '⚠️  LIVE mode — the proven inner holes of this session WILL be written into the unified store.'
    : FILL_BLOCKS
      ? '⚠️  LIVE mode — the planned blocks of this ONE session WILL be written into the unified store (one transaction, backup first).'
      : '⚠️  LIVE mode — the missing end of the frozen sessions WILL be written into the unified store.');
}

// This seat's Claude sessions: the live scan's per-session taskId and its transcript.
const { readdir } = await import('fs/promises');
const locations = await ClaudeStorageDetector.detectStorageLocations();
const transcripts = new Map(); // taskId → transcript path
const seenProjects = new Set();
for (const location of locations) {
  if (seenProjects.has(location.projectPath)) continue;
  seenProjects.add(location.projectPath);
  let files;
  try {
    files = (await readdir(location.projectPath)).filter((f) => f.endsWith('.jsonl'));
  } catch {
    continue; // unreadable project dir
  }
  const projectBasename = path.basename(location.projectPath);
  for (const file of files) {
    const sessionUuid = file.replace('.jsonl', '');
    transcripts.set(`claude-${projectBasename}--${sessionUuid}`, path.join(location.projectPath, file));
  }
}

let taskIds = [...transcripts.keys()];
if (TASK) {
  if (!transcripts.has(TASK)) {
    console.error(`Task ${TASK} has no transcript on this seat. Nothing was done.`);
    process.exit(2);
  }
  taskIds = [TASK];
}
console.log(`Claude sessions on this seat: ${taskIds.length}`);
console.log('');

if (FILL_BLOCKS) {
  if (APPLY) {
    // #5616 — LIVE: write the missing blocks of ONE session, in ONE
    // transaction. The module locks the rows, recomputes the plan on them,
    // saves the session's rows to the backup file first, refuses a session
    // touched in the last 24 h, renumbers and verifies before COMMIT.
    const { writeBlockBackfill } = await import(buildUrl('services/unified-store/write-block-backfill.js'));
    const result = await writeBlockBackfill(TASK, {
      connectionString: process.env.UNIFIED_STORE_PG_URL,
      transcriptPath: transcripts.get(TASK) ?? null,
      backupPath: BACKUP_FILE,
      // The cap on the rows of ONE write (the module's default is 1000):
      // a big session is a deliberate choice, so the operator raises it.
      maxRows: MAX_ROWS,
    });
    console.log('=== Block write (#5616) — LIVE, one session, one transaction ===');
    console.log(`  task:            ${result.taskId}`);
    console.log(`  status:          ${result.status}`);
    if (result.reason) console.log(`  reason:          ${result.reason}`);
    console.log(`  store rows:      ${result.storeRows}`);
    console.log(`  transcript rows: ${result.transcriptRows}`);
    console.log(`  blocks written:  ${result.plannedBlocks}`);
    console.log(`  rows inserted:   ${result.rowsInserted}`);
    console.log(`  renumbered rows: ${result.renumberedRows}`);
    console.log(`  backup:          ${result.backupPath ? `${result.backupPath} (${result.backupRows} rows)` : 'none written'}`);
    console.log('');
    if (result.status === 'written') {
      console.log('LIVE write COMMITTED — the rows read back as planned (exit 0).');
      process.exit(0);
    }
    if (result.status === 'nothing-to-do') {
      console.log('Nothing to do — 0 rows written (exit 0).');
      process.exit(0);
    }
    console.log(`LIVE write ${String(result.status).toUpperCase()} — nothing was written (exit 1).`);
    process.exit(1);
  }
  // #5616 — DRY RUN: MEASURE the missing blocks of ONE session. Nothing is
  // written here: the write only runs behind --apply, above.
  const { getUnifiedStoreReader } = await import(buildUrl('services/unified-store/reader-factory.js'));
  const { planBlockBackfill } = await import(buildUrl('services/unified-store/plan-block-backfill.js'));

  const ranges = await writer.readMessageRanges([TASK]);
  const range = ranges.find((r) => r.task_id === TASK) ?? ranges[0] ?? null;
  if (!range) {
    console.error(`The store holds no row for ${TASK}: there is nothing to plan. Nothing was done.`);
    process.exit(2);
  }
  const gaps = await writer.readMessageSeqGaps(TASK);
  const reader = getUnifiedStoreReader();
  if (reader.constructor?.name === 'NullUnifiedStoreReader') {
    console.error('The store cannot be read on this seat (no PG half): nothing was measured.');
    process.exit(2);
  }
  await reader.init();
  let report;
  try {
    report = await planBlockBackfill(TASK, {
      store: reader,
      range,
      gaps,
      transcriptPath: transcripts.get(TASK) ?? null,
    });
  } finally {
    await reader.close();
  }

  const kindsLine = (k) =>
    `text=${k.text} tool-result=${k['tool-result']} tool-call=${k['tool-call']} harness=${k.harness} empty=${k.empty}`;
  console.log('=== Block plan (#5616) — DRY RUN, nothing was written ===');
  console.log(`  task:                     ${report.taskId}`);
  console.log(`  status:                   ${report.status}`);
  console.log(`  store rows:               ${report.storeRows}`);
  console.log(`  transcript rows:          ${report.transcriptRows}`);
  console.log(`  missing rows:             ${report.missingRows}   (the transcript holds them, the store does not)`);
  console.log(`  store-only rows:          ${report.storeOnlyRows}`);
  console.log(`  same row, another text:   ${report.contentDiffers}   (${report.contentDiffersByLength} decided by length)`);
  console.log(`    the transcript carries less text: ${report.differsShorter}, more: ${report.differsLonger}, the same length: ${report.differsSameLength}`);
  console.log(`  rows held in another order: ${report.orderDiffers}`);
  console.log(`  stored rows without a twin: ${report.storeOnlyUnplaced}`);
  console.log(`  accounting gap:           ${report.accountingGap}`);
  console.log(`  blocks:                   ${report.plannedBlocks} planned, ${report.refusedBlocks} refused, ${report.tailRows} tail rows`);
  console.log(`  rows to insert:           ${report.rowsToInsert}`);
  console.log(`  renumbering:              ${report.renumberRows} stored rows above the lowest block (sum over the blocks: ${report.renumberTotal})`);
  console.log(`  missing rows:             ${kindsLine(report.kinds)}`);
  console.log(`  planned rows:             ${kindsLine(report.plannedKinds)}`);
  console.log(`  refused rows:             ${report.refusedRows}`);
  if (report.refusedBlocks > 0) {
    const byReason = Object.entries(report.refusedByRefusal)
      .filter(([, count]) => count > 0)
      .map(([reason, count]) => `${reason}=${count}`)
      .join('  ');
    console.log(`  refused, by reason:       ${byReason}`);
  }
  if (report.skippedLines !== undefined) console.log(`  skipped lines:            ${report.skippedLines}`);
  if (report.error) console.log(`  error:                    ${report.error}`);
  const blocks = report.blocks;
  if (blocks.length) {
    console.log('');
    console.log('  per block (after seq, before seq, rows, renumbered, kinds):');
    for (const block of blocks) {
      const kinds = kindsLine(block.kinds);
      const weak = block.weakAnchor ? ' weak-anchor' : '';
      console.log(
        `    after ${block.afterSeq} -> before ${block.beforeSeq}  ${block.status}  rows=${block.rows}  renumber=${block.renumberRows}  ${kinds}${weak}` +
          (block.reason ? `\n      ${block.reason}` : '')
      );
    }
  }
  if (report.weakPairs.length) {
    console.log('');
    console.log('  same row, another text (store seq / transcript row, lengths, candidates):');
    for (const pair of report.weakPairs) {
      const how = pair.byLength ? 'decided by length' : 'unique instant';
      console.log(
        `    store ${pair.store} / transcript ${pair.transcript}  store ${pair.storeLength} chars, transcript ${pair.transcriptLength} chars  (${how}; candidates ${pair.candidatesStore}/${pair.candidatesTranscript})`
      );
    }
  }
  console.log('');
  if (report.status === 'error') {
    console.log('DRY RUN FAILED (exit 1) — the plan could not be proven, nothing was written.');
    process.exit(1);
  }
  console.log('DRY RUN complete — 0 rows written. To write this plan: --fill-blocks --apply --task <ID> --backup-file <path> (#5616).');
  process.exit(0);
}

if (FILL_GAPS) {
  // #5303 — one session's inner holes, proven against its own transcript.
  const report = await fillSeqGaps(TASK, {
    writer,
    transcriptPath: transcripts.get(TASK) ?? null,
    apply: APPLY,
    maxRows: MAX_ROWS,
  });
  console.log('=== Result ===');
  console.log(`  task:               ${report.taskId}`);
  console.log(`  status:             ${report.status}`);
  console.log(`  holes (incl. head): ${report.gaps.length}`);
  console.log(`  rows planned:       ${report.rowsPlanned}`);
  if (APPLY) console.log(`  rows written:       ${report.rowsLanded}`);
  if (report.skippedLines !== undefined) console.log(`  skipped lines:      ${report.skippedLines}`);
  if (report.error) console.log(`  error:              ${report.error}`);
  if (report.gaps.length) {
    console.log('');
    console.log('  per hole (seqs, status, rows planned, rows landed):');
    for (const gap of report.gaps) {
      const landed = gap.rowsLanded !== undefined ? ` landed=${gap.rowsLanded}` : '';
      const error = gap.error ? ` — ${gap.error}` : '';
      console.log(`    ${gap.from}..${gap.to}  ${gap.status}  planned=${gap.rowsPlanned}${landed}${error}`);
    }
  }
  // The same exit style as the end heal: `error` fails in EITHER mode; LIVE
  // only, a requested fill that did not happen (`partial`) fails too. A dry-run
  // writes nothing on purpose: it reports those in the holes and exits 0.
  const failed = report.status === 'error' || (APPLY && report.status === 'partial');
  console.log('');
  if (failed) {
    console.log(`${APPLY ? 'LIVE' : 'DRY RUN'} fill-gaps FAILED for part of the run (exit 1) — see the per-hole lines above.`);
  } else if (!APPLY) {
    console.log('DRY RUN complete — 0 rows written. Re-run with --apply to write the planned rows.');
  } else {
    console.log('LIVE fill-gaps complete. Re-run scripts/pg/probe-frozen-session-ends.mjs to measure the frozen ends.');
  }
  process.exit(failed ? 1 : 0);
}

// #5611 — the reports the run finished, kept as they arrive: an error that
// stops the end heal before its last session must still leave its result
// block — in LIVE mode it is the only record of what was written.
// healFrozenSessions only returns its reports when it ends.
const finished = [];
let inFlight = null;
// One per-session line, the format the result block prints.
const sessionLine = (report) => {
  const after = report.rowsAfter !== undefined ? ` → ${report.rowsAfter}` : '';
  const error = report.error ? ` — ${report.error}` : '';
  const skipped = report.skippedLines !== undefined ? `  skippedLines=${report.skippedLines}` : '';
  const spares = report.spareCopyRows > 0 ? `  spareCopies=${report.spareCopyRows}` : '';
  return `    ${report.taskId}  ${report.status}  ${report.rowsBefore}${after}  displaced=${report.displacedRows}${spares}${skipped}${error}`;
};
const stopRun = (err) => {
  const reason = err?.reason ?? err;
  const byStatus = {};
  let rowsPlanned = 0;
  let rowsWritten = 0;
  for (const report of finished) {
    byStatus[report.status] = (byStatus[report.status] ?? 0) + 1;
    rowsPlanned += report.rowsPlanned ?? 0;
    rowsWritten += report.rowsLanded ?? 0;
  }
  console.log('=== Result ===');
  console.log(`  stopped by:         ${reason instanceof Error ? reason.message : String(reason)}`);
  // Not "sessions processed": that count in the normal block is the heal loop's
  // own. Here it is every report emitted so far — healed, failed to measure, or
  // left out with a reason under --task — and the sessions never reached are unknown.
  console.log(`  sessions reported:  ${finished.length} — every session the run gave a result for (healed or with a reason); the sessions it never reached are unknown`);
  for (const [status, count] of Object.entries(byStatus)) {
    if (count > 0) console.log(`    ${status.padEnd(17)} ${count}`);
  }
  console.log(`  rows planned:       ${rowsPlanned}`);
  if (APPLY) console.log(`  rows written:       ${rowsWritten}`);
  if (inFlight) console.log(`  session in flight:  ${inFlight} — its outcome is unknown; a re-run measures it against the new stored top`);
  if (finished.length) {
    console.log('');
    console.log('  per session (task id, status, rows before → after, displaced rows):');
    for (const report of finished) console.log(sessionLine(report));
  }
  console.log('');
  console.log(`${APPLY ? 'LIVE heal' : 'DRY RUN'} STOPPED before its end (exit 1) — what the run processed is above; a re-run continues from the new stored top.`);
  // The stack stays on stderr: the block says what the run did, not where it was thrown.
  console.error(reason instanceof Error ? (reason.stack ?? reason.message) : String(reason));
  process.exit(1);
};
// A client 'error' emitted with no listener (pg on a checked-out client, #5611)
// arrives here as an uncaught exception; a rejection escaping the call below
// arrives through the catch. Both stop the run with the same result block.
process.on('uncaughtException', stopRun);
let outcome;
try {
  outcome = await healFrozenSessions({
    writer,
    taskIds,
    // The in-flight session at a stop: healFrozenSessions asks for the
    // transcript right before it starts healing that session.
    resolveTranscript: (taskId) => {
      inFlight = taskId;
      return transcripts.get(taskId) ?? null;
    },
    apply: APPLY,
    minLagHours: MIN_LAG_HOURS,
    limit: LIMIT,
    maxRowsPerSession: MAX_ROWS,
    // #5320 — an unattended launch gets a bound; the run stops cleanly at it.
    maxDurationMs: MAX_DURATION_S !== undefined ? MAX_DURATION_S * 1000 : undefined,
    // One session asked for by name never ends in silence: when the run leaves it
    // out, the report says why (not in the store, not frozen, epoch artefact).
    explainSkipped: Boolean(TASK),
    // #5266 — a task asked for by name skips the lag floor: a session whose
    // header is late too is compared with the store, not answered `not-frozen`.
    explicitTasks: Boolean(TASK),
    onReport: (report) => {
      finished.push(report);
      if (inFlight === report.taskId) inFlight = null;
    },
  });
} catch (err) {
  stopRun(err);
}
const { reports, totals } = outcome;

console.log('=== Result ===');
console.log(`  sessions measured:  ${totals.scanned}`);
console.log(`  sessions processed: ${totals.processed}`);
const failedWrites = totals.byStatus['write-failed'] ?? 0;
const ambiguousAnchors = totals.byStatus['ambiguous-anchor'] ?? 0;
// #5302: measure slices a statement timeout cut in two. Said when it happened:
// the cuts are what let the run measure every session under the seat's bound.
const slicesSplit = totals.slicesSplit ?? 0;
for (const [status, count] of Object.entries(totals.byStatus)) {
  if (count > 0) console.log(`    ${status.padEnd(17)} ${count}`);
}
if (ambiguousAnchors > 0) {
  // #5645 / ms#2249: several matches are no longer refused by themselves — the
  // anchor is the n-th match, by the number of copies the STORE holds. What is
  // refused: fewer matches than stored copies (a copy the transcript does not
  // carry), or several rows sharing the top's ts and role and none its content.
  console.log('    (ambiguous-anchor: no row of the transcript is provably the stored top — fewer matches than the copies the store holds, a copy the store cannot prove to be the boundary (the rows from the first copy to the n-th are not the rows it holds under its top), or several rows matching its ts and role alone. The boundary is unknown, nothing was written past it)');
}
if (totals.epochArtifacts > 0) {
  console.log(`  epoch artefacts:    ${totals.epochArtifacts} (lag over 3 650 days — a timestamp read in the wrong unit, left out)`);
}
if (slicesSplit > 0) {
  console.log(`  slices cut:         ${slicesSplit} (measure slices over the statement timeout, cut in two until the store answered)`);
}
// #5320: what the bound left — the store was never asked about the first
// count, and never wrote the second. Unknown or undone, never "not frozen".
if (totals.notReached > 0) {
  console.log(`  sessions not reached: ${totals.notReached} (stopped at the --max-duration-seconds bound — a re-run measures them)`);
}
if (totals.notHealed > 0) {
  console.log(`  sessions not healed:  ${totals.notHealed} (measured frozen, stopped at the --max-duration-seconds bound — a re-run heals them from the new stored top)`);
}
console.log(`  rows planned:       ${totals.rowsPlanned}`);
if (APPLY) console.log(`  rows written:       ${totals.rowsWritten}`);
// rx#6061 — the headers announcing fewer messages than the store holds (the
// count of a skeleton read through a window, #4352 g9): measured in both
// modes, raised only LIVE, whatever the frozen state of the session.
const headersUnderAnnounced = totals.headersUnderAnnounced ?? [];
if (headersUnderAnnounced.length > 0) {
  console.log(`  headers under-announced: ${headersUnderAnnounced.length} (msg_count below the rows the store holds)`);
  if (APPLY) console.log(`  headers raised:     ${totals.headersRaised ?? 0}`);
  console.log('');
  console.log('  per header (task id, announced → stored):');
  for (const header of headersUnderAnnounced) {
    console.log(`    ${header.taskId}  ${header.announced ?? 'null'} → ${header.stored}`);
  }
}
if (reports.length) {
  console.log('');
  console.log('  per session (task id, status, rows before → after, displaced rows):');
  for (const report of reports) console.log(sessionLine(report));
}
// Exit non-zero when the run failed, so a caller (operator, cron) notices:
//   - `error` in EITHER mode — a run that could not measure the store says
//     nothing about what an --apply would write, and "nothing to heal" is the
//     wrong reading of it (#5266 review: a dry-run used to exit 0 here);
//   - LIVE only, a requested heal that did not happen — a write that did not
//     reach the store, or an anchor too ambiguous to write past. A dry-run
//     writes nothing on purpose: it reports those in the counts and exits 0.
const failed = totals.byStatus.error > 0 || (APPLY && (failedWrites > 0 || ambiguousAnchors > 0));
// #5320: a run that crossed its bound is not a finished run. Its own exit code
// — a scheduler tells it from a failure (1) and from a complete run (0). A
// failure comes first: it is the more important fact about the run.
const crossedBound = totals.stoppedByDeadline === true;

// The last line agrees with the exit code (review of e75ac25a: a LIVE run that
// exited 1 still printed "heal complete"; review of ms#2189: a run that
// crossed its bound still printed it).
console.log('');
if (failed) {
  console.log(`${APPLY ? 'LIVE' : 'DRY RUN'} heal FAILED for part of the run (exit 1) — see the per-session lines above.`);
} else if (crossedBound) {
  // Exact in every case: the bound can also be crossed during the LAST unit,
  // when every session was reached and healed and the run only ran long.
  const left = totals.notReached + totals.notHealed;
  console.log(`${APPLY ? 'LIVE heal' : 'DRY RUN'} crossed the --max-duration-seconds bound (exit 3) — ${totals.notReached} session(s) not reached, ${totals.notHealed} not healed.`
    + (left > 0 ? ' A re-run continues from the new stored top.' : ' Every session was reached and healed: the run only ran long.'));
} else if (!APPLY) {
  console.log('DRY RUN complete — 0 rows written. Re-run with --apply to write the planned rows.');
} else {
  console.log('LIVE heal complete. Re-run scripts/pg/probe-frozen-session-ends.mjs to measure the frozen ends.');
}

process.exit(failed ? 1 : crossedBound ? 3 : 0);
