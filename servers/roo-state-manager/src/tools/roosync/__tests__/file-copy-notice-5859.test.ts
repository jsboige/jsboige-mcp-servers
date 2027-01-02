/**
 * roo-extensions #5859 — a host that started before PostgreSQL serves the old
 * file copy for a window; the tool answers must say so in one line, with the
 * date of the newest item served.
 *
 * Measured on ai-01, 27/12 (reboot 10:03:10Z, PostgreSQL ready ~10:08Z):
 * 16 hosts logged `[backfill-marker] marker lookup failed`; 15 then served the
 * file copy until 10:12-10:13Z — one TTL (300 s) later, to the second — with no
 * error and no warning in the answers. `myia-ai-01:CoursIA` read 9/9 cached
 * messages at 10:08Z whose newest item stopped at 08:25Z.
 *
 * These tests run the REAL backfill-marker module (only `pg` is mocked) and
 * the REAL tools against a store on disk:
 *   - a FAILED lookup on an unproven scope puts the warning line in both
 *     `roosync_dashboard read` and `roosync_messages inbox`, naming the newest
 *     item served;
 *   - once PostgreSQL answers (the marker is proven), the line is absent from
 *     both;
 *   - while the READ gate is explicitly on, the line is absent from both:
 *     the read goes to PostgreSQL, the marker routes nothing.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, rm, mkdir, writeFile } from 'fs/promises';
import * as path from 'path';
import * as os from 'os';

const { MACHINE, WORKSPACE, holder, pgState } = vi.hoisted(() => ({
  MACHINE: 'test-machine',
  WORKSPACE: 'test-workspace',
  holder: {} as { storePath?: string; manager?: any },
  pgState: { fail: false, connects: 0, rows: [] as Array<{ key: string; value: string }> },
}));

// The marker lookup's short-lived client, plus the reader/writer pool (which
// is not exercised in these reads — it must fail fast, never hang).
vi.mock('pg', () => {
  class Client {
    async connect(): Promise<void> {
      pgState.connects++;
      if (pgState.fail) throw new Error('connect ECONNREFUSED');
    }
    async query(): Promise<{ rows: Array<{ key: string; value: string }> }> {
      return { rows: pgState.rows };
    }
    async end(): Promise<void> {}
  }
  class Pool {
    on(): void {}
    async connect(): Promise<never> { throw new Error('PG pool unavailable'); }
    async query(): Promise<never> { throw new Error('PG pool unavailable'); }
    async end(): Promise<void> {}
  }
  return { default: { Client, Pool } };
});

vi.mock('@/services/openai', () => ({
  getChatOpenAIClient: () => { throw new Error('No chat API key configured'); },
  resetChatOpenAIClient: vi.fn(),
  getLLMModelId: () => 'test-model',
  getFallbackChatOpenAIClient: () => null,
  getFallbackLLMModelId: () => 'test-fallback-model',
}));

vi.mock('../../../utils/message-helpers.js', async () => {
  const actual = await vi.importActual<any>('../../../utils/message-helpers.js');
  return {
    ...actual,
    getLocalMachineId: vi.fn(() => MACHINE),
    getLocalFullId: vi.fn(() => MACHINE),
    getLocalWorkspaceId: vi.fn(() => WORKSPACE),
    resolveCallerIdentity: (as?: string) => {
      if (!as) return { machineId: MACHINE, workspaceId: WORKSPACE, fullId: `${MACHINE}:${WORKSPACE}` };
      const parsed = actual.parseMachineWorkspace(actual.canonicalizeFullId(as));
      return {
        machineId: parsed.machineId,
        workspaceId: parsed.workspaceId,
        fullId: parsed.workspaceId ? `${parsed.machineId}:${parsed.workspaceId}` : parsed.machineId,
      };
    },
  };
});

vi.mock('../../../services/MessageManager.js', async () => {
  const actual = await vi.importActual<any>('../../../services/MessageManager.js');
  return { ...actual, getMessageManager: () => holder.manager };
});

vi.mock('../../../services/lazy-roosync.js', async (importOriginal) => {
  const actual = await importOriginal<any>();
  return {
    ...actual,
    getRooSyncService: async () => ({
      getHeartbeatService: () => ({ registerHeartbeat: async () => undefined }),
    }),
  };
});

vi.mock('../heartbeat-activity.js', () => ({
  recordRooSyncActivityAsync: vi.fn(),
  recordSchedulerRunAsync: vi.fn(),
}));

import { roosyncDashboard } from '../dashboard.js';
import { roosyncMessages } from '../messages.js';
import { MessageManager } from '../../../services/MessageManager.js';
import { resetReaderInstance } from '../../../services/unified-store/reader-factory.js';
import { resetWriterInstance } from '../../../services/unified-store/writer-factory.js';
import {
  CHANNEL_BACKFILL_META_KEY,
  DASHBOARD_BACKFILL_META_KEY,
  HARMONIZATION_BACKFILL_META_KEY,
  refreshBackfillMarkers,
  resetBackfillMarkerCache,
} from '@vibesync/core/services/unified-store/pg-backfill-marker';

const PG_URL = 'postgres://t:t@localhost:5432/x';
const WS = { type: 'workspace', workspace: WORKSPACE } as const;
// Seeded yesterday, never on a fixed day: the inbox archives an unread message after
// 90 days, so a fixed day turns this test red on a known date (27/03/2027).
const SEED_DAY = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
const INBOX_NEWEST = `${SEED_DAY}T08:25:00.000Z`;
const INBOX_OLDER = `${SEED_DAY}T07:10:00.000Z`;

const WATCHED_ENV = [
  'ROOSYNC_SHARED_PATH',
  'ROOSYNC_DOTENV_FALLBACK',
  'ROOSYNC_MACHINE_ID',
  'ROOSYNC_WORKSPACE_ID',
  'UNIFIED_STORE_PG_URL',
  'UNIFIED_STORE_DUAL_WRITE',
  'UNIFIED_STORE_CHANNEL_READ_PG',
  'UNIFIED_STORE_CHANNEL_PG_PRIMARY',
  'UNIFIED_STORE_DASHBOARD_READ_PG',
  'UNIFIED_STORE_DASHBOARD_PG_PRIMARY',
] as const;
let savedEnv: Record<string, string | undefined> = {};
let tmpDir = '';

async function seedInbox(): Promise<void> {
  const dir = path.join(tmpDir, 'messages', 'inbox');
  await mkdir(dir, { recursive: true });
  const rows = [
    { id: 'msg-20261227T082500-5859b', timestamp: INBOX_NEWEST, subject: 'Message récent' },
    { id: 'msg-20261227T071000-5859a', timestamp: INBOX_OLDER, subject: 'Message ancien' },
  ];
  for (const row of rows) {
    await writeFile(
      path.join(dir, `${row.id}.json`),
      JSON.stringify({
        id: row.id,
        from: 'myia-ai-01:CoursIA',
        to: MACHINE,
        subject: row.subject,
        body: 'corps',
        priority: 'MEDIUM',
        timestamp: row.timestamp,
        status: 'unread',
      }, null, 2),
      'utf8'
    );
  }
}

async function seedDashboard(): Promise<string> {
  const w = await roosyncDashboard({ action: 'write', ...WS, content: '# Statut', createIfNotExists: true });
  expect(w.success).toBe(true);
  const a = await roosyncDashboard({
    action: 'append',
    ...WS,
    content: 'Message récent du tableau',
    author: { machineId: MACHINE, workspace: WORKSPACE },
  });
  expect(a.success).toBe(true);
  const r: any = await roosyncDashboard({ action: 'read', ...WS, section: 'intercom', format: 'json' });
  return r.data.intercom.messages[0].timestamp as string;
}

async function readInboxText(args: Record<string, unknown> = {}): Promise<string> {
  const r = await roosyncMessages({ action: 'inbox', ...args } as never) as { content: Array<{ text: string }> };
  return r.content[0].text;
}

async function failMarkerLookup(): Promise<void> {
  pgState.fail = true;
  resetBackfillMarkerCache();
  await refreshBackfillMarkers(true);
}

async function serveMarker(): Promise<void> {
  pgState.fail = false;
  pgState.rows = [
    { key: CHANNEL_BACKFILL_META_KEY, value: '2026-10-27T18:00:00.000Z' },
    { key: DASHBOARD_BACKFILL_META_KEY, value: '2026-10-27T18:05:00.000Z' },
    { key: HARMONIZATION_BACKFILL_META_KEY, value: '2026-10-27T18:10:00.000Z' },
  ];
  await refreshBackfillMarkers(true);
}

describe('#5859 — file-copy warning line in the tool answers', () => {
  beforeEach(async () => {
    savedEnv = Object.fromEntries(WATCHED_ENV.map((k) => [k, process.env[k]]));
    Object.assign(process.env, {
      ROOSYNC_DOTENV_FALLBACK: '0',
      ROOSYNC_MACHINE_ID: MACHINE,
      ROOSYNC_WORKSPACE_ID: WORKSPACE,
    });
    for (const k of [
      'UNIFIED_STORE_PG_URL',
      'UNIFIED_STORE_DUAL_WRITE',
      'UNIFIED_STORE_CHANNEL_READ_PG',
      'UNIFIED_STORE_CHANNEL_PG_PRIMARY',
      'UNIFIED_STORE_DASHBOARD_READ_PG',
      'UNIFIED_STORE_DASHBOARD_PG_PRIMARY',
    ]) {
      delete process.env[k];
    }
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'file-copy-notice-5859-'));
    process.env.ROOSYNC_SHARED_PATH = tmpDir;
    holder.storePath = tmpDir;
    holder.manager = new MessageManager(tmpDir);
    pgState.fail = false;
    pgState.connects = 0;
    pgState.rows = [];
    resetBackfillMarkerCache();
    resetReaderInstance();
    resetWriterInstance();
    await seedInbox();
  });

  afterEach(async () => {
    resetReaderInstance();
    resetWriterInstance();
    await rm(tmpDir, { recursive: true, force: true });
    for (const k of WATCHED_ENV) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
  });

  it('roosync_messages inbox: the line is present after a failed lookup, with the newest item — absent once PG answers', async () => {
    process.env.UNIFIED_STORE_PG_URL = PG_URL;
    await failMarkerLookup();

    const failing = await readInboxText();
    expect(failing).toContain('Copie fichier');
    expect(failing).toContain(INBOX_NEWEST);
    // The JSON form carries the same line in its own field.
    const failingJson = JSON.parse(await readInboxText({ format: 'json' }));
    expect(failingJson.file_copy_notice).toContain('Copie fichier');
    expect(failingJson.file_copy_notice).toContain(INBOX_NEWEST);

    // Once PG answers with the marker, the read gate opens; the pool is down
    // here (mock), so keep the GDrive fallback in charge — the notice is what
    // is under test, and it is gone because the lookup was answered.
    process.env.UNIFIED_STORE_CHANNEL_PG_PRIMARY = '0';
    await serveMarker();
    const served = await readInboxText();
    expect(served).not.toContain('Copie fichier');
  });

  it('roosync_dashboard read: the line is present after a failed lookup, with the newest item — absent once PG answers', async () => {
    const newest = await seedDashboard();
    process.env.UNIFIED_STORE_PG_URL = PG_URL;
    await failMarkerLookup();

    const failing: any = await roosyncDashboard({ action: 'read', ...WS, section: 'intercom' });
    expect(failing.success).toBe(true);
    expect(failing.markdownContent).toContain('Copie fichier');
    expect(failing.markdownContent).toContain(newest);
    // The JSON form carries the same line in its own field.
    const failingJson: any = await roosyncDashboard({ action: 'read', ...WS, section: 'intercom', format: 'json' });
    expect(failingJson.fileCopyNotice).toContain('Copie fichier');
    expect(failingJson.fileCopyNotice).toContain(newest);

    await serveMarker();
    const served: any = await roosyncDashboard({ action: 'read', ...WS, section: 'intercom' });
    expect(served.success).toBe(true);
    expect(served.markdownContent).not.toContain('Copie fichier');
    expect(served).not.toHaveProperty('fileCopyNotice');
  });

  it('no PG URL: no warning line, the file copy is the only surface', async () => {
    await seedDashboard();
    const inbox = await readInboxText();
    expect(inbox).not.toContain('Copie fichier');
    const dash: any = await roosyncDashboard({ action: 'read', ...WS, section: 'intercom' });
    expect(dash.markdownContent).not.toContain('Copie fichier');
  });

  // #5859, last case (follow-up of ms#2492, proposed by ai-01 on 27/12): the
  // marker only routes the DEFAULT read. While the READ gate is explicitly on
  // (`*_READ_PG`; `*_PG_PRIMARY` opens it too, pg-read-gates.ts), the read goes
  // to PostgreSQL whatever the lookup said and the line would be false. Same
  // failed lookup as above; the gate closed is the control (line present).
  it('roosync_messages inbox: no line while the channel read gate is explicitly on', async () => {
    process.env.UNIFIED_STORE_PG_URL = PG_URL;
    process.env.UNIFIED_STORE_CHANNEL_READ_PG = '1';
    await failMarkerLookup();

    // Still served (here by the file copy: the pool is a failing mock) — with no line.
    const open = await readInboxText();
    expect(open).toContain('msg-20261227T082500-5859b');
    expect(open).not.toContain('Copie fichier');
    const openJson = JSON.parse(await readInboxText({ format: 'json' }));
    expect(openJson.total).toBe(2);
    expect(openJson).not.toHaveProperty('file_copy_notice');

    process.env.UNIFIED_STORE_CHANNEL_READ_PG = '0';
    const closed = await readInboxText();
    expect(closed).toContain('Copie fichier');
  });

  it('roosync_dashboard read: no line while the dashboard read gate is explicitly on', async () => {
    const newest = await seedDashboard();
    process.env.UNIFIED_STORE_PG_URL = PG_URL;
    process.env.UNIFIED_STORE_DASHBOARD_READ_PG = '1';
    await failMarkerLookup();

    const open: any = await roosyncDashboard({ action: 'read', ...WS, section: 'intercom' });
    expect(open.success).toBe(true);
    expect(open.markdownContent).toContain(newest);
    expect(open.markdownContent).not.toContain('Copie fichier');
    expect(open).not.toHaveProperty('fileCopyNotice');

    process.env.UNIFIED_STORE_DASHBOARD_READ_PG = '0';
    const closed: any = await roosyncDashboard({ action: 'read', ...WS, section: 'intercom' });
    expect(closed.markdownContent).toContain('Copie fichier');
  });
});
