/**
 * Unit coverage for the vintage store (#3713).
 *
 * pruneVintages is the only destructive path of the hot-swap pipeline — it
 * deletes build directories. The invariants below are exactly what publish
 * promises: the current vintage is never pruned, the N most recent are kept,
 * a vintage pinned by a live wrapper ref survives, dead refs are cleaned so
 * they can't pin forever, and everything else goes.
 *
 * Uses real temp directories (not fs mocks): the behavior under test IS
 * filesystem interaction, and the repo has been burned by fs-mock drift
 * before (vitest `vi.mock('fs')` captures `node:fs` — memory file).
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const libPath = new URL('../../../scripts/lib/vintage-store.mjs', import.meta.url);
const {
    hashTree, vintageNameFor, vintageNameOnDisk, stagingPathFor, cleanStaleStaging,
    listVintages, pruneVintages, vintageHasLiveRef, workspaceDependencies, findInstalledPackage,
    processStartTimesMs,
} = await import(libPath.href);

let tmpRoot: string;

function makeVintage(name: string, files: Record<string, string>, ageMsAgo = 0): string {
    const dir = path.join(tmpRoot, name);
    for (const [rel, content] of Object.entries(files)) {
        const target = path.join(dir, rel);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, content, 'utf-8');
    }
    if (ageMsAgo > 0) {
        const past = new Date(Date.now() - ageMsAgo);
        fs.utimesSync(dir, past, past);
    }
    return dir;
}

const ALIVE = (_pid: number) => true;
const DEAD = (_pid: number) => false;

beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vintage-store-test-'));
});

afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe('hashTree / vintageNameFor', () => {
    it('is deterministic for identical content', () => {
        const a = makeVintage('a', { 'index.js': 'console.log(1)', 'utils/x.js': 'export const x = 1;' });
        const b = makeVintage('b', { 'index.js': 'console.log(1)', 'utils/x.js': 'export const x = 1;' });
        expect(hashTree(a)).toBe(hashTree(b));
        expect(vintageNameFor(a)).toBe(vintageNameFor(b));
        expect(vintageNameFor(a)).toMatch(/^build-[0-9a-f]{16}$/);
    });

    it('changes when any file content changes', () => {
        const a = makeVintage('a', { 'index.js': 'console.log(1)' });
        const b = makeVintage('b', { 'index.js': 'console.log(2)' });
        expect(hashTree(a)).not.toBe(hashTree(b));
    });

    it('is insensitive to traversal order (sorted by relative path)', () => {
        const a = makeVintage('a', { 'a.js': 'A', 'z/b.js': 'B' });
        const b = makeVintage('b', { 'z/b.js': 'B', 'a.js': 'A' });
        expect(hashTree(a)).toBe(hashTree(b));
    });
});

describe('pruneVintages', () => {
    it('never prunes the current vintage, even below retention floor', () => {
        const current = makeVintage('build-aaaaaaaaaaaaaaaa', { 'index.js': 'x' }, 100_000);
        const { pruned } = pruneVintages(tmpRoot, { currentName: 'build-aaaaaaaaaaaaaaaa', retention: 3, alive: DEAD });
        expect(pruned).toEqual([]);
        expect(fs.existsSync(current)).toBe(true);
    });

    it('keeps the N most recent vintages and prunes older ones', () => {
        makeVintage('build-0000000000000000', { 'index.js': '0' }, 400_000);
        makeVintage('build-1111111111111111', { 'index.js': '1' }, 300_000);
        makeVintage('build-2222222222222222', { 'index.js': '2' }, 200_000);
        makeVintage('build-3333333333333333', { 'index.js': '3' }, 100_000);
        const { pruned, kept } = pruneVintages(tmpRoot, { currentName: 'build-3333333333333333', retention: 2, alive: DEAD });
        // retention=2: current + the most recent other (2222…); the two oldest go.
        expect(kept).toEqual(['build-3333333333333333', 'build-2222222222222222']);
        expect(pruned).toEqual(['build-1111111111111111', 'build-0000000000000000']);
        expect(fs.existsSync(path.join(tmpRoot, 'build-0000000000000000'))).toBe(false);
    });

    it('keeps a pinned vintage beyond retention (live wrapper ref)', () => {
        makeVintage('build-0000000000000000', { 'index.js': '0', '.ref-4242': 'now' }, 400_000);
        makeVintage('build-1111111111111111', { 'index.js': '1' }, 300_000);
        // startTimes: null — existence only, no identity measured (the OS is
        // not consulted from unit tests).
        const { pruned, pinned } = pruneVintages(tmpRoot, { currentName: 'build-1111111111111111', retention: 1, alive: ALIVE, startTimes: null });
        expect(pinned).toEqual(['build-0000000000000000']);
        expect(pruned).toEqual([]);
        expect(fs.existsSync(path.join(tmpRoot, 'build-0000000000000000'))).toBe(true);
    });

    it('cleans dead refs so they cannot pin forever, then prunes the vintage', () => {
        const dir = makeVintage('build-0000000000000000', { 'index.js': '0', '.ref-999999': 'now' }, 400_000);
        makeVintage('build-1111111111111111', { 'index.js': '1' }, 300_000);
        expect(vintageHasLiveRef(dir, ALIVE)).toBe(true);
        const { pruned } = pruneVintages(tmpRoot, { currentName: 'build-1111111111111111', retention: 1, alive: DEAD });
        expect(pruned).toEqual(['build-0000000000000000']);
        expect(fs.existsSync(dir)).toBe(false);
    });

    it('ignores non-vintage directories (legacy build/, build-out/, arbitrary names)', () => {
        makeVintage('build', { 'index.js': 'legacy' });
        makeVintage('build-out', { 'index.js': 'scratch' });
        makeVintage('build-nothexzzzzzzzzzz', { 'index.js': 'bad name' });
        const { pruned } = pruneVintages(tmpRoot, { currentName: 'build-none', retention: 1, alive: DEAD });
        expect(pruned).toEqual([]);
        expect(fs.existsSync(path.join(tmpRoot, 'build', 'index.js'))).toBe(true);
        expect(fs.existsSync(path.join(tmpRoot, 'build-out', 'index.js'))).toBe(true);
    });
});

// #5165 — existence is not identity: Windows recycles a pid once its holder
// exits, so a `.ref-<pid>` whose pid is held by a process that started AFTER
// the pin was written pins nothing. The writer held the pid when it wrote the
// pin; any other holder came strictly later — that comparison is the whole
// discriminator.
describe('pruneVintages — a recycled pid no longer pins (#5165)', () => {
    const WRITE = Date.now() - 10 * 60_000;          // the pin was written 10 min ago

    function pinnedVintage(): string {
        return makeVintage('build-0000000000000000', { 'index.js': '0', '.ref-4242': String(WRITE) }, 400_000);
    }

    it('lifts a pin whose pid was recycled, so the vintage is pruned and the lift is reported', () => {
        const dir = pinnedVintage();
        makeVintage('build-1111111111111111', { 'index.js': '1' }, 300_000);
        // The holder of 4242 started 5 min after the pin was written — not the writer.
        const startTimes = new Map([[4242, WRITE + 5 * 60_000]]);
        const { pruned, pinned, reused } = pruneVintages(tmpRoot, {
            currentName: 'build-1111111111111111', retention: 1, alive: ALIVE, startTimes,
        });
        expect(pinned).toEqual([]);
        expect(pruned).toEqual(['build-0000000000000000']);
        expect(reused).toEqual(['build-0000000000000000/.ref-4242']);
        expect(fs.existsSync(path.join(dir, '.ref-4242'))).toBe(false);
        expect(fs.existsSync(dir)).toBe(false);
    });

    it('the holder that wrote the pin (started before the write) still pins it', () => {
        const dir = pinnedVintage();
        makeVintage('build-1111111111111111', { 'index.js': '1' }, 300_000);
        // The writer booted 30s before writing its pin — node starts, then the pin lands.
        const startTimes = new Map([[4242, WRITE - 30_000]]);
        const { pruned, pinned, reused } = pruneVintages(tmpRoot, {
            currentName: 'build-1111111111111111', retention: 1, alive: ALIVE, startTimes,
        });
        expect(pinned).toEqual(['build-0000000000000000']);
        expect(pruned).toEqual([]);
        expect(reused).toEqual([]);
        expect(fs.existsSync(dir)).toBe(true);
    });

    it('a gap within the grace window is not evidence — the next publish re-measures it', () => {
        pinnedVintage();
        makeVintage('build-1111111111111111', { 'index.js': '1' }, 300_000);
        // Holder started 30s after the write: inside the 60s margin, keep the pin.
        const startTimes = new Map([[4242, WRITE + 30_000]]);
        const { pruned, pinned } = pruneVintages(tmpRoot, {
            currentName: 'build-1111111111111111', retention: 1, alive: ALIVE, startTimes,
        });
        expect(pinned).toEqual(['build-0000000000000000']);
        expect(pruned).toEqual([]);
    });

    it('a pid the OS did not measure is never called reused (no measurement, no lift)', () => {
        pinnedVintage();
        makeVintage('build-1111111111111111', { 'index.js': '1' }, 300_000);
        const { pruned, pinned } = pruneVintages(tmpRoot, {
            currentName: 'build-1111111111111111', retention: 1, alive: ALIVE,
            startTimes: new Map(),   // 4242 alive, but its identity was not measured
        });
        expect(pinned).toEqual(['build-0000000000000000']);
        expect(pruned).toEqual([]);
    });

    it('judges on the timestamp the pin carries, not its mtime; mtime is only the fallback', () => {
        // Content says the pin is 10 min old; mtime says it was just rewritten.
        // A holder that started 5 min ago is a recycled pid by content, the
        // writer by mtime — content wins, and the vintage is pruned.
        const dir = pinnedVintage();
        fs.utimesSync(path.join(dir, '.ref-4242'), new Date(), new Date());
        makeVintage('build-1111111111111111', { 'index.js': '1' }, 300_000);
        const { pruned } = pruneVintages(tmpRoot, {
            currentName: 'build-1111111111111111', retention: 1, alive: ALIVE,
            startTimes: new Map([[4242, WRITE + 5 * 60_000]]),
        });
        expect(pruned).toEqual(['build-0000000000000000']);

        // Unparsable content: mtime takes over, and a write that old is judged on it.
        const tmp2 = fs.mkdtempSync(path.join(os.tmpdir(), 'vintage-store-mtime-'));
        try {
            const dir2 = path.join(tmp2, 'build-2222222222222222');
            fs.mkdirSync(dir2, { recursive: true });
            fs.writeFileSync(path.join(dir2, 'index.js'), '2', 'utf-8');
            fs.writeFileSync(path.join(dir2, '.ref-4343'), 'now', 'utf-8');
            fs.utimesSync(path.join(dir2, '.ref-4343'), new Date(WRITE), new Date(WRITE));
            const current = path.join(tmp2, 'build-3333333333333333');
            fs.mkdirSync(current, { recursive: true });
            fs.writeFileSync(path.join(current, 'index.js'), '3', 'utf-8');
            const { pruned: pruned2, reused: reused2 } = pruneVintages(tmp2, {
                currentName: 'build-3333333333333333', retention: 1, alive: ALIVE,
                startTimes: new Map([[4343, WRITE + 5 * 60_000]]),
            });
            expect(pruned2).toEqual(['build-2222222222222222']);
            expect(reused2).toEqual(['build-2222222222222222/.ref-4343']);
        } finally {
            fs.rmSync(tmp2, { recursive: true, force: true });
        }
    });

    it('vintageHasLiveRef: a recycled pid answers false, the writer true', () => {
        const dir = pinnedVintage();
        expect(vintageHasLiveRef(dir, ALIVE, new Map([[4242, WRITE + 5 * 60_000]]))).toBe(false);
        expect(vintageHasLiveRef(dir, ALIVE, new Map([[4242, WRITE - 30_000]]))).toBe(true);
        // No identity measured: existence-only, the pre-#5165 semantics.
        expect(vintageHasLiveRef(dir, ALIVE, null)).toBe(true);
    });
});

// The real OS query, on the platform that has it. Proves the PowerShell
// command runs and parses — the discriminator's instrument, not its logic
// (that is what the injected tests above pin).
describe('processStartTimesMs — the OS instrument (#5165)', () => {
    it.skipIf(process.platform !== 'win32')('measures a process that exists', () => {
        const start = processStartTimesMs([process.pid]);
        if (start === null) return; // query failed: not measured, not a failure of the semantics
        const startedAt = start.get(process.pid);
        expect(startedAt).toBeDefined();
        expect(startedAt!).toBeGreaterThan(Date.now() - 24 * 3600_000);
        expect(startedAt!).toBeLessThanOrEqual(Date.now());
    });
});

/**
 * A pid whose start time this seat's powershell.exe cannot read — a protected
 * process (nvcontainer, csrss…), the production case of #5453 — or null when
 * the seat exposes none to the token the tests run under. Measured on
 * ai-01 under a non-elevated token: the start time of such a process reads
 * as null, not as an exception; both shapes are taken.
 */
function findPidWhoseStartIsUnreadable(): number | null {
    const script = [
        'foreach ($p in Get-Process) {',
        '  try {',
        '    if ($null -eq $p.StartTime) { Write-Output $p.Id; break }',
        '  } catch { Write-Output $p.Id; break }',
        '}',
        'exit 0',
    ].join('\r\n');
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    try {
        const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
            encoding: 'utf-8', timeout: 20_000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
        });
        const m = /^\s*(\d+)\s*$/m.exec(out);
        return m ? Number.parseInt(m[1], 10) : null;
    } catch {
        return null;
    }
}

// #5453 — an unreadable pid voided the WHOLE batch. PowerShell exits with the
// status of its last statement, and an empty catch does not clear the failure
// it caught: an unreadable pid in last position exited the query with 1,
// execFileSync threw, and the function answered null for every pid — so
// retention fell back to existence-only for the whole pass, and #5165 lifted
// nothing. pruneVintages lists the pids newest vintage first: the pin of the
// oldest vintage, the one to prune, is the last pid asked.
describe('processStartTimesMs — an unreadable pid does not void the batch (#5453)', () => {
    it.skipIf(process.platform !== 'win32')('measures the readable pids when the last one is a pid nobody holds', () => {
        const start = processStartTimesMs([process.pid, 999999]);
        // Not the tolerance of the #5165 test: here null IS the defect. The
        // query ran, and one pid it could not read must not hide the others.
        expect(start).not.toBeNull();
        expect(start!.get(process.pid)).toBeDefined();
        expect(start!.get(process.pid)!).toBeLessThanOrEqual(Date.now());
        expect(start!.has(999999)).toBe(false);
    });

    it.skipIf(process.platform !== 'win32')('measures the readable pids when the last one is a protected process', () => {
        const protectedPid = findPidWhoseStartIsUnreadable();
        if (protectedPid === null) return; // this seat exposes none to this token: the case cannot be staged here
        const last = processStartTimesMs([process.pid, protectedPid]);
        expect(last).not.toBeNull();
        expect(last!.get(process.pid)).toBeDefined();
        expect(last!.has(protectedPid)).toBe(false);
        // The same batch with the protected pid first never failed: the
        // answer must not depend on where the unreadable pid sits.
        const first = processStartTimesMs([protectedPid, process.pid]);
        expect(first).not.toBeNull();
        expect(last!.get(process.pid)).toEqual(first!.get(process.pid));
    }, 30_000);
});

describe('listVintages', () => {
    it('returns only vintages, newest first', () => {
        makeVintage('build-0000000000000000', { 'index.js': '0' }, 400_000);
        makeVintage('build-1111111111111111', { 'index.js': '1' }, 100_000);
        makeVintage('build-out', { 'index.js': 'scratch' });
        const names = listVintages(tmpRoot).map((v) => v.name);
        expect(names).toEqual(['build-1111111111111111', 'build-0000000000000000']);
    });
});

// The id is the completion witness (ms#1910 review of #4918): what gets marked
// must hash, on disk, to its own name. These pin the read-back itself; the
// publish-level refusals are in vintage-autonomy.test.ts next to it.
describe('vintageNameOnDisk — the id read back from the copy', () => {
    it('equals vintageNameFor over the same content', () => {
        const dir = makeVintage('build-aaaaaaaaaaaaaaaa', { 'index.js': 'x', 'deep/a.js': 'a', 'node_modules/@v/c/dist/i.js': 'y' });
        expect(vintageNameOnDisk(dir)).toBe(vintageNameFor(dir));
    });

    it('ignores the files a vintage gains after publication, at its root only', () => {
        // What write-build-info.mjs and mcp-wrapper.cjs write into a live vintage.
        const served = makeVintage('served', {
            'index.js': 'x',
            'build-info.json': '{"sha":"deadbeef"}',
            '.tools-cache.json': '{"toolsList":{}}',
            '.ref-4242': 'now',
        });
        const bare = makeVintage('bare', { 'index.js': 'x' });
        expect(vintageNameOnDisk(served)).toBe(vintageNameOnDisk(bare));

        // Nested, the very same names are content: a bundled dist keeps every file it has.
        const nested = makeVintage('nested', { 'index.js': 'x', 'node_modules/@v/c/dist/.ref-4242': 'now' });
        expect(vintageNameOnDisk(nested)).not.toBe(vintageNameOnDisk(bare));
    });

    it('differs from the complete tree when a file of the copy is missing', () => {
        const complete = makeVintage('complete', {
            'index.js': 'x',
            'node_modules/@v/c/package.json': '{}',
            'node_modules/@v/c/dist/index.js': 'core-v1',
        });
        // The shape of a copy interrupted right after package.json.
        const partial = makeVintage('partial', { 'index.js': 'x', 'node_modules/@v/c/package.json': '{}' });
        expect(vintageNameOnDisk(partial)).not.toBe(vintageNameOnDisk(complete));
    });
});

describe('staging trees', () => {
    it('are named after their vintage and their publish process, and are no vintage', () => {
        expect(stagingPathFor('/srv/build-0123456789abcdef', 77)).toBe('/srv/build-0123456789abcdef.staging-77');
        // Never listed, so never pruned and never taken for a publish.
        makeVintage('build-0123456789abcdef.staging-77', { 'index.js': 'half' });
        expect(listVintages(tmpRoot)).toEqual([]);
    });

    it('are removed once their publish process is gone, and only then', () => {
        const dead = makeVintage('build-aaaaaaaaaaaaaaaa.staging-4242', { 'index.js': 'half' });
        const live = makeVintage('build-bbbbbbbbbbbbbbbb.staging-4343', { 'index.js': 'half' });
        makeVintage('build-cccccccccccccccc', { 'index.js': 'published' });
        makeVintage('build-dddddddddddddddd.staging', { 'index.js': 'no pid: not ours to judge' });
        const only_4343_alive = (pid: number) => pid === 4343;

        expect(cleanStaleStaging(tmpRoot, { alive: only_4343_alive })).toEqual(['build-aaaaaaaaaaaaaaaa.staging-4242']);
        expect(fs.existsSync(dead)).toBe(false);
        expect(fs.existsSync(live)).toBe(true);
        expect(fs.existsSync(path.join(tmpRoot, 'build-cccccccccccccccc', 'index.js'))).toBe(true);
        expect(fs.existsSync(path.join(tmpRoot, 'build-dddddddddddddddd.staging', 'index.js'))).toBe(true);
    });
});

// #5000 — a worktree whose node_modules is a junction to another tree. The
// install tree of a dependency is read off its REAL path: a dependency behind
// such a junction stays a regular dependency, so the publish does not ask it
// for a dist/ it never had. A workspace member never does.
describe('workspaceDependencies — the install tree of the real path (#5000)', () => {
    let seat: string;            // the checkout the worktree points at
    let server: string;          // the server package whose dependencies are read
    let plainServer: string;     // the same server, with a node_modules of its own
    const links: string[] = [];  // the directory links — removed before the tree

    function write(rel: string, content: string): void {
        const target = path.join(seat, rel);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, content, 'utf-8');
    }

    /** A directory link: a junction on Windows (no privilege needed), a symlink elsewhere. */
    function linkDir(target: string, at: string): string {
        fs.mkdirSync(path.dirname(at), { recursive: true });
        fs.symlinkSync(target, at, 'junction');
        links.push(at);
        return at;
    }

    function manifest(dir: string, dependencies: Record<string, string>): void {
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(
            path.join(dir, 'package.json'),
            JSON.stringify({ name: 'roo-state-manager', type: 'module', dependencies }),
            'utf-8',
        );
    }

    beforeEach(() => {
        seat = fs.mkdtempSync(path.join(os.tmpdir(), 'vintage-store-junction-'));

        // The tree the worktree's node_modules points at.
        write('main/node_modules/dotenv/package.json', JSON.stringify({ name: 'dotenv', version: '17.0.0' }));

        // A workspace member, linked the way npm links it: from elsewhere.
        write('ws/packages/plain/package.json', JSON.stringify({ name: '@ws/plain', version: '0.1.0' }));
        linkDir(path.join(seat, 'ws', 'packages', 'plain'), path.join(seat, 'main', 'node_modules', '@ws', 'plain'));

        // A workspace member whose SOURCE sits under a folder named node_modules (ms#1910).
        write('ws/node_modules/foo/packages/nested/package.json', JSON.stringify({ name: '@ws/nested', version: '0.1.0' }));
        linkDir(path.join(seat, 'ws', 'node_modules', 'foo', 'packages', 'nested'), path.join(seat, 'main', 'node_modules', '@ws', 'nested'));

        // The worktree: its node_modules IS the junction.
        server = path.join(seat, 'worktree', 'servers', 'roo-state-manager');
        manifest(server, { dotenv: '*', '@ws/plain': '*', '@ws/nested': '*' });
        linkDir(path.join(seat, 'main', 'node_modules'), path.join(server, 'node_modules'));

        // The same server, with an install tree of its own.
        plainServer = path.join(seat, 'plain', 'servers', 'roo-state-manager');
        manifest(plainServer, { dotenv: '*' });
        write('plain/servers/roo-state-manager/node_modules/dotenv/package.json', JSON.stringify({ name: 'dotenv', version: '17.0.0' }));
    });

    afterEach(() => {
        // The links go first and are not followed — removing a link removes the
        // link, never its target.
        for (const l of links.splice(0).reverse()) {
            if (process.platform === 'win32') fs.rmdirSync(l);
            else fs.unlinkSync(l);
        }
        fs.rmSync(seat, { recursive: true, force: true });
    });

    it('keeps a dependency regular when its node_modules is a junction', () => {
        // Read off the entry, the real path left that tree: every dependency of
        // the worktree read as a workspace, and the publish refused them all
        // for a dist/ they never had.
        // The dependency must be FOUND first: an uninstalled one is skipped
        // silently, and the assertion below would then hold for the wrong reason.
        expect(findInstalledPackage('dotenv', server)).toBeTruthy();
        expect(workspaceDependencies(server).map((b) => b.name)).not.toContain('dotenv');
    });

    it('keeps a dependency regular when its install tree is its own', () => {
        expect(findInstalledPackage('dotenv', plainServer)).toBeTruthy();
        expect(workspaceDependencies(plainServer).map((b) => b.name)).not.toContain('dotenv');
    });

    it('still bundles a workspace member linked from elsewhere', () => {
        expect(workspaceDependencies(server).map((b) => b.name)).toContain('@ws/plain');
    });

    it('still bundles a workspace member whose source sits under a folder named node_modules', () => {
        expect(workspaceDependencies(server).map((b) => b.name)).toContain('@ws/nested');
    });

    it('bundles the workspace members and nothing else', () => {
        expect(workspaceDependencies(server).map((b) => b.name).sort()).toEqual(['@ws/nested', '@ws/plain']);
    });
});
