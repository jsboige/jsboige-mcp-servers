/**
 * Unit coverage for the bounded Crashpad dump reader (roo-extensions#5481).
 *
 * The fixtures are synthetic minidumps built here byte-for-byte from the
 * Crashpad structs (MDMP header, MINIDUMP_DIRECTORY, MinidumpCrashpadInfo,
 * MinidumpModuleCrashpadInfo, MinidumpAnnotationList, MinidumpSimpleStringDictionary,
 * MinidumpUTF8String / MinidumpByteArray). Real temp directories are used (not
 * fs mocks): the behavior under test IS filesystem interaction and byte-level
 * parsing.
 *
 * What the tests pin (acceptance criteria 1, 2, 3 of #5481):
 *   - a renderer V8 OOM dump is distinguished from a plain renderer dump and
 *     from an extension-host dump;
 *   - an unreadable / invalid / truncated / over-cap dump is `unmeasured`,
 *     never a "not an OOM" false negative — while positive evidence read
 *     before a cap stays positive;
 *   - bounds: annotation count, value length, per-dump byte budget;
 *   - UTC + explicit local offset timestamps, --since retention, list cap;
 *   - home-directory redaction (Windows, forward-slash, URL-encoded, Linux
 *     /home/<user> and /root forms);
 *   - annotation precedence: first writer wins across modules and sources,
 *     a nameless annotation is skipped, an empty v8-oom value is not positive;
 *   - CLI exit codes (0 measured, 1 unreadable dir, 2 usage error — including
 *     a value option given without its value).
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const libPath = new URL('../../../scripts/lib/crashpad-dump.mjs', import.meta.url);
const cliPath = new URL('../../../scripts/crashpad-dumps.mjs', import.meta.url);
const {
    readDumpSignature,
    inventoryCrashpadReports,
    classifySignature,
    extractV8OomEvidence,
    hasV8OomAnnotation,
    localIsoWithOffset,
    localOffsetMinutesEast,
    redactHome,
    vscodeVersionsFromSignature,
    parseSinceMs,
    DUMP_READ_LIMITS,
    INVENTORY_CAVEAT,
    DumpReadError,
    CRASHPAD_INFO_STREAM_TYPE,
} = await import(libPath.href);

// ---------------------------------------------------------------------------
// Synthetic minidump builder
// ---------------------------------------------------------------------------

interface AnnotationSpec {
    name: string;
    value: string;
    type?: number;
}
interface ModuleSources {
    simple?: Record<string, string>;
    annotations?: AnnotationSpec[];
}
interface DumpSpec {
    timeDateStamp?: number;
    simple?: Record<string, string>;
    annotations?: AnnotationSpec[];
    moduleSimple?: Record<string, string>;
    laterModules?: ModuleSources[];
    extraStreams?: number;
    moduleLinks?: number;
    crashpadInfoVersion?: number;
}

class Writer {
    private chunks: Buffer[] = [];
    private len = 0;
    get offset(): number {
        return this.len;
    }
    append(buf: Buffer): number {
        const at = this.len;
        this.chunks.push(buf);
        this.len += buf.length;
        return at;
    }
    buffer(): Buffer {
        return Buffer.concat(this.chunks);
    }
}

function u32(n: number): Buffer {
    const b = Buffer.alloc(4);
    b.writeUInt32LE(n >>> 0);
    return b;
}
function utf8String(s: string): Buffer {
    const bytes = Buffer.from(s, 'utf8');
    return Buffer.concat([u32(bytes.length), bytes]);
}
function loc(size: number, rva: number): Buffer {
    return Buffer.concat([u32(size), u32(rva)]);
}

function buildMinidump(spec: DumpSpec = {}): Buffer {
    const w = new Writer();
    const extraStreams = spec.extraStreams ?? 0;
    const nStreams = 1 + extraStreams;
    w.append(Buffer.alloc(32)); // header, patched below
    const dirOff = w.append(Buffer.alloc(12 * nStreams));
    const cpOff = w.append(Buffer.alloc(64));

    // simple annotations dictionary
    const simplePairs = Object.entries(spec.simple ?? {});
    const simpleDictOff = simplePairs.length ? w.append(Buffer.alloc(4 + simplePairs.length * 8)) : 0;
    const simpleStringOffsets = simplePairs.map(([k, v]) => ({
        keyOff: w.append(utf8String(k)),
        valueOff: w.append(utf8String(v)),
    }));

    // module list + module Crashpad info + annotation objects list
    const annotations = spec.annotations ?? [];
    const moduleLinks = spec.moduleLinks ?? 1;
    const moduleListOff = w.append(Buffer.alloc(4 + moduleLinks * 12));
    const infoOffsets: number[] = [];
    let annListOff = 0;
    let annEntryOffsets: Array<{ nameOff: number; valueOff: number; type: number }> = [];
    if (annotations.length) {
        annListOff = w.append(Buffer.alloc(4 + annotations.length * 12));
        annEntryOffsets = annotations.map((a) => ({
            nameOff: w.append(utf8String(a.name)),
            valueOff: w.append(utf8String(a.value)),
            type: a.type ?? 1,
        }));
    }
    for (let i = 0; i < moduleLinks; i++) {
        const infoOff = w.append(Buffer.alloc(28));
        infoOffsets.push(infoOff);
        void infoOff;
    }

    // Module-level sources the fixture never carried before: a simple dictionary
    // on module 0 (`moduleSimple`) and both sources on the later modules
    // (`laterModules[i-1]` = module i) — the shape that pins the cross-module
    // precedence. Appended after the module info blocks, so a fixture without
    // them keeps its exact bytes.
    interface DictBuf {
        off: number;
        pairs: Array<[string, string]>;
        strings: Array<{ keyOff: number; valueOff: number }>;
    }
    interface ListBuf {
        off: number;
        items: AnnotationSpec[];
        strings: Array<{ nameOff: number; valueOff: number }>;
    }
    const addDict = (dict?: Record<string, string>): DictBuf | null => {
        const pairs = Object.entries(dict ?? {});
        if (!pairs.length) return null;
        const off = w.append(Buffer.alloc(4 + pairs.length * 8));
        const strings = pairs.map(([k, v]) => ({ keyOff: w.append(utf8String(k)), valueOff: w.append(utf8String(v)) }));
        return { off, pairs, strings };
    };
    const addList = (items?: AnnotationSpec[]): ListBuf | null => {
        if (!items?.length) return null;
        const off = w.append(Buffer.alloc(4 + items.length * 12));
        const strings = items.map((a) => ({ nameOff: w.append(utf8String(a.name)), valueOff: w.append(utf8String(a.value)) }));
        return { off, items, strings };
    };
    const laterModules = spec.laterModules ?? [];
    const moduleDicts = [addDict(spec.moduleSimple), ...laterModules.map((m) => addDict(m.simple))];
    const laterLists = laterModules.map((m) => addList(m.annotations));
    const descOfList = (l: ListBuf | null) => (l ? loc(4 + l.items.length * 12, l.off) : loc(0, 0));

    const out = w.buffer();

    // header: MDMP version nStreams dirRva checksum timeDateStamp flags(u64)
    out.write('MDMP', 0, 'latin1');
    out.writeUInt32LE(0xa793, 4);
    out.writeUInt32LE(nStreams, 8);
    out.writeUInt32LE(dirOff, 12);
    out.writeUInt32LE(0, 16);
    out.writeUInt32LE(spec.timeDateStamp ?? 0, 20);
    out.writeBigUInt64LE(0n, 24);

    // directory: dummy streams first, CrashpadInfo last
    for (let i = 0; i < extraStreams; i++) {
        const off = dirOff + i * 12;
        out.writeUInt32LE(3 + i, off);
        out.writeUInt32LE(0, off + 4);
        out.writeUInt32LE(0, off + 8);
    }
    const cpEntry = dirOff + extraStreams * 12;
    out.writeUInt32LE(CRASHPAD_INFO_STREAM_TYPE, cpEntry);
    out.writeUInt32LE(64, cpEntry + 4);
    out.writeUInt32LE(cpOff, cpEntry + 8);

    // CrashpadInfo: version u32 | report_id 16 | client_id 16 | simple desc | module_list desc | reserved | address_mask u64
    out.writeUInt32LE(spec.crashpadInfoVersion ?? 1, cpOff);
    const simpleDesc = simplePairs.length ? loc(4 + simplePairs.length * 8, simpleDictOff) : loc(0, 0);
    simpleDesc.copy(out, cpOff + 36);
    loc(4 + moduleLinks * 12, moduleListOff).copy(out, cpOff + 44);
    out.writeUInt32LE(0, cpOff + 52);
    out.writeBigUInt64LE(0n, cpOff + 56);

    if (simplePairs.length) {
        out.writeUInt32LE(simplePairs.length, simpleDictOff);
        simpleStringOffsets.forEach((s, i) => {
            out.writeUInt32LE(s.keyOff, simpleDictOff + 4 + i * 8);
            out.writeUInt32LE(s.valueOff, simpleDictOff + 4 + i * 8 + 4);
        });
    }

    out.writeUInt32LE(moduleLinks, moduleListOff);
    const annDesc = annotations.length ? loc(4 + annotations.length * 12, annListOff) : loc(0, 0);
    infoOffsets.forEach((infoOff, i) => {
        // MinidumpModuleCrashpadInfoLink { moduleListIndex, location { size, rva } }
        out.writeUInt32LE(i, moduleListOff + 4 + i * 12);
        out.writeUInt32LE(28, moduleListOff + 4 + i * 12 + 4);
        out.writeUInt32LE(infoOff, moduleListOff + 4 + i * 12 + 8);
        // MinidumpModuleCrashpadInfo: version | list_annotations | simple_annotations | annotation_objects
        out.writeUInt32LE(1, infoOff);
        loc(0, 0).copy(out, infoOff + 4);
        const dict = moduleDicts[i];
        const list = i === 0 ? annDesc : descOfList(laterLists[i - 1]);
        (dict ? loc(4 + dict.pairs.length * 8, dict.off) : loc(0, 0)).copy(out, infoOff + 12);
        list.copy(out, infoOff + 20);
    });

    if (annotations.length) {
        out.writeUInt32LE(annotations.length, annListOff);
        annEntryOffsets.forEach((a, i) => {
            const off = annListOff + 4 + i * 12;
            out.writeUInt32LE(a.nameOff, off);
            out.writeUInt16LE(a.type, off + 4);
            out.writeUInt16LE(0, off + 6);
            out.writeUInt32LE(a.valueOff, off + 8);
        });
    }
    moduleDicts.forEach((d) => {
        if (!d) return;
        out.writeUInt32LE(d.pairs.length, d.off);
        d.strings.forEach((s, i) => {
            out.writeUInt32LE(s.keyOff, d.off + 4 + i * 8);
            out.writeUInt32LE(s.valueOff, d.off + 4 + i * 8 + 4);
        });
    });
    laterLists.forEach((l) => {
        if (!l) return;
        out.writeUInt32LE(l.items.length, l.off);
        l.strings.forEach((a, i) => {
            const off = l.off + 4 + i * 12;
            out.writeUInt32LE(a.nameOff, off);
            out.writeUInt16LE(l.items[i].type ?? 1, off + 4);
            out.writeUInt16LE(0, off + 6);
            out.writeUInt32LE(a.valueOff, off + 8);
        });
    });
    return out;
}

const OOM_ANNOTATIONS: AnnotationSpec[] = [
    { name: 'ptype', value: 'renderer' },
    { name: 'process_type', value: 'renderer' },
    { name: 'v8-oom-location', value: 'CALL_AND_RETRY_LAST' },
    { name: 'v8-oom-main-cage-size', value: '4096.00MB' },
    { name: 'v8-oom-main-cage-free-size', value: '85.25MB' },
    { name: 'v8-oom-main-cage-largest-free-region', value: '512.00KB' },
    { name: 'v8-oom-main-cage-last-alloc-status', value: 'ran out of reservation' },
    { name: 'electron.v8-oom.heap.used', value: '3251317652' },
    { name: 'electron.v8-oom.heap.limit', value: '4395630592' },
    { name: 'electron.v8-oom.stack', value: 'Heap: used=3100.7MB limit=4192.0MB (at cage limit, stack unavailable)' },
    {
        name: 'v8-oom-stack',
        value: 'https://file+.vscode-resource.vscode-cdn.net/c%3A/Users/JaneDoe/.vscode/extensions/anthropic.claude-code-2.1.347-win32-x64/webview/index.js',
    },
];

const VSCODE_SIMPLE = {
    _companyName: 'Microsoft',
    _productName: 'VSCode',
    _version: '1.150.0',
    plat: 'Win64',
    prod: 'Electron',
    ver: '43.8.13',
};

let tmpRoot: string;

function writeDump(name: string, spec: DumpSpec): string {
    const full = path.join(tmpRoot, name);
    fs.writeFileSync(full, buildMinidump(spec));
    return full;
}

beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'crashpad-dump-test-'));
});

afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Classification
// ---------------------------------------------------------------------------

describe('readDumpSignature — classification', () => {
    it('classifies a renderer V8 OOM dump as renderer-v8-oom with its evidence', () => {
        const full = writeDump('oom.dmp', {
            timeDateStamp: Date.UTC(2026, 11, 15, 23, 6, 5) / 1000,
            simple: VSCODE_SIMPLE,
            annotations: OOM_ANNOTATIONS,
        });
        const sig = readDumpSignature(full);
        expect(sig.status).toBe('measured');
        expect(sig.complete).toBe(true);
        expect(sig.classification).toBe('renderer-v8-oom');
        expect(sig.processType).toBe('renderer');
        expect(sig.headerTimeUtc).toBe('2026-12-15T23:06:05.000Z');
        // merged map: module annotation objects (11) + process-level simple annotations (6 versions)
        expect(sig.annotationsTotal).toBe(OOM_ANNOTATIONS.length + Object.keys(VSCODE_SIMPLE).length);
        expect(sig.v8Oom).not.toBeNull();
        expect(sig.v8Oom.location).toBe('CALL_AND_RETRY_LAST');
        expect(sig.v8Oom.mainCageSize).toBe('4096.00MB');
        expect(sig.v8Oom.mainCageFreeSize).toBe('85.25MB');
        expect(sig.v8Oom.mainCageLastAllocStatus).toBe('ran out of reservation');
        expect(sig.v8Oom.heapUsedBytes).toBe(3251317652);
        expect(sig.v8Oom.heapLimitBytes).toBe(4395630592);
        expect(sig.v8Oom.extensionFolder).toBe('anthropic.claude-code-2.1.347-win32-x64');
        expect(vscodeVersionsFromSignature(sig)).toEqual({
            product: 'VSCode',
            vscode: '1.150.0',
            electron: '43.8.13',
            platform: 'Win64',
        });
        // Classification is a pure function of the signature.
        expect(classifySignature(sig)).toBe('renderer-v8-oom');
    });

    it('distinguishes a plain renderer dump and an extension-host dump from V8 OOM', () => {
        const plainRenderer = readDumpSignature(
            writeDump('renderer.dmp', {
                annotations: [
                    { name: 'ptype', value: 'renderer' },
                    { name: 'chrome-trace-id', value: 'abc123' },
                ],
            }),
        );
        expect(plainRenderer.status).toBe('measured');
        expect(plainRenderer.classification).toBe('renderer');
        expect(plainRenderer.v8Oom).toBeNull();
        expect(hasV8OomAnnotation(plainRenderer.annotations)).toBe(false);

        const extHost = readDumpSignature(
            writeDump('exthost.dmp', { annotations: [{ name: 'ptype', value: 'extension-host' }] }),
        );
        expect(extHost.status).toBe('measured');
        expect(extHost.classification).toBe('extension-host');
        expect(extHost.v8Oom).toBeNull();

        const oom = readDumpSignature(writeDump('oom2.dmp', { annotations: OOM_ANNOTATIONS }));
        expect(oom.classification).toBe('renderer-v8-oom');
        expect([plainRenderer.classification, extHost.classification, oom.classification]).toEqual([
            'renderer',
            'extension-host',
            'renderer-v8-oom',
        ]);
    });

    it('finds the CrashpadInfo stream even behind other streams and reads versions from simple annotations', () => {
        const sig = readDumpSignature(
            writeDump('streams.dmp', { extraStreams: 2, simple: VSCODE_SIMPLE, annotations: OOM_ANNOTATIONS }),
        );
        expect(sig.status).toBe('measured');
        expect(sig.crashpadInfoVersion).toBe(1);
        expect(sig.simpleAnnotations._version).toBe('1.150.0');
        expect(sig.classification).toBe('renderer-v8-oom');
    });

    it('applies one precedence rule across modules and sources: first writer wins, the process level fills', () => {
        const sig = readDumpSignature(
            writeDump('modules.dmp', {
                moduleLinks: 3,
                annotations: [
                    { name: 'ptype', value: 'renderer-objects' },
                    { name: 'only-first-module', value: 'objects' },
                ],
                moduleSimple: { ptype: 'renderer-simple', source: 'module-0-simple' },
                laterModules: [
                    {
                        simple: { source: 'module-1-simple', 'only-later-module': 'simple' },
                        annotations: [
                            { name: 'ptype', value: 'gpu-process' },
                            { name: 'source', value: 'module-1-objects' },
                        ],
                    },
                    { annotations: [{ name: 'ptype', value: 'utility' }] },
                ],
                simple: { ptype: 'browser', source: 'process', filled: 'by-process' },
            }),
        );
        expect(sig.status).toBe('measured');
        expect(sig.complete).toBe(true);
        // module 0 (simple, then objects) writes first; later modules and the
        // process level never overwrite it, they only fill what is absent
        expect(sig.annotations).toEqual({
            ptype: 'renderer-simple',
            source: 'module-0-simple',
            'only-first-module': 'objects',
            'only-later-module': 'simple',
            filled: 'by-process',
        });
        expect(sig.annotationsTotal).toBe(5);
    });

    it('keeps an annotation whose name is an Object.prototype key (constructor)', () => {
        const sig = readDumpSignature(
            writeDump('constructor.dmp', {
                simple: { constructor: 'process-level' },
                annotations: [
                    { name: 'constructor', value: 'module-level' },
                    { name: 'ptype', value: 'renderer' },
                ],
            }),
        );
        expect(Object.hasOwn(sig.annotations, 'constructor')).toBe(true);
        expect(sig.annotations.constructor).toBe('module-level');
        expect(Object.hasOwn(sig.simpleAnnotations, 'constructor')).toBe(true);
        expect(sig.simpleAnnotations.constructor).toBe('process-level');
        expect(sig.annotationsTotal).toBe(2);
    });

    it('reads a measured dump without any ptype annotation as unknown-process (not unmeasured)', () => {
        const sig = readDumpSignature(writeDump('noptype.dmp', { annotations: [{ name: 'osarch', value: 'x86_64' }] }));
        expect(sig.status).toBe('measured');
        expect(sig.complete).toBe(true);
        expect(sig.processType).toBeNull();
        expect(sig.classification).toBe('unknown-process');
    });
});

// ---------------------------------------------------------------------------
// "unmeasured" posture: never a false negative
// ---------------------------------------------------------------------------

describe('readDumpSignature — unmeasured is never a false negative', () => {
    it('reports a missing file as unmeasured/file-not-found', () => {
        const sig = readDumpSignature(path.join(tmpRoot, 'does-not-exist.dmp'));
        expect(sig.status).toBe('unmeasured');
        expect(sig.reason).toBe('file-not-found');
        expect(sig.classification).toBe('unmeasured');
        expect(classifySignature(sig)).toBe('unmeasured');
    });

    it('reports a non-minidump file as unmeasured/not-a-minidump', () => {
        const p = path.join(tmpRoot, 'notes.dmp');
        fs.writeFileSync(p, 'this is not a dump at all, just plain text padding');
        const sig = readDumpSignature(p);
        expect(sig.status).toBe('unmeasured');
        expect(sig.reason).toBe('not-a-minidump');
        expect(sig.classification).toBe('unmeasured');
    });

    it('reports an empty or too-short file as unmeasured', () => {
        const empty = path.join(tmpRoot, 'empty.dmp');
        fs.writeFileSync(empty, Buffer.alloc(0));
        expect(readDumpSignature(empty)).toMatchObject({ status: 'unmeasured', reason: 'empty-file', classification: 'unmeasured' });

        const short = path.join(tmpRoot, 'short.dmp');
        fs.writeFileSync(short, buildMinidump({ annotations: OOM_ANNOTATIONS }).subarray(0, 12));
        expect(readDumpSignature(short)).toMatchObject({ status: 'unmeasured', reason: 'truncated-header', bytesRead: 0, fileSize: 12 });
    });

    it('skips an annotation object without a name: no empty key, its value never read', () => {
        const full = writeDump('noname.dmp', {
            annotations: [
                { name: '', value: 'x'.repeat(200) },
                { name: 'ptype', value: 'renderer' },
            ],
        });
        const sig = readDumpSignature(full, { limits: { maxAnnotationValueBytes: 32 } });
        expect(Object.keys(sig.annotations)).toEqual(['ptype']);
        expect(sig.annotationsTotal).toBe(1);
        // the 200-byte orphan value was never read: no truncation flag, dump complete
        expect(sig.truncatedReasons).toEqual([]);
        expect(sig.complete).toBe(true);
    });

    it('does not read an empty v8-oom value as positive OOM evidence', () => {
        expect(hasV8OomAnnotation({ 'v8-oom-location': '' })).toBe(false);
        expect(hasV8OomAnnotation({ 'v8-oom-location': 'CALL_AND_RETRY_LAST' })).toBe(true);
        const sig = readDumpSignature(
            writeDump('empty-oom.dmp', {
                annotations: [
                    { name: 'ptype', value: 'renderer' },
                    { name: 'v8-oom-location', value: '' },
                ],
            }),
        );
        expect(sig.status).toBe('measured');
        expect(sig.v8Oom).toBeNull();
        expect(sig.classification).toBe('renderer');
    });

    it('reports a dump cut mid-structure as unmeasured/truncated-dump', () => {
        const full = buildMinidump({ annotations: OOM_ANNOTATIONS });
        const cut = path.join(tmpRoot, 'cut.dmp');
        fs.writeFileSync(cut, full.subarray(0, full.length - 40));
        const sig = readDumpSignature(cut);
        expect(sig.status).toBe('unmeasured');
        expect(sig.reason).toBe('truncated-dump');
        expect(sig.classification).toBe('unmeasured');
    });

    it('reads an annotation-capped dump without positive signal as unmeasured (incomplete-annotations)', () => {
        const annotations: AnnotationSpec[] = [
            { name: 'ptype', value: 'renderer' },
            { name: 'a1', value: '1' },
            { name: 'a2', value: '2' },
            { name: 'a3', value: '3' },
            { name: 'v8-oom-location', value: 'CALL_AND_RETRY_LAST' }, // beyond the cap: never read
        ];
        const sig = readDumpSignature(writeDump('capped.dmp', { annotations }), { limits: { maxAnnotations: 3 } });
        expect(sig.status).toBe('unmeasured');
        expect(sig.reason).toMatch(/^incomplete-annotations:annotation-count-cap:5>3/);
        expect(sig.classification).toBe('unmeasured');
        expect(sig.complete).toBe(false);
        expect(sig.truncatedReasons).toContain('annotation-count-cap:5>3');
    });

    it('keeps positive evidence read before a cap: renderer-v8-oom with complete=false', () => {
        const annotations: AnnotationSpec[] = [
            { name: 'ptype', value: 'renderer' },
            { name: 'v8-oom-location', value: 'CALL_AND_RETRY_LAST' },
            { name: 'extra-1', value: 'x' },
            { name: 'extra-2', value: 'y' },
            { name: 'extra-3', value: 'z' },
        ];
        const sig = readDumpSignature(writeDump('partial-positive.dmp', { annotations }), { limits: { maxAnnotations: 3 } });
        expect(sig.status).toBe('measured');
        expect(sig.complete).toBe(false);
        expect(sig.classification).toBe('renderer-v8-oom');
        expect(sig.truncatedReasons).toContain('annotation-count-cap:5>3');
    });

    it('caps a long annotation value, flags it, and keeps the dump complete for classification', () => {
        const longStack = 'x'.repeat(200);
        const sig = readDumpSignature(
            writeDump('longvalue.dmp', {
                annotations: [
                    { name: 'ptype', value: 'renderer' },
                    { name: 'v8-oom-location', value: 'CALL_AND_RETRY_LAST' },
                    { name: 'v8-oom-stack', value: longStack },
                ],
            }),
            { limits: { maxAnnotationValueBytes: 32 } },
        );
        expect(sig.status).toBe('measured');
        expect(sig.complete).toBe(true);
        expect(sig.classification).toBe('renderer-v8-oom');
        expect(sig.annotations['v8-oom-stack']).toHaveLength(32);
        expect(sig.truncatedReasons.some((r: string) => r.startsWith('value-truncated:annotation:v8-oom-stack:200>32'))).toBe(true);
        expect(sig.v8Oom.extensionFolder).toBeNull(); // extension folder lived past the cap
    });

    it('never reads more than the per-dump byte budget', () => {
        const full = writeDump('budget.dmp', { simple: VSCODE_SIMPLE, annotations: OOM_ANNOTATIONS });
        const size = fs.statSync(full).size;
        const budget = 150;
        const sig = readDumpSignature(full, { limits: { maxBytesPerDump: budget } });
        expect(size).toBeGreaterThan(budget);
        expect(sig.status).toBe('unmeasured');
        expect(sig.reason).toBe('byte-budget-exceeded');
        expect(sig.bytesRead).toBeLessThanOrEqual(budget);
        expect(sig.classification).toBe('unmeasured');
    });

    it('default limits are generous enough for the observed real-world shapes and documented', () => {
        expect(DUMP_READ_LIMITS.maxBytesPerDump).toBe(256 * 1024);
        expect(DUMP_READ_LIMITS.maxAnnotations).toBeGreaterThanOrEqual(77); // most annotations seen on po-2027
        expect(DUMP_READ_LIMITS.maxAnnotationValueBytes).toBeGreaterThanOrEqual(1435); // longest value seen on po-2027
    });
});

// ---------------------------------------------------------------------------
// Time, retention, inventory
// ---------------------------------------------------------------------------

describe('timestamps, --since retention and inventory', () => {
    it('formats UTC and local time with an explicit numeric offset', () => {
        const epoch = Date.UTC(2026, 11, 15, 23, 6, 5);
        expect(new Date(epoch).toISOString()).toBe('2026-12-15T23:06:05.000Z');
        expect(localIsoWithOffset(epoch, 60)).toBe('2026-12-16T00:06:05+01:00');
        expect(localIsoWithOffset(epoch, -300)).toBe('2026-12-15T18:06:05-05:00');
        expect(localIsoWithOffset(epoch, 330)).toBe('2026-12-16T04:36:05+05:30');
        expect(localIsoWithOffset(epoch, 0)).toBe('2026-12-15T23:06:05+00:00');
        expect(localOffsetMinutesEast(epoch)).toBe(-new Date(epoch).getTimezoneOffset());
    });

    it('parses --since values: date-only as UTC midnight, ISO-8601 with offset honoured', () => {
        expect(parseSinceMs(undefined)).toBeNull();
        expect(parseSinceMs('')).toBeNull();
        expect(parseSinceMs('2026-12-10')).toBe(Date.UTC(2026, 11, 10));
        expect(parseSinceMs('2026-12-10T01:00:00+01:00')).toBe(Date.UTC(2026, 11, 10));
        expect(() => parseSinceMs('not-a-date')).toThrow(DumpReadError);
    });

    function seedDir(): { mtimes: number[] } {
        fs.writeFileSync(path.join(tmpRoot, 'metadata'), 'not a dump');
        fs.writeFileSync(path.join(tmpRoot, 'settings.dat'), 'not a dump');
        const times = [Date.UTC(2026, 11, 1, 8, 0, 0), Date.UTC(2026, 11, 10, 7, 11, 31), Date.UTC(2026, 11, 15, 23, 6, 5)];
        const specs: DumpSpec[] = [
            { annotations: [{ name: 'ptype', value: 'utility' }] },
            { annotations: [{ name: 'ptype', value: 'renderer' }] },
            { annotations: OOM_ANNOTATIONS },
        ];
        times.forEach((t, i) => {
            const full = path.join(tmpRoot, `dump-${i}.dmp`);
            fs.writeFileSync(full, buildMinidump(specs[i]));
            fs.utimesSync(full, new Date(t), new Date(t));
        });
        return { mtimes: times };
    }

    it('inventories only .dmp files, orders oldest→newest and stamps UTC + local offset', () => {
        const { mtimes } = seedDir();
        const inv = inventoryCrashpadReports({ dir: tmpRoot, tzOffsetMinutesEast: 60 });
        expect(inv.status).toBe('measured');
        expect(inv.error).toBeNull();
        expect(inv.caveat).toBe(INVENTORY_CAVEAT);
        expect(inv.scannedDumps).toBe(3);
        expect(inv.omittedBeforeSince).toBe(0);
        expect(inv.truncatedList).toBe(false);
        expect(inv.dumps.map((d: any) => d.file)).toEqual(['dump-0.dmp', 'dump-1.dmp', 'dump-2.dmp']);
        const last = inv.dumps[2];
        expect(last.sizeBytes).toBeGreaterThan(100);
        expect(last.mtimeMs).toBe(mtimes[2]);
        expect(last.mtimeUtc).toBe('2026-12-15T23:06:05.000Z');
        expect(last.mtimeLocal).toBe('2026-12-16T00:06:05+01:00');
        expect(last.tzOffsetMinutesEast).toBe(60);
        expect(last.signature.classification).toBe('renderer-v8-oom');
        expect(inv.dumps[0].signature.classification).toBe('utility');
        expect(inv.dumps[1].signature.classification).toBe('renderer');
    });

    it('applies --since as a retention filter and reports what it omitted', () => {
        seedDir();
        const inv = inventoryCrashpadReports({ dir: tmpRoot, since: '2026-12-10T00:00:00Z' });
        expect(inv.status).toBe('measured');
        expect(inv.scannedDumps).toBe(3);
        expect(inv.omittedBeforeSince).toBe(1);
        expect(inv.dumps.map((d: any) => d.file)).toEqual(['dump-1.dmp', 'dump-2.dmp']);
        // Everything filtered out is still "measured, zero listed", never "no crash".
        const all = inventoryCrashpadReports({ dir: tmpRoot, since: '2027-01-01' });
        expect(all.status).toBe('measured');
        expect(all.dumps).toEqual([]);
        expect(all.omittedBeforeSince).toBe(3);
    });

    it('caps the listed files at maxFiles, keeping the most recent ones', () => {
        seedDir();
        const inv = inventoryCrashpadReports({ dir: tmpRoot, maxFiles: 2 });
        expect(inv.truncatedList).toBe(true);
        expect(inv.scannedDumps).toBe(3);
        expect(inv.dumps.map((d: any) => d.file)).toEqual(['dump-1.dmp', 'dump-2.dmp']);
    });

    it('reports a missing directory as unmeasured, not as an empty inventory', () => {
        const inv = inventoryCrashpadReports({ dir: path.join(tmpRoot, 'nope') });
        expect(inv.status).toBe('unmeasured');
        expect(inv.error).toMatch(/ENOENT/);
        expect(inv.dumps).toEqual([]);
    });

    it('reports an empty directory as measured with zero dumps and carries the caveat', () => {
        const emptyDir = path.join(tmpRoot, 'empty-reports');
        fs.mkdirSync(emptyDir);
        const inv = inventoryCrashpadReports({ dir: emptyDir });
        expect(inv.status).toBe('measured');
        expect(inv.scannedDumps).toBe(0);
        expect(inv.dumps).toEqual([]);
        expect(inv.caveat).toBe(INVENTORY_CAVEAT);
    });

    it('marks a single unreadable dump unmeasured inside an otherwise measured inventory', () => {
        seedDir();
        const broken = path.join(tmpRoot, 'broken.dmp');
        fs.writeFileSync(broken, 'garbage'.repeat(10));
        fs.utimesSync(broken, new Date(Date.UTC(2026, 11, 16, 1, 0, 0)), new Date(Date.UTC(2026, 11, 16, 1, 0, 0)));
        const inv = inventoryCrashpadReports({ dir: tmpRoot });
        expect(inv.status).toBe('measured');
        const entry = inv.dumps.find((d: any) => d.file === 'broken.dmp');
        expect(entry.signature.status).toBe('unmeasured');
        expect(entry.signature.reason).toBe('not-a-minidump');
        expect(entry.signature.classification).toBe('unmeasured');
    });
});

// ---------------------------------------------------------------------------
// Redaction
// ---------------------------------------------------------------------------

describe('redactHome', () => {
    const home = 'C:\\Users\\JaneDoe';

    it('replaces Windows, forward-slash and URL-encoded home paths with <home>', () => {
        expect(redactHome('C:\\Users\\JaneDoe\\AppData\\Roaming\\Code\\Crashpad\\reports', home)).toBe('<home>\\AppData\\Roaming\\Code\\Crashpad\\reports');
        expect(redactHome('C:/Users/JaneDoe/.vscode/extensions/x', home)).toBe('<home>/.vscode/extensions/x');
        expect(
            redactHome('https://file+.vscode-resource.vscode-cdn.net/c%3A/Users/JaneDoe/.vscode/extensions/anthropic.claude-code/webview/index.js', home),
        ).toBe('https://file+.vscode-resource.vscode-cdn.net/<home>/.vscode/extensions/anthropic.claude-code/webview/index.js');
        expect(redactHome('c:\\users\\janedoe\\x', home)).toBe('<home>\\x');
    });

    it('leaves unrelated text untouched', () => {
        expect(redactHome('renderer CALL_AND_RETRY_LAST', home)).toBe('renderer CALL_AND_RETRY_LAST');
        expect(redactHome('C:\\Users\\SomeoneElse\\x', home)).toBe('C:\\Users\\SomeoneElse\\x');
        expect(redactHome('', home)).toBe('');
        expect(redactHome(null as any, home)).toBeNull();
        // degenerate homeDir with no separator: a bare drive `C:` is not a home path
        expect(redactHome('file:///c:/Users/x', 'C:\\')).toBe('file:///c:/Users/x');
    });

    it('replaces Linux homes: /home/<user>, /root and the vscode-resource URL form', () => {
        expect(redactHome('boom /home/node/.config/x', '/home/node')).toBe('boom <home>/.config/x');
        expect(redactHome('/home/node/a/b', '/home/node/')).toBe('<home>/a/b');
        expect(redactHome('https://file+.vscode-resource.vscode-cdn.net/home/node/.vscode/extensions/x', '/home/node')).toBe(
            'https://file+.vscode-resource.vscode-cdn.net<home>/.vscode/extensions/x',
        );
        expect(redactHome('at /root/.vscode', '/root')).toBe('at <home>/.vscode');
        expect(redactHome('/home/node', '/home/node')).toBe('<home>');
        // another user's home is not this seat's home
        expect(redactHome('/home/other/x', '/home/node')).toBe('/home/other/x');
        expect(redactHome('at /home/other/.vscode', '/root')).toBe('at /home/other/.vscode');
    });
});

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

describe('crashpad-dumps.mjs CLI', () => {
    const cli = fileURLToPath(cliPath);
    const run = (args: string[]) => execFileSync(process.execPath, [cli, ...args], { encoding: 'utf8' });
    // tests/setup/jest.setup.js mocks os.homedir() inside vitest ('/mock/home'); the
    // CLI subprocess sees the real OS home, so probe it the same way the CLI does.
    const subprocessHome = execFileSync(process.execPath, ['-e', 'process.stdout.write(require("os").homedir())'], { encoding: 'utf8' });
    const homeUser = subprocessHome.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || '';
    // Same shape as the real po-2027 dump, but with THIS host's user name in the
    // URL-encoded path so the CLI's own os.homedir() redaction is exercised.
    const OOM_WITH_HOST_PATH: AnnotationSpec[] = OOM_ANNOTATIONS.map((a) =>
        a.name === 'v8-oom-stack'
            ? {
                  name: a.name,
                  value: `https://file+.vscode-resource.vscode-cdn.net/c%3A/Users/${homeUser}/.vscode/extensions/anthropic.claude-code-2.1.347-win32-x64/webview/index.js`,
              }
            : a,
    );

    it('prints a redacted JSON inventory and exits 0', () => {
        fs.writeFileSync(path.join(tmpRoot, 'metadata'), 'x');
        const full = path.join(tmpRoot, 'oom.dmp');
        fs.writeFileSync(full, buildMinidump({ simple: VSCODE_SIMPLE, annotations: OOM_WITH_HOST_PATH }));
        fs.utimesSync(full, new Date(Date.UTC(2026, 11, 15, 23, 6, 5)), new Date(Date.UTC(2026, 11, 15, 23, 6, 5)));
        const out = run(['--dir', tmpRoot, '--json']);
        const inv = JSON.parse(out);
        expect(inv.status).toBe('measured');
        expect(inv.dumps).toHaveLength(1);
        expect(inv.dumps[0].signature.classification).toBe('renderer-v8-oom');
        expect(inv.dumps[0].signature.v8Oom.extensionFolder).toBe('anthropic.claude-code-2.1.347-win32-x64');
        expect(inv.dumps[0].signature.v8Oom.stack).toContain('<home>/.vscode/extensions/');
        // Home-directory redaction applied to paths and annotation values alike
        expect(out.toLowerCase()).not.toContain(`users/${homeUser.toLowerCase()}`);
        expect(out.toLowerCase()).not.toContain(`users\\${homeUser.toLowerCase()}`);
    });

    it('prints a compact text report with the caveat and no personal path', () => {
        fs.writeFileSync(path.join(tmpRoot, 'oom.dmp'), buildMinidump({ simple: VSCODE_SIMPLE, annotations: OOM_WITH_HOST_PATH }));
        const out = run(['--dir', tmpRoot]);
        expect(out).toContain('status: measured');
        expect(out).toContain(INVENTORY_CAVEAT);
        expect(out).toContain('renderer-v8-oom');
        expect(out).toContain('v8-oom=CALL_AND_RETRY_LAST');
        expect(out).toContain('VSCode=1.150.0 Electron=43.8.13');
        expect(out.toLowerCase()).not.toContain(`users/${homeUser.toLowerCase()}`);
        expect(out.toLowerCase()).not.toContain(`users\\${homeUser.toLowerCase()}`);
    });

    it('exits 1 when the directory cannot be read, 2 on usage errors', () => {
        let status = 0;
        try {
            run(['--dir', path.join(tmpRoot, 'nope'), '--json']);
        } catch (err: any) {
            status = err.status;
            expect(String(err.stdout)).toContain('"status": "unmeasured"');
        }
        expect(status).toBe(1);

        try {
            run(['--bogus']);
            throw new Error('should have failed');
        } catch (err: any) {
            expect(err.status).toBe(2);
        }
        try {
            run(['--dir', tmpRoot, '--since', 'not-a-date']);
            throw new Error('should have failed');
        } catch (err: any) {
            expect(err.status).toBe(2);
        }
    });

    it('--help exits 0', () => {
        expect(run(['--help'])).toContain('--since');
    });

    it('exits 2 (usage error) when a value option is given without its value, instead of using a default', () => {
        const attempt = (args: string[]) => {
            try {
                return { status: 0, stdout: run(args), stderr: '' };
            } catch (err: any) {
                return { status: err.status, stdout: String(err.stdout), stderr: String(err.stderr) };
            }
        };
        fs.writeFileSync(path.join(tmpRoot, 'oom.dmp'), buildMinidump({ annotations: OOM_ANNOTATIONS }));
        // control: the same flag WITH a value measures the directory
        expect(attempt(['--dir', tmpRoot, '--json']).status).toBe(0);
        for (const args of [['--dir'], ['--dir', ''], ['--dir', '--json']]) {
            const res = attempt(args);
            expect(res.status).toBe(2);
            expect(res.stderr).toContain('--dir requires a path value');
            expect(res.stdout).toBe(''); // nothing measured, so nothing printed
        }
        const sinceEmpty = attempt(['--since', '']);
        expect(sinceEmpty.status).toBe(2);
        expect(sinceEmpty.stderr).toContain('--since requires a date value');
        expect(sinceEmpty.stdout).toBe('');
        const sinceSwallow = attempt(['--since', '--dir', tmpRoot, '--json']);
        expect(sinceSwallow.status).toBe(2);
        expect(sinceSwallow.stderr).toContain('--since requires a date value');
    });
});
