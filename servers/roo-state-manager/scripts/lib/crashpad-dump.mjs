/**
 * Bounded, read-only Crashpad minidump evidence reader (roo-extensions#5481).
 *
 * WHY: comparing "grey screen" incidents across seats (roo-extensions#5481,
 * Maintenance#633/#634) needs a comparable, timestamped signal from Crashpad
 * dumps without opening whole dumps (1 MB - 55 MB on po-2027) and without ever
 * turning "could not read" into "no crash". This module parses only the
 * minidump header, the stream directory and the CrashpadInfo stream (stream
 * type 0x43500001): process annotations (`ptype`, `v8-oom-*`, versions) are
 * plain strings stored near the beginning of the file. It never loads the
 * memory regions, stacks or modules the dump may carry.
 *
 * Layout reference (crashpad/minidump):
 *   - minidump_extensions.h: MinidumpCrashpadInfo, MinidumpModuleCrashpadInfo,
 *     MinidumpAnnotation, MinidumpSimpleStringDictionary
 *   - minidump_format.h: MDMP header, MINIDUMP_DIRECTORY, MinidumpUTF8String
 *     (length-prefixed, not NUL-terminated), MinidumpByteArray (same shape)
 *
 * Posture (acceptance criterion 1 of #5481):
 *   - a dump that cannot be opened, is not a minidump, or whose annotation
 *     lists were cut by a cap/budget is `unmeasured` (classification
 *     'unmeasured') — never silently classified as "not an OOM";
 *   - positive evidence read before the cut stays positive: a renderer dump
 *     that already showed `v8-oom-*` annotations remains 'renderer-v8-oom'
 *     with `complete: false`;
 *   - an absent dump or an unreadable directory is NOT evidence that no crash
 *     happened (INVENTORY_CAVEAT).
 *
 * Local cost: at most DUMP_READ_LIMITS.maxBytesPerDump bytes read per file
 * (default 256 KB; the 15 po-2027 dumps needed ~10-25 KB each), maxFiles files
 * per inventory (default 200), one stat + one bounded read pass per file.
 * No writes, no telemetry, no dump modification, no extracted dump content.
 *
 * @version 1.0.0 — #5481 first slice (read-only dump signatures + day-stamped
 *   inventory)
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const CRASHPAD_INFO_STREAM_TYPE = 0x43500001;

/** Hard bounds on what one dump read may consume. */
export const DUMP_READ_LIMITS = Object.freeze({
    maxStreamDirectoryEntries: 512,
    maxCrashpadInfoBytes: 96,
    maxModuleLinks: 8,
    maxSimpleAnnotations: 64,
    maxAnnotations: 128,
    maxAnnotationNameBytes: 128,
    maxAnnotationValueBytes: 4096,
    maxBytesPerDump: 256 * 1024,
});

/** Default inventory cap: files listed per directory (most recent kept). */
export const DEFAULT_MAX_FILES = 200;

export const INVENTORY_CAVEAT =
    'An absent, out-of-retention or unreadable dump is "not measured" — it is never evidence that no crash occurred.';

const MDMP_HEADER_BYTES = 32;
const DIRECTORY_ENTRY_BYTES = 12;
const CRASHPAD_INFO_MIN_BYTES = 56;
const MODULE_LINK_BYTES = 12;
const MODULE_CRASHPAD_INFO_MIN_BYTES = 28;
const ANNOTATION_ENTRY_BYTES = 12;

/** Raised by the bounded source; caught at the top of readDumpSignature. */
export class DumpReadError extends Error {
    constructor(code, detail) {
        super(detail ? `${code}: ${detail}` : code);
        this.name = 'DumpReadError';
        this.code = code;
    }
}

/**
 * Bounded read-only source over an open file descriptor.
 * Every byte counts against `maxBytes`; going past the file or the budget
 * throws a DumpReadError instead of returning partial data.
 */
function makeFileSource(fd, size, maxBytes) {
    let bytesRead = 0;
    return {
        size,
        get bytesRead() {
            return bytesRead;
        },
        read(offset, length) {
            if (length === 0) return Buffer.alloc(0);
            if (offset < 0 || length < 0 || offset + length > size) {
                throw new DumpReadError('out-of-bounds', `want ${length} bytes at ${offset}, file size ${size}`);
            }
            if (bytesRead + length > maxBytes) {
                throw new DumpReadError('byte-budget-exceeded', `budget ${maxBytes} bytes`);
            }
            const buf = Buffer.allocUnsafe(length);
            let got = 0;
            while (got < length) {
                const n = fs.readSync(fd, buf, got, length - got, offset + got);
                if (n <= 0) throw new DumpReadError('short-read', `at ${offset + got}`);
                got += n;
            }
            bytesRead += length;
            return buf;
        },
        u32(offset) {
            return this.read(offset, 4).readUInt32LE(0);
        },
    };
}

/** MINIDUMP_LOCATION_DESCRIPTOR { uint32 data_size; RVA rva; } inside an already-read buffer. */
function readLocation(buf, offset) {
    return { size: buf.readUInt32LE(offset), rva: buf.readUInt32LE(offset + 4) };
}

/**
 * MinidumpUTF8String / MinidumpByteArray: { uint32 length; uint8 data[]; }.
 * `declared` is never trusted for allocation: at most `maxBytes` are read.
 */
function readLengthPrefixedBytes(src, rva, maxBytes, sink, label) {
    if (!rva) return { bytes: Buffer.alloc(0), truncated: false, declared: 0 };
    const declared = src.u32(rva);
    const take = Math.min(declared, maxBytes);
    const truncated = declared > maxBytes;
    if (truncated) sink(label, declared, maxBytes);
    const bytes = take === 0 ? Buffer.alloc(0) : src.read(rva + 4, take);
    return { bytes, truncated, declared };
}

function decodeUtf8(bytes) {
    return bytes.toString('utf8').replace(/\u0000+$/g, '');
}

/** Annotation values are `Annotation::Type`-tagged: 1 = string (all real po-2027 annotations were type 1). */
function decodeAnnotationValue(bytes, type) {
    if (type === 1) return decodeUtf8(bytes);
    const printable = bytes.length > 0 && bytes.every((b) => b === 9 || b === 10 || b === 13 || (b >= 32 && b < 127));
    return printable ? bytes.toString('latin1') : `hex:${bytes.toString('hex')}`;
}

/** MinidumpSimpleStringDictionary: { uint32 count; { RVA key; RVA value } entries[]; } */
function readSimpleDictionary(src, desc, limits, sinks) {
    const entries = {};
    if (!desc.rva || !desc.size) return { entries, incomplete: false };
    const count = src.u32(desc.rva);
    const take = Math.min(count, limits.maxSimpleAnnotations);
    const incomplete = count > limits.maxSimpleAnnotations;
    if (incomplete) sinks.structural(`simple-dictionary-cap:${count}>${limits.maxSimpleAnnotations}`);
    for (let i = 0; i < take; i++) {
        const e = src.read(desc.rva + 4 + i * 8, 8);
        const key = readLengthPrefixedBytes(src, e.readUInt32LE(0), limits.maxAnnotationNameBytes, sinks.value, 'simple-key');
        const val = readLengthPrefixedBytes(src, e.readUInt32LE(4), limits.maxAnnotationValueBytes, sinks.value, `simple:${decodeUtf8(key.bytes).slice(0, 64)}`);
        const name = decodeUtf8(key.bytes);
        if (name) entries[name] = decodeUtf8(val.bytes);
    }
    return { entries, incomplete };
}

/** MinidumpAnnotationList: { uint32 count; MinidumpAnnotation { RVA name; u16 type; u16 reserved; RVA value } objects[]; } */
function readAnnotationList(src, desc, limits, sinks) {
    const entries = {};
    if (!desc.rva || !desc.size) return { entries, incomplete: false };
    const count = src.u32(desc.rva);
    const take = Math.min(count, limits.maxAnnotations);
    const incomplete = count > limits.maxAnnotations;
    if (incomplete) sinks.structural(`annotation-count-cap:${count}>${limits.maxAnnotations}`);
    for (let i = 0; i < take; i++) {
        const e = src.read(desc.rva + 4 + i * ANNOTATION_ENTRY_BYTES, ANNOTATION_ENTRY_BYTES);
        const nameRva = e.readUInt32LE(0);
        const type = e.readUInt16LE(4);
        const valueRva = e.readUInt32LE(8);
        const name = decodeUtf8(readLengthPrefixedBytes(src, nameRva, limits.maxAnnotationNameBytes, sinks.value, 'annotation-name').bytes);
        if (!name) continue;
        const value = readLengthPrefixedBytes(src, valueRva, limits.maxAnnotationValueBytes, sinks.value, `annotation:${name}`);
        entries[name] = decodeAnnotationValue(value.bytes, type);
    }
    return { entries, incomplete };
}

/**
 * Parse the minidump header, the stream directory and the CrashpadInfo stream.
 * Throws DumpReadError when the traversal cannot complete within bounds.
 */
function parseMinidump(src, limits, sinks) {
    const header = src.read(0, MDMP_HEADER_BYTES);
    if (header.toString('latin1', 0, 4) !== 'MDMP') throw new DumpReadError('not-a-minidump', 'missing MDMP signature');

    const streamCount = header.readUInt32LE(8);
    const directoryRva = header.readUInt32LE(12);
    const timeDateStamp = header.readUInt32LE(20); // seconds since epoch, may be 0

    if (streamCount === 0) throw new DumpReadError('no-stream-directory', 'zero streams');
    if (streamCount > limits.maxStreamDirectoryEntries) {
        throw new DumpReadError('stream-directory-cap', `${streamCount} streams > ${limits.maxStreamDirectoryEntries}`);
    }
    const directory = src.read(directoryRva, streamCount * DIRECTORY_ENTRY_BYTES);
    let crashpadInfo = null;
    for (let i = 0; i < streamCount; i++) {
        const off = i * DIRECTORY_ENTRY_BYTES;
        const type = directory.readUInt32LE(off);
        if (type === CRASHPAD_INFO_STREAM_TYPE) {
            crashpadInfo = { size: directory.readUInt32LE(off + 4), rva: directory.readUInt32LE(off + 8) };
            break;
        }
    }
    if (!crashpadInfo || !crashpadInfo.rva) throw new DumpReadError('no-crashpad-info', 'stream 0x43500001 absent');
    if (crashpadInfo.size < CRASHPAD_INFO_MIN_BYTES) {
        throw new DumpReadError('crashpad-info-too-small', `${crashpadInfo.size} bytes`);
    }
    const info = src.read(crashpadInfo.rva, Math.min(crashpadInfo.size, limits.maxCrashpadInfoBytes));
    const crashpadInfoVersion = info.readUInt32LE(0);
    // version 0 report_id 16 client_id 16 | 36 simple_annotations | 44 module_list | 52 reserved | 56 address_mask u64
    const simpleDesc = readLocation(info, 36);
    const moduleListDesc = readLocation(info, 44);

    let incomplete = false;
    const annotations = {};

    // One rule for every annotation source: first writer wins (module index
    // order; within a module, simple annotations before annotation objects).
    // `hasOwn` keeps keys that exist on Object.prototype, such as `constructor`.
    const fill = (entries) => {
        for (const [k, v] of Object.entries(entries)) {
            if (!Object.hasOwn(annotations, k)) annotations[k] = v;
        }
    };

    const simple = readSimpleDictionary(src, simpleDesc, limits, sinks);
    incomplete = incomplete || simple.incomplete;

    if (moduleListDesc.rva && moduleListDesc.size) {
        const moduleCount = src.u32(moduleListDesc.rva);
        const takeModules = Math.min(moduleCount, limits.maxModuleLinks);
        if (moduleCount > limits.maxModuleLinks) {
            incomplete = true;
            sinks.structural(`module-link-cap:${moduleCount}>${limits.maxModuleLinks}`);
        }
        for (let i = 0; i < takeModules; i++) {
            const link = src.read(moduleListDesc.rva + 4 + i * MODULE_LINK_BYTES, MODULE_LINK_BYTES);
            const location = readLocation(link, 4);
            if (!location.rva || !location.size) continue;
            if (location.size < MODULE_CRASHPAD_INFO_MIN_BYTES) {
                incomplete = true;
                sinks.structural(`module-crashpad-info-too-small:${location.size}`);
                continue;
            }
            const modInfo = src.read(location.rva, MODULE_CRASHPAD_INFO_MIN_BYTES);
            const modSimpleDesc = readLocation(modInfo, 12);
            const modAnnotationsDesc = readLocation(modInfo, 20);
            if (modSimpleDesc.rva && modSimpleDesc.size) {
                const modSimple = readSimpleDictionary(src, modSimpleDesc, limits, sinks);
                incomplete = incomplete || modSimple.incomplete;
                fill(modSimple.entries);
            }
            if (modAnnotationsDesc.rva && modAnnotationsDesc.size) {
                const modAnnotations = readAnnotationList(src, modAnnotationsDesc, limits, sinks);
                incomplete = incomplete || modAnnotations.incomplete;
                fill(modAnnotations.entries);
            }
        }
    }

    // Process-level simple annotations win nothing over module ones: they only
    // fill what is still absent.
    fill(simple.entries);

    return {
        timeDateStamp,
        crashpadInfoVersion,
        annotations,
        simpleAnnotations: simple.entries,
        incomplete,
    };
}

/** Any non-empty annotation key mentioning v8-oom is positive OOM evidence. */
export function hasV8OomAnnotation(annotations) {
    return Object.entries(annotations || {}).some(([k, v]) => /v8-oom/i.test(k) && typeof v === 'string' && v.length > 0);
}

/** Extract the V8 OOM evidence fields (null when the dump carries no v8-oom annotation). */
export function extractV8OomEvidence(annotations) {
    const a = annotations || {};
    if (!hasV8OomAnnotation(a)) return null;
    const num = (v) => {
        if (typeof v !== 'string' || v === '') return null;
        const n = Number(v);
        return Number.isFinite(n) ? n : null;
    };
    const stack = typeof a['v8-oom-stack'] === 'string' ? a['v8-oom-stack'] : null;
    const electronStack = typeof a['electron.v8-oom.stack'] === 'string' ? a['electron.v8-oom.stack'] : null;
    const extensionMatch = /extensions[\\/]([^\\/"'\s]+)/.exec(stack || '') || /extensions[\\/]([^\\/"'\s]+)/.exec(electronStack || '');
    return {
        location: a['v8-oom-location'] ?? null,
        mainCageSize: a['v8-oom-main-cage-size'] ?? null,
        mainCageFreeSize: a['v8-oom-main-cage-free-size'] ?? null,
        mainCageLargestFreeRegion: a['v8-oom-main-cage-largest-free-region'] ?? null,
        mainCageLastAllocStatus: a['v8-oom-main-cage-last-alloc-status'] ?? null,
        heapUsedBytes: num(a['electron.v8-oom.heap.used']),
        heapLimitBytes: num(a['electron.v8-oom.heap.limit']),
        oldSpaceSizeBytes: num(a['electron.v8-oom.old_space.size']),
        electronHeapSummary: electronStack,
        stack,
        extensionFolder: extensionMatch ? extensionMatch[1] : null,
        annotationNames: Object.keys(a).filter((k) => /v8-oom/i.test(k)).sort(),
    };
}

/**
 * Classification of a measured signature:
 *   'renderer-v8-oom' — renderer process WITH v8-oom annotations (positive evidence)
 *   'renderer'        — renderer process, read completely, no v8-oom annotation
 *   '<ptype>'         — another process type (extension-host, gpu-process, utility, node, ...)
 *   'unknown-process' — measured dump without ptype/process_type annotation
 *   'unmeasured'      — nothing was established (never a "no OOM" verdict)
 */
export function classifySignature(signature) {
    if (!signature || signature.status !== 'measured') return 'unmeasured';
    const pt = signature.processType;
    if (pt === 'renderer' && signature.v8Oom) return 'renderer-v8-oom';
    return pt || 'unknown-process';
}

function errnoCode(err) {
    return err && typeof err.code === 'string' ? err.code : '';
}

/**
 * Read the bounded signature of one Crashpad minidump. Never throws for an
 * unreadable/invalid file: returns { status: 'unmeasured', reason, ... }.
 *
 * @param {string} filePath
 * @param {{ limits?: Partial<typeof DUMP_READ_LIMITS> }} [options]
 */
export function readDumpSignature(filePath, options = {}) {
    const limits = { ...DUMP_READ_LIMITS, ...(options.limits || {}) };
    const signature = {
        status: 'unmeasured',
        reason: null,
        error: null,
        complete: false,
        truncatedReasons: [],
        bytesRead: 0,
        fileSize: 0,
        headerTimeUtc: null,
        crashpadInfoVersion: null,
        processType: null,
        classification: 'unmeasured',
        annotations: {},
        simpleAnnotations: {},
        annotationsTotal: 0,
        v8Oom: null,
    };

    let fd;
    try {
        fd = fs.openSync(filePath, 'r');
    } catch (err) {
        const code = errnoCode(err);
        signature.reason = code === 'ENOENT' ? 'file-not-found' : code === 'EACCES' || code === 'EPERM' ? 'access-denied' : 'open-error';
        signature.error = `${code || 'ERROR'}: ${err.message}`;
        return signature;
    }

    try {
        const fileSize = fs.fstatSync(fd).size;
        signature.fileSize = fileSize;
        if (fileSize === 0) {
            signature.reason = 'empty-file';
            return signature;
        }
        if (fileSize < MDMP_HEADER_BYTES) {
            signature.reason = 'truncated-header';
            return signature; // nothing was read: the size comes from fstat
        }
        const src = makeFileSource(fd, fileSize, limits.maxBytesPerDump);
        const structural = [];
        const values = [];
        const sinks = {
            structural: (msg) => structural.push(msg),
            value: (label, declared, cap) => values.push(`value-truncated:${label}:${declared}>${cap}`),
        };
        let parsed;
        try {
            parsed = parseMinidump(src, limits, sinks);
        } catch (err) {
            signature.bytesRead = src.bytesRead;
            if (err instanceof DumpReadError) {
                signature.reason = err.code === 'out-of-bounds' || err.code === 'short-read' ? 'truncated-dump' : err.code;
                signature.error = err.message;
            } else {
                signature.reason = 'parse-error';
                signature.error = `${errnoCode(err) || err.name}: ${err.message}`;
            }
            return signature;
        }
        signature.bytesRead = src.bytesRead;
        signature.truncatedReasons = [...structural, ...values];
        signature.headerTimeUtc = parsed.timeDateStamp > 0 ? new Date(parsed.timeDateStamp * 1000).toISOString() : null;
        signature.crashpadInfoVersion = parsed.crashpadInfoVersion;
        const annotations = parsed.annotations;
        signature.annotations = annotations;
        signature.simpleAnnotations = parsed.simpleAnnotations;
        signature.annotationsTotal = Object.keys(annotations).length;
        signature.processType = annotations.ptype || annotations.process_type || null;

        const positive = hasV8OomAnnotation(annotations);
        if (parsed.incomplete && !positive) {
            signature.reason = `incomplete-annotations:${structural[0] || 'unknown-cap'}`;
            return signature;
        }
        signature.status = 'measured';
        signature.complete = !parsed.incomplete;
        signature.v8Oom = extractV8OomEvidence(annotations);
        signature.classification = classifySignature(signature);
        return signature;
    } catch (err) {
        signature.reason = 'read-error';
        signature.error = `${errnoCode(err) || err.name}: ${err.message}`;
        return signature;
    } finally {
        try {
            fs.closeSync(fd);
        } catch {
            /* closing a read-only fd: nothing sane to do */
        }
    }
}

/**
 * Local wall-clock ISO 8601 string with explicit numeric offset, e.g.
 * 2026-12-16T00:06:05+01:00. `tzOffsetMinutesEast` is minutes to ADD to UTC
 * (UTC+1 = +60), which is the NEGATED value of Date#getTimezoneOffset().
 */
export function localIsoWithOffset(epochMs, tzOffsetMinutesEast) {
    const shifted = new Date(epochMs + tzOffsetMinutesEast * 60_000);
    const base = shifted.toISOString().slice(0, 19);
    const sign = tzOffsetMinutesEast >= 0 ? '+' : '-';
    const abs = Math.abs(tzOffsetMinutesEast);
    const hh = String(Math.floor(abs / 60)).padStart(2, '0');
    const mm = String(abs % 60).padStart(2, '0');
    return `${base}${sign}${hh}:${mm}`;
}

/** Minutes to add to UTC at a given instant (DST-aware, from the host clock). */
export function localOffsetMinutesEast(epochMs) {
    return -new Date(epochMs).getTimezoneOffset();
}

/**
 * Replace the user-home path in any text with `<home>` (crit 4: exportable
 * evidence carries no personal path). Covers the seat's own home directory in
 * either separator direction (`C:\Users\<user>`, `/home/<user>`, `/root`), any
 * `Users/<user>` or `home/<user>` segment (other roots, other separators) and
 * the URL-encoded `c%3A/Users/<user>` form seen in `v8-oom-stack` values.
 *
 * Applied by the CLI (`scripts/crashpad-dumps.mjs`) to everything it prints.
 * `readDumpSignature` and `inventoryCrashpadReports` return raw annotation
 * values: any other consumer calls this before exporting them.
 */
export function redactHome(text, homeDir = os.homedir()) {
    if (typeof text !== 'string' || text.length === 0 || !homeDir) return text;
    const trimmed = homeDir.replace(/[\\/]+$/, '');
    const user = trimmed.split(/[\\/]/).pop(); // POSIX & Windows separators
    if (!user) return text;
    const escaped = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const sep = '[\\\\/]+';
    // The seat's own home as a path prefix: keeps leading separators, so `/root`
    // and `/home/<user>` are covered without a `Users` segment. Needs a
    // separator — a bare `C:` (degenerate homeDir) is no home path.
    const segments = trimmed.split(/[\\/]+/).map(escaped);
    const ownHome =
        segments.length < 2 ? '' : (segments[0] === '' ? sep + segments.slice(1).join(sep) : segments.join(sep)) + '|';
    const re = new RegExp(`${ownHome}(?:[A-Za-z](?::|%3A))?[\\\\/]*(?:Users|home)[\\\\/]+${escaped(user)}`, 'gi');
    return text.replace(re, '<home>');
}

/** Versioned shape: { "ver": "43.8.13", "prod": "Electron", "_version": "1.150.0", ... } */
export function vscodeVersionsFromSignature(signature) {
    const v = signature && signature.simpleAnnotations ? signature.simpleAnnotations : {};
    return {
        product: v._productName ?? v.prod ?? null,
        vscode: v._version ?? null,
        electron: v.ver ?? null,
        platform: v.plat ?? null,
    };
}

/** Default Crashpad reports directory for stable VS Code on Windows. */
export function defaultCrashpadReportsDir(env = process.env) {
    if (!env || !env.APPDATA) return null;
    return path.join(env.APPDATA, 'Code', 'Crashpad', 'reports');
}

/** Parse a `--since` value. Date-only (YYYY-MM-DD) means UTC midnight; ISO-8601 with offset honoured. */
export function parseSinceMs(text) {
    if (text === undefined || text === null || text === '') return null;
    const ms = Date.parse(text);
    if (!Number.isFinite(ms)) throw new DumpReadError('invalid-since', `cannot parse date '${text}'`);
    return ms;
}

/**
 * Inventory one Crashpad reports directory: stat + bounded signature per .dmp
 * file, ordered oldest -> newest. Read-only. When the directory cannot be
 * listed the inventory is `status: 'unmeasured'` with the error — never an
 * empty list that would read as "no crash".
 *
 * @param {{
 *   dir?: string|null,
 *   since?: string|number|null,
 *   maxFiles?: number,
 *   limits?: Partial<typeof DUMP_READ_LIMITS>,
 *   tzOffsetMinutesEast?: number|null,
 * }} [options]
 */
export function inventoryCrashpadReports(options = {}) {
    const dir = options.dir ?? defaultCrashpadReportsDir();
    const limits = { ...DUMP_READ_LIMITS, ...(options.limits || {}) };
    const maxFiles = options.maxFiles ?? DEFAULT_MAX_FILES;
    const sinceMs = typeof options.since === 'number' ? options.since : parseSinceMs(options.since);

    const inventory = {
        directory: dir || null,
        status: 'measured',
        error: null,
        caveat: INVENTORY_CAVEAT,
        scannedDumps: 0,
        omittedBeforeSince: 0,
        truncatedList: false,
        dumps: [],
    };
    if (!dir) {
        inventory.status = 'unmeasured';
        inventory.error = 'no-directory: pass --dir (APPDATA is not set)';
        return inventory;
    }

    let entries;
    try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (err) {
        inventory.status = 'unmeasured';
        inventory.error = `${errnoCode(err) || 'ERROR'}: ${err.message}`;
        return inventory;
    }

    const statted = [];
    for (const entry of entries) {
        if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.dmp')) continue;
        inventory.scannedDumps++;
        const full = path.join(dir, entry.name);
        let stat;
        try {
            stat = fs.statSync(full);
        } catch (err) {
            statted.push({ name: entry.name, full, stat: null, statError: `${errnoCode(err) || 'ERROR'}: ${err.message}` });
            continue;
        }
        statted.push({ name: entry.name, full, stat, statError: null });
    }
    statted.sort((a, b) => (a.stat?.mtimeMs ?? 0) - (b.stat?.mtimeMs ?? 0) || a.name.localeCompare(b.name));

    const kept = [];
    for (const item of statted) {
        if (sinceMs !== null && item.stat && item.stat.mtimeMs < sinceMs) {
            inventory.omittedBeforeSince++;
            continue;
        }
        kept.push(item);
    }
    let listed = kept;
    if (kept.length > maxFiles) {
        listed = kept.slice(kept.length - maxFiles);
        inventory.truncatedList = true;
    }

    for (const item of listed) {
        const mtimeMs = item.stat ? item.stat.mtimeMs : null;
        const tz = options.tzOffsetMinutesEast ?? (mtimeMs !== null ? localOffsetMinutesEast(mtimeMs) : localOffsetMinutesEast(Date.now()));
        const signature = item.stat
            ? readDumpSignature(item.full, { limits })
            : {
                  status: 'unmeasured',
                  reason: 'stat-error',
                  error: item.statError,
                  complete: false,
                  truncatedReasons: [],
                  bytesRead: 0,
                  fileSize: 0,
                  headerTimeUtc: null,
                  crashpadInfoVersion: null,
                  processType: null,
                  classification: 'unmeasured',
                  annotations: {},
                  simpleAnnotations: {},
                  annotationsTotal: 0,
                  v8Oom: null,
              };
        inventory.dumps.push({
            file: item.name,
            sizeBytes: item.stat ? item.stat.size : null,
            mtimeMs,
            mtimeUtc: mtimeMs !== null ? new Date(mtimeMs).toISOString() : null,
            mtimeLocal: mtimeMs !== null ? localIsoWithOffset(mtimeMs, tz) : null,
            tzOffsetMinutesEast: tz,
            signature,
        });
    }
    return inventory;
}
