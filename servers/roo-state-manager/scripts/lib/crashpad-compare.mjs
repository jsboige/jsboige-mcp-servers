/**
 * Compare two SAVED Crashpad inventories — roo-extensions#5481, second slice.
 *
 * Input: two files produced by `node scripts/crashpad-dumps.mjs --json`, one
 * from an affected seat and one from a seat that is not. Output: a comparison
 * of versions (side by side), crash dumps by class, the time range each report
 * covers, and what could not be read on each side.
 *
 * The rule that governs everything here: a value missing on ONE side prints
 * `not measured`, never "no difference". Two reports that were not collected
 * the same way are not comparable; the comparison says so instead of ranking.
 *
 * WHAT MAKES IT EXPORTABLE (review of 24/12, finding F1): the report carries
 * derived facts, and a value taken from a dump is printed ONLY when it has
 * a KNOWN SHAPE — a class of the vocabulary below, a version, an extension id.
 * Anything else (a crafted annotation carrying a secret or a conversation
 * text) is COUNTED, never printed. Bounding or redacting a raw value is not
 * enough: a secret fits in 200 characters.
 *
 * No I/O in this module: every function is pure, so the bench can pin it.
 * Reading and writing files live in the CLI (crashpad-compare.mjs).
 */

import { vscodeVersionsFromSignature } from './crashpad-dump.mjs';

export const NOT_MEASURED = 'not measured';

/** The file exists but cannot be read: nothing was compared. */
export const UNREADABLE_INPUT_EXIT = 1;
/** Bad argument, or a file that is not an inventory: nothing was compared. */
export const INVALID_INPUT_EXIT = 2;

export const REPORT_CAVEAT =
    'A value absent on one side is "not measured", never "no difference". Two inventories covering the same dumps prove nothing about crashes that left no dump.';

const DAY_MS = 86_400_000;

/**
 * The class of a dump whose value has no known shape: it is counted, never
 * printed (the value itself never reaches the report).
 */
export const UNRECOGNISED_CLASS = 'other';

/**
 * The classes the report may print. The producer derives a class from the
 * dump's `ptype` annotation, so a class is an ANNOTATION VALUE: it is printed
 * only when it is one of these. A class outside this set is counted under
 * `other` — a crafted dump cannot put a secret in the report under a class
 * name of its own.
 */
const CLASS_VOCABULARY = new Set([
    'renderer',
    'renderer-v8-oom',
    'unknown-process',
    'unmeasured',
    'browser',
    'gpu-process',
    'utility',
    'utility-network',
    'extension-host',
    'node',
    'ptyhost',
    'zygote',
    'sandboxed-renderer',
    'cli',
    'crashpad-handler',
    'watchdog-process',
    'v8-worker',
]);

/**
 * A version: digits and dots, with an optional pre-release suffix taken from a
 * CLOSED list. A free suffix would let a token travel as a version
 * (`1.2.3-<token>`), so any other suffix makes the value unprintable.
 */
const VERSION_RE = /^\d{1,6}(?:\.\d{1,6}){0,3}(?:-(?:insider|exploration|alpha|beta|rc|nightly|dev|preview|pre)(?:\.?\d{1,8}){0,3})?$/i;

/**
 * An extension folder as VS Code names it: `publisher.name-version`, with an
 * optional platform. The version is REQUIRED: without it any `word.word` value
 * would pass, a token included. `publisher.name` is the one free part of the
 * report (which extension was in the stack is the question asked): see the
 * residual limit in docs/CRASHPAD-EVIDENCE.md.
 */
const EXTENSION_RE = /^[a-z0-9][a-z0-9-]{0,63}\.[a-z0-9][a-z0-9-]{0,63}-\d{1,8}(?:\.\d{1,10}){1,3}(?:-(?:win32|linux|alpine|darwin)-(?:x64|arm64|armhf|ia32)|-web|-universal)?$/i;

/**
 * A home directory of ANY user, in `\`, `/` or `%5C` separators, with or
 * without a drive letter (`C:` or `C%3A`): Windows `%USERPROFILE%` (that is,
 * `C:\Users\<user>`), POSIX `/home/<user>` and `/root`, macOS `/Users/<user>`,
 * and the custom profile roots (`D:\Profiles\<user>`). The whole path is
 * replaced, sub-folders included; a path stops at whitespace and at the
 * characters a path cannot carry.
 *
 * COST: the scan is linear. The separator runs are found with a STICKY pattern
 * (each run is consumed once, at its start) and the home part is matched at
 * the end of the run only, so a run of separators is never retried from every
 * one of its positions. The previous single-regex version backtracked over
 * every run (34 957 ms for 100 000 backslashes, measured 24/12).
 */
const SEP_RUN_RE = /(?:[\\/]|%5[cC])+/g;
const HOME_REST_RE = /(?:[Uu][Ss][Ee][Rr][Ss]|[Hh][Oo][Mm][Ee]|[Pp][Rr][Oo][Ff][Ii][Ll][Ee][Ss])(?:[\\/]|%5[cC])[^\\/\r\n"'<>|:]*(?:(?:[\\/]|%5[cC])[A-Za-z0-9._~-]+)*/y;
const ROOT_REST_RE = /[Rr][Oo][Oo][Tt](?=$|[\\/%]|['"<>\s|:])(?:(?:[\\/]|%5[cC])[A-Za-z0-9._~-]+)*/y;
/** A drive letter just before the run: `C:` or `C%3A`. */
const DRIVE_BEFORE_RE = /([A-Za-z](?::|%3[aA]))$/;

/** A derived string is bounded: the report must never grow with an input. */
const MAX_VALUE_LENGTH = 200;

/** The code that opens the reader's error: an errno, or the reader's own words. */
const READER_ERROR_RE = /^(E[A-Z0-9]{2,14}|ERROR|no-directory)(?=:|$)/;

/** Characters that would break the report's table or line layout. */
const LAYOUT_RE = /[\r\n\t|]/g;

/** Anything that is not printable single-line text: newlines and controls. */
const CONTROL_RE = /[\r\n\x00-\x1f\x7f]/;

/** A value that carried control characters is replaced, not clipped around them. */
const REDACTED_TEXT = '(redacted: control characters)';

/**
 * Bounded, single-line text, safe to print as-is. Bounded BEFORE anything else
 * — an absurdly long input costs a bounded amount of work, because the redaction
 * scan is proportional to the text length and a long input is not a report.
 * A value carrying a control character is REPLACED rather than clipped around
 * them, because it is free text, not a shape. `sanitized` is carried to the
 * report so a rewritten value is never read as a verbatim one.
 */
function sanitizedString(text, maxLength = MAX_VALUE_LENGTH) {
    const trimmed = text.trim();
    if (CONTROL_RE.test(trimmed)) return { value: REDACTED_TEXT, sanitized: true };
    const bounded = trimmed.length > maxLength ? trimmed.slice(0, maxLength) : trimmed;
    const value = redactPersonalPaths(bounded.replace(LAYOUT_RE, ' '));
    if (value.length > maxLength || bounded !== trimmed) return { value: `${value.slice(0, maxLength)}…`, sanitized: true };
    return { value, sanitized: value !== trimmed };
}

/**
 * A class name: DERIVED from the dump's own vocabulary, never taken verbatim.
 * A class outside the vocabulary is not printed — it is counted under
 * `other`.
 */
function classOf(dump) {
    const sig = dump && dump.signature;
    if (!sig || sig.status !== 'measured') return { value: 'unmeasured', known: true };
    const raw = typeof sig.classification === 'string' ? sig.classification.trim() : '';
    if (!raw) return { value: 'unmeasured', known: true };
    if (CLASS_VOCABULARY.has(raw)) return { value: raw, known: true };
    return { value: UNRECOGNISED_CLASS, known: false };
}

/**
 * A value taken from a dump is printed ONLY when it has a known shape. A
 * value that has none is COUNTED, never printed: bounding it would not be
 * enough, a secret fits in 200 characters.
 */
function shapedValue(raw, shape) {
    if (typeof raw !== 'string') return { value: null, printed: false };
    const trimmed = raw.trim();
    if (!trimmed || !shape.test(trimmed)) return { value: null, printed: false };
    return { value: trimmed, printed: true };
}

function unmeasured(inventory, why) {
    return { status: NOT_MEASURED, reason: why };
}

/**
 * Why an inventory measures nothing. Only the CODE of the reader's error is
 * kept: its message quotes the directory it tried to read, and a directory
 * outside a home would not be redacted.
 */
function whyUnmeasured(inventory) {
    if (!inventory || typeof inventory !== 'object') return 'no inventory in the input';
    if (inventory.status === 'unmeasured') {
        const code = READER_ERROR_RE.exec(typeof inventory.error === 'string' ? inventory.error : '');
        return `inventory unmeasured: ${code ? code[1] : 'unrecognised error'}`;
    }
    if (inventory.status !== 'measured') return 'unknown inventory status';
    if (!Array.isArray(inventory.dumps)) return 'the inventory carries no "dumps" list: nothing was listed';
    return null;
}

/** An inventory is measured when its directory was read AND its list is here. */
function dumpsOf(inventory) {
    return whyUnmeasured(inventory) === null ? inventory.dumps : [];
}

/**
 * Redact what the reader's CLI could not know (another user's home, a path
 * inside an error message) and collapse the rest of any personal path.
 *
 * The scan is LINEAR: the separator runs are found once each (sticky pattern),
 * and the home part is matched at the end of a run only. A run of separators is
 * never retried from every one of its positions.
 */
export function redactPersonalPaths(text) {
    if (typeof text !== 'string' || text.length === 0) return text;
    let out = '';
    let copied = 0;
    SEP_RUN_RE.lastIndex = 0;
    let m;
    while ((m = SEP_RUN_RE.exec(text)) !== null) {
        const runStart = m.index;
        const runEnd = runStart + m[0].length;
        HOME_REST_RE.lastIndex = runEnd;
        const home = HOME_REST_RE.exec(text);
        let rest = null;
        let restLength = 0;
        if (home) {
            rest = home[0];
            restLength = home[0].length;
        } else {
            ROOT_REST_RE.lastIndex = runEnd;
            const root = ROOT_REST_RE.exec(text);
            if (root) {
                rest = root[0];
                restLength = root[0].length;
            }
        }
        if (rest === null) continue;
        // The drive letter belongs to the home path: `C:\Users\alice` is one
        // path, and the letter alone would say nothing without it. Only the
        // letter and its colon are taken — the quote that precedes it is not.
        let start = runStart;
        const before = text.slice(Math.max(0, runStart - 4), runStart);
        const drive = DRIVE_BEFORE_RE.exec(before);
        if (drive) start = runStart - drive[1].length;
        out += text.slice(copied, start) + '<home>';
        copied = runEnd + restLength;
        SEP_RUN_RE.lastIndex = copied;
    }
    return copied === 0 ? text : out + text.slice(copied);
}

export function redactTree(value) {
    if (typeof value === 'string') return redactPersonalPaths(value);
    if (Array.isArray(value)) return value.map(redactTree);
    if (value && typeof value === 'object') {
        const out = {};
        for (const [k, v] of Object.entries(value)) {
            const key = redactPersonalPaths(k);
            // `__proto__` as an own key: a plain assignment would set the
            // PROTOTYPE instead of the property, and the key would be lost.
            Object.defineProperty(out, key, {
                value: redactTree(v),
                enumerable: true,
                writable: true,
                configurable: true,
            });
        }
        return out;
    }
    return value;
}

/** Readable JSON with a known status. The list itself is checked later. */
export function parseReportSource(text, fileLabel = 'report') {
    let parsed;
    try {
        parsed = JSON.parse(text);
    } catch {
        // The parser's own message quotes a fragment of the file: an input that
        // is not a report may be any text, so none of it is echoed.
        return { ok: false, code: INVALID_INPUT_EXIT, error: `${fileLabel}: not valid JSON` };
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { ok: false, code: INVALID_INPUT_EXIT, error: `${fileLabel}: expected a JSON object at the root` };
    }
    if (parsed.status !== 'measured' && parsed.status !== 'unmeasured') {
        return {
            ok: false,
            code: INVALID_INPUT_EXIT,
            error: `${fileLabel}: missing or unknown "status" (expected "measured" or "unmeasured")`,
        };
    }
    return { ok: true, report: parsed };
}

/** A reader's own counter: a non-negative integer, or it was not measured. */
function counter(x) {
    return Number.isInteger(x) && x >= 0 ? x : NOT_MEASURED;
}

function isCount(x) {
    return typeof x === 'number' && Number.isInteger(x) && x >= 0;
}

/** A boolean of the reader's report: absent or non-boolean is not measured. */
function cappedState(x) {
    return typeof x === 'boolean' ? x : null;
}

/**
 * A local zone offset, in minutes east. Only a FINITE integer in the range a
 * real zone can hold is kept: `NaN` or `Infinity` would print as a number
 * that never existed (the reader computes it from a local time).
 */
const MAX_TZ_OFFSET_MINUTES = 16 * 60;

function tzOffsetOf(dump) {
    const offset = dump?.tzOffsetMinutesEast;
    if (typeof offset !== 'number' || !Number.isInteger(offset)) return null;
    if (Math.abs(offset) > MAX_TZ_OFFSET_MINUTES) return null;
    return offset;
}

/**
 * A string meant to be an instant, in the shape the producer writes
 * (`toISOString()`). A zone is REQUIRED: `Date.parse` would read a zone-less
 * stamp as LOCAL time, and this module compares instants in UTC only.
 */
export function instantOf(dump) {
    const text = typeof dump?.mtimeUtc === 'string' ? dump.mtimeUtc : '';
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(text)) return null;
    const ms = Date.parse(text);
    return Number.isFinite(ms) ? ms : null;
}

/** Dumps by class, with the reader's own counters next to them. */
export function classCountsOf(inventory) {
    const why = whyUnmeasured(inventory);
    if (why) return unmeasured(inventory, why);
    // A Map, not a plain object: a class name comes from the dump and could be
    // "__proto__" or "constructor", which must not reach the object prototype.
    const byClass = new Map();
    let unmeasuredDumps = 0;
    let incompleteDumps = 0;
    let unrecognisedClassDumps = 0;
    for (const dump of inventory.dumps) {
        const { value: cls, known } = classOf(dump);
        byClass.set(cls, (byClass.get(cls) ?? 0) + 1);
        if (!known) unrecognisedClassDumps += 1;
        if (cls === 'unmeasured') unmeasuredDumps += 1;
        else if (dump?.signature?.complete === false) incompleteDumps += 1;
    }
    return {
        status: 'measured',
        listed: inventory.dumps.length,
        scannedDumps: counter(inventory.scannedDumps),
        omittedBeforeSince: counter(inventory.omittedBeforeSince),
        truncatedList: cappedState(inventory.truncatedList),
        byClass: Object.fromEntries(byClass),
        unmeasuredDumps,
        incompleteDumps,
        // The counts are exact only when EVERY listed dump was read: a dump
        // that could not be read would have carried a class of its own.
        classCountsExact: unmeasuredDumps === 0,
        ...(unrecognisedClassDumps ? { unrecognisedClassDumps } : {}),
    };
}

/** First and last listed dump, in UTC only. Local time is never compared. */
export function coverageOf(inventory) {
    const why = whyUnmeasured(inventory);
    if (why) return unmeasured(inventory, why);
    let first = null;
    let last = null;
    let undated = 0;
    let unknownOffset = 0;
    const offsets = new Set();
    for (const dump of inventory.dumps) {
        const t = instantOf(dump);
        if (t === null) undated += 1;
        else {
            if (first === null || t < first) first = t;
            if (last === null || t > last) last = t;
        }
        const offset = tzOffsetOf(dump);
        if (offset === null) unknownOffset += 1;
        else offsets.add(offset);
    }
    if (first === null) {
        return { ...unmeasured(inventory, 'no listed dump carries a readable instant'), undated: undated };
    }
    return {
        status: 'measured',
        firstUtc: new Date(first).toISOString(),
        lastUtc: new Date(last).toISOString(),
        spanDays: (last - first) / DAY_MS,
        undated,
        localOffsetsMinutesEast: [...offsets].sort((x, y) => x - y),
        ...(unknownOffset ? { dumpsWithoutUsableOffset: unknownOffset } : {}),
    };
}

/**
 * Versions observed on one side, as SETS, per kind. A seat that carried two
 * versions was measured twice, it is not "different". Each KIND has its own
 * status: on a measured side a kind that no dump carried is a measured empty
 * list (printed `none`), never `not measured`; on an unmeasured side every
 * kind is `not measured`. Only values with a KNOWN SHAPE are printed: a
 * version or an extension id that has none is counted, never printed.
 */
export function versionsOf(inventory) {
    const why = whyUnmeasured(inventory);
    if (why) {
        return {
            status: NOT_MEASURED, reason: why,
            vscode: { status: NOT_MEASURED, list: [] },
            electron: { status: NOT_MEASURED, list: [] },
            extensionFolder: { status: NOT_MEASURED, list: [] },
        };
    }
    const sets = { vscode: new Set(), electron: new Set(), extensionFolder: new Set() };
    let measuredWithoutVersion = 0;
    let valuesNotPrinted = 0;
    for (const dump of inventory.dumps) {
        const sig = dump?.signature;
        if (!sig || sig.status !== 'measured') continue;
        const v = vscodeVersionsFromSignature(sig);
        const candidates = {
            vscode: shapedValue(v.vscode, VERSION_RE),
            electron: shapedValue(v.electron, VERSION_RE),
            extensionFolder: shapedValue(sig.v8Oom?.extensionFolder, EXTENSION_RE),
        };
        let any = false;
        for (const [kind, candidate] of Object.entries(candidates)) {
            if (!candidate.printed) {
                // A value that exists but has no known shape: counted, not printed.
                if (candidate.value === null && rawValuePresent(kind, sig, v)) valuesNotPrinted += 1;
                continue;
            }
            sets[kind].add(candidate.value);
            any = true;
        }
        if (!any) measuredWithoutVersion += 1;
    }
    // A MEASURED side that listed dumps but got no version at all did not
    // measure the versions: saying "measured, list none" there would read as
    // "no version was installed". A side that listed NO dump at all was read
    // (empty directory): that zero is measured.
    const noVersionAtAll = inventory.dumps.length > 0 && sets.vscode.size === 0 && sets.electron.size === 0 && sets.extensionFolder.size === 0;
    const out = { status: noVersionAtAll ? NOT_MEASURED : 'measured', measuredDumpsWithoutVersion: measuredWithoutVersion };
    if (valuesNotPrinted) out.valuesNotPrinted = valuesNotPrinted;
    if (noVersionAtAll) {
        out.reason = 'no measured dump carried a version: the versions are not measured, never "no version installed"';
        for (const kind of Object.keys(sets)) out[kind] = { status: NOT_MEASURED, list: [] };
        return out;
    }
    for (const [kind, set] of Object.entries(sets)) {
        out[kind] = { status: 'measured', list: [...set].sort() };
    }
    return out;
}

/** Was there a value of this kind at all (whatever its shape)? */
function rawValuePresent(kind, sig, v) {
    if (kind === 'vscode') return typeof v.vscode === 'string' && v.vscode.trim() !== '';
    if (kind === 'electron') return typeof v.electron === 'string' && v.electron.trim() !== '';
    return typeof sig.v8Oom?.extensionFolder === 'string' && sig.v8Oom.extensionFolder.trim() !== '';
}

/** Why a side is not a complete answer. Never carries a path. */
export function limitsOf(inventory) {
    const why = whyUnmeasured(inventory);
    if (why) return [why];
    const limits = [];
    if (cappedState(inventory.truncatedList) === true) {
        limits.push('the dump list was capped by --max-files: the OLDEST dumps are absent from the report, not from the seat');
    }
    if (cappedState(inventory.truncatedList) === null) {
        limits.push('truncatedList missing: whether --max-files capped the list is not measured');
    }
    if (isCount(inventory.omittedBeforeSince) && inventory.omittedBeforeSince > 0) {
        limits.push(`${inventory.omittedBeforeSince} dump(s) left out by --since: the window is not the whole history`);
    }
    if (!isCount(inventory.scannedDumps)) limits.push('scannedDumps missing: the number of files seen is not measured');
    if (!isCount(inventory.omittedBeforeSince)) limits.push('omittedBeforeSince missing: the --since window is not measured');
    const counts = classCountsOf(inventory);
    if (counts.unmeasuredDumps > 0) {
        limits.push(`${counts.unmeasuredDumps} listed dump(s) could not be read: those are unmeasured, never "no OOM"`);
        limits.push('the class counts are LOWER BOUNDS: a dump that could not be read would have carried a class of its own');
    }
    if (counts.incompleteDumps > 0) {
        limits.push(`${counts.incompleteDumps} dump(s) read up to the byte budget only: their version set may be incomplete`);
    }
    if (counts.unrecognisedClassDumps) {
        limits.push(`${counts.unrecognisedClassDumps} dump(s) carried a class outside the known vocabulary: counted as "${UNRECOGNISED_CLASS}", never printed`);
    }
    const versions = versionsOf(inventory);
    if (versions.valuesNotPrinted) {
        limits.push(`${versions.valuesNotPrinted} version or extension value(s) had no known shape: counted, never printed`);
    }
    limits.push('memory, GPU and Windows events are not in this report: the Maintenance probes answer those');
    return limits;
}

/** One kind of version, side by side. A side that did not measure that kind
 * makes the whole line `not measured`; a measured empty list prints `none`. */
function splitVersions(a, b) {
    if (a.status !== 'measured' || b.status !== 'measured') return { status: NOT_MEASURED, shared: [], onlyA: [], onlyB: [] };
    return {
        status: 'measured',
        shared: a.list.filter((v) => b.list.includes(v)),
        onlyA: a.list.filter((v) => !b.list.includes(v)),
        onlyB: b.list.filter((v) => !a.list.includes(v)),
    };
}

function sideOf(label, inventory) {
    return {
        label,
        status: whyUnmeasured(inventory) ? NOT_MEASURED : 'measured',
        counts: classCountsOf(inventory),
        coverage: coverageOf(inventory),
        versions: versionsOf(inventory),
        limits: limitsOf(inventory),
    };
}

/**
 * Compare two inventories. `sides.a` is the first report, `sides.b` the second;
 * `labels` keeps their names in the same order, so a label is never an object
 * key (two seats can share a name, a name can be anything). A label is bounded,
 * single-line and redacted; two identical names are told apart.
 */
export function compareReports(a, b, options = {}) {
    const clean = (text) => (typeof text === 'string' ? sanitizedString(text, 80).value : '');
    const distinct = (base, used) => {
        if (!used.includes(base)) return base;
        return `${base} (${2 + used.filter((x) => x.startsWith(`${base} (`)).length})`;
    };
    const labelA = distinct(clean(options.labelA) || 'A', []);
    const labelB = distinct(clean(options.labelB) || 'B', [labelA]);

    const sa = sideOf(labelA, a);
    const sb = sideOf(labelB, b);
    const comparable = sa.status === 'measured' && sb.status === 'measured';

    // On a MEASURED side a class that is not in the list was counted: it is 0.
    // Only an unmeasured side prints `not measured` for a class.
    const byClassOf = (side, name) => {
        if (!side.counts.byClass) return NOT_MEASURED;
        // Object.hasOwn, never a prototype read: the class name comes from a dump.
        return Object.hasOwn(side.counts.byClass, name) ? side.counts.byClass[name] : 0;
    };
    const names = [...new Set([...Object.keys(sa.counts.byClass ?? {}), ...Object.keys(sb.counts.byClass ?? {})])].sort();
    // A delta between two counts is EXACT only when both sides read every
    // listed dump: a dump that could not be read would have carried a class of
    // its own, so the counts are lower bounds and their difference is not a
    // difference.
    const countsExactA = sa.counts.status === 'measured' && sa.counts.classCountsExact === true;
    const countsExactB = sb.counts.status === 'measured' && sb.counts.classCountsExact === true;
    const deltaExact = countsExactA && countsExactB;
    const byClass = names.map((name) => {
        const na = byClassOf(sa, name);
        const nb = byClassOf(sb, name);
        return {
            class: name,
            a: na,
            b: nb,
            delta: deltaExact && isCount(na) && isCount(nb) ? na - nb : NOT_MEASURED,
        };
    });

    // firstUtc/lastUtc were produced by this module: they are already instants.
    const range = (c) => (Number.isFinite(Date.parse(c.firstUtc ?? '')) && Number.isFinite(Date.parse(c.lastUtc ?? ''))
        ? [Date.parse(c.firstUtc), Date.parse(c.lastUtc)]
        : null);
    const ra = range(sa.coverage);
    const rb = range(sb.coverage);
    const overlapDays = ra && rb ? Math.max(0, Math.min(ra[1], rb[1]) - Math.max(ra[0], rb[0])) / DAY_MS : NOT_MEASURED;

    // "Collected the same way" is about caps and windows, not about content:
    // a cap or a --since window is named, and an unmeasured flag is not "no".
    const sameCollection =
        isCount(a?.scannedDumps) && isCount(b?.scannedDumps) &&
        a?.truncatedList === false && b?.truncatedList === false &&
        (isCount(a?.omittedBeforeSince) && a.omittedBeforeSince === 0) &&
        (isCount(b?.omittedBeforeSince) && b.omittedBeforeSince === 0);

    let deltaNote = null;
    if (!deltaExact) {
        const parts = [];
        if (!countsExactA) parts.push(`${labelA}: ${sa.counts.unmeasuredDumps ?? 0} listed dump(s) could not be read`);
        if (!countsExactB) parts.push(`${labelB}: ${sb.counts.unmeasuredDumps ?? 0} listed dump(s) could not be read`);
        deltaNote = `A − B is not measured for the classes: the counts are lower bounds (${parts.join('; ')})`;
    }

    return {
        schema: 'roo-extensions/crashpad-compare@1',
        caveat: REPORT_CAVEAT,
        labels: [labelA, labelB],
        sides: { a: sa, b: sb },
        comparison: {
            comparable,
            comparableReason: comparable ? null : 'at least one side is not measured: no class difference is computed',
            collectedTheSameWay: Boolean(sameCollection),
            coverageOverlapDays: overlapDays,
            classCountsExact: { a: countsExactA, b: countsExactB },
            classDeltaExact: deltaExact,
            ...(deltaNote ? { classDeltaNote: deltaNote } : {}),
            byClass,
            versions: {
                vscode: splitVersions(sa.versions.vscode, sb.versions.vscode),
                electron: splitVersions(sa.versions.electron, sb.versions.electron),
                extensionFolder: splitVersions(sa.versions.extensionFolder, sb.versions.extensionFolder),
            },
            note: 'Same versions on both sides do not clear a seat. Different versions do not prove that an update caused a crash. Causality stays a hypothesis until it is demonstrated.',
        },
    };
}

function show(x) {
    return x === null || x === undefined || x === NOT_MEASURED ? NOT_MEASURED : String(x);
}

/** A side's own version list: on a measured side, empty is a measured "none". */
function showKind(kind) {
    if (kind.status !== 'measured') return NOT_MEASURED;
    return kind.list.length ? kind.list.join(', ') : 'none';
}

/** A comparison list: only printed for a measured line, where empty is "none". */
function showPart(values) {
    return values.length ? values.join(', ') : 'none';
}

/**
 * A duration in days, said the way a person says it: two decimals and a unit
 * that is not "day(s)".
 */
export function formatSpan(days) {
    if (typeof days !== 'number' || !Number.isFinite(days)) return NOT_MEASURED;
    if (days === 1) return '1.00 day';
    return `${days.toFixed(2)} days`;
}

/** The same content as the JSON, as text that can be pasted in an issue. */
export function formatComparisonText(cmp) {
    const { a, b } = cmp.sides;
    const L = cmp.comparison.versions;
    const lines = [];
    lines.push('Crashpad report comparison — roo-extensions#5481 (criterion 2)');
    lines.push(`A = ${a.label} | B = ${b.label}`);
    lines.push(`Caveat: ${cmp.caveat}`);
    lines.push('');
    for (const s of [a, b]) {
        lines.push(`## Seat ${s.label} — ${s.status}`);
        if (s.status === NOT_MEASURED) {
            for (const l of s.limits) lines.push(`  - ${l}`);
            lines.push('');
            continue;
        }
        const capped = s.counts.truncatedList === null ? NOT_MEASURED : s.counts.truncatedList ? 'yes' : 'no';
        lines.push(`scanned ${show(s.counts.scannedDumps)} .dmp | listed ${show(s.counts.listed)} | left out by --since ${show(s.counts.omittedBeforeSince)} | list capped: ${capped}`);
        lines.push(`coverage (UTC): ${show(s.coverage.firstUtc)} -> ${show(s.coverage.lastUtc)} over ${formatSpan(s.coverage.spanDays)} | undated ${show(s.coverage.undated)} | local offsets seen (minutes east): ${s.coverage.localOffsetsMinutesEast?.join(', ') || NOT_MEASURED}`);
        lines.push(`VS Code: ${showKind(s.versions.vscode)} | Electron: ${showKind(s.versions.electron)}`);
        lines.push(`extension folders seen in OOM stacks: ${showKind(s.versions.extensionFolder)} | measured dumps without a version: ${show(s.versions.measuredDumpsWithoutVersion)}`);
        lines.push('Limits:');
        for (const l of s.limits) lines.push(`  - ${l}`);
        lines.push('');
    }
    lines.push('## Comparison (A = first report, B = second report)');
    lines.push(`Comparable: ${cmp.comparison.comparable ? 'yes' : `no — ${cmp.comparison.comparableReason}`}`);
    lines.push(`Collected the same way (no cap, no --since window on either side): ${cmp.comparison.collectedTheSameWay ? 'yes' : 'no — a count difference may be a collection difference, or one side did not record its window'}`);
    lines.push(`Coverage overlap: ${formatSpan(cmp.comparison.coverageOverlapDays)}`);
    lines.push('');
    lines.push('| class | A | B | A − B |');
    lines.push('|---|---|---|---|');
    if (!cmp.comparison.byClass.length) {
        // Both sides were READ and listed no dump: that zero is measured.
        const measured = cmp.comparison.comparable;
        lines.push(`| (no dump listed on either side) | ${measured ? 0 : NOT_MEASURED} | ${measured ? 0 : NOT_MEASURED} | ${measured ? 0 : NOT_MEASURED} |`);
    }
    for (const row of cmp.comparison.byClass) lines.push(`| ${row.class} | ${show(row.a)} | ${show(row.b)} | ${show(row.delta)} |`);
    if (cmp.comparison.classDeltaNote) {
        lines.push('');
        lines.push(cmp.comparison.classDeltaNote);
    }
    lines.push('');
    for (const [name, v] of Object.entries(L)) {
        lines.push(`${name}: ${v.status === NOT_MEASURED ? NOT_MEASURED : `shared ${showPart(v.shared)} | only A ${showPart(v.onlyA)} | only B ${showPart(v.onlyB)}`}`);
    }
    lines.push('');
    lines.push(cmp.comparison.note);
    return lines.join('\n');
}
