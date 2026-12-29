/**
 * #5411 — the mention-notification policy through the real append path: which
 * RooSync message (recipient, priority) a dashboard append actually sends.
 *
 * Only the MessageManager is replaced; tags, mention parsing and routing are
 * the production code.
 *
 * @module tools/roosync/__tests__/dashboard-mention-policy-5411
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm } from 'fs/promises';
import * as path from 'path';
import * as os from 'os';

const { mockSendMessage } = vi.hoisted(() => ({ mockSendMessage: vi.fn() }));

vi.mock('../../../services/MessageManager.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../services/MessageManager.js')>()),
  getMessageManager: () => ({ sendMessage: mockSendMessage })
}));

import { roosyncDashboard } from '../dashboard.js';

/** `[recipient, priority]` of every RooSync message the appends sent. */
function sent(): Array<[string, string]> {
  return mockSendMessage.mock.calls.map(call => [call[1], call[4]]);
}

describe('roosync_dashboard append — mention notifications (#5411)', () => {
  let tmpDir: string;
  const SAVED: Record<string, string | undefined> = {};

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'dashboard-mention-5411-'));
    for (const k of ['ROOSYNC_SHARED_PATH', 'ROOSYNC_MACHINE_ID', 'ROOSYNC_WORKSPACE_ID', 'ROOSYNC_TRUSTED_CALLER_IDS']) {
      SAVED[k] = process.env[k];
    }
    process.env.ROOSYNC_SHARED_PATH = tmpDir;
    process.env.ROOSYNC_MACHINE_ID = 'myia-ai-01';
    process.env.ROOSYNC_WORKSPACE_ID = 'roo-extensions';
    delete process.env.ROOSYNC_TRUSTED_CALLER_IDS;
    mockSendMessage.mockReset();
    mockSendMessage.mockResolvedValue({ id: 'msg-fake' });
  });

  afterEach(async () => {
    for (const [k, v] of Object.entries(SAVED)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await rm(tmpDir, { recursive: true, force: true });
  });

  async function append(content: string, extra: Record<string, unknown> = {}) {
    const res = await roosyncDashboard({ action: 'append', type: 'workspace', content, ...extra });
    expect(res.success).toBe(true);
  }

  it('a DONE post stays silent although it also carries an audience tag', async () => {
    await append('[DONE] fini, merci @myia-po-2023', { tags: ['DONE', 'claude-interactive'] });
    expect(sent()).toEqual([]);
  });

  it('a quoted [ERROR] after the opening tag does not raise a lowercase [done] post', async () => {
    await append('[done] le [ERROR] d’hier est corrigé @myia-po-2023');
    expect(sent()).toEqual([]);
  });

  it('an ASK post notifies the mentioned machine at HIGH', async () => {
    await append('[ASK] @myia-po-2023 peux-tu relire ?', { tags: ['ASK', 'claude-interactive'] });
    expect(sent()).toEqual([['myia-po-2023', 'HIGH']]);
  });

  it('a lane naming its own machine, or its own workspace, sends nothing', async () => {
    await append('[TASK] @myia-ai-01 à suivre');
    await append('[TASK] @myia-ai-01:roo-extensions à suivre');
    expect(sent()).toEqual([]);
  });

  it('a lane naming another workspace of its machine notifies that workspace only', async () => {
    await append('[TASK] @myia-ai-01:nanoclaw à toi.');
    expect(sent()).toEqual([['myia-ai-01:nanoclaw', 'MEDIUM']]);
  });

  it('a structured mention of another workspace of the same machine is kept', async () => {
    await append('avis demandé', {
      tags: ['PROPOSAL'],
      mentions: [{ userId: { machineId: 'myia-ai-01', workspace: 'nanoclaw' } }]
    });
    expect(sent()).toEqual([['myia-ai-01:nanoclaw', 'MEDIUM']]);
  });
});
