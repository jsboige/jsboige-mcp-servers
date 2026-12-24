import { describe, it, expect } from 'vitest';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import * as net from 'node:net';
import * as path from 'node:path';
import * as fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { readSeatDaemonStatus } from '../../src/services/seat-daemon-lock.js';

const root = path.resolve(import.meta.dirname, '../..');
if (fs.existsSync(path.join(root, '.env'))) {
  throw new Error('Refusing to launch test servers from a package with a .env file');
}
const sandbox = path.resolve(root, '../../.tmp/5327-process-tests');
fs.mkdirSync(sandbox, { recursive: true });
const env: NodeJS.ProcessEnv = {
  PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR,
  TEMP: sandbox, TMP: sandbox, HOME: sandbox, USERPROFILE: sandbox, APPDATA: sandbox,
  ROOSYNC_SHARED_PATH: '', ROO_STORAGE_PATH: sandbox, WORKSPACE_PATH: sandbox,
  UNIFIED_STORE_DUAL_WRITE: 'false', UNIFIED_STORE_PG_URL: 'postgresql://test:test@127.0.0.1:1/test',
  QDRANT_URL: 'http://127.0.0.1:1', QDRANT_API_KEY: '', QDRANT_COLLECTION_NAME: 'isolated-test',
  NOTIFICATIONS_ENABLED: 'false', MESSAGE_AUTO_ARCHIVE_ENABLED: 'false', WS_INDEX_REFRESH_ENABLED: 'false',
};

function waitText(child: ChildProcessWithoutNullStreams, pattern: RegExp, timeout = 12000): Promise<string> {
  return new Promise((resolve, reject) => {
    let text = '';
    const timer = setTimeout(() => { cleanup(); reject(new Error(`timeout waiting for ${pattern}: ${text}`)); }, timeout);
    const onData = (chunk: Buffer) => { text += chunk.toString(); if (pattern.test(text)) { cleanup(); resolve(text); } };
    const onExit = (code: number | null) => { cleanup(); reject(new Error(`child exited ${code}: ${text}`)); };
    const cleanup = () => { clearTimeout(timer); child.stdout.off('data', onData); child.off('exit', onExit); };
    child.stdout.on('data', onData); child.once('exit', onExit);
  });
}

describe('real split entrypoints', () => {
  for (const [file, count] of [['index.js', 18], ['index-vibesync.js', 10], ['index-conversations.js', 8]] as const) {
    it(`${file} performs initialize and tools/list with ${count} tools`, async () => {
      const child = spawn(process.execPath, [path.join(root, 'build-out', file)], { cwd: sandbox, env, stdio: 'pipe' });
      let stderr = '';
      child.stderr.on('data', b => { stderr += b.toString(); });
      try {
        const response = waitText(child, /"id":2/);
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'isolated-test', version: '1' } } }) + '\n');
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\n');
        const text = await response;
        const messages = text.trim().split('\n').map(line => JSON.parse(line));
        expect(messages.find(m => m.id === 1)?.result?.protocolVersion).toBeTruthy();
        expect(messages.find(m => m.id === 2)?.result?.tools).toHaveLength(count);
      } catch (error) { throw new Error(`${String(error)}\n${stderr}`); }
      finally { child.kill(); }
    }, 20000);
  }

  it('runs the historical and vibesync entrypoints with only one owner per daemon', async () => {
    const offset = 1000 + Math.floor(Math.random() * 10000);
    const shared = path.join(sandbox, 'shared');
    fs.mkdirSync(shared, { recursive: true });
    expect(fs.existsSync(path.join(root, '.env'))).toBe(false);
    const isolatedEnv = { ...env, NODE_ENV: 'test', RSM_TEST_DAEMON_PORT_OFFSET: String(offset),
      ROOSYNC_SHARED_PATH: shared, ROOSYNC_MACHINE_ID: 'test-5327', MESSAGE_AUTO_ARCHIVE_ENABLED: 'true',
      UNIFIED_STORE_DUAL_WRITE: 'true', UNIFIED_STORE_PG_URL: 'postgresql://test:test@127.0.0.1:1/test',
      QDRANT_URL: 'http://127.0.0.1:1', QDRANT_API_KEY: '', QDRANT_COLLECTION_NAME: 'isolated-test',
    };
    const children = ['index.js', 'index-vibesync.js', 'index-conversations.js'].map(file => spawn(process.execPath,
      [path.join(root, 'build-out', file)], { cwd: sandbox, env: isolatedEnv, stdio: 'pipe' }));
    const logs = ['', '', ''];
    children.forEach((child, i) => child.stderr.on('data', data => { logs[i] += data.toString(); }));
    try {
      children.forEach(child => {
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'isolated-test', version: '1' } } }) + '\n');
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
      });
      const deadline = Date.now() + 15000;
      const names = ['auto-archive', 'channel-reconcile', 'dashboard-reconcile'];
      while (Date.now() < deadline && !names.every(name => logs.some(log => log.includes(`[SeatDaemon:${name}] owner`)) && logs.some(log => log.includes(`[SeatDaemon:${name}] follower`)))) {
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      for (const name of names) {
        expect(logs.filter(log => log.includes(`[SeatDaemon:${name}] owner`)), logs.join('\n')).toHaveLength(1);
        expect(logs.filter(log => log.includes(`[SeatDaemon:${name}] follower`)), logs.join('\n')).toHaveLength(1);
        expect(logs[2]).not.toContain(`[SeatDaemon:${name}]`);
      }
      expect(logs[1]).not.toContain('[WorkerA-Lead]');
      expect(children.every(child => child.exitCode === null), logs.join('\n')).toBe(true);
    } finally { children.forEach(child => child.kill()); }
  }, 25000);

  it('bounds total wait even when a peer sends an endless partial response', async () => {
    const sockets: net.Socket[] = [];
    const server = net.createServer(socket => {
      sockets.push(socket);
      const ticker = setInterval(() => socket.write(' '), 20);
      socket.on('close', () => clearInterval(ticker));
    });
    const port = await new Promise<number>(resolve => server.listen(0, '127.0.0.1', () => resolve((server.address() as net.AddressInfo).port)));
    try {
      const started = Date.now();
      expect(await readSeatDaemonStatus('test', { port, timeoutMs: 120 })).toBeNull();
      expect(Date.now() - started).toBeLessThan(1500);
    } finally {
      sockets.forEach(socket => socket.destroy());
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('elects one real process and transfers ownership after its death', async () => {
    const probe = net.createServer();
    const port = await new Promise<number>(resolve => probe.listen(0, '127.0.0.1', () => resolve((probe.address() as net.AddressInfo).port)));
    await new Promise<void>(resolve => probe.close(() => resolve()));
    const moduleUrl = pathToFileURL(path.join(root, 'build-out/services/seat-daemon-lock.js')).href;
    const script = `import(${JSON.stringify(moduleUrl)}).then(m=>{m.startSeatDaemon('test',()=>console.log('OWNER'),{port:${port},retryMs:100,status:()=>({running:true,pid:process.pid})});setInterval(()=>{},1000)})`;
    const a = spawn(process.execPath, ['-e', script], { cwd: sandbox, env, stdio: 'pipe' });
    const b = spawn(process.execPath, ['-e', script], { cwd: sandbox, env, stdio: 'pipe' });
    let aOwners = 0, bOwners = 0;
    a.stdout.on('data', data => { if (data.toString().includes('OWNER')) aOwners++; });
    b.stdout.on('data', data => { if (data.toString().includes('OWNER')) bOwners++; });
    try {
      await new Promise(resolve => setTimeout(resolve, 1500));
      expect(aOwners + bOwners).toBe(1);
      expect(await readSeatDaemonStatus<{ running: boolean; pid: number }>('test', { port })).toEqual({
        running: true, pid: aOwners ? a.pid : b.pid,
      });
      const follower = aOwners ? b : a;
      const promoted = waitText(follower, /OWNER/);
      (aOwners ? a : b).kill();
      await promoted;
      expect(aOwners + bOwners).toBe(2);
    } finally { a.kill(); b.kill(); }
  }, 20000);
});
