// No shebang on purpose (CRLF checkouts break vitest transforms that import scripts); invoke as:
//   node scripts/crashpad-dumps.mjs [--dir <path>] [--since <ISO|YYYY-MM-DD>] [--max-files N] [--json] [--annotations]
/**
 * Read-only, bounded Crashpad dump inventory for cross-seat grey-screen
 * diagnosis (roo-extensions#5481 first slice).
 *
 * Lists *.dmp files of a Crashpad reports directory (default: %APPDATA%/Code/
 * Crashpad/reports), reads each one's bounded signature (header, CrashpadInfo
 * annotations: ptype, v8-oom-*, versions) and prints UTC + local timestamps.
 * It never writes, never uploads, never touches VS Code configuration, and
 * reads at most 256 KB per dump.
 *
 * Read "unmeasured" as "not measured", never as "no crash": an empty directory,
 * an omitted file (--since), or an unreadable dump proves nothing about the
 * absence of a crash.
 *
 * Exit codes: 0 = directory measured (possibly with zero dump); 1 = directory
 * not readable (nothing measured); 2 = usage error (bad argument/date).
 */
import path from 'node:path';
import os from 'node:os';
import {
    inventoryCrashpadReports,
    defaultCrashpadReportsDir,
    redactHome,
    vscodeVersionsFromSignature,
    DumpReadError,
    DEFAULT_MAX_FILES,
} from './lib/crashpad-dump.mjs';

const USAGE = `Usage: node scripts/crashpad-dumps.mjs [options]

Options:
  --dir <path>      Crashpad reports directory (default: %APPDATA%\\Code\\Crashpad\\reports)
  --since <date>    Keep dumps whose mtime is >= date (YYYY-MM-DD = UTC midnight, or ISO-8601)
  --max-files <N>   Cap listed dumps, most recent kept (default ${DEFAULT_MAX_FILES})
  --json            Machine-readable output (home directory redacted)
  --annotations     Also print every annotation key=value (home directory redacted)
  -h, --help        This help

Output is local evidence only: personal paths are replaced with <home>; raw
dump content is never printed. Exit 0 = measured, 1 = directory unreadable
(nothing measured), 2 = usage error.`;

function fmtBytes(n) {
    if (n === null || n === undefined) return '?';
    if (n < 1024) return `${n} B`;
    const units = ['KB', 'MB', 'GB'];
    let v = n / 1024;
    let i = 0;
    while (v >= 1024 && i < units.length - 1) {
        v /= 1024;
        i++;
    }
    return `${v.toFixed(1)} ${units[i]}`;
}

function mapStrings(value, fn) {
    if (typeof value === 'string') return fn(value);
    if (Array.isArray(value)) return value.map((v) => mapStrings(v, fn));
    if (value && typeof value === 'object') {
        const out = {};
        for (const [k, v] of Object.entries(value)) out[k] = mapStrings(v, fn);
        return out;
    }
    return value;
}

function oneLine(text) {
    return String(text).replace(/[\r\n\t]+/g, ' ');
}

function printText(inventory, { annotations }) {
    console.log(`Crashpad inventory — ${inventory.directory ?? '(none)'}`);
    if (inventory.status !== 'measured') {
        console.log(`status: UNMEASURED — ${inventory.error}`);
        console.log(inventory.caveat);
        return;
    }
    console.log(
        `status: measured | scanned ${inventory.scannedDumps} .dmp | listed ${inventory.dumps.length}` +
            ` | omitted before --since: ${inventory.omittedBeforeSince}` +
            (inventory.truncatedList ? ' | LIST TRUNCATED by --max-files' : ''),
    );
    console.log(inventory.caveat);
    for (const dump of inventory.dumps) {
        const sig = dump.signature;
        const ts = dump.mtimeUtc ?? '?';
        const local = dump.mtimeLocal ?? '?';
        const head = `${ts}  local ${local}  ${fmtBytes(dump.sizeBytes)}  ${sig.classification}  ${dump.file}`;
        console.log(head);
        if (sig.status !== 'measured') {
            console.log(`    unmeasured: ${sig.reason}${sig.error ? ` (${oneLine(sig.error)})` : ''}`);
            continue;
        }
        const parts = [];
        parts.push(`ptype=${sig.processType ?? '?'}`);
        if (sig.v8Oom) {
            if (sig.v8Oom.location) parts.push(`v8-oom=${sig.v8Oom.location}`);
            if (sig.v8Oom.mainCageSize) parts.push(`cage=${sig.v8Oom.mainCageSize} free=${sig.v8Oom.mainCageFreeSize ?? '?'}`);
            if (sig.v8Oom.mainCageLastAllocStatus) parts.push(`alloc=${sig.v8Oom.mainCageLastAllocStatus}`);
            if (sig.v8Oom.extensionFolder) parts.push(`ext=${sig.v8Oom.extensionFolder}`);
        }
        const v = vscodeVersionsFromSignature(sig);
        if (v.vscode || v.electron) parts.push(`VSCode=${v.vscode ?? '?'} Electron=${v.electron ?? '?'}`);
        if (!sig.complete) parts.push(`INCOMPLETE(${sig.truncatedReasons.join(',')})`);
        if (sig.headerTimeUtc && Math.abs(Date.parse(sig.headerTimeUtc) - (dump.mtimeMs ?? 0)) > 120_000) {
            parts.push(`headerTime=${sig.headerTimeUtc}`);
        }
        console.log(`    ${parts.join(' | ')}`);
        if (annotations) {
            for (const [k, val] of Object.entries(sig.annotations).sort(([a], [b]) => a.localeCompare(b))) {
                console.log(`      ${k}=${oneLine(val)}`);
            }
        }
    }
}

function main() {
    const args = process.argv.slice(2);
    const opts = { dir: null, since: null, maxFiles: DEFAULT_MAX_FILES, json: false, annotations: false };
    for (let i = 0; i < args.length; i++) {
        const a = args[i];
        // A value option takes the next argument unless it is missing, empty or
        // another option (never swallowed): that is a usage error, not a default.
        const next = () => {
            const value = args[i + 1];
            if (value === undefined || value === '' || value.startsWith('--')) return null;
            i++;
            return value;
        };
        if (a === '--dir' || a === '--since') {
            const value = next();
            if (value === null) {
                console.error(`${a} requires a ${a === '--dir' ? 'path' : 'date'} value`);
                return 2;
            }
            if (a === '--dir') opts.dir = value;
            else opts.since = value;
        } else if (a === '--max-files') opts.maxFiles = Number(next());
        else if (a === '--json') opts.json = true;
        else if (a === '--annotations') opts.annotations = true;
        else if (a === '--help' || a === '-h') {
            console.log(USAGE);
            return 0;
        } else {
            console.error(`Unknown argument: ${a}\n\n${USAGE}`);
            return 2;
        }
    }
    if (!Number.isInteger(opts.maxFiles) || opts.maxFiles <= 0) {
        console.error('--max-files must be a positive integer');
        return 2;
    }

    let inventory;
    try {
        inventory = inventoryCrashpadReports({
            dir: opts.dir ?? defaultCrashpadReportsDir(),
            since: opts.since,
            maxFiles: opts.maxFiles,
        });
    } catch (err) {
        if (err instanceof DumpReadError) {
            console.error(`Invalid --since value: ${err.message}`);
            return 2;
        }
        throw err;
    }
    const home = os.homedir();
    const safe = mapStrings(inventory, (s) => redactHome(s, home));
    if (opts.json) {
        console.log(JSON.stringify(safe, null, 2));
    } else {
        printText(safe, { annotations: opts.annotations });
    }
    return inventory.status === 'measured' ? 0 : 1;
}

process.exitCode = main();
