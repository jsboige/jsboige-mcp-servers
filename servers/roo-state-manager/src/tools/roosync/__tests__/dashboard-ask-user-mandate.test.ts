/**
 * #5295 (tranche 3) — missing mandate fields on an ASK-USER append.
 *
 * At the tool layer: the append PASSES, is persisted, and the response names
 * the fields the entry does not carry (`askUserMandate`, `warning`, `message`).
 * A complete entry gets no advisory. A ring, a closure or a non-ASK-USER append
 * poses no question and carries no verdict.
 *
 * @module tools/roosync/__tests__/dashboard-ask-user-mandate
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm } from 'fs/promises';
import * as path from 'path';
import * as os from 'os';

import { roosyncDashboard } from '../dashboard.js';

const testTmpBase = path.join(os.tmpdir(), 'dashboard-ask-user-mandate-');

const COMPLETE = [
  '[ASK-USER] Q18 — porter le miroir sur le siège voisin',
  '1. Ce qui se passe : le miroir de cette lane ne répond plus depuis 2 h.',
  '2. Ce qui est demandé : oui/non, relancer la synchronisation.',
  '3. Ce qui arrive sans réponse : rien ne change, le miroir reste gelé.',
  '4. Ce que la lane recommande : relancer la synchronisation.',
].join('\n');

describe('roosync_dashboard append — ASK-USER mandate fields (#5295)', () => {
  let tmpDir: string;
  const SAVED: Record<string, string | undefined> = {};

  beforeEach(async () => {
    tmpDir = await mkdtemp(testTmpBase);
    for (const k of ['ROOSYNC_SHARED_PATH', 'ROOSYNC_MACHINE_ID', 'ROOSYNC_WORKSPACE_ID', 'ROOSYNC_TRUSTED_CALLER_IDS']) {
      SAVED[k] = process.env[k];
    }
    process.env.ROOSYNC_SHARED_PATH = tmpDir;
    process.env.ROOSYNC_MACHINE_ID = 'myia-ai-01';
    process.env.ROOSYNC_WORKSPACE_ID = 'roo-extensions';
    delete process.env.ROOSYNC_TRUSTED_CALLER_IDS;
  });

  afterEach(async () => {
    for (const [k, v] of Object.entries(SAVED)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('an incomplete ASK-USER append passes, is persisted, and the response names the missing fields', async () => {
    const content = '[ASK-USER] lane test — 2 questions ouvertes au registre local.';
    const res = await roosyncDashboard({
      action: 'append',
      type: 'workspace',
      tags: ['ASK-USER'],
      content,
    });
    expect(res.success).toBe(true);
    expect(res.askUserMandate?.missing).toEqual(['contexte', 'demande', 'sans-reponse', 'reco']);
    expect(res.warning).toContain('[ASK-USER #5295]');
    expect(res.warning).toContain("l'append est passé, sans blocage");
    expect(res.warning).toContain('« ce qui est demandé (oui/non, ou a/b/c) »');
    expect(res.message).toContain('[ASK-USER #5295]');

    const read = await roosyncDashboard({ action: 'read', type: 'workspace', section: 'all' });
    const messages = read.data?.intercom?.messages ?? [];
    expect(messages.some((m) => m.content === content)).toBe(true);
  });

  it('a complete ASK-USER entry gets no advisory (`deadlineAbsent` only, échéance facultative)', async () => {
    const res = await roosyncDashboard({
      action: 'append',
      type: 'workspace',
      tags: ['ASK-USER'],
      content: COMPLETE,
    });
    expect(res.success).toBe(true);
    expect(res.askUserMandate).toEqual({ missing: [], deadlineAbsent: true, split: false });
    expect(res.warning ?? '').not.toContain('#5295');
    expect(res.message ?? '').not.toContain('#5295');
  });

  it('a ring behind ASK-USER carries no verdict', async () => {
    const res = await roosyncDashboard({
      action: 'append',
      type: 'workspace',
      tags: ['ASK-USER', 'DEGRADED-ESCALATION'],
      content: '[ASK-USER][DEGRADED-ESCALATION] 1 escalade en retard : po-2023.',
    });
    expect(res.success).toBe(true);
    expect(res.askUserMandate).toBeUndefined();
    expect(res.warning ?? '').not.toContain('#5295');
  });

  it('a non-ASK-USER append carries no verdict', async () => {
    const res = await roosyncDashboard({
      action: 'append',
      type: 'workspace',
      tags: ['DONE'],
      content: '[DONE] cycle clos.',
    });
    expect(res.success).toBe(true);
    expect(res.askUserMandate).toBeUndefined();
    expect(res.warning ?? '').not.toContain('#5295');
  });
});
