#!/usr/bin/env node
/**
 * #4131 grain G-C, site 4 helper — listener escalation append on the MACHINE
 * dashboard, through the same dual-write (GDrive + PG journal) the MCP tool
 * uses. Replaces the listener's direct `Write-MachineDashboardMessage` GDrive
 * file write.
 *
 * WHY: the escalation (#3761 remedy 2, definitive-skip WARN) is currently a
 * raw append into `machine-<id>.md` — a second, drifting implementation of
 * the dashboard file format (counter bump, pluralisation, seed header). This
 * CLI routes the write through the served build's own serialization and the
 * store's dual-write, so an escalation is a first-class intercom message in
 * PG from the moment it is posted.
 *
 * Surface = the #3761 escalation contract, imposed BY CONSTRUCTION:
 *   - there is NO --type option on the escalation mode (passing --type is a
 *     usage error); the key is `machine-<id>`;
 *   - content must be [TAG]-prefixed and the tag must not be ERROR
 *     (machine dashboards escalate WARN-class events only);
 *   - author is `<machine>|listener`, msg id `<machine>:listener:ic-…`
 *     (parity with the previous format).
 *
 * #4090 additive fleet surface (user RX107, 19/10): `--dashboard
 * global|workspace:<name>` posts through the SAME dual-write path with a
 * REQUIRED stable `--message-id` (a re-post with the same id is a no-op) and
 * `--author-workspace` for the emitter's lane. [ERROR] is allowed there —
 * watchdog DOWN alerts legitimately carry it. The escalation contract above
 * is untouched and remains the default mode.
 *
 * Review contract (ms#1425 CHANGES_REQUESTED, 3 items — 14/10):
 *   1. APPEND LOCK, fail-open: the read→fold→write runs under
 *      `acquireAppendLock` (cross-process: PG row + tmpdir), mirroring the
 *      cross-post path. #3761 escalations must never be dropped, so a lock
 *      we could not acquire does NOT abort: the write proceeds unserialized
 *      and the JSON output carries `unserialized: true`. The write half is
 *      BOUNDED (`UNIFIED_STORE_DASHBOARD_GDRIVE_WRITE_TIMEOUT_MS`, default
 *      30 s, read at call time — same convention as the G-B lot 1 bounds)
 *      so lock detention cannot be indefinite (07/10 class).
 *      Re-review on #4915 (po-2028 04:48Z pt 2, po-2024 05:00Z addendum):
 *      the PG-first attempt runs BETWEEN the base read and the file rewrite
 *      and can outlive the lock TTL (30 s, never renewed). After a failed
 *      attempt the fallback RE-TAKES the lock and re-reads its base before
 *      rewriting — a concurrent append that landed meanwhile is not erased.
 *   2. #3782: the base state comes from `readDashboardFile` — the choke
 *      point that makes a retired (merged-away) key invisible in BOTH
 *      halves. The first head called `readDashboardFromPg` directly, which
 *      would resurrect a retired machine key.
 *   3. `pgSynced` is decided by `dualWriteDashboardSyncChecked` — the void
 *      `dualWriteDashboardSync` swallows its errors, so a boolean derived
 *      from "it didn't throw" was structurally always true.
 *
 * PG-primary gate (#4915 — Phase D #4131): the CLI follows the SAME gate as
 * the MCP tool (`writeDashboardFile`, dashboard.ts). When
 * `isDashboardPgPrimary()` is true, PG is written FIRST (checked variant) and
 * the GDrive file is only a bounded mirror stamped `mirrorExportAt` — the
 * Phase D instrument counts a stamped file as an export, an unstamped one as
 * a residual write. When the gate is closed the file-first path is
 * byte-for-byte unchanged (no stamp). When PG fails, the file-first path
 * re-takes the lock and re-reads its base first (that attempt may have
 * outlived the lock TTL), then writes as before (no stamp): a #3761
 * escalation is never lost.
 *
 * Review ms#1919 (ai-01, 25/11 — two ways to lose an append that exists ONLY
 * in the file, i.e. one whose own PG attempt failed). The cause of both:
 * `readDashboardFile` answers from PG as soon as the key has a readable row
 * there, so a file-only append is invisible to it, and the CLI rewrites the
 * WHOLE file. The file half is therefore also read directly (`readFileHalf`),
 * under the re-taken lock, right before any file write:
 *   1. fallback after a PG failure — the messages present only in the file
 *      are folded into the re-read base (`withFileOnlyMessages`), so the
 *      rewrite keeps them and the post-write PG sync carries them to PG. The
 *      retirement guard is untouched: a key `readDashboardFile` does not
 *      answer for (retired, #3782) is never rebuilt from its file.
 *   2. PG success — the attempt can be LATE (past the lock TTL). A mirror
 *      written from the pre-attempt base would erase a file-only append and
 *      stamp the result as an export of PG. The lock is re-taken on success
 *      too; the mirror is written only when it is known not to drop
 *      anything: not written (and not stamped) when the lock could not be
 *      re-taken, when the file half could not be read, or when the file
 *      carries a message absent from the written state. `gdriveSkipped: true`
 *      says so in the JSON (nominal: PG holds the message), stderr says why.
 * The gate-closed path reads nothing more and is unchanged.
 *
 * Pre-review ms#1919 (ai-01, 26/11 04:03Z — two constats on the head above):
 *   1. PG success, key ABSENT at the first read: the file half used to be
 *      skipped entirely (`liveKey ? read : nothing`), so a key PG does not
 *      answer for but whose file exists was mirrored from a ONE-message
 *      state — the file's own content erased. The file half is now read on
 *      that path too, for the freshness comparison only: nothing is folded
 *      (the retirement guard keeps the last word on what a retired key
 *      holds), the mirror is simply not written when the file carries a
 *      message the written state lacks.
 *   2. PG failure AND the file half unreadable: the CLI cannot know what the
 *      file holds, so it REFUSES the whole-file rewrite instead of blind-
 *      overwriting another lane's only copy. The escalation is not dropped:
 *      it is held on the PG half by a second bounded attempt. When that
 *      attempt fails too, nothing holds the message — exit 1 with the named
 *      reasons, which is the honest signal (a silent rewrite that erases
 *      someone else's append is the worse failure).
 * The gate-closed path reads nothing more and is unchanged.
 *
 * Tier-2 review ms#1919 (ai-01, 26/11 15:59Z — the two formal blockers):
 *   1. PG success, a STATUS update lands during the attempt: it writes no
 *      message, so the file-only comparison could not see it, and the mirror
 *      rendered the PRE-attempt status over the newer one, then stamped the
 *      result `mirrorExportAt`. The mirror is now also skipped when the file
 *      carries a status that differs from the base's and is not older than it
 *      (`fileStatusSupersedes`). A file merely BEHIND PG — the ordinary state
 *      of a mirror between two exports — is still mirrored.
 *   2. PG failure, the re-read answers null: the base used to be emptied
 *      without looking at the file. A file that exists is now read, and only a
 *      CONFIRMED retirement (active mark, #3782) ignores it. Anything else —
 *      the mark lookup fails open, so "not confirmed" includes an unreachable
 *      store — is an undetermined base: the rewrite is refused through the
 *      same branch as an unreadable half (message held in PG, file untouched,
 *      `fileRewriteSkipped` carries the reason). No file at all keeps the
 *      pre-existing behaviour: the empty base is the true one.
 * The gate-closed path reads nothing more and is unchanged.
 *
 * Re-review ms#1946 (ai-01, 27/11 — the carry, and its own blind spot):
 *   Blocker 1 above only PRESERVED the file's newer status: it was skipped, not
 *   reported, so PG kept the old one and the two halves diverged for good. The
 *   status is now CARRIED — a second checked sync of the same payload sends the
 *   file's status to PG — and only then is the lock re-taken and the question
 *   asked again. That second check must NOT measure "newer" against `carried`'s
 *   stamp: `carried.lastModified` is our own message's `nowIso`, so a third
 *   status landing during the carry with an EARLIER stamp — a seat whose clock
 *   is behind — would read as "behind PG" and be rendered over. It is compared
 *   with the status we carried, undated: any dated, non-empty file status that
 *   DIFFERS from it objects, an unchanged one does not, and the mirror is
 *   written only when no objection survives the carry.
 *
 * Mirror writer (#4596 — RX169 option a). The file a PG success writes is an
 * EXPORT of PG, and one Drive item takes ONE publisher:
 * `ROOSYNC_DASHBOARD_MIRROR_WRITER` (default `myia-ai-01`, `*` = every seat,
 * read at call time). On a seat the variable does not name, the success path
 * writes NO file and answers `gdriveSkipped: true` + `gdriveSkippedReason`
 * (exit 0: PG holds the message) — decided before the file half is read. The
 * verdict comes from the served build (`dashboard-mirror-writer.js`), the
 * module the reconcile daemon uses too, so the CLI and the daemon can never
 * disagree on who publishes. The REASON of that refusal is the served
 * module's word too (`MIRROR_SKIP_REASON_NOT_DESIGNATED`) — the one the MCP
 * tool reports — so the two surfaces cannot spell one verdict two ways.
 * A vintage without that module (pre-#4596) keeps
 * the previous behaviour: the mirror is written. NOT guarded, on purpose: the
 * gate-closed path and the PG-failure fallback (the file is then the only
 * surface). `gdriveSkippedReason` names why a MIRROR was skipped; the refused
 * rewrite (PG failed and the file half cannot be checked) names its own reason
 * in `fileRewriteSkipped`.
 *
 * PG-primary gate — the marker (ai-01, 28/11, follow-up on this issue). The
 * gate is DATA-gated by default: `isDashboardPgPrimaryEnabled()` resolves it
 * from the dashboard backfill's completeness marker in PG (`pg-read-gates.ts`),
 * and that marker is resolved ASYNCHRONOUSLY (`pg-backfill-marker.ts`): a
 * process that never warms the cache reads `unknown`, which the gate treats
 * as CLOSED. The MCP host warms it at startup (`tools/registry.ts`) and the
 * send CLI warms it before it decides (`scripts/send-roosync-message.mjs`) —
 * the append CLI did not, so it resolved the gate DIFFERENTLY from the tool
 * it must follow. Measured on ai-01 (28/11): the store's marker IS complete
 * (the gate reads true once warmed) but the CLI read it false and kept
 * writing the G: file first, unstamped — the listener posts stayed
 * "residual writes" for the Phase D instrument of #4131, which is what this
 * issue reports. The marker module is imported from the VINTAGE's bundled
 * @vibesync/core (#4918): the cache is per module instance, and the served
 * store module resolves that copy, never the live dist/.
 *
 * Exit codes: 0 posted — at least one surface holds the message (a PG-sync
 * miss on the file-first path is a WARN, not an error: the GDrive write
 * stands and the journal reconcile converges it; a failed MIRROR under the
 * gate is a WARN too: PG holds the message; a REFUSED fallback rewrite is a
 * WARN when the PG retry holds it — `gdriveSkipped: true` +
 * `fileRewriteSkipped`) · 1 no surface held it (file write failed, or the
 * fallback rewrite was refused AND the PG retry failed) · 2 usage / contract
 * violation.
 * A status carried from the file into PG is reported as
 * `fileStatusCarried: true` in the output — on the mirror-skip path and on the
 * written-mirror path alike (the latter also warns: PG now holds a status the
 * file had already moved past).
 *
 * Usage (from servers/roo-state-manager/):
 *   node scripts/rsm-dashboard-append.mjs --machine myia-po-2023 --content-file msg.txt
 *
 * The .env at servers/roo-state-manager/.env is auto-loaded. The PG URL is
 * never printed.
 */

import { readFileSync, mkdirSync } from 'fs';
import { readFile, writeFile } from 'fs/promises';
import { fileURLToPath, pathToFileURL } from 'url';
import path from 'path';
import { randomInt } from 'node:crypto';
import { resolveBuildDir } from './lib/resolve-build-dir.mjs';
import { validateEscalationContent, validateTaggedContent, buildListenerEscalationMessage, buildAppendMessage, shouldDeduplicate, parseAppendArgs, nextDashboardState, fileOnlyMessages, withFileOnlyMessages, fileStatusSupersedes, withFileStatus } from './lib/dashboard-journal.mjs';

// --- .env loader (zero-dep, same contract as backfill-roosync-read-state.mjs) ---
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

function usageError(msg) {
  console.error(`ERREUR: ${msg}`);
  console.error('Usage: node scripts/rsm-dashboard-append.mjs --machine <id> (--content-file <f> | --content <text>)');
  process.exit(2);
}

const args = process.argv.slice(2);
if (args.includes('--help') || args.includes('-h')) {
  console.log(`Usage: node scripts/rsm-dashboard-append.mjs [options]

  --machine <id>              Author machine (dashboard key machine-<id> in
                              escalation mode).
  --content-file <f> | --content <text>
                              Content, [TAG]-prefixed.
  --dashboard <global|workspace:<name>>
                              #4090 fleet append — REQUIRES --message-id.
                              [ERROR] is allowed here; the machine
                              escalation below still refuses it.
  --message-id <stable id>    Idempotence key: a re-post with the same id is
                              a no-op (charset [A-Za-z0-9._:-], <=128).
  --author-workspace <ws>     Author workspace for --dashboard (default
                              listener; e.g. qdrant-watchdog).

Default mode (no --dashboard): machine-<id> escalation, WARN-class only,
author <machine>|listener, generated id — the #3761 contract, unchanged.
The read→fold→write runs under the cross-process append lock (fail-open:
unserialized=true when not acquired); the file write is bounded by
UNIFIED_STORE_DASHBOARD_GDRIVE_WRITE_TIMEOUT_MS. Exit 0/1/2.
Loads .env automatically.`);
  process.exit(0);
}

// #3761 condition 1, by construction: the escalation surface has no type
// argument. Refuse it loudly so a future caller cannot widen the surface
// without touching this guard.
if (args.includes('--type')) {
  usageError('--type n’existe pas sur cette surface : le dashboard est TOUJOURS machine-<id> (#3761 condition 1)');
}

const parsed = parseAppendArgs(args);
if (parsed.error) usageError(parsed.error);

const {
  mode,
  machineId: machineArg,
  contentFile,
  contentInline,
  dashboard: dashboardTarget,
  messageId,
  authorWorkspace,
} = parsed;
if (contentFile !== undefined && !/^[A-Za-z0-9._-]+$/.test(path.basename(contentFile))) {
  usageError(`--content-file attend un nom de fichier simple, reçu « ${contentFile} »`);
}

let content;
try {
  content = contentFile !== undefined ? readFileSync(contentFile, 'utf-8') : contentInline;
} catch (err) {
  usageError(`lecture de --content-file impossible : ${err instanceof Error ? err.message : String(err)}`);
}

// #4090: fleet surfaces legitimately carry [ERROR] (watchdog DOWN alerts);
// the machine-escalation guard stays as-is.
const verdict = mode === 'dashboard' ? validateTaggedContent(content) : validateEscalationContent(content);
if (!verdict.ok) usageError(`contenu refusé : ${verdict.error}`);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RSM_ROOT = path.resolve(__dirname, '..'); // servers/roo-state-manager/
loadEnv(path.join(RSM_ROOT, '.env'));

// Import from the SERVED build — this script must run the same serialization
// and store writes the MCP host serves, not a private copy (G-R pattern).
const buildDir = resolveBuildDir(RSM_ROOT);
const buildUrl = (rel) => pathToFileURL(path.join(buildDir, rel)).href;
const { dualWriteDashboardSyncChecked, isDashboardPgPrimary, getDashboardRetirement } = await import(
  buildUrl('services/unified-store/roosync-dashboard-store.js')
);
const {
  buildDashboardKey,
  createEmptyDashboard,
  readDashboardFile,
  getDashboardPath,
  buildDashboardMarkdown,
  acquireAppendLock,
  releaseAppendLock,
  // #5139 — the alias guard, from the SERVED build: the CLI must refuse
  // exactly what the MCP tool refuses, with the same word. A vintage that
  // predates the guard simply does not export these names (see the guard
  // below, which then fails OPEN and says so).
  machineKeyRefusal,
  machineIdsAdmissibleForKey,
  machineKeyRefusalMessage,
} = await import(buildUrl('tools/roosync/dashboard.js'));

// Same bound as the G-B lot 1 write halves, same call-time convention.
const gdriveWriteTimeoutMs = () =>
  Number(process.env.UNIFIED_STORE_DASHBOARD_GDRIVE_WRITE_TIMEOUT_MS) || 30000;

// The served markdown PARSER, loaded on first use: it ships since #3151
// Phase C (dashboard.ts delegates the format to it), but only the gated paths
// below read the file half — a vintage that predated it must not be able to
// break the gate-closed path at import time.
let fileHalfParser = null;
async function parseFileHalf(content, key) {
  fileHalfParser ??= (await import(buildUrl('tools/roosync/dashboard-markdown.js'))).parseDashboardMarkdown;
  return fileHalfParser(content, key);
}

// The FILE half, as it is on disk NOW (review ms#1919): `readDashboardFile`
// answers from PG as soon as the key has a readable row there (dashboard.ts),
// so a message that exists only in the file is invisible to it. Same bound and
// same CRLF normalisation as the tool's own file read. `error` is null for a
// missing file (nothing to preserve) and carries the reason otherwise — a
// caller must never rewrite a half it could not check.
async function readFileHalf(filePath, key) {
  let content;
  try {
    content = await readFile(filePath, {
      encoding: 'utf8',
      signal: AbortSignal.timeout(gdriveWriteTimeoutMs())
    });
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return { state: null, error: err?.code === 'ENOENT' ? null : reason };
  }
  try {
    return { state: await parseFileHalf(content.replace(/\r\n/g, '\n'), key), error: null };
  } catch (err) {
    return { state: null, error: err instanceof Error ? err.message : String(err) };
  }
}

// The three reasons a mirror of `state` must NOT replace the file half, in
// their review-established order. One function, because the question is asked
// TWICE now: before the mirror, and again after a status carry has gone to PG
// (that second PG attempt can outlive its own re-taken lock, exactly as the
// first one could). `kind` decides how the caller phrases the skip; `reason` is
// what stderr prints.
function mirrorObjection(state, fileHalf, statusBase = state) {
  if (fileHalf.error !== null) {
    return { kind: 'unreadable', reason: `moitié fichier illisible (${fileHalf.error})` };
  }
  if (fileOnlyMessages(state, fileHalf.state).length > 0) {
    return { kind: 'file-only', reason: 'le fichier porte un ajout absent de l’état écrit dans PG' };
  }
  if (fileStatusSupersedes(statusBase, fileHalf.state)) {
    // Tier-2 review (ai-01, 26/11) blocker 1: a status update writes no
    // message, so the comparison above cannot see it. The mirror would render
    // the PRE-attempt status over the newer one and stamp the result as an
    // export of PG. `statusBase` — the base the PG write was built from — is the
    // reference for "newer", never the state carrying our own message's stamp.
    return { kind: 'status', reason: 'le fichier porte un statut plus récent que l’état écrit dans PG (intercom identique)' };
  }
  return null;
}

// #4596 — the designated mirror writer, from the SERVED build: the module the
// reconcile daemon consults too, so a seat has ONE verdict. Loaded lazily and
// only on the PG-success path — a vintage that predates the guard has no such
// module, and the CLI then keeps its previous behaviour (the mirror is written)
// instead of failing at import time.
//
// #4596 grain — a BROKEN artifact must not read like the deliberate "module
// absent" case. The two are told apart by a `code`: the class of what is
// missing, never a secret and never a path.
class GuardArtifactError extends Error {
  constructor(code, detail) {
    super(detail);
    this.code = code;
  }
}

let mirrorWriterGuard = null;
async function loadMirrorWriterGuard() {
  if (mirrorWriterGuard !== null) return mirrorWriterGuard;
  try {
    const mod = await import(buildUrl('services/unified-store/dashboard-mirror-writer.js'));
    if (typeof mod.isDesignatedMirrorWriter !== 'function') {
      throw new GuardArtifactError('MIRROR_GUARD_EXPORT_ABSENT', 'isDesignatedMirrorWriter absent');
    }
    // #4596 grain — the skip reason is read from the SERVED module too, not
    // spelled here: the MCP tool reports `gdriveSkippedReason` with the
    // module's own word, and two spellings of one refusal would let the two
    // surfaces drift apart silently. The constant was born with the guard
    // (same commit), so no served build carries one without the other.
    if (typeof mod.MIRROR_SKIP_REASON_NOT_DESIGNATED !== 'string') {
      throw new GuardArtifactError('MIRROR_GUARD_CONSTANT_ABSENT', 'MIRROR_SKIP_REASON_NOT_DESIGNATED absent');
    }
    mirrorWriterGuard = {
      designated: mod.isDesignatedMirrorWriter() === true,
      writer: String(mod.dashboardMirrorWriter()),
      envName: String(mod.MIRROR_WRITER_ENV),
      skipReason: mod.MIRROR_SKIP_REASON_NOT_DESIGNATED,
    };
    // Review round 3 (ai-01, 27/11): a WRITING seat whose two names disagree
    // says so — the refusal already names `writer` in the skip reason, the
    // write said nothing. One process serves one append, so this is said at
    // each mirrored append.
    if (mirrorWriterGuard.designated) {
      if (typeof mod.mirrorWriterDivergence !== 'function') {
        // The export came WITH the guard (same commit): a served module
        // without it is a broken artifact, not a vintage. It is said, because
        // a seat that writes the mirror and cannot say WHY its two names
        // disagree is the exact case the round-3 review asked to be named.
        console.error(
          'WARN: [MIRROR-WRITER #4596] garde servie sans l’export de divergence ' +
            '(code=MIRROR_GUARD_DIVERGENCE_ABSENT) — ce siège écrit le miroir sans pouvoir nommer ' +
            'la divergence de son identité'
        );
      } else {
        const divergence = mod.mirrorWriterDivergence();
        if (divergence !== undefined) {
          console.error(
            `INFO: [MIRROR-WRITER #4596] ce siège écrit le miroir sous un nom que son hostname ne confirme pas — ` +
              `élu par ${divergence.electedBy}, déclaré ${divergence.seat}, host ${divergence.host} ; ` +
              (divergence.electedBy === 'declared'
                ? 'nominal pour un conteneur de la machine désignée, sinon la ligne ROOSYNC_MACHINE_ID a été recopiée'
                : 'la déclaration ROOSYNC_MACHINE_ID de ce siège est fausse')
          );
        }
      }
    }
  } catch (err) {
    // Independent review 27/11: the open fallback on "the module itself is
    // absent" is deliberate (pinned by the harness) and stays silent — a host
    // still serving a pre-#4596 build must not start writing warnings. Any
    // OTHER failure is a broken artifact and must not read like that first
    // case: `code` names the class of the failure, never a secret.
    const code = err !== null && typeof err === 'object' && 'code' in err ? String(err.code) : 'none';
    const message = err !== null && typeof err === 'object' && 'message' in err ? String(err.message) : '';
    const moduleAbsent = code === 'ERR_MODULE_NOT_FOUND' && message.includes('dashboard-mirror-writer');
    if (!moduleAbsent) {
      console.error(`WARN: [MIRROR-WRITER #4596] garde non chargée — repli OUVERT (code=${code})`);
    }
    mirrorWriterGuard = { designated: true, writer: null, envName: null, skipReason: null };
  }
  return mirrorWriterGuard;
}

// #4915 follow-up (ai-01, 28/11) — resolve the PG-primary gate the way the
// MCP tool resolves it. The gate is DATA-gated by default (the dashboard
// backfill's completeness marker in PG, `pg-read-gates.ts`) and that marker is
// resolved ASYNCHRONOUSLY (`pg-backfill-marker.ts`): a process that never
// warms the cache reads `unknown`, which the gate treats as CLOSED whatever
// the store holds. The MCP host warms it at startup (`tools/registry.ts`) and
// the send CLI warms it before it decides
// (`scripts/send-roosync-message.mjs`); the append CLI did not, so it
// resolved the gate DIFFERENTLY from the tool it must follow — measured on
// ai-01 (28/11): the marker is complete (the gate reads true once warmed)
// but the CLI read it false and kept writing the G: file first, unstamped,
// which is exactly the residual writer this issue reports.
//
// The marker module is imported from the VINTAGE's bundled @vibesync/core
// (#4918): the cache is per module instance, and the served store module
// resolves that copy, never the live dist/.
const MARKER_LOOKUP_TIMEOUT_MS = (() => {
  const raw = Number(process.env.UNIFIED_STORE_CONNECT_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : 15_000;
})();

async function warmDashboardPgGate() {
  let ensureBackfillMarkersFresh;
  try {
    ({ ensureBackfillMarkersFresh } = await import(
      buildUrl('node_modules/@vibesync/core/dist/services/unified-store/pg-backfill-marker.js')
    ));
  } catch (err) {
    // A vintage whose build does not bundle the marker module keeps the
    // previous behaviour: the gate is read without a warmed state (the marker
    // is then `unknown` → the G: path — the same answer as before).
    console.error(
      `WARN: module de marqueur absent du build servi (${err instanceof Error ? err.message : String(err)}) — la porte PG-primaire est lue sans état`
    );
    return;
  }
  if (typeof ensureBackfillMarkersFresh !== 'function') {
    console.error(
      'WARN: module de marqueur sans `ensureBackfillMarkersFresh` — la porte PG-primaire est lue sans état'
    );
    return;
  }
  try {
    // The budget is the writer pool's connect budget
    // (UNIFIED_STORE_CONNECT_TIMEOUT_MS, 15 s by default, as in
    // writer-factory), not the 3 s of the MCP request path: this one-shot
    // process waits on nobody, and a 3 s lookup lost to a PG busy burst
    // resolved the gate to the G: path (same incident as the send CLI,
    // ai-01 02/11 07:10:26Z).
    await ensureBackfillMarkersFresh({ timeoutMs: MARKER_LOOKUP_TIMEOUT_MS });
  } catch (err) {
    // Fail-safe: a lookup that fails resolves the gate to the G: path (the
    // same answer as an absent marker) — an escalation is never lost.
    console.error(
      `WARN: état du marqueur de backfill illisible (${err instanceof Error ? err.message : String(err)}) — la porte PG-primaire reste fermée`
    );
  }
}

const machineId = machineArg.trim().toLowerCase();

// #5139 — a `machine` key that is not canonical is REFUSED, fail-closed,
// BEFORE buildDashboardKey: no lock is taken, no half is read, nothing is
// written, and no parasite key can appear next to the canonical one (8 alias
// keys were inventoried in the shared store on 05/12, one of them written
// after the server-side guard landed).
//
// Same verdict and same message as the MCP tool: the guard is IMPORTED from
// the served build — the very module the server runs — not copied here, so
// the two surfaces cannot drift apart silently.
//
// The id examined is the one this CLI puts in the key: it is lower-cased
// first (line above), so a case spelling never reaches the key
// (`MYIA-PO-2023` → `machine-myia-po-2023`, the canonical key). The refusal
// therefore covers exactly what would create an alias key: a short alias
// (`ai-01`) or a typo (`myia-po-204`).
//
// Fail-OPEN when the served build predates the guard (#4915: an escalation is
// never lost): the seat says so and the escalation goes out.
if (!dashboardTarget) {
  const guardLoaded =
    typeof machineKeyRefusal === 'function' &&
    typeof machineIdsAdmissibleForKey === 'function' &&
    typeof machineKeyRefusalMessage === 'function';
  if (guardLoaded) {
    const refusal = machineKeyRefusal(machineId, machineIdsAdmissibleForKey());
    if (refusal) {
      console.error(machineKeyRefusalMessage(refusal));
      process.exit(2);
    }
  } else {
    console.error(
      'WARN: [MACHINE-KEY #5139] garde non chargée — repli OUVERT (code=MACHINE_KEY_GUARD_EXPORT_ABSENT)'
    );
  }
}

// #4090: --dashboard selects the fleet surface; absent it stays the machine
// escalation key by construction (#3761). Message ids stay machine-prefixed
// in both modes so authorship and filtering keep working downstream.
const key = dashboardTarget
  ? buildDashboardKey(dashboardTarget.type, machineId, dashboardTarget.workspace ?? '')
  : buildDashboardKey('machine', machineId, '');
const author = { machineId, workspace: authorWorkspace };

// The marker is warmed BEFORE the append lock is taken: the gate is read
// inside the locked section (below), but the lookup is a network round-trip
// (one connect + one indexed read) and holding the lock across it would spend
// a third of the 30 s TTL on it — the TTL is never renewed.
await warmDashboardPgGate();

// Review item 1 (verrou append, fail-open): #3761 escalations must never be
// dropped, so an unacquired lock proceeds unserialized and says so. Holder
// shape = CondenseLockInfo (same as the cross-post path). The holder is
// re-issued at every take: `acquiredAt` is part of the ownership check and
// starts the TTL (dashboard.ts — 30 s, never renewed).
const newHolder = () => ({ machineId, workspace: 'listener', pid: process.pid, acquiredAt: new Date().toISOString() });
const holder = newHolder();
let ownedHolder = (await acquireAppendLock(key, holder)) ? holder : null;
let unserialized = ownedHolder === null;

// Re-review #4915 (po-2028 04:48Z point 2, po-2024 05:00Z addendum): the
// PG-first attempt below sits BETWEEN the base read and the full file rewrite,
// and can outlive the lock TTL (the re-review measures the attempt at ~46,5 s
// of connection timeouts against 30 s). Past the TTL another writer may have
// taken the lock and appended: the lock held here is then stale, and a rewrite
// from the pre-attempt base would erase that append — its only copy, since PG
// is the half that failed. Release-then-acquire: a stolen lock is not released
// (holder mismatch, dashboard.ts) and a fresh `acquiredAt` restarts the TTL.
// Neither PG half throws, and neither is unbounded: the retirement lookup
// races a 3 s timer (RETIREMENT_LOOKUP_TIMEOUT_MS, roosync-dashboard-store.ts)
// and the verified write is bounded by the store's own timeouts —
// statement_timeout 15 s, connectionTimeoutMillis 15 s, maxRetries 2
// (PgUnifiedStoreWriter.ts), i.e. the ~46,5 s the #4915 re-read measured, not
// 3 s (re-review ms#1919, web1 27/11). The refusal path below still adds no
// OPEN wait to the fallback. Review ms#1919: called after the attempt on BOTH
// outcomes — a success can be late too, and the mirror then faces the same
// stale lock (and a file-only append it must not erase).
async function retakeAppendLock() {
  if (ownedHolder) {
    await releaseAppendLock(key, ownedHolder);
    ownedHolder = null;
  }
  const candidate = newHolder();
  if (await acquireAppendLock(key, candidate)) {
    ownedHolder = candidate;
  }
  return ownedHolder !== null;
}

// Review item 1 (re-review 11:04Z): the base read runs UNDER the lock — a
// pre-lock snapshot would fold on stale state and overwrite the previous
// holder's message in the file half, the exact race the lock closes. The MCP
// writer reads inside the lock too (cross-post path, dashboard.ts ~l.2224).
// Review item 2 (#3782): readDashboardFile is the CHOKE POINT — a retired key
// is invisible in both halves, and under the host read gate it is PG-first.
// (The first head's direct readDashboardFromPg bypassed the retirement guard.)
// G-C step 2 (APPROVE ms#1425 non-blocking note): the read also lives INSIDE
// the try/finally below — a throwing read (retirement lookup, PG or GDrive
// read error) used to kill the process still holding the lock, leaking it to
// its 30 s TTL; under the try it fails with the lock released.
let dashboard;
let base = 'created';

// 4 chars in [0-9a-z] — parity with the PS `Get-Random` over 48..57 + 97..122.
let rand = '';
for (let i = 0; i < 4; i++) {
  const n = randomInt(36);
  rand += n < 10 ? String.fromCharCode(48 + n) : String.fromCharCode(87 + n); // 97-10
}

// process.exit inside the locked section would skip the finally (and leak the
// lock to its TTL): the section computes, exits happen AFTER the release.
let posted = false;
let output = null;
try {
  dashboard = await readDashboardFile(key);
  // Review ms#1919: null here means the key is absent OR retired (#3782). The
  // file half is NOT folded into the base on that path (a retired key's file is
  // never rebuilt into a write), but it IS still read before a mirror write:
  // pre-review 26/11 constat 1 — a key PG does not answer for can have a file,
  // and mirroring a one-message state would erase it.
  if (dashboard) {
    base = 'file';
  } else {
    dashboard = createEmptyDashboard(dashboardTarget ? dashboardTarget.type : 'machine', key, author);
  }

  // #4090 idempotence: a stable id already present means this exact alert was
  // already posted. Fold/write are skipped — no second message, no counter
  // bump — and the JSON says so. This runs INSIDE the lock so two concurrent
  // posters of the same id cannot both miss it; the re-check after a failed PG
  // attempt (below) keeps that promise when the lock had expired meanwhile.
  let deduplicated = shouldDeduplicate(dashboard, messageId ?? null);
  let message = null;
  let next = null;
  // `null` = gate closed (no attempt); otherwise the attempt's own verdict.
  let pgFirst = null;
  // Review ms#1919 item 2: set when the GDrive mirror must NOT be written.
  let mirrorSkip = null;
  // #4596 grain — the machine-readable reason of the skip, when the refusal
  // has a word the other surface shares (`gdriveSkippedReason`). `null` = the
  // refusal is the CLI's own (no counterpart in the tool): the prose stays.
  let mirrorSkipCode = null;
  // #4915 follow-up (re-review ms#1919, web1 27/11): `true` = the file's newer
  // status was reported into PG before the skip decided the mirror; `false` =
  // that report failed. `null` = the branch was never reached.
  let statusCarry = null;
  // Pre-review constat 2 / tier-2 review blocker 2: set when the fallback
  // rewrite must be refused — the file half could not be read, or the null
  // base is not established as an empty one. `kind` names which, and decides
  // the reason printed: 'unreadable' is never said of an undetermined base.
  let fileRewriteRefused = null;
  // Resolved once per gated append: the freshness check and the write share it.
  let resolvedPath = null;
  if (!deduplicated) {
    const nowIso = new Date().toISOString();
    // #5713 — the [TAG] that prefixes the content (already validated above)
    // is persisted as the message's tags, as the MCP append tool does with its
    // own `tags` argument. Without it a [WARN] escalation carried the word in
    // its text and no tag at all: a tag-indexed read saw none of the losses.
    message = mode === 'dashboard'
      ? buildAppendMessage({ machineId, workspace: authorWorkspace, content, messageId, nowIso, rand, tags: [verdict.tag] })
      : buildListenerEscalationMessage({ machineId, content, nowIso, rand, tags: [verdict.tag] });
    next = nextDashboardState(dashboard, message);

    // #4915 PG-primary gate — the same gate as `writeDashboardFile`
    // (dashboard.ts), applied by hand rather than by delegation: the tool
    // returns no PG verdict on its file-first path (void dual-write) while
    // `pgSynced` below feeds the PS callers' logs; and it redacts (#3584),
    // stages and re-reads the store — behaviour the gate-closed path must not
    // gain (byte-for-byte unchanged here). Decided BEFORE the markdown is
    // built: the stamp is part of the bytes.
    if (isDashboardPgPrimary()) {
      try {
        const outcome = await dualWriteDashboardSyncChecked(next);
        pgFirst = { ok: outcome?.ok === true, reason: outcome?.reason };
      } catch (err) {
        pgFirst = { ok: false, reason: err instanceof Error ? err.message : String(err) };
      }
      // Review ms#1919: the attempt above sits between the lock take and the
      // file write and can outlive the append lock TTL (30 s, never renewed) —
      // a SUCCESS can be late too. The lock is re-taken on BOTH outcomes, and
      // nothing reads or writes the file before that.
      const relocked = await retakeAppendLock();
      resolvedPath = getDashboardPath(key);
      if (pgFirst.ok) {
        // The file is only the mirror here: it is rewritten only when that is
        // known not to drop anything. A skip costs nothing — PG (the primary
        // half) holds the message — whereas a mirror written from the
        // pre-attempt state erases a file-only append and stamps the result as
        // an export of PG.
        // #4596 — the publisher check comes first: on a seat the variable does
        // not name the file half is not even read, nothing on disk depends on
        // it. The lock above was still re-taken: the row this process holds is
        // released by the `finally` below, under the identity that owns it now.
        const mirrorWriter = await loadMirrorWriterGuard();
        if (!mirrorWriter.designated) {
          mirrorSkip = `siège non désigné pour le miroir GDrive (#4596, ${mirrorWriter.envName}=${mirrorWriter.writer})`;
          // The word the MCP tool reports for the SAME refusal, read from the
          // served module: one verdict, one spelling, two surfaces.
          mirrorSkipCode = mirrorWriter.skipReason;
        } else if (!relocked) {
          mirrorSkip = 'verrou append non repris (un autre détenteur écrit la clé)';
        } else {
          // Pre-review 26/11 constat 1: read on THIS path too — the first read
          // answering null (absent/retired key) does not prove the file is
          // empty, and a mirror built from a one-message state would erase it.
          // Comparison only: nothing is folded into `next`.
          const fileHalf = await readFileHalf(resolvedPath, key);
          const objection = mirrorObjection(next, fileHalf, dashboard);
          if (objection !== null && objection.kind !== 'status') {
            mirrorSkip = objection.reason;
          } else if (objection !== null) {
            // Tier-2 review (ai-01, 26/11) blocker 1: a status update writes no
            // message, so the comparison above cannot see it. The mirror would
            // render the PRE-attempt status over the newer one and stamp the
            // result as an export of PG. `dashboard` — the base the PG write was
            // built from — is the reference for "newer", never `next` (whose
            // stamp is our own message's).
            //
            // Follow-up (re-review ms#1919, web1 27/11): a skip PRESERVES, it
            // does not CARRY. The attempt above wrote PG with the older status;
            // the skip shields the file for the appends during which it is
            // still "newer than PG" — and the first append stamped after the
            // file's own `lastModified` renders the mirror from PG: the status
            // is then gone from BOTH halves, and PG never had it. So the
            // file's status is reported into PG first: a second checked sync of
            // the SAME intercom payload plus that status (journal rows:
            // idempotent by construction). That attempt can be late too — the
            // lock is re-taken and the question asked again before anything
            // touches the file. Any refusal falls back to the skip: the file
            // keeps its status, as before this change.
            const carried = withFileStatus(next, fileHalf.state);
            let carryOk = false;
            let carryReason;
            try {
              const outcome = await dualWriteDashboardSyncChecked(carried);
              carryOk = outcome?.ok === true;
              carryReason = outcome?.reason;
            } catch (err) {
              carryReason = err instanceof Error ? err.message : String(err);
            }
            statusCarry = carryOk;
            if (!carryOk) {
              mirrorSkip = `${objection.reason} ; report du statut vers PG en échec (${carryReason})`;
            } else if (!(await retakeAppendLock())) {
              mirrorSkip = 'verrou append non repris après le report du statut (un autre détenteur écrit la clé)';
            } else {
              resolvedPath = getDashboardPath(key);
              // Review ms#1946 (ai-01, 27/11, blocking): the base here is NOT
              // `carried` — its `lastModified` is our own message's stamp, so a
              // third status landing during the carry with an earlier stamp (a
              // seat whose clock is behind) read as "behind PG" and was rendered
              // over. The comparison is with the status we carried, and it carries
              // no date: `stateAt` is NaN, so any dated, non-empty file status
              // that DIFFERS from it objects. An unchanged status does not.
              // `null` would be wrong: `fileStatusSupersedes(null, …)` compares
              // against '', answers true on every call, and the mirror would
              // never be written.
              const again = mirrorObjection(carried, await readFileHalf(resolvedPath, key), {
                status: carried.status,
              });
              if (again !== null) {
                mirrorSkip = again.reason;
              } else {
                // Both halves hold the same status now: the mirror is an export
                // of what PG holds — our message and the file's status, truly.
                next = carried;
              }
            }
          }
        }
      } else {
        console.error(`WARN: porte PG-primaire ouverte, écriture PG en échec (${pgFirst.reason}) — repli sur le chemin fichier d’abord, sans tampon`);
        // Re-review #4915: the lock taken at the top may be stale and the
        // fallback below rewrites the WHOLE file. Re-read under the fresh
        // lock, then fold on what is on disk NOW. Fail-open as at the top: a
        // lock that cannot be re-taken (a stolen one is live) proceeds
        // unserialized and says so — the re-read still runs.
        unserialized = !relocked;
        // Re-review ms#1919 (web1, 27/11): the state read under the lock BEFORE
        // the attempt is kept. When the re-read answers null the rewrite is
        // refused below — and PG still owes the message: replaying this base is
        // exactly the payload the failed attempt carried, whereas an empty
        // state would reset the key's `content`/`status_json` on the PG side
        // (`ON CONFLICT (key) DO UPDATE SET content = EXCLUDED.content, …`,
        // PgUnifiedStoreWriter.ts). `base` needs no capture: nothing here
        // reassigns it, so the label keeps naming the state restored.
        const dashboardBeforeAttempt = dashboard;
        dashboard = await readDashboardFile(key);
        if (dashboard) {
          base = 'file';
          // Review ms#1919 item 1: this read answers from PG as soon as the
          // key has a readable row — it does not show an append that exists
          // only in the file. Fold those in: the rewrite keeps them, and the
          // post-write PG sync below carries them to PG.
          const fileHalf = await readFileHalf(resolvedPath, key);
          if (fileHalf.error !== null) {
            // Pre-review 26/11 constat 2: the file half could not be read, so
            // the CLI cannot know what the rewrite would destroy. Refuse it —
            // the PG half takes the message instead (branch below).
            fileRewriteRefused = { kind: 'unreadable', detail: fileHalf.error };
          } else {
            dashboard = withFileOnlyMessages(dashboard, fileHalf.state);
          }
        } else {
          // `readDashboardFile` answered null. That is a retired key (#3782),
          // an absent file — or an UNDETERMINED absence: DriveFS answering
          // ENOENT while the file is on disk. The three are not
          // interchangeable: the empty base below rewrites the WHOLE file.
          // Tier-2 review (ai-01, 26/11) blocker 2 — the file half is
          // consulted first, and only a CONFIRMED retirement may ignore a file
          // that exists. The lookup fails open (null on timeout or error): an
          // unconfirmed null is an unknown base, never an empty one.
          const fileHalf = await readFileHalf(resolvedPath, key);
          if (fileHalf.error !== null) {
            fileRewriteRefused = { kind: 'unreadable', detail: fileHalf.error };
          } else if (fileHalf.state !== null && !(await getDashboardRetirement(key))) {
            fileRewriteRefused = {
              kind: 'undetermined',
              detail: 'fichier présent, lecture du dashboard nulle et aucun retrait confirmé',
            };
          }
          if (fileRewriteRefused !== null) {
            // Re-review ms#1919 (web1 🟠): the refusal protects the FILE, not
            // the PG half — and the message is still owed to PG. `next` is
            // rebuilt from the pre-attempt dashboard below, so the second
            // attempt carries the very payload of the first, id for id. The
            // file half is deliberately NOT folded in: a null read may be a
            // retired key's stale file, and #3782 forbids rebuilding it into a
            // write (the store's own `retired-skip` covers the PG side).
            dashboard = dashboardBeforeAttempt;
          } else {
            dashboard = createEmptyDashboard(dashboardTarget ? dashboardTarget.type : 'machine', key, author);
            base = 'created';
          }
        }
        deduplicated = shouldDeduplicate(dashboard, messageId ?? null);
        if (!deduplicated) {
          next = nextDashboardState(dashboard, message);
        }
      }
    }
  }

  if (deduplicated) {
    posted = true;
    output = {
      ok: true,
      key,
      base,
      deduplicated: true,
      messageId,
      totalMessages: dashboard.intercom.totalMessages ?? dashboard.intercom.messages.length,
    };
  } else if (mirrorSkip !== null) {
    // Review ms#1919 item 2: PG (the primary half) holds the message; the
    // mirror is neither rewritten nor stamped. Nominal state, said in stderr.
    posted = true;
    console.error(
      `WARN: miroir GDrive non écrit — ${mirrorSkip} ; le store PG (primaire) tient le message` +
        (statusCarry === true ? ' et le statut plus récent du fichier' : '')
    );
    output = {
      ok: true,
      key,
      base,
      unserialized,
      messageId: message.id,
      totalMessages: next.intercom.totalMessages,
      pgSynced: true,
      gdriveSkipped: true, // the GDrive mirror was NOT written at this append; PG holds the message
      // why (#4596): the shared word when the refusal has one (a non-designated
      // seat), the CLI's own prose otherwise — the two are never mixed.
      gdriveSkippedReason: mirrorSkipCode ?? mirrorSkip,
    };
    if (statusCarry !== null) {
      // The file's newer status was at stake at this append: true = it was
      // reported into PG first; false = that report failed (the file keeps it).
      output.fileStatusCarried = statusCarry;
    }
  } else if (fileRewriteRefused !== null) {
    // Pre-review 26/11 constat 2: PG failed AND the file half could not be
    // read. Rewriting the whole file from a base that cannot be checked would
    // blind-overwrite whatever the file holds (another lane's only copy, when
    // its own PG attempt failed). The rewrite is refused; the escalation is
    // held on the PG half by one more bounded attempt — it is never dropped
    // silently. If that attempt fails too, nothing holds the message: exit 1
    // with both reasons named (a silent erase is the worse failure).
    // Tier-2 review blocker 2: the same refusal for an undetermined base — a
    // file is there, the read answered null, and nothing confirms a retirement.
    const refusal = fileRewriteRefused.kind === 'unreadable'
      ? `moitié fichier illisible (${fileRewriteRefused.detail})`
      : `base indéterminée (${fileRewriteRefused.detail})`;
    let pgSynced = true;
    let pgSyncReason;
    try {
      const outcome = await dualWriteDashboardSyncChecked(next);
      pgSynced = outcome?.ok === true;
      if (!pgSynced) pgSyncReason = outcome?.reason ?? String(outcome);
    } catch (err) {
      pgSynced = false;
      pgSyncReason = err instanceof Error ? err.message : String(err);
    }
    if (pgSynced) {
      posted = true;
      console.error(`WARN: repli fichier refusé — ${refusal} ; le store PG (primaire) tient le message`);
      output = {
        ok: true,
        key,
        base,
        unserialized,
        messageId: message.id,
        totalMessages: next.intercom.totalMessages,
        pgSynced: true,
        gdriveSkipped: true, // the file was NOT rewritten: its content could not be established
        fileRewriteSkipped: fileRewriteRefused.detail,
      };
    } else {
      console.error(`ERREUR: repli fichier refusé (${refusal}) et sync PG en échec (${pgSyncReason}) — aucune surface ne tient le message`);
      process.exitCode = 1;
    }
  } else {
    const pgMirrorMode = pgFirst?.ok === true;
    // Stamp at write time, as the tool does: the instrument compares it to
    // the file mtime.
    const exportStamp = pgMirrorMode ? { mirrorExportAt: new Date().toISOString() } : undefined;
    const markdown = buildDashboardMarkdown(next, exportStamp);
    // Gate-closed: resolved here, exactly where it always was.
    const targetPath = resolvedPath ?? getDashboardPath(key);

    // process.exit inside the locked section would skip the finally (and leak
    // the lock to its TTL); a top-level `return` is a SyntaxError in ESM.
    // The section computes into flags, the exit happens AFTER the release.
    let writeFailed = false;
    let mirrorFailure;
    try {
      mkdirSync(path.dirname(targetPath), { recursive: true });
      // Review item 1 (détention bornée): the writeFile carries the abort
      // signal, so a hung DriveFS kills the in-flight request at the bound —
      // the lock is released at the bound, not held indefinitely (07/10 class).
      await writeFile(targetPath, markdown, {
        encoding: 'utf8',
        signal: AbortSignal.timeout(gdriveWriteTimeoutMs())
      });
    } catch (err) {
      writeFailed = true;
      const reason = err instanceof Error ? err.message : String(err);
      if (pgMirrorMode) {
        // #4915: under the gate the file is only the mirror — PG holds the
        // message, so a failed mirror degrades, it never loses the escalation.
        mirrorFailure = reason;
        console.error(`WARN: écriture du miroir GDrive impossible (${targetPath}) : ${reason} — le store PG (primaire) tient le message`);
      } else {
        console.error(`ERREUR: écriture GDrive impossible (${targetPath}) : ${reason}`);
        process.exitCode = 1;
      }
    }

    // #4915: a failed MIRROR still leaves the message posted (PG is primary);
    // a failed file-first write posts nothing.
    if (!writeFailed || pgMirrorMode) {
      posted = true;

      // Review item 3: Checked variant decides pgSynced — the void variant
      // swallows its errors, so "it didn't throw" proved nothing. The file half
      // stands either way; the journal reconcile converges a miss.
      // #4915: in mirror mode PG was written first — that one attempt is the
      // verdict (no second write). Otherwise the pre-existing post-write sync.
      let pgSynced = true;
      let pgSyncReason;
      if (!pgMirrorMode) {
        try {
          const outcome = await dualWriteDashboardSyncChecked(next);
          pgSynced = outcome?.ok === true;
          if (!pgSynced) pgSyncReason = outcome?.reason ?? String(outcome);
        } catch (err) {
          pgSynced = false;
          pgSyncReason = err instanceof Error ? err.message : String(err);
        }
      }
      if (!pgSynced) {
        console.error(`WARN: sync PG non confirmée (${pgSyncReason}) — l’écriture GDrive tient, le journal convergera`);
      }

      output = {
        ok: true,
        key,
        base,          // file = a live dashboard supplied the base (PG-first under the read gate) | created
        unserialized,  // true = the append lock could not be acquired (fail-open)
        messageId: message.id,
        totalMessages: next.intercom.totalMessages,
        pgSynced,
      };
      if (mirrorFailure !== undefined) {
        output.gdriveDegraded = mirrorFailure; // the GDrive mirror failed; PG holds the message
      }
      if (statusCarry === true) {
        // The mirror above was rendered from the carried state: PG and the file
        // hold the same status. Additive field — absent on every other append.
        output.fileStatusCarried = true;
        console.error('WARN: statut plus récent du fichier reporté dans PG avant l’écriture du miroir');
      }
    }
  }
} finally {
  if (ownedHolder) {
    await releaseAppendLock(key, ownedHolder);
  }
}

if (posted) {
  console.log(JSON.stringify(output));
}
process.exit(process.exitCode ?? 0);
