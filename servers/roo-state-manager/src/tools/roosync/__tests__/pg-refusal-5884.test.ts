/**
 * roo-extensions #5884 — PostgreSQL fails on a running host: reads served from
 * an old file copy, and send/reply/append answering plain success for a text
 * nobody on the PG side will read.
 *
 * Measured on ai-01, 27/12: the DB role's password changed at 23:41:49Z.
 * 23:45:42Z `roosync_dashboard read` (markdown) served a dashboard whose
 * newest item was 20:14Z, no warning; the json form answered `success: true`
 * with no field about the source; `roosync_messages inbox` refused with
 * `pg-unavailable` while send/append kept answering "sent" for messages that
 * only landed on the Drive.
 *
 * These tests run the REAL modules (only `pg` is mocked) against a store on
 * disk:
 *   - a read served by the file because the PG read FAILED says so in one
 *     line (markdown) and in one field (json), with the newest item served;
 *   - no such notice when PG answers "no row", nor when the gate is off;
 *   - send, reply and append while PG refuses the write: the answer is no
 *     longer a plain success — it says Drive only, the recipient cannot read
 *     it, and to resend with the same messageId.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, rm, mkdir, writeFile } from 'fs/promises';
import * as path from 'path';
import * as os from 'os';

const { MACHINE, WORKSPACE, holder, pgState } = vi.hoisted(() => ({
  MACHINE: 'test-machine',
  WORKSPACE: 'test-workspace',
  holder: {} as { storePath?: string; manager?: any },
  // 'fail'  → every pool call rejects (PostgreSQL unreachable)
  // 'empty' → the pool answers, with zero rows (PostgreSQL says "no row")
  // error   → the message those rejections carry (default: a generic one)
  pgState: { mode: 'fail' as 'fail' | 'empty', rows: [] as Array<{ key: string; value: string }>, error: undefined as string | undefined },
}));

const { mockLoggerWarn } = vi.hoisted(() => ({ mockLoggerWarn: vi.fn() }));

// #5884 follow-up (ms#2515): the journal must carry the SAME masked text as
// the notice — spy on the logger the dashboard store writes through.
vi.mock('@vibesync/core/utils/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: mockLoggerWarn, error: vi.fn() }),
}));

// The marker lookup's short-lived client, plus the reader/writer pool.
vi.mock('pg', () => {
  class Client {
    async connect(): Promise<void> {
      if (pgState.mode === 'fail') throw new Error(pgState.error ?? 'connect ECONNREFUSED');
    }
    async query(): Promise<{ rows: Array<{ key: string; value: string }> }> {
      return { rows: pgState.rows };
    }
    async end(): Promise<void> {}
  }
  class Pool {
    on(): void {}
    async connect(): Promise<any> {
      if (pgState.mode === 'fail') throw new Error(pgState.error ?? 'PG pool unavailable');
      return { query: async () => ({ rows: [], rowCount: 0 }), release: () => undefined };
    }
    async query(): Promise<{ rows: unknown[]; rowCount: number }> {
      if (pgState.mode === 'fail') throw new Error(pgState.error ?? 'PG pool unavailable');
      return { rows: [], rowCount: 0 };
    }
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

vi.mock('../../../utils/dashboard-helpers.js', async () => {
  const actual = await vi.importActual<any>('../../../utils/dashboard-helpers.js');
  return {
    ...actual,
    updateDashboardActivityAsync: vi.fn(async () => undefined),
  };
});

import { roosyncDashboard } from '../dashboard.js';
import { roosyncMessages } from '../messages.js';
import { MessageManager } from '../../../services/MessageManager.js';
import { resetReaderInstance } from '../../../services/unified-store/reader-factory.js';
import { resetWriterInstance } from '../../../services/unified-store/writer-factory.js';

const PG_URL = 'postgres://t:t@localhost:5432/x';
const WS = { type: 'workspace', workspace: WORKSPACE } as const;
const RECIPIENT = 'myia-ai-01';
const ORIGINAL_ID = 'msg-20261227T090000-5884orig';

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

function resetPgEnv(): void {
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
}

/**
 * Arm the PG gates for this test. The reader/writer factories cache their
 * singleton (the seed phase ran without a PG URL → Null reader/writer), so
 * both are reset right after the env flips, the same hot-reload contract a
 * config reload follows.
 */
function armPg(env: Record<string, string>): void {
  Object.assign(process.env, env);
  resetReaderInstance();
  resetWriterInstance();
}

async function seedInbox(): Promise<void> {
  const dir = path.join(tmpDir, 'messages', 'inbox');
  await mkdir(dir, { recursive: true });
  await writeFile(
    path.join(dir, `${ORIGINAL_ID}.json`),
    JSON.stringify({
      id: ORIGINAL_ID,
      from: 'myia-ai-01:CoursIA',
      to: `${MACHINE}:${WORKSPACE}`,
      subject: 'Message original',
      body: 'corps',
      priority: 'MEDIUM',
      timestamp: '2026-12-27T09:00:00.000Z',
      status: 'unread',
    }, null, 2),
    'utf8'
  );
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

async function sendText(args: Record<string, unknown>): Promise<string> {
  const r = await roosyncMessages({ action: 'send', ...args } as never) as { content: Array<{ text: string }> };
  return r.content[0].text;
}

describe('#5884 — PostgreSQL failures are named in the answers', () => {
  beforeEach(async () => {
    savedEnv = Object.fromEntries(WATCHED_ENV.map((k) => [k, process.env[k]]));
    Object.assign(process.env, {
      ROOSYNC_DOTENV_FALLBACK: '0',
      ROOSYNC_MACHINE_ID: MACHINE,
      ROOSYNC_WORKSPACE_ID: WORKSPACE,
    });
    resetPgEnv();
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'pg-refusal-5884-'));
    process.env.ROOSYNC_SHARED_PATH = tmpDir;
    holder.storePath = tmpDir;
    holder.manager = new MessageManager(tmpDir);
    pgState.mode = 'fail';
    pgState.rows = [];
    pgState.error = undefined;
    mockLoggerWarn.mockClear();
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

  // (a) scope proven, PostgreSQL read rejected → the warning is present in
  // markdown and in json, with the newest date. Red without the fix.
  it('roosync_dashboard read: a failed PG read served from the file says so, markdown line + json field, with the newest item served', async () => {
    const newest = await seedDashboard();
    pgState.mode = 'fail';
    armPg({ UNIFIED_STORE_PG_URL: PG_URL, UNIFIED_STORE_DASHBOARD_READ_PG: '1' });

    const md: any = await roosyncDashboard({ action: 'read', ...WS, section: 'intercom' });
    expect(md.success).toBe(true);
    // Content is still served: a dated old copy is useful, an undated one misleads.
    expect(md.markdownContent).toContain(newest);
    expect(md.markdownContent).toContain('Lecture PostgreSQL en échec');
    expect(md.markdownContent).toContain(newest);
    // Distinct from the #5859 line (marker lookup failed), not a duplicate of it.
    expect(md.markdownContent).not.toContain('Copie fichier');

    const js: any = await roosyncDashboard({ action: 'read', ...WS, section: 'intercom', format: 'json' });
    expect(js.success).toBe(true);
    expect(js.pgReadFailureNotice).toContain('Lecture PostgreSQL en échec');
    expect(js.pgReadFailureNotice).toContain(newest);
    expect(js).not.toHaveProperty('fileCopyNotice');
    expect(js.data.intercom.messages.length).toBeGreaterThan(0);
  });

  // (b) no warning when PostgreSQL answers "no row" — nor when the gate is off.
  it('roosync_dashboard read: no notice when PG answers "no row"', async () => {
    await seedDashboard();
    pgState.mode = 'empty';
    armPg({ UNIFIED_STORE_PG_URL: PG_URL, UNIFIED_STORE_DASHBOARD_READ_PG: '1' });

    const md: any = await roosyncDashboard({ action: 'read', ...WS, section: 'intercom' });
    expect(md.success).toBe(true);
    expect(md.markdownContent).not.toContain('Lecture PostgreSQL en échec');
    const js: any = await roosyncDashboard({ action: 'read', ...WS, section: 'intercom', format: 'json' });
    expect(js.success).toBe(true);
    expect(js).not.toHaveProperty('pgReadFailureNotice');
  });

  it('roosync_dashboard read: no notice when the read gate is off (PG failing behind a closed gate)', async () => {
    await seedDashboard();
    pgState.mode = 'fail';
    armPg({ UNIFIED_STORE_PG_URL: PG_URL, UNIFIED_STORE_DASHBOARD_READ_PG: '0' });

    const md: any = await roosyncDashboard({ action: 'read', ...WS, section: 'intercom' });
    expect(md.success).toBe(true);
    expect(md.markdownContent).not.toContain('Lecture PostgreSQL en échec');
    const js: any = await roosyncDashboard({ action: 'read', ...WS, section: 'intercom', format: 'json' });
    expect(js.success).toBe(true);
    expect(js).not.toHaveProperty('pgReadFailureNotice');
  });

  // (d) send/reply/append while PG refuses the write: no longer a plain
  // success. Drive only, recipient cannot read it, resend with same messageId.
  it('roosync_messages send: PG refuses the write → the answer is no longer a plain success', async () => {
    pgState.mode = 'fail';
    armPg({ UNIFIED_STORE_PG_URL: PG_URL, UNIFIED_STORE_CHANNEL_PG_PRIMARY: '1' });

    const text = await sendText({
      to: RECIPIENT,
      subject: 'PG refuse 5884',
      body: 'texte gardé sur le drive seulement',
      messageId: 'pg-refused-5884-send',
    });

    expect(text).not.toContain('Message envoyé avec succès');
    expect(text).toContain('Drive seulement');
    expect(text).toContain('ne peut pas le lire');
    expect(text).toContain('même `messageId`');
    expect(text).toContain('pg-refused-5884-send');
  });

  it('roosync_messages reply: PG refuses the write → the answer is no longer a plain success', async () => {
    pgState.mode = 'fail';
    armPg({ UNIFIED_STORE_PG_URL: PG_URL, UNIFIED_STORE_CHANNEL_PG_PRIMARY: '1' });

    const r = await roosyncMessages({
      action: 'reply',
      message_id: ORIGINAL_ID,
      body: 'réponse gardée sur le drive seulement',
      messageId: 'pg-refused-5884-reply',
    } as never) as { content: Array<{ text: string }> };
    const text = r.content[0].text;

    expect(text).not.toContain('Réponse envoyée avec succès');
    expect(text).toContain('Drive seulement');
    expect(text).toContain('ne peut pas la lire');
    expect(text).toContain('même `messageId`');
    expect(text).toContain('pg-refused-5884-reply');
  });

  it('roosync_dashboard append: PG refuses the write → warning, message suffix and writeVerification carry the refusal', async () => {
    await seedDashboard();
    pgState.mode = 'fail';
    armPg({ UNIFIED_STORE_PG_URL: PG_URL, UNIFIED_STORE_DASHBOARD_PG_PRIMARY: '1' });

    const res: any = await roosyncDashboard({
      action: 'append',
      ...WS,
      content: 'append pendant panne PG 5884',
      author: { machineId: MACHINE, workspace: WORKSPACE },
      messageId: 'pg-refused-5884-append',
    });

    expect(res.success).toBe(true);
    expect(res.warning).toContain('PG-REFUS #5884');
    expect(res.warning).toContain('Drive seulement');
    expect(res.warning).toContain('ne peut pas le lire');
    expect(res.warning).toContain('pg-refused-5884-append');
    expect(res.message).toContain('PG-REFUS #5884');
    expect(res.message).toContain('même messageId');
    expect(res.message).toContain('pg-refused-5884-append');
    expect(res.writeVerification?.pgWriteRefused).toBeTruthy();
  });

  // (e) point 1 (ai-01 review of ms#2507): a second send with the same id
  // while PostgreSQL is still down is absorbed from the FILE — the answer
  // carries the same Drive-only warning as the first attempt.
  it('roosync_messages send: a second send with the same messageId while PG is still down warns both times', async () => {
    pgState.mode = 'fail';
    armPg({ UNIFIED_STORE_PG_URL: PG_URL, UNIFIED_STORE_CHANNEL_PG_PRIMARY: '1' });
    const args = {
      to: RECIPIENT,
      subject: 'PG refuse 5884 rejeu',
      body: 'texte gardé sur le drive seulement',
      messageId: 'pg-refused-5884-replay',
    };

    const first = await sendText(args);
    expect(first).toContain('Drive seulement');
    expect(first).toContain('ne peut pas le lire');

    const second = await sendText(args);
    expect(second).toContain('absorbé par idempotence');
    expect(second).not.toContain('Message envoyé avec succès');
    expect(second).toContain('PG-REFUS #5884');
    expect(second).toContain('sur le Drive (G:)');
    expect(second).toContain('ne peut pas le lire');
    expect(second).toContain('pg-refused-5884-replay');
  });

  it('roosync_messages reply: a second reply with the same messageId while PG is still down warns both times', async () => {
    pgState.mode = 'fail';
    armPg({ UNIFIED_STORE_PG_URL: PG_URL, UNIFIED_STORE_CHANNEL_PG_PRIMARY: '1' });
    const reply = () => roosyncMessages({
      action: 'reply',
      message_id: ORIGINAL_ID,
      body: 'réponse gardée sur le drive seulement',
      messageId: 'pg-refused-5884-reply-replay',
    } as never) as Promise<{ content: Array<{ text: string }> }>;

    const first = (await reply()).content[0].text;
    expect(first).toContain('ne peut pas la lire');

    const second = (await reply()).content[0].text;
    expect(second).toContain('absorbée par idempotence');
    expect(second).not.toContain('Réponse envoyée avec succès');
    expect(second).toContain('PG-REFUS #5884');
    expect(second).toContain('sur le Drive (G:)');
    expect(second).toContain('ne peut pas la lire');
    expect(second).toContain('pg-refused-5884-reply-replay');
  });

  // (f) point 3 (ai-01 review of ms#2507): the raw PostgreSQL error text is
  // masked before it is rendered in the answer.
  it('roosync_dashboard read: a PG error that quotes a credential is masked in the notice', async () => {
    await seedDashboard();
    pgState.mode = 'fail';
    pgState.error = 'proxy refused: Bearer tok-SUPERSECRET-5884-VALUE';
    armPg({ UNIFIED_STORE_PG_URL: PG_URL, UNIFIED_STORE_DASHBOARD_READ_PG: '1' });

    const md: any = await roosyncDashboard({ action: 'read', ...WS, section: 'intercom' });
    expect(md.success).toBe(true);
    expect(md.markdownContent).toContain('Lecture PostgreSQL en échec');
    expect(md.markdownContent).not.toContain('SUPERSECRET');
    expect(md.markdownContent).toContain('Bearer <redacted>');
  });

  // (g) point 1 of the ms#2515 follow-up (ai-01, 28/12 20:58Z): mask FIRST,
  // cut AFTER. Measured on the old order: the DSN below lost its `@host` past
  // the 200-character cut, no longer matched the credential pattern, and
  // `SUPERSECRET5884` stayed readable in the notice. The journal carries the
  // same masked text as the notice.
  it('roosync_dashboard read: a credential straddling the 200-character cut is masked in the notice AND in the journal', async () => {
    await seedDashboard();
    pgState.mode = 'fail';
    const straddle = 'x'.repeat(170) + 'postgres://user:SUPERSECRET5884@db.example:5432/app';
    // the cut lands inside the password, before the `@host` that completes the pattern
    expect(straddle.slice(0, 200)).toContain('SUPERSECRET588');
    expect(straddle.slice(0, 200)).not.toContain('@db.example');
    pgState.error = straddle;
    armPg({ UNIFIED_STORE_PG_URL: PG_URL, UNIFIED_STORE_DASHBOARD_READ_PG: '1' });

    const md: any = await roosyncDashboard({ action: 'read', ...WS, section: 'intercom' });
    expect(md.success).toBe(true);
    expect(md.markdownContent).toContain('Lecture PostgreSQL en échec');
    expect(md.markdownContent).not.toContain('SUPERSECRET5884');
    expect(md.markdownContent).toContain('postgres://<redacted>@');

    const logged = mockLoggerWarn.mock.calls
      .filter(([msg]) => String(msg).includes('[dashboard-pg] read failed'))
      .map((call) => JSON.stringify(call));
    expect(logged.length).toBeGreaterThan(0);
    expect(logged.join('\n')).not.toContain('SUPERSECRET5884');
    expect(logged.join('\n')).toContain('<redacted>');
  });
});
