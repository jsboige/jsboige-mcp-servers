/**
 * Unit coverage of the comparison of two saved Crashpad inventories
 * (roo-extensions#5481, second slice: criterion 2 on two made-up samples).
 *
 * No real dump and no real report is read. The two samples are built here in
 * the exact shape `crashpad-dumps.mjs --json` writes: an AFFECTED seat
 * (renderer dumps carrying v8-oom, two VS Code versions) and a CONTROL seat
 * (utility and plain renderer dumps, one version).
 *
 * What the tests pin:
 *   - criterion 2: versions side by side, dumps by class, the time range each
 *     report covers and what could not be read on each side;
 *   - the governing rule: a value missing on ONE side is "not measured",
 *     never "no difference" — an unmeasured side, a missing list, a capped
 *     list, a --since window, unreadable dumps each say so by name;
 *   - a measured zero stays a zero: an empty directory that was READ is not
 *     "not measured", and a class nobody carries is 0, not "not measured";
 *   - criterion 4: the report is exportable — a value taken from a dump is
 *     printed ONLY when it has a known shape (a class of the vocabulary, a
 *     version, an extension id); anything else is COUNTED. The needles are
 *     planted in the fields the tool actually READS (classification, the
 *     version annotation, the OOM extension folder), never in a field it
 *     ignores;
 *   - a class count that could not be exact (a dump that could not be read)
 *     makes the DELTA not measured, never a difference;
 *   - a class name is never a prototype: "__proto__" is a class like any other
 *     and it reaches no prototype;
 *   - a local offset is a finite integer within a real zone, a date is a date;
 *   - the redaction is LINEAR (a run of separators is not retried from every
 *     one of its positions);
 *   - labels are never object keys; time is compared in UTC only;
 *   - CLI exit codes (0 compared, 1 input unreadable, 2 usage or not an
 *     inventory), --out never overwrites and never targets an input, the
 *     UTF-16 LE that Windows PowerShell 5.1 writes with `>` is read, and
 *     NOTHING on stderr ever echoes a path.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const libPath = new URL('../../../scripts/lib/crashpad-compare.mjs', import.meta.url);
const cliPath = fileURLToPath(new URL('../../../scripts/crashpad-compare.mjs', import.meta.url));
const {
    compareReports,
    formatComparisonText,
    parseReportSource,
    redactPersonalPaths,
    redactTree,
    formatSpan,
    NOT_MEASURED,
    INVALID_INPUT_EXIT,
    UNREADABLE_INPUT_EXIT,
} = await import(libPath.href);

// The exit codes are asserted as LITERALS below: importing the constant that
// the module exports and asserting the CLI against it would prove nothing (a
// wrong constant would make the test pass). The constants are pinned
// separately, so the contract is checked twice, without a circularity.
const EXIT_UNREADABLE = 1;
const EXIT_INVALID = 2;

/**
 * A row of the class table. The module is plain JavaScript, so its type is
 * `any`: the shape is declared here instead of letting every callback
 * parameter be an implicit `any`.
 */
interface ClassRow {
    class: string;
    a: number | string;
    b: number | string;
    delta: number | string;
}

const DAY = 86_400_000;
/** 2026-12-14T14:41:48.000Z — the first dump of the affected sample. */
const T0 = Date.UTC(2026, 11, 14, 14, 41, 48);
/** 2026-09-18T02:03:00.000Z — the first dump of the control sample. */
const C0 = Date.UTC(2026, 8, 18, 2, 3, 0);
const MARKER = 'CONVERSATION-SHAPED-MARKER-7f3a9c';
const OTHER_HOME = process.platform === 'win32' ? 'C:\\Users\\someone-else' : '/home/someone-else';

interface Signature {
    status: 'measured' | 'unmeasured';
    classification: string;
    complete: boolean;
    processType: string | null;
    simpleAnnotations: Record<string, string>;
    v8Oom: { extensionFolder: string | null } | null;
    annotations: Record<string, string>;
    reason?: string;
}

let dumpSeq = 0;
function dumpAt(ms: number, sig: Partial<Signature> = {}, extra: Record<string, unknown> = {}) {
    dumpSeq += 1;
    const measured = sig.status !== 'unmeasured';
    const signature: Signature = {
        status: measured ? 'measured' : 'unmeasured',
        classification: sig.classification ?? (measured ? 'renderer' : 'unmeasured'),
        complete: sig.complete ?? true,
        processType: sig.processType ?? (measured ? 'renderer' : null),
        simpleAnnotations: sig.simpleAnnotations ?? {},
        v8Oom: sig.v8Oom ?? null,
        annotations: { 'v8-oom-stack': `in https://file+.vscode-resource.vscode-cdn.net/${MARKER}/index.js`, ...(sig.annotations ?? {}) },
        ...(sig.reason ? { reason: sig.reason } : {}),
    };
    return {
        file: `272b82f6-${String(dumpSeq).padStart(4, '0')}-dump.dmp`,
        sizeBytes: 1_981_856,
        mtimeMs: ms,
        mtimeUtc: new Date(ms).toISOString(),
        mtimeLocal: new Date(ms).toISOString(),
        tzOffsetMinutesEast: 60,
        signature,
        ...extra,
    };
}

function oom(ms: number, vscode: string, ext: string, extra: Partial<Signature> = {}) {
    return dumpAt(ms, {
        classification: 'renderer-v8-oom',
        processType: 'renderer',
        simpleAnnotations: { _version: vscode, ver: '43.8.13', prod: 'Electron' },
        v8Oom: { extensionFolder: ext },
        ...extra,
    });
}

function plain(ms: number, vscode: string, classification = 'renderer') {
    return dumpAt(ms, {
        classification,
        processType: classification,
        simpleAnnotations: { _version: vscode, ver: '43.8.13', prod: 'Electron' },
    });
}

/** AFFECTED: 7 renderer-v8-oom dumps, 14/12 -> 17/12, VS Code 1.150.0 then 1.151.0. */
function affectedInventory(overrides: Record<string, unknown> = {}) {
    return {
        directory: `${OTHER_HOME}\\AppData\\Roaming\\Code\\Crashpad\\reports`,
        status: 'measured',
        error: null,
        caveat: 'caveat of the reader',
        scannedDumps: 7,
        omittedBeforeSince: 0,
        truncatedList: false,
        dumps: [
            oom(T0, '1.150.0', 'anthropic.claude-code-2.1.341-win32-x64'),
            oom(T0 + DAY, '1.150.0', 'anthropic.claude-code-2.1.347-win32-x64'),
            oom(T0 + 2 * DAY, '1.150.0', 'anthropic.claude-code-2.1.347-win32-x64'),
            oom(T0 + 3 * DAY, '1.151.0', 'anthropic.claude-code-2.1.348-win32-x64'),
            oom(T0 + 3 * DAY + 3_600_000, '1.151.0', 'anthropic.claude-code-2.1.351-win32-x64'),
            oom(T0 + 2 * DAY + 7_200_000, '1.150.0', 'anthropic.claude-code-2.1.348-win32-x64'),
            oom(T0 + DAY + 86_400_000 / 2, '1.151.0', 'anthropic.claude-code-2.1.351-win32-x64'),
        ],
        ...overrides,
    };
}

/** CONTROL: 9 utility + 6 plain renderer dumps, 18/09 -> 12/12, VS Code 1.150.0. */
function controlInventory(overrides: Record<string, unknown> = {}) {
    const dumps = [];
    for (let i = 0; i < 9; i++) dumps.push(plain(C0 + i * DAY, '1.150.0', 'utility'));
    // 40, 49, ... 85 days after C0: the last one lands on 2026-12-12, two days before A's first dump.
    for (let i = 0; i < 6; i++) dumps.push(plain(C0 + (40 + i * 9) * DAY, '1.150.0', 'renderer'));
    return {
        directory: `${OTHER_HOME}/.config/Code/Crashpad/reports`,
        status: 'measured',
        error: null,
        caveat: 'caveat of the reader',
        scannedDumps: 15,
        omittedBeforeSince: 0,
        truncatedList: false,
        dumps,
        ...overrides,
    };
}

// ---------------------------------------------------------------------------
// Bench
// ---------------------------------------------------------------------------

let dir: string;
function tmp(name: string) {
    return path.join(dir, name);
}
function write(name: string, content: string | Buffer) {
    const file = tmp(name);
    fs.writeFileSync(file, content);
    return file;
}
function save(name: string, report: unknown) {
    return write(name, JSON.stringify(report, null, 2));
}
function run(args: string[]) {
    const r = spawnSync(process.execPath, [cliPath, ...args], { encoding: 'utf8' });
    return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}
const NM = NOT_MEASURED;

beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crashpad-compare-'));
});
afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
});

describe('crashpad-compare — two made-up samples (criterion 2)', () => {
    const a = affectedInventory();
    const b = controlInventory();
    const cmp = compareReports(a, b, { labelA: 'po-affected', labelB: 'po-control' });

    it('counts the dumps by class on both sides, with the delta', () => {
        const rows = Object.fromEntries(cmp.comparison.byClass.map((r: ClassRow) => [r.class, r]));
        expect(rows['renderer-v8-oom']).toEqual({ class: 'renderer-v8-oom', a: 7, b: 0, delta: 7 });
        expect(rows.renderer).toEqual({ class: 'renderer', a: 0, b: 6, delta: -6 });
        expect(rows.utility).toEqual({ class: 'utility', a: 0, b: 9, delta: -9 });
        expect(cmp.comparison.byClass.map((r: ClassRow) => r.class)).toEqual(['renderer', 'renderer-v8-oom', 'utility']);
    });

    it('puts the versions side by side: shared, only A, only B', () => {
        expect(cmp.sides.a.versions.vscode.list).toEqual(['1.150.0', '1.151.0']);
        expect(cmp.sides.b.versions.vscode.list).toEqual(['1.150.0']);
        expect(cmp.comparison.versions.vscode).toEqual({ status: 'measured', shared: ['1.150.0'], onlyA: ['1.151.0'], onlyB: [] });
        expect(cmp.comparison.versions.electron).toEqual({ status: 'measured', shared: ['43.8.13'], onlyA: [], onlyB: [] });
        expect(cmp.comparison.versions.extensionFolder).toEqual({
            status: 'measured',
            shared: [],
            onlyA: ['anthropic.claude-code-2.1.341-win32-x64', 'anthropic.claude-code-2.1.347-win32-x64', 'anthropic.claude-code-2.1.348-win32-x64', 'anthropic.claude-code-2.1.351-win32-x64'],
            onlyB: [],
        });
    });

    it('gives the time range each report covers, in UTC, and their overlap', () => {
        expect(cmp.sides.a.coverage.firstUtc).toBe('2026-12-14T14:41:48.000Z');
        expect(cmp.sides.a.coverage.lastUtc).toBe('2026-12-17T15:41:48.000Z');
        expect(cmp.sides.a.coverage.spanDays).toBeCloseTo(3.0417, 4);
        expect(cmp.sides.b.coverage.firstUtc).toBe('2026-09-18T02:03:00.000Z');
        expect(cmp.sides.b.coverage.lastUtc).toBe('2026-12-12T02:03:00.000Z');
        expect(cmp.comparison.coverageOverlapDays).toBe(0);
        expect(cmp.comparison.collectedTheSameWay).toBe(true);
        const overlap = compareReports(a, controlInventory({ dumps: [plain(T0 + DAY, '1.150.0'), plain(T0 + 3 * DAY, '1.150.0')] }));
        expect(overlap.comparison.coverageOverlapDays).toBeCloseTo(2, 6);
    });

    it('says a span the way a person says it, without "day(s)"', () => {
        expect(formatSpan(1)).toBe('1.00 day');
        expect(formatSpan(3.0417)).toBe('3.04 days');
        expect(formatSpan(0)).toBe('0.00 days');
        expect(formatSpan(Number.NaN)).toBe(NM);
        expect(formatComparisonText(cmp)).toContain('over 3.04 days');
        expect(formatComparisonText(cmp)).not.toContain('day(s)');
    });

    it('compares instants, never local time: a different local offset does not move a dump', () => {
        const east = dumpAt(T0, {}, { tzOffsetMinutesEast: 330, mtimeLocal: '2026-12-14T20:11:48.000+05:30' });
        const west = dumpAt(T0, {}, { tzOffsetMinutesEast: -300, mtimeLocal: '2026-12-14T09:41:48.000-05:00' });
        const c = compareReports({ ...a, dumps: [east] }, { ...b, dumps: [west] });
        expect(c.sides.a.coverage.firstUtc).toBe(c.sides.b.coverage.firstUtc);
        expect(c.sides.a.coverage.localOffsetsMinutesEast).toEqual([330]);
        expect(c.sides.b.coverage.localOffsetsMinutesEast).toEqual([-300]);
        expect(c.comparison.coverageOverlapDays).toBe(0);
        expect(c.comparison.byClass.find((r: ClassRow) => r.class === 'renderer')).toEqual({ class: 'renderer', a: 1, b: 1, delta: 0 });
    });

    it('refuses a local offset that a real zone cannot hold', () => {
        const impossible = dumpAt(T0, {}, { tzOffsetMinutesEast: 9999 });
        const notFinite = dumpAt(T0, {}, { tzOffsetMinutesEast: Number.POSITIVE_INFINITY });
        const notAnInteger = dumpAt(T0, {}, { tzOffsetMinutesEast: 60.5 });
        const c = compareReports({ ...a, dumps: [impossible, notFinite, notAnInteger] }, b);
        // None of them is an instant (all three share the same mtime): the
        // offsets are refused, the instants are not.
        expect(c.sides.a.coverage.localOffsetsMinutesEast).toEqual([]);
        expect(c.sides.a.coverage.dumpsWithoutUsableOffset).toBe(3);
    });

    it('counts a dump without a readable instant and does not let it into the range', () => {
        const undated = dumpAt(T0, {}, { mtimeUtc: 'not a date', mtimeMs: null });
        const c = compareReports({ ...a, dumps: [dumpAt(T0), undated] }, b);
        expect(c.sides.a.coverage.undated).toBe(1);
        expect(c.sides.a.coverage.firstUtc).toBe('2026-12-14T14:41:48.000Z');
        expect(c.sides.a.coverage.lastUtc).toBe('2026-12-14T14:41:48.000Z');
    });

    it('keeps labels out of object keys and keeps their order', () => {
        expect(cmp.labels).toEqual(['po-affected', 'po-control']);
        expect(Object.keys(cmp.sides)).toEqual(['a', 'b']);
        expect(cmp.sides.a.label).toBe('po-affected');
        expect(cmp.sides.b.label).toBe('po-control');
    });
});

describe('crashpad-compare — "not measured", never "no difference"', () => {
    const a = affectedInventory();

    it('a side whose directory could not be read is "not measured" on every value', () => {
        const unreadable = { directory: `${OTHER_HOME}\\AppData\\Roaming\\Code\\Crashpad\\reports`, status: 'unmeasured', error: `ENOENT: no such file or directory, scandir '${OTHER_HOME}\\AppData\\Roaming\\Code\\Crashpad\\reports'`, caveat: 'caveat of the reader', scannedDumps: 0, omittedBeforeSince: 0, truncatedList: false, dumps: [] };
        const c = compareReports(a, unreadable, { labelA: 'affected', labelB: 'control' });
        expect(c.sides.b.status).toBe(NM);
        expect(c.sides.b.counts.status).toBe(NM);
        expect(c.sides.b.versions.status).toBe(NM);
        expect(c.sides.b.coverage.status).toBe(NM);
        expect(c.comparison.comparable).toBe(false);
        expect(c.comparison.comparableReason).toContain('not measured');
        expect(c.comparison.byClass).toEqual([
            { class: 'renderer-v8-oom', a: 7, b: NM, delta: NM },
        ]);
        expect(c.comparison.versions.vscode.status).toBe(NM);
        expect(c.comparison.coverageOverlapDays).toBe(NM);
        expect(JSON.stringify(c)).not.toContain('someone-else');
        const text = formatComparisonText(c);
        expect(text).toContain('## Seat control — not measured');
        expect(text).toContain('inventory unmeasured: ENOENT\n');
        expect(text).not.toContain('scandir');
        expect(text).toContain('Comparable: no — at least one side is not measured: no class difference is computed');
        expect(text).toContain('| renderer-v8-oom | 7 | not measured | not measured |');
        for (const kind of ['vscode', 'electron', 'extensionFolder']) expect(text).toContain(`${kind}: not measured`);
        expect(text).toContain('Coverage overlap: not measured');
        // The comparison section itself never concludes: it has no verdict word, and
        // "none" (a MEASURED empty list) cannot appear while a side is not measured.
        const comparison = text.split('## Comparison')[1].toLowerCase();
        for (const verdict of ['no difference', 'identical', 'unchanged', 'equal', 'none']) expect(comparison).not.toContain(verdict);
    });

    it('an inventory that says "measured" but carries no dumps list is not measured', () => {
        const withoutList: Record<string, unknown> = { ...a };
        delete withoutList.dumps;
        const c = compareReports(withoutList, controlInventory());
        expect(c.sides.a.status).toBe(NM);
        expect(c.sides.a.counts.reason).toContain('no "dumps" list');
        // The other side's classes are still shown, each facing "not measured".
        expect(c.comparison.byClass).toEqual([
            { class: 'renderer', a: NM, b: 6, delta: NM },
            { class: 'utility', a: NM, b: 9, delta: NM },
        ]);
        expect(c.comparison.comparable).toBe(false);
    });

    it('a READ empty directory is a measured zero, not "not measured"', () => {
        const empty = { directory: 'x', status: 'measured', error: null, caveat: 'c', scannedDumps: 0, omittedBeforeSince: 0, truncatedList: false, dumps: [] };
        const c = compareReports(empty, controlInventory());
        expect(c.sides.a.status).toBe('measured');
        expect(c.sides.a.counts.listed).toBe(0);
        expect(c.sides.a.coverage.status).toBe(NM);
        expect(c.comparison.byClass).toEqual([
            { class: 'renderer', a: 0, b: 6, delta: -6 },
            { class: 'utility', a: 0, b: 9, delta: -9 },
        ]);
        expect(c.comparison.comparable).toBe(true);
        // A zero is a count of LISTED dumps: it is never read as "no crash".
        expect(c.caveat).toContain('prove nothing about crashes that left no dump');
    });

    it('two READ empty directories are a measured zero on both sides, and the table says 0', () => {
        const empty = { directory: 'x', status: 'measured', error: null, caveat: 'c', scannedDumps: 0, omittedBeforeSince: 0, truncatedList: false, dumps: [] };
        const c = compareReports(empty, { ...empty });
        const text = formatComparisonText(c);
        expect(text).toContain('| (no dump listed on either side) | 0 | 0 | 0 |');
        expect(text).not.toContain('not measured | not measured');
    });

    it('names a capped list and a --since window on the side that carries them', () => {
        const capped = controlInventory({ truncatedList: true, omittedBeforeSince: 40, scannedDumps: 55 });
        const c = compareReports(a, capped);
        expect(c.sides.b.limits.join('\n')).toContain('capped by --max-files');
        expect(c.sides.b.limits.join('\n')).toContain('40 dump(s) left out by --since');
        expect(c.sides.a.limits.join('\n')).not.toContain('capped');
        expect(c.comparison.collectedTheSameWay).toBe(false);
    });

    it('says which end of a capped list is missing', () => {
        const capped = controlInventory({ truncatedList: true });
        const c = compareReports(a, capped);
        expect(c.sides.b.limits.join('\n')).toContain('the OLDEST dumps are absent from the report, not from the seat');
    });

    it('counts unreadable dumps as unmeasured and says they are never "no OOM"', () => {
        const holes = affectedInventory({
            scannedDumps: 9,
            dumps: [oom(T0, '1.150.0', 'ext-a'), dumpAt(T0 + DAY, { status: 'unmeasured', reason: 'truncated', classification: 'unmeasured', complete: false }), dumpAt(T0 + DAY, { status: 'unmeasured', reason: 'over-cap', classification: 'unmeasured', complete: false })],
        });
        const c = compareReports(holes, controlInventory());
        expect(c.sides.a.counts.unmeasuredDumps).toBe(2);
        expect(c.sides.a.counts.incompleteDumps).toBe(0);
        expect(c.sides.a.limits.join('\n')).toContain('2 listed dump(s) could not be read: those are unmeasured, never "no OOM"');
    });

    it('a delta between counts that are only lower bounds is NOT measured', () => {
        // A dump that could not be read would have carried a class of its own:
        // the counts are lower bounds, so their difference is not a difference.
        const holes = affectedInventory({
            dumps: [oom(T0, '1.150.0', 'ext-a'), dumpAt(T0 + DAY, { status: 'unmeasured', classification: 'unmeasured', complete: false })],
        });
        const c = compareReports(holes, controlInventory());
        expect(c.comparison.classCountsExact).toEqual({ a: false, b: true });
        expect(c.comparison.classDeltaExact).toBe(false);
        expect(c.comparison.classDeltaNote).toContain('the counts are lower bounds');
        for (const row of c.comparison.byClass) expect(row.delta).toBe(NM);
        expect(formatComparisonText(c)).toContain('A − B is not measured for the classes');
    });

    it('a dump read up to the byte budget only is reported, and is not counted twice', () => {
        const partial = affectedInventory({ dumps: [oom(T0, '1.150.0', 'ext-a', { complete: false })] });
        const c = compareReports(partial, controlInventory());
        expect(c.sides.a.counts.incompleteDumps).toBe(1);
        expect(c.sides.a.counts.unmeasuredDumps).toBe(0);
        expect(c.sides.a.limits.join('\n')).toContain('1 dump(s) read up to the byte budget only');
        expect(c.sides.a.limits.join('\n')).not.toContain('could not be read');
    });

    it('a missing reader counter is "not measured", never zero', () => {
        const old: Record<string, unknown> = { ...a };
        delete old.scannedDumps;
        delete old.omittedBeforeSince;
        const c = compareReports(old, controlInventory());
        expect(c.sides.a.counts.scannedDumps).toBe(NM);
        expect(c.sides.a.counts.omittedBeforeSince).toBe(NM);
        expect(c.sides.a.limits.join('\n')).toContain('scannedDumps missing');
        expect(c.sides.a.limits.join('\n')).toContain('omittedBeforeSince missing');
        expect(c.comparison.collectedTheSameWay).toBe(false);
    });

    it('a side where no measured dump carries a version has no version, not "the same version"', () => {
        const mute = { ...a, dumps: [dumpAt(T0, { classification: 'utility', processType: 'utility' })] };
        const c = compareReports(mute, controlInventory());
        expect(c.sides.a.versions.vscode.status).toBe(NM);
        expect(c.sides.a.versions.electron.status).toBe(NM);
        expect(c.sides.a.versions.extensionFolder.status).toBe(NM);
        expect(c.sides.a.versions.measuredDumpsWithoutVersion).toBe(1);
        expect(c.comparison.versions.vscode).toEqual({ status: NM, shared: [], onlyA: [], onlyB: [] });
        const both = compareReports(mute, mute);
        expect(both.comparison.versions.vscode.status).toBe(NM);
    });

    it('says which questions this report does not answer', () => {
        expect(compareReports(a, controlInventory()).sides.a.limits.join('\n')).toContain('memory, GPU and Windows events are not in this report');
    });

    it('gives two seats of the same name two different names, and never a key', () => {
        const c = compareReports(a, controlInventory(), { labelA: 'po', labelB: 'po' });
        expect(c.labels).toEqual(['po', 'po (2)']);
        expect(Object.keys(c.sides)).toEqual(['a', 'b']);
        expect(c.sides.b.label).toBe('po (2)');
        const defaults = compareReports(a, controlInventory(), { labelB: 'A' });
        expect(defaults.labels).toEqual(['A', 'A (2)']);
        const blank = compareReports(a, controlInventory(), { labelA: '   ', labelB: '' });
        expect(blank.labels).toEqual(['A', 'B']);
    });
});

describe('crashpad-compare — exportable report (criterion 4)', () => {
    const a = affectedInventory();
    const b = controlInventory();

    it('carries no dump name, no reports directory and no home of any user', () => {
        const needles = ['272b82f6-', 'someone-else', 'vscode-resource', 'AppData', '.config/Code', 'vscode-cdn.net'];
        const leaked = (text: string) => needles.filter((needle) => text.includes(needle));
        expect(leaked(JSON.stringify(compareReports(a, b)))).toEqual([]);
        expect(leaked(formatComparisonText(compareReports(a, b)))).toEqual([]);
    });

    it('prints a class of the vocabulary, and COUNTS a class outside it', () => {
        // The needle is planted where the tool READS it: the classification.
        const crafted = affectedInventory({
            dumps: [dumpAt(T0, { classification: MARKER, processType: MARKER, simpleAnnotations: { _version: '1.150.0' } })],
        });
        const c = compareReports(crafted, controlInventory());
        const text = JSON.stringify(c) + formatComparisonText(c);
        expect(text).not.toContain(MARKER);
        // The class is bucketed, counted, and named as counted.
        expect(c.sides.a.counts.byClass).toEqual({ other: 1 });
        expect(c.sides.a.counts.unrecognisedClassDumps).toBe(1);
        expect(c.sides.a.limits.join('\n')).toContain('1 dump(s) carried a class outside the known vocabulary');
        // A class of the vocabulary IS printed.
        expect(compareReports(a, b).sides.a.counts.byClass['renderer-v8-oom']).toBe(7);
    });

    it('prints a version and an extension id, and COUNTS a value without a known shape', () => {
        const crafted = affectedInventory({
            dumps: [
                oom(T0, MARKER, 'anthropic.claude-code-2.1.341-win32-x64'),
                oom(T0 + DAY, '1.150.0', MARKER),
            ],
        });
        const c = compareReports(crafted, controlInventory());
        const text = JSON.stringify(c) + formatComparisonText(c);
        expect(text).not.toContain(MARKER);
        // The version that has a shape is printed, the one that has none is not.
        expect(c.sides.a.versions.vscode.list).toEqual(['1.150.0']);
        expect(c.sides.a.versions.extensionFolder.list).toEqual(['anthropic.claude-code-2.1.341-win32-x64']);
        expect(c.sides.a.versions.valuesNotPrinted).toBe(2);
        expect(c.sides.a.limits.join('\n')).toContain('2 version or extension value(s) had no known shape');
    });

    it('COUNTS a token that takes the look of a version or of an extension', () => {
        const crafted = affectedInventory({
            dumps: [
                oom(T0, '1.2.3-ZZsecretTOKEN1234567890abcd', 'sk-live.abc123def456'),
                oom(T0 + DAY, '1.2.3+ZZsecretTOKEN', 'sk-live.abc123-9zzSecret'),
            ],
        });
        const c = compareReports(crafted, controlInventory());
        const text = JSON.stringify(c) + formatComparisonText(c);
        expect(text).not.toMatch(/secret|sk-live/i);
        expect(c.sides.a.versions.valuesNotPrinted).toBe(4);
    });

    it('still prints the pre-releases and the platform folders a seat really carries', () => {
        const versions = ['1.151.0-insider', '1.150.0-beta.10', '44.0.0-nightly.20261201'];
        const folders = ['ms-python.python-2026.18.0-win32-x64', 'eamodio.gitlens-17.8.1', 'ms-toolsai.jupyter-2026.9.1100000000-darwin-arm64'];
        const inventory = affectedInventory({ dumps: versions.map((v, i) => oom(T0 + i * DAY, v, folders[i])) });
        const side = compareReports(inventory, controlInventory()).sides.a.versions;
        expect(side.vscode.list).toEqual([...versions].sort());
        expect(side.extensionFolder.list).toEqual([...folders].sort());
        expect(side.valuesNotPrinted).toBeUndefined();
    });

    it('names a side that could not be read by its error code, never by what the file carried', () => {
        const unread = (extra: Record<string, unknown>) => ({ status: 'unmeasured', error: null, dumps: [], ...extra });
        const text = (b2: unknown) => formatComparisonText(compareReports(a, b2));
        expect(text(unread({ error: "EACCES: permission denied, scandir 'D:\\Dumps\\client-name'" }))).toContain('inventory unmeasured: EACCES\n');
        expect(text(unread({ error: "EACCES: permission denied, scandir 'D:\\Dumps\\client-name'" }))).not.toContain('client-name');
        expect(text(unread({ error: 'no-directory: pass --dir (APPDATA is not set)' }))).toContain('inventory unmeasured: no-directory\n');
        expect(text(unread({ error: MARKER }))).toContain('inventory unmeasured: unrecognised error\n');
        expect(text(unread({ error: MARKER }))).not.toContain(MARKER);
        expect(text(unread({ status: MARKER }))).not.toContain(MARKER);
    });

    it('never lets a class name reach a prototype', () => {
        const crafted = affectedInventory({
            dumps: [dumpAt(T0, { classification: '__proto__', processType: '__proto__', simpleAnnotations: { _version: '1.150.0' } })],
        });
        const c = compareReports(crafted, controlInventory());
        expect(c.sides.a.counts.byClass).toEqual({ other: 1 });
        expect(({} as Record<string, unknown>).polluted).toBeUndefined();
        expect(Object.prototype).not.toHaveProperty('polluted');
    });

    it('keeps an own "__proto__" key when redacting a tree', () => {
        const tree = JSON.parse('{"__proto__":{"polluted":"yes"},"keep":"kept"}');
        const redacted = redactTree(tree) as Record<string, unknown>;
        expect(Object.hasOwn(redacted, '__proto__')).toBe(true);
        expect(Object.getPrototypeOf(redacted)).toBe(Object.prototype);
        expect(({} as Record<string, unknown>).polluted).toBeUndefined();
        expect(redacted.keep).toBe('kept');
    });

    it('redacts the home of ANY user, in any slash style, and inside an error message', () => {
        const forms = [
            'C:\\Users\\someone-else\\x',
            'C:/Users/someone-else/x',
            'c:\\users\\someone-else\\x',
            '/home/someone-else/x',
            'C%3A/Users/someone-else/x',
            'c%3a%5cusers%5csomeone-else%5cx',
            'C:\\Users\\someone-else',
            '/home/someone-else',
            'D:\\Profiles\\someone-else\\x',
        ];
        for (const form of forms) {
            expect(redactPersonalPaths(`scandir '${form}' failed`), form).toBe("scandir '<home>' failed");
        }
        expect(redactPersonalPaths('/home/alice/a and /home/bob/b')).toBe('<home> and <home>');
        expect(redactPersonalPaths('renderer-v8-oom 1.151.0 anthropic.claude-code-2.1.351-win32-x64')).toBe('renderer-v8-oom 1.151.0 anthropic.claude-code-2.1.351-win32-x64');
        expect(redactPersonalPaths(5)).toBe(5);
    });

    it('redacts in LINEAR time: a run of separators is not retried from every position', () => {
        // The previous single-regex version backtracked over the run: 34 957 ms
        // for 100 000 backslashes (measured 24/12).
        const text = '\\'.repeat(100_000);
        const started = Date.now();
        const redacted = redactPersonalPaths(text);
        const elapsed = Date.now() - started;
        expect(typeof redacted).toBe('string');
        expect(elapsed).toBeLessThan(5_000);
    });

    it('redacts a label that was given as a personal path', () => {
        // Everything below the home goes with it: a folder name is personal too.
        const c = compareReports(a, b, { labelA: `${OTHER_HOME}\\Desktop\\seat A`, labelB: `${OTHER_HOME}/seat-b` });
        expect(c.labels).toEqual(['<home> A', '<home>']);
        expect(c.sides.a.label).toBe('<home> A');
        expect(JSON.stringify(c)).not.toContain('someone-else');
    });

    it('a label that breaks the text layout is flattened', () => {
        const c = compareReports(a, controlInventory(), { labelA: 'a|b\nc', labelB: 'status' });
        // A newline is a control character: the label is REPLACED, not clipped
        // around it — the rest of the text is free text, not a shape.
        expect(c.labels).toEqual(['(redacted: control characters)', 'status']);
        const lines = formatComparisonText(c).split('\n');
        expect(lines.filter((line: string) => line === 'A = (redacted: control characters) | B = status')).toHaveLength(1);
        expect(lines.filter((line: string) => line === '## Seat (redacted: control characters) — measured')).toHaveLength(1);
        // A `|` in a label never reaches the table layout.
        expect(lines.filter((line: string) => line.includes('| a|b'))).toHaveLength(0);
        expect(formatComparisonText(c)).not.toContain('a|b');
    });
});

describe('crashpad-compare — scale', () => {
    it('compares 150 000 dumps without blowing up', () => {
        const dumps: unknown[] = [];
        for (let i = 0; i < 150_000; i++) dumps.push(plain(T0 + i * 1_000, '1.150.0', 'renderer'));
        const big = { ...affectedInventory(), scannedDumps: 150_000, dumps };
        const c = compareReports(big, controlInventory());
        expect(c.sides.a.counts.listed).toBe(150_000);
        expect(c.comparison.byClass.find((r: ClassRow) => r.class === 'renderer')?.a).toBe(150_000);
        expect(c.sides.a.coverage.firstUtc).toBe('2026-12-14T14:41:48.000Z');
    });
});

describe('crashpad-compare.mjs — CLI', () => {
    const a = affectedInventory();
    const b = controlInventory();

    it('prints the comparison as text and exits 0', () => {
        const r = run(['--a', save('a.json', a), '--b', save('b.json', b), '--label-a', 'affected', '--label-b', 'control']);
        expect(r.status).toBe(0);
        expect(r.stderr).toBe('');
        expect(r.stdout).toContain('A = affected | B = control');
        expect(r.stdout).toContain('| renderer-v8-oom | 7 | 0 | 7 |');
        expect(r.stdout).toContain('| renderer | 0 | 6 | -6 |');
        expect(r.stdout).toContain('VS Code: 1.150.0, 1.151.0 | Electron: 43.8.13');
        expect(r.stdout).toContain('vscode: shared 1.150.0 | only A 1.151.0 | only B none');
    });

    it('prints JSON that redacts personal paths, labels included', () => {
        const r = run(['--a', save('a.json', a), '--b', save('b.json', b), '--json', '--label-a', `${OTHER_HOME}/seat`]);
        expect(r.status).toBe(0);
        const out = JSON.parse(r.stdout);
        expect(out.schema).toBe('roo-extensions/crashpad-compare@1');
        expect(out.labels).toEqual(['<home>', 'B']);
        expect(JSON.stringify(out)).not.toContain('someone-else');
    });

    it('writes the report with --out (UTF-8, no BOM) and nothing else on stdout', () => {
        const out = tmp('comparison.json');
        const r = run(['--a', save('a.json', a), '--b', save('b.json', b), '--json', '--out', out]);
        expect(r.status).toBe(0);
        expect(r.stdout.trim()).toMatch(/^Report written to .*comparison\.json \(\d+ bytes\)\.$/);
        const buf = fs.readFileSync(out);
        expect(buf.subarray(0, 3)).not.toEqual(Buffer.from([0xef, 0xbb, 0xbf]));
        const text = buf.toString('utf8');
        expect(text.endsWith('\n')).toBe(true);
        expect(JSON.parse(text).comparison.byClass[0]).toEqual({ class: 'renderer', a: 0, b: 6, delta: -6 });
        expect(fs.readdirSync(dir).filter((n) => n.includes('.tmp-'))).toEqual([]);
    });

    it('never overwrites an existing file with --out (exit 2, content kept)', () => {
        const out = write('comparison.txt', 'PREVIOUS REPORT');
        const r = run(['--a', save('a.json', a), '--b', save('b.json', b), '--out', out]);
        expect(r.status).toBe(2);
        expect(r.stderr).toContain('not overwritten');
        expect(fs.readFileSync(out, 'utf8')).toBe('PREVIOUS REPORT');
    });

    it('refuses --out when it is one of the inputs (exit 2, inputs kept)', () => {
        const fileA = save('a.json', a);
        const before = fs.readFileSync(fileA, 'utf8');
        const r = run(['--a', fileA, '--b', save('b.json', b), '--out', fileA]);
        expect(r.status).toBe(2);
        expect(r.stderr).toContain('must not be one of the input reports');
        expect(fs.readFileSync(fileA, 'utf8')).toBe(before);
    });

    it('leaves no temporary file when --out cannot be written', () => {
        const missingDir = path.join(dir, 'no-such-dir', 'comparison.json');
        const r = run(['--a', save('a.json', a), '--b', save('b.json', b), '--out', missingDir]);
        expect(r.status).toBe(2);
        expect(r.stderr).toContain('could not be written');
        expect(fs.readdirSync(dir).filter((n) => n.includes('.tmp-'))).toEqual([]);
    });

    it('reads the UTF-16 LE that Windows PowerShell 5.1 writes with >, and a UTF-8 BOM', () => {
        const text = JSON.stringify(a);
        const utf16 = write('a-utf16.json', Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]));
        const bom = write('a-bom.json', Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text, 'utf8')]));
        for (const file of [utf16, bom]) {
            const r = run(['--a', file, '--b', save('b.json', b)]);
            expect(r.status).toBe(0);
            expect(r.stdout).toContain('| renderer-v8-oom | 7 | 0 | 7 |');
        }
    });

    it('exits 1 when an input cannot be read, and echoes no path', () => {
        const absent = path.join(dir, 'absent.json');
        const r = run(['--a', absent, '--b', save('b.json', b)]);
        expect(r.status).toBe(EXIT_UNREADABLE);
        expect(r.stderr).toContain('cannot be read');
        expect(r.stderr).toContain('--a');
        expect(r.stderr).not.toContain(absent);
        expect(r.stderr).not.toContain(dir);
        expect(r.stdout).toBe('');
    });

    it('exits 2 on a file that is not an inventory, naming the way to produce one', () => {
        const cases: Array<[string, string, RegExp]> = [
            ['not-json.json', 'hello', /not valid JSON/],
            ['array.json', '[]', /expected a JSON object/],
            ['text.json', 'Crashpad inventory — status: measured', /not valid JSON/],
            ['no-status.json', JSON.stringify({ dumps: [] }), /missing or unknown "status"/],
        ];
        for (const [name, content, pattern] of cases) {
            const r = run(['--a', write(name, content), '--b', save('b.json', b)]);
            expect(r.status).toBe(EXIT_INVALID);
            expect(r.stderr).toMatch(pattern);
            expect(r.stderr).toContain('crashpad-dumps.mjs --json');
        }
    });

    it('exits 2 on a usage error, including a value option given without its value', () => {
        const fileA = save('a.json', a);
        const fileB = save('b.json', b);
        expect(run(['--a', fileA]).status).toBe(2);
        expect(run(['--a', fileA, '--b', fileB, '--out', '--json']).stderr).toContain('--out requires a value');
        expect(run(['--a', fileA, '--b', fileB, '--label-a']).stderr).toContain('--label-a requires a value');
        expect(run(['--a', fileA, '--b', fileB, '--force']).stderr).toContain('Unknown argument: --force');
    });

    it('never echoes a path on stderr', () => {
        const secretPath = path.join(dir, 'somewhere', 'private-report.json');
        const unknown = run(['--a', save('a.json', a), '--b', save('b.json', b), secretPath]);
        expect(unknown.status).toBe(EXIT_INVALID);
        expect(unknown.stderr).not.toContain(secretPath);
        expect(unknown.stderr).not.toContain(dir);
        const existingOut = write('existing.json', 'PREVIOUS');
        const existing = run(['--a', save('a.json', a), '--b', save('b.json', b), '--out', existingOut]);
        expect(existing.status).toBe(EXIT_INVALID);
        expect(existing.stderr).not.toContain(dir);
        expect(existing.stderr).not.toContain(existingOut);
    });

    it('--help exits 0 and states the options and the exit codes', () => {
        const r = run(['--help']);
        expect(r.status).toBe(0);
        expect(r.stdout).toContain('Usage: node scripts/crashpad-compare.mjs --a <report.json> --b <report.json>');
        expect(r.stdout).toContain('never "no difference"');
        expect(r.stdout).toContain('--label-a');
        expect(r.stdout).toContain('--label-b');
        expect(r.stdout).toContain('--json');
        expect(r.stdout).toContain('--out');
        expect(r.stdout).toContain('Exit codes:');
        expect(r.stdout).toContain('1  an input file could not be read');
        expect(r.stdout).toContain('2  usage error');
    });

    it('pins the exit codes the module exports', () => {
        expect(UNREADABLE_INPUT_EXIT).toBe(EXIT_UNREADABLE);
        expect(INVALID_INPUT_EXIT).toBe(EXIT_INVALID);
    });

    it('parseReportSource separates an invalid shape from a valid one', () => {
        expect(parseReportSource('{"status":"measured","dumps":[]}', 'x')).toEqual({ ok: true, report: { status: 'measured', dumps: [] } });
        expect(parseReportSource('{"status":"measured"}', 'x').ok).toBe(true);
        expect(parseReportSource('{"status":"guess"}', 'x').code).toBe(EXIT_INVALID);
    });
});
