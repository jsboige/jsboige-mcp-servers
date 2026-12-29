/**
 * roo-extensions#5327 — the three entry points as real processes, from the build.
 * Needs `npm run build` first (CI builds before testing).
 *
 * The children get a sandbox for every path they could write to. This package's `.env`
 * names the live store on a seat, so each key it declares is pre-set to an empty string
 * (dotenv then leaves it alone) and the shared-path fallback that re-reads it is off.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = path.resolve(import.meta.dirname, '../..');
const build = path.join(root, 'build-out');

let sandbox: string;

beforeAll(() => {
    expect(fs.existsSync(path.join(build, 'index-vibesync.js')), 'run `npm run build` first').toBe(true);
    sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'rsm-split-'));
});
afterAll(() => {
    // A killed child may still hold a log file for a moment.
    fs.rmSync(sandbox, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

function childEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
    const neutralised: NodeJS.ProcessEnv = {};
    const dotenv = path.join(root, '.env');
    if (fs.existsSync(dotenv)) {
        for (const line of fs.readFileSync(dotenv, 'utf8').split('\n')) {
            const key = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/)?.[1];
            if (key) neutralised[key] = '';
        }
    }
    const shared = path.join(sandbox, 'shared');
    fs.mkdirSync(shared, { recursive: true });
    return {
        ...neutralised,
        PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR,
        TEMP: sandbox, TMP: sandbox, TMPDIR: sandbox,
        HOME: sandbox, USERPROFILE: sandbox, APPDATA: sandbox, LOCALAPPDATA: sandbox,
        ROOSYNC_DOTENV_FALLBACK: '0', ROOSYNC_SHARED_PATH: shared, ROOSYNC_MACHINE_ID: 'test-5327',
        ROO_STORAGE_PATH: sandbox, WORKSPACE_PATH: sandbox,
        QDRANT_URL: 'http://127.0.0.1:1', QDRANT_API_KEY: 'test', QDRANT_COLLECTION_NAME: 'isolated-test',
        UNIFIED_STORE_PG_URL: 'postgresql://test:test@127.0.0.1:1/test',
        UNIFIED_STORE_DUAL_WRITE: 'false', MESSAGE_AUTO_ARCHIVE_ENABLED: 'false',
        NOTIFICATIONS_ENABLED: 'false', WS_INDEX_REFRESH_ENABLED: 'false',
        ...overrides,
    };
}

interface Child {
    process: ChildProcessWithoutNullStreams;
    stdout: () => string;
    stderr: () => string;
}

function launch(args: string[], env: NodeJS.ProcessEnv): Child {
    const child = spawn(process.execPath, args, { cwd: sandbox, env, stdio: 'pipe' });
    let out = '';
    let err = '';
    child.stdout.on('data', chunk => { out += chunk.toString(); });
    child.stderr.on('data', chunk => { err += chunk.toString(); });
    return { process: child, stdout: () => out, stderr: () => err };
}

/** Windows refuses to remove the sandbox while a child still has it as its directory. */
async function stop(child: Child | undefined): Promise<void> {
    if (!child || child.process.exitCode !== null || child.process.signalCode !== null) return;
    const exited = new Promise(resolve => child.process.once('exit', resolve));
    child.process.kill('SIGKILL');
    await exited;
}

function send(child: Child, message: Record<string, unknown>): void {
    child.process.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
}

function initialize(child: Child): void {
    send(child, { id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'isolated-test', version: '1' } } });
    send(child, { method: 'notifications/initialized' });
}

/** Wide on purpose: a cold start of a built entry point has been seen near 20 s. */
async function until(condition: () => boolean, context: () => string, timeoutMs = 40_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!condition()) {
        if (Date.now() > deadline) throw new Error(`condition not reached\n${context()}`);
        await new Promise(resolve => setTimeout(resolve, 50));
    }
}

/** The response of one request; waits for its complete line. */
async function answer(child: Child, id: number): Promise<any> {
    const find = () => child.stdout().split('\n').slice(0, -1)
        .map(line => JSON.parse(line)).find(message => message.id === id);
    await until(() => find() !== undefined, child.stderr);
    return find();
}

describe('split entry points', () => {
    for (const [file, count] of [['index.js', 18], ['index-vibesync.js', 10], ['index-conversations.js', 8]] as const) {
        it(`${file} answers initialize and lists ${count} tools`, async () => {
            const child = launch([path.join(build, file)], childEnv());
            try {
                initialize(child);
                send(child, { id: 2, method: 'tools/list', params: {} });
                expect((await answer(child, 2)).result.tools).toHaveLength(count);
            } finally {
                await stop(child);
            }
        }, 60_000);
    }

    for (const [file, served, args, refused] of [
        ['index-vibesync.js', 'roosync_messages', { action: 'stats', format: 'json' }, 'conversation_browser'],
        ['index-conversations.js', 'export_data', {}, 'roosync_messages'],
    ] as const) {
        it(`${file} runs a tool of its domain and refuses one of the other`, async () => {
            const child = launch([path.join(build, file)], childEnv());
            try {
                initialize(child);
                send(child, { id: 2, method: 'tools/call', params: { name: served, arguments: args } });
                send(child, { id: 3, method: 'tools/call', params: { name: refused, arguments: {} } });

                const own = (await answer(child, 2)).result;
                expect(own.content[0].text).not.toMatch(/Unknown tool/);
                // export_data with no argument answers with its own argument error.
                if (served === 'roosync_messages') expect(own.isError, own.content[0].text).toBeFalsy();

                const foreign = (await answer(child, 3)).result;
                expect(foreign.isError).toBe(true);
                // The host appends its timing line to every answer.
                expect(foreign.content[0].text.split('\n')[0]).toBe(`Unknown tool: ${refused}`);
                expect(child.process.exitCode, child.stderr()).toBeNull();
            } finally {
                await stop(child);
            }
        }, 60_000);
    }

    it('runs each startup daemon once when the historical and split entry points share a store', async () => {
        const env = childEnv({ MESSAGE_AUTO_ARCHIVE_ENABLED: 'true', UNIFIED_STORE_DUAL_WRITE: 'true' });
        const historical = launch([path.join(build, 'index.js')], env);
        const vibesync = launch([path.join(build, 'index-vibesync.js')], env);
        const conversations = launch([path.join(build, 'index-conversations.js')], env);
        const children = [historical, vibesync, conversations];
        const daemons = ['auto-archive', 'channel-reconcile', 'dashboard-reconcile'];
        const logs = () => children.map(child => child.stderr()).join('\n----\n');
        const count = (child: Child, daemon: string, state: string) =>
            child.stderr().split(`${daemon}: state=${state} `).length - 1;
        try {
            children.forEach(initialize);
            await until(
                () => daemons.every(daemon => [historical, vibesync].every(
                    child => count(child, daemon, 'owner') + count(child, daemon, 'collision') > 0)),
                logs
            );
            for (const daemon of daemons) {
                expect(count(historical, daemon, 'owner') + count(vibesync, daemon, 'owner'), logs()).toBe(1);
                expect(count(historical, daemon, 'collision') + count(vibesync, daemon, 'collision'), logs()).toBe(1);
            }
            expect(conversations.stderr()).not.toContain('[SeatDaemon]');
            expect(children.every(child => child.process.exitCode === null), logs()).toBe(true);
        } finally {
            await Promise.all(children.map(stop));
        }
    }, 90_000);

    it('hands the lock to a follower when the owner process is killed', async () => {
        const moduleUrl = pathToFileURL(path.join(build, 'services', 'seat-daemon-lock.js')).href;
        const store = path.join(sandbox, 'killed-owner');
        fs.mkdirSync(store, { recursive: true });
        const script = `import(${JSON.stringify(moduleUrl)}).then(lock => {
            lock.startSeatDaemon('auto-archive', { directory: ${JSON.stringify(store)} },
                { start: () => process.stdout.write('STARTED\\n'), stop: () => {} }, { retryMs: 50 });
            setInterval(() => {}, 1000);
        })`;
        const env = childEnv();
        const owner = launch(['-e', script], env);
        let follower: Child | undefined;
        try {
            await until(() => owner.stdout().includes('STARTED'), owner.stderr);
            follower = launch(['-e', script], env);
            await until(() => follower!.stderr().includes('state=collision'), follower.stderr);
            expect(follower.stdout()).not.toContain('STARTED');

            owner.process.kill('SIGKILL');
            await until(() => follower!.stdout().includes('STARTED'), follower.stderr);
        } finally {
            await Promise.all([stop(owner), stop(follower)]);
        }
    }, 90_000);
});
