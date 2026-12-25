// No shebang on purpose (CRLF checkouts break vitest transforms that import scripts); invoke as:
//   node scripts/crashpad-compare.mjs --a <report.json> --b <report.json> [--label-a <text>] [--label-b <text>] [--json] [--out <file>]
/**
 * Compare two SAVED Crashpad inventories — roo-extensions#5481, second slice.
 *
 * Each input is the output of `node scripts/crashpad-dumps.mjs --json`, saved
 * on its own seat: one from an affected seat, one from a seat that is not.
 * The comparison puts versions side by side, counts dumps by class, gives the
 * time range each report covers, and says what could not be read on each side.
 *
 * A value missing on one side prints "not measured", never "no difference".
 *
 * Exportable: the output carries derived facts only. A value taken from a dump
 * is printed ONLY when it has a known shape (a class of the vocabulary, a
 * version, an extension id); anything else is counted. No annotation value, no
 * dump name, no reports directory and no conversation text reaches it, and
 * personal paths (any user's home, inside an error message for instance) are
 * replaced with <home>. With --out the report is written to a file; an
 * existing file is never overwritten.
 *
 * NOTHING ON STDERR EVER ECHOES A PATH. The paths of the reports, of the
 * output file and of the machine are the operator's business, not the
 * report's: an error names the SIDE (--a or --b) and the reason, never a
 * location (review of 24/12, finding F6).
 *
 * It collects nothing and uploads nothing. Memory, GPU and Windows events are
 * not here: the Maintenance probes answer those questions.
 *
 * Exit codes: 0 = comparison produced (a side may still be "not measured");
 * 1 = an input file cannot be read, or an internal failure (nothing compared);
 * 2 = usage error, or a file that is not an inventory.
 */
import fs from 'node:fs';
import path from 'node:path';
import {
    compareReports,
    formatComparisonText,
    parseReportSource,
    redactTree,
    INVALID_INPUT_EXIT,
    UNREADABLE_INPUT_EXIT,
} from './lib/crashpad-compare.mjs';

const USAGE = `Usage: node scripts/crashpad-compare.mjs --a <report.json> --b <report.json> [options]

Options:
  --a <file>        First saved inventory (crashpad-dumps.mjs --json), e.g. the affected seat
  --b <file>        Second saved inventory, e.g. a seat that is not affected
  --label-a <text>  Name of the first seat in the report (default: A; a machine id, never a path)
  --label-b <text>  Name of the second seat in the report (default: B)
  --json            Machine-readable output
  --out <file>      Write the report to this file (UTF-8); an existing file is never overwritten
  -h, --help        This help

A value missing on one side prints "not measured", never "no difference".
The report carries no annotation value, no dump name and no personal path.
Errors name the side and the reason, never a path.

Exit codes:
  0  comparison produced (a side may still be "not measured")
  1  an input file could not be read, or an internal failure (nothing compared)
  2  usage error, an input that is not an inventory, or --out that could not be written`;

// This script is run, never imported (its last line runs main()): the bench
// drives it with a child process, like crashpad-dumps.mjs.

/** UTF-8, UTF-8 with BOM, or the UTF-16 LE that Windows PowerShell 5.1 `>` writes. */
function decodeText(buf) {
    if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return buf.toString('utf16le', 2);
    if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return buf.toString('utf8', 3);
    return buf.toString('utf8');
}

function sameFile(x, y) {
    const a = path.resolve(x);
    const b = path.resolve(y);
    return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/**
 * WHY a file could not be read, in words. The system's own message carries the
 * path (`ENOENT: no such file or directory, open 'C:\Users\...'`), so it is
 * NOT echoed: only the code and a fixed wording reach the operator.
 */
function describeReadError(err) {
    const code = err && typeof err.code === 'string' ? err.code : 'UNKNOWN';
    switch (code) {
        case 'ENOENT':
            return 'the file does not exist';
        case 'EACCES':
        case 'EPERM':
            return 'access denied';
        case 'EISDIR':
            return 'it is a directory, not a file';
        case 'ENOTDIR':
            return 'a path segment is not a directory';
        default:
            return `the file could not be read (${code})`;
    }
}

/** An argument that looks like an option may be echoed; anything else may be a path. */
function describeArgument(arg) {
    return /^--?[A-Za-z][A-Za-z0-9-]*$/.test(arg) ? arg : '(a value was given where an option was expected)';
}

function main() {
    const args = process.argv.slice(2);
    const opts = { a: null, b: null, labelA: null, labelB: null, json: false, out: null };
    for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        // A value option takes the next argument unless it is missing, empty or
        // another option (never swallowed): that is a usage error, not a default.
        const next = () => {
            const value = args[i + 1];
            if (value === undefined || value === '' || value.startsWith('--')) return null;
            i++;
            return value;
        };
        if (arg === '--a' || arg === '--b' || arg === '--label-a' || arg === '--label-b' || arg === '--out') {
            const value = next();
            if (value === null) {
                console.error(`${arg} requires a value`);
                return INVALID_INPUT_EXIT;
            }
            if (arg === '--a') opts.a = value;
            else if (arg === '--b') opts.b = value;
            else if (arg === '--label-a') opts.labelA = value;
            else if (arg === '--label-b') opts.labelB = value;
            else opts.out = value;
        } else if (arg === '--json') {
            opts.json = true;
        } else if (arg === '--help' || arg === '-h') {
            console.log(USAGE);
            return 0;
        } else {
            console.error(`Unknown argument: ${describeArgument(arg)}\n\n${USAGE}`);
            return INVALID_INPUT_EXIT;
        }
    }
    if (!opts.a || !opts.b) {
        console.error(`Both --a and --b are required.\n\n${USAGE}`);
        return INVALID_INPUT_EXIT;
    }
    if (opts.out && (sameFile(opts.out, opts.a) || sameFile(opts.out, opts.b))) {
        console.error('--out must not be one of the input reports: the inputs are kept.');
        return INVALID_INPUT_EXIT;
    }
    if (opts.out && fs.existsSync(opts.out)) {
        // The path is NOT echoed: only the fact that the file is there.
        console.error('--out exists and is not overwritten. Choose another file name.');
        return INVALID_INPUT_EXIT;
    }

    const read = (file, name) => {
        let buf;
        try {
            buf = fs.readFileSync(file);
        } catch (err) {
            return { ok: false, code: UNREADABLE_INPUT_EXIT, error: `the report given with ${name} cannot be read: ${describeReadError(err)}` };
        }
        const parsed = parseReportSource(decodeText(buf), name);
        if (!parsed.ok) {
            return {
                ok: false,
                code: parsed.code,
                error: `${parsed.error} — save the seat report with: node scripts/crashpad-dumps.mjs --json > report.json`,
            };
        }
        return parsed;
    };
    const ra = read(opts.a, '--a');
    if (!ra.ok) {
        console.error(ra.error);
        return ra.code;
    }
    const rb = read(opts.b, '--b');
    if (!rb.ok) {
        console.error(rb.error);
        return rb.code;
    }

    // Redaction is applied here, to the WHOLE output, labels and messages
    // included: a consumer of the CLI never gets an unredacted report.
    const comparison = redactTree(compareReports(ra.report, rb.report, { labelA: opts.labelA, labelB: opts.labelB }));
    const body = opts.json ? `${JSON.stringify(comparison, null, 2)}\n` : `${formatComparisonText(comparison)}\n`;

    if (opts.out) {
        const tmp = `${opts.out}.tmp-${process.pid}`;
        try {
            fs.writeFileSync(tmp, body, { encoding: 'utf8', flag: 'wx' });
            fs.renameSync(tmp, opts.out);
        } catch (err) {
            try {
                fs.rmSync(tmp, { force: true });
            } catch {
                // nothing was written, or it is already gone
            }
            // The system's message carries the path: only the reason is echoed.
            console.error(`--out could not be written: ${describeReadError(err)}`);
            return INVALID_INPUT_EXIT;
        }
        // Name the file, not its location: a saved report's directory can be a
        // personal path. The basename is what the operator looks for.
        console.log(`Report written to ${path.basename(opts.out).slice(0, 200)} (${Buffer.byteLength(body)} bytes).`);
        return 0;
    }
    process.stdout.write(body);
    return 0;
}

/**
 * An internal failure is a failure of the tool, not of the operator: it is
 * reported in one line, WITHOUT a stack trace (a stack can quote a path and a
 * value), and it exits 1 like an unreadable input: nothing was compared.
 */
try {
    process.exitCode = main();
} catch (err) {
    const reason = err && typeof err.message === 'string' ? err.message.slice(0, 200) : 'unknown failure';
    console.error(`internal failure: ${reason.replace(/[\r\n]+/g, ' ')}`);
    process.exitCode = UNREADABLE_INPUT_EXIT;
}
