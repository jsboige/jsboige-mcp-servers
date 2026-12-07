/**
 * A refusal of the final rename is waited out, within bounds (ms#2096).
 *
 * On Windows the rename of a directory is refused — EPERM — for as long as a
 * process holds a handle on a file inside it. A read handle opened by Node's
 * own `fs.openSync(file, 'r')` is enough, from this process or another; a
 * directory handle or a watcher refuses nothing (measured on po-2024, 06/12).
 * Who the holder is on a real seat was not measured — an antivirus or an
 * indexer scanning the freshly copied tree is the usual suspect — but the
 * effect was reported twice: preflight exit 1, exit 0 on the immediate rerun
 * (po-2023, c.846, one run in two), and a preflight blocked for good on
 * po-2028 (escalation of 06/12 04:03Z; released by itself ~2 h 45 later).
 * The refusal met none of 24 replays of the publish on a real-sized tree on
 * po-2024: the waits the script uses are the issue's example, not a calibrated
 * bound — these tests pin the number of attempts and that the waits are real,
 * not their calibration.
 *
 * The REAL publish-build.mjs runs as a child process, on real temp directories:
 *  - on Windows the refusal is the operating system's: a sibling process holds a
 *    read handle on a file of the staged tree and lets go on request;
 *  - on every platform the three codes are simulated at the one line that does
 *    the rename — the source anchor vintage-autonomy.test.ts already injects at.
 *
 * What must not change is guarded as much as what must: a handle that stays
 * held still stops the publish, and another publish winning the final name is
 * still read back, never trusted.
 *
 * Overridable scripts dir, to run this same file against the previous revision
 * of the scripts (the red-on-base proof).
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

// The scripts under test as they sit in this server. Overridable only to run
// this same file against another revision of them (the red-on-base proof).
const scriptsDir = process.env.RSM_PUBLISH_SCRIPTS_DIR
    ?? fileURLToPath(new URL('../../../scripts/', import.meta.url));

const MARK_V1 = "export const MARK = 'v1';\n";
const MARK_V2 = "export const MARK = 'v2';\n";

/** The two lines of publish-build.mjs this file injects at — the anchors vintage-autonomy.test.ts already uses. */
const DECLARE_ID = 'const vintageId = vintageNameFor(outDir, bundledParts(bundled));';
const RENAME = 'fs.renameSync(stagingDir, vintageDir);';

/** A rename refusal as far as the script can tell: an errno exception and nothing else. */
const refusalOf = (code: string): string => `{ const e = new Error('${code}: operation not permitted, rename'); e.code = '${code}'; throw e; }`;

let tmpRoot: string; // <tmp>/vintage-publish-retry-XXXX — what afterEach removes
let server: string; // <tmpRoot>/servers/roo-state-manager
let signals: string; // <tmpRoot>/signals — the holder's protocol files, outside the directory the publish scans

function write(rel: string, content: string): void {
    const target = path.join(tmpRoot, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, 'utf-8');
}

/** The compiled output the next publish picks up: another content, another vintage id. */
function buildOut(mark: string): void {
    write('servers/roo-state-manager/build-out/index.js', mark);
}

function publish(): { status: number | null; output: string } {
    const r = spawnSync(process.execPath, [path.join(server, 'scripts', 'publish-build.mjs')], { cwd: server, encoding: 'utf-8' });
    return { status: r.status, output: `${r.stdout}${r.stderr}` };
}

function currentVintage(): string {
    return fs.readFileSync(path.join(server, 'build-current'), 'utf-8').trim();
}

function publishedMark(vintage: string): string {
    return fs.readFileSync(path.join(server, vintage, 'index.js'), 'utf-8');
}

/** The vintage directories present in the seat. */
function vintageNames(): string[] {
    return fs.readdirSync(server, { withFileTypes: true })
        .filter((e) => e.isDirectory() && /^build-[0-9a-f]{16}$/.test(e.name))
        .map((e) => e.name);
}

/** The staging trees left in the seat — none once a publish is over, whichever way it went. */
function stagingNames(): string[] {
    return fs.readdirSync(server).filter((name) => name.includes('.staging-'));
}

/** Rewrite the seat's publisher at its two anchors: `afterId` right after the id is computed, `atRename` in place of the rename. */
function inject(afterId: string, atRename: string): void {
    const script = path.join(server, 'scripts', 'publish-build.mjs');
    const text = fs.readFileSync(script, 'utf-8');
    expect(text, 'the line this test injects after').toContain(DECLARE_ID);
    expect(text, 'the line this test injects at').toContain(RENAME);
    fs.writeFileSync(script, text.replace(DECLARE_ID, () => `${DECLARE_ID}\n${afterId}`).replace(RENAME, () => atRename), 'utf-8');
}

/**
 * Replace the rename with one that runs `body` on every call — `from`, `to` and
 * `simCalls` (1-based) in scope — and is expected to rename or to throw. The
 * refusal is invented here; the operating system's own is exercised below.
 */
function simulatedRename(body: string): void {
    inject(`let simCalls = 0;\nfunction simulatedRename(from, to) {\n  simCalls += 1;\n${body}\n}`, 'simulatedRename(stagingDir, vintageDir);');
}

/**
 * A sibling process holding a read handle on `index.js` of the staged tree. On
 * Windows that alone refuses the rename of the directory, from the moment the
 * handle is open — it says so through `ready` — until `release` appears; it
 * then closes the handle and says so through `released`.
 */
function startHolder(): { stop: () => Promise<void> } {
    fs.rmSync(signals, { recursive: true, force: true });
    fs.mkdirSync(signals);
    const ready = path.join(signals, 'ready');
    const release = path.join(signals, 'release');
    const released = path.join(signals, 'released');
    const code = `
        import fs from 'node:fs';
        import path from 'node:path';
        const server = ${JSON.stringify(server)};
        const deadline = Date.now() + 30000;
        const pause = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
        while (Date.now() < deadline) {
            const staging = fs.readdirSync(server).find((name) => name.includes('.staging-'));
            const file = staging && path.join(server, staging, 'index.js');
            let fd = null;
            if (file && fs.existsSync(file)) {
                try { fd = fs.openSync(file, 'r'); } catch { /* still being copied */ }
            }
            if (fd !== null) {
                fs.writeFileSync(${JSON.stringify(ready)}, '1');
                while (!fs.existsSync(${JSON.stringify(release)}) && Date.now() < deadline) pause();
                fs.closeSync(fd);
                fs.writeFileSync(${JSON.stringify(released)}, '1');
                break;
            }
            pause();
        }`;
    const child = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: 'ignore' });
    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
    return {
        async stop() {
            fs.writeFileSync(release, '1');
            const killer = setTimeout(() => child.kill(), 5000);
            await exited;
            clearTimeout(killer);
        },
    };
}

/**
 * Keep the script's own rename, only make sure of the holder: wait for its
 * handle before the first attempt, ask it to let go before the `releaseAt`-th
 * (0: never). The refusals the script answers to are then the operating system's.
 */
function renameUnderHolder(releaseAt: number): void {
    const waitFor = (file: string, what: string): string =>
        `{ const deadline = Date.now() + 20000; while (!fs.existsSync(${JSON.stringify(file)})) { if (Date.now() > deadline) throw new Error('[test] ${what} never came'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5); } }`;
    inject(
        'let realAttempts = 0;',
        [
            'realAttempts += 1;',
            `if (realAttempts === 1) ${waitFor(path.join(signals, 'ready'), 'the holder')}`,
            `if (realAttempts === ${releaseAt}) { fs.writeFileSync(${JSON.stringify(path.join(signals, 'release'))}, '1'); ${waitFor(path.join(signals, 'released'), 'the release')} }`,
            RENAME,
        ].join('\n'),
    );
}

beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vintage-publish-retry-'));
    server = path.join(tmpRoot, 'servers', 'roo-state-manager');
    signals = path.join(tmpRoot, 'signals');
    write('servers/roo-state-manager/package.json', JSON.stringify({ name: 'roo-state-manager', type: 'module', dependencies: {} }));
    buildOut(MARK_V1);
    fs.mkdirSync(path.join(server, 'scripts', 'lib'), { recursive: true });
    for (const rel of ['publish-build.mjs', 'write-build-info.mjs', 'lib/vintage-store.mjs']) {
        fs.copyFileSync(path.join(scriptsDir, rel), path.join(server, 'scripts', rel));
    }
});

afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe('a refusal of the final rename — the three codes, simulated at the rename line', () => {
    it.each(['EPERM', 'EBUSY', 'EACCES'])('is waited out: refused once with %s, the rename goes through on the second attempt', (code) => {
        expect(publish().status).toBe(0);
        const first = currentVintage();
        buildOut(MARK_V2);
        simulatedRename(`if (simCalls === 1) ${refusalOf(code)}\nfs.renameSync(from, to);`);

        const r = publish();
        expect(r.status).toBe(0);
        expect(r.output).toContain(`rename refused (${code}), attempt 1/4`);
        expect(r.output).toContain('rename went through on attempt 2/4');
        expect(currentVintage()).not.toBe(first);
        expect(publishedMark(currentVintage())).toBe(MARK_V2);
        expect(stagingNames()).toEqual([]);
    });

    it.each(['EPERM', 'EBUSY', 'EACCES'])('stops the publish when %s outlasts the retries — nothing published, the marker not moved', (code) => {
        expect(publish().status).toBe(0);
        const first = currentVintage();
        buildOut(MARK_V2);
        simulatedRename(refusalOf(code));

        const started = Date.now();
        const r = publish();
        expect(r.status).not.toBe(0);
        // The refusal names what was refused, where from, where to, and how often it was tried.
        expect(r.output).toContain(`after 4 attempt(s): ${code}`);
        expect(r.output).toMatch(/— .+build-[0-9a-f]{16}\.staging-\d+ → .+build-[0-9a-f]{16}\. /);
        expect(r.output).toContain(`rename refused (${code}), attempt 3/4`);
        expect(r.output).toContain('operation not permitted, rename'); // the original error, kept as the cause
        // The three waits are real: 100 + 250 + 500 ms at least, whatever the load.
        expect(Date.now() - started).toBeGreaterThanOrEqual(850);
        expect(currentVintage()).toBe(first);
        expect(vintageNames()).toEqual([first]);
        expect(stagingNames()).toEqual([]);
    });

    it('is not waited out: a refusal that is none of the three codes stops the publish at the first attempt', () => {
        expect(publish().status).toBe(0);
        const first = currentVintage();
        buildOut(MARK_V2);
        simulatedRename(refusalOf('ENOSPC'));

        const r = publish();
        expect(r.status).not.toBe(0);
        expect(r.output).toContain('after 1 attempt(s): ENOSPC');
        expect(r.output).not.toContain('trying again');
        expect(currentVintage()).toBe(first);
        expect(stagingNames()).toEqual([]);
    });

    it('is read back, not trusted, when another publish put the same content under the final name while this one waited', () => {
        expect(publish().status).toBe(0);
        const first = currentVintage();
        buildOut(MARK_V2);
        // Every rename is refused, and by the second one the other publish has won the final name.
        simulatedRename(`if (simCalls === 2) fs.cpSync(from, to, { recursive: true });\n${refusalOf('EPERM')}`);

        const r = publish();
        expect(r.status).toBe(0);
        expect(r.output).toContain('was published concurrently');
        expect(r.output).toContain('rename refused (EPERM), attempt 1/4');
        expect(r.output).not.toContain('REFUSED');
        expect(currentVintage()).not.toBe(first);
        expect(vintageNames()).toHaveLength(2);
        expect(publishedMark(currentVintage())).toBe(MARK_V2);
        expect(stagingNames()).toEqual([]);
    });
});

// Linux renames a directory whatever handle is held inside it: the refusal
// exists on Windows only, and so does this layer.
describe.runIf(process.platform === 'win32')('a handle held inside the staged tree, by another process — the refusal is the operating system\'s', () => {
    it('is waited out: refused twice for real, the rename goes through once the holder lets go', async () => {
        expect(publish().status).toBe(0);
        const first = currentVintage();
        buildOut(MARK_V2);
        const holder = startHolder();
        try {
            renameUnderHolder(3);

            const r = publish();
            expect(r.status).toBe(0);
            expect(r.output).toContain('rename refused (EPERM), attempt 1/4');
            expect(r.output).toContain('rename refused (EPERM), attempt 2/4');
            expect(r.output).toContain('rename went through on attempt 3/4');
            expect(currentVintage()).not.toBe(first);
            expect(publishedMark(currentVintage())).toBe(MARK_V2);
            expect(stagingNames()).toEqual([]);
        } finally {
            await holder.stop();
        }
    }, 30000);

    it('stops the publish when the holder does not let go — nothing published, the marker not moved, the cause named', async () => {
        expect(publish().status).toBe(0);
        const first = currentVintage();
        buildOut(MARK_V2);
        const holder = startHolder();
        try {
            renameUnderHolder(0);

            const r = publish();
            expect(r.status).not.toBe(0);
            expect(r.output).toContain('after 4 attempt(s): EPERM');
            expect(r.output).toContain('rename refused (EPERM), attempt 3/4');
            expect(r.output).toMatch(/— .+build-[0-9a-f]{16}\.staging-\d+ → .+build-[0-9a-f]{16}\. /);
            expect(r.output).toContain('operation not permitted, rename'); // the operating system's own error, kept as the cause
            expect(currentVintage()).toBe(first);
            expect(vintageNames()).toEqual([first]);
        } finally {
            await holder.stop();
        }

        // What the refused publish could not remove while the handle was held, the next one discards.
        fs.copyFileSync(path.join(scriptsDir, 'publish-build.mjs'), path.join(server, 'scripts', 'publish-build.mjs'));
        const next = publish();
        expect(next.status).toBe(0);
        expect(currentVintage()).not.toBe(first);
        expect(publishedMark(currentVintage())).toBe(MARK_V2);
        expect(stagingNames()).toEqual([]);
    }, 30000);
});
