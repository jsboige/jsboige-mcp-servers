/**
 * roo-extensions #5342 (volet B, phase 2a) — a dashboard read is bounded.
 *
 * Measured before this change: a default `read` returned the whole intercom, up to
 * the 47 KB condensation threshold, whatever the reader needed. A lane reads several
 * dashboards per cycle, so these replies weigh on its context for the whole cycle.
 *
 * What these tests hold:
 *  - a markdown read serves the newest messages up to a character budget, whole
 *    messages, with no gap;
 *  - what is left out is SAID (counts, then one line per message) and reachable:
 *    following `resume` page after page rebuilds the full list, each message once;
 *  - a json read keeps no default budget: programs read it (escalations organ,
 *    question collector), and a silent cut would read as "nothing to report" there.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, rm } from 'fs/promises';
import * as path from 'path';
import * as os from 'os';

vi.mock('@/services/openai', () => ({
  getChatOpenAIClient: () => { throw new Error('No chat API key configured'); },
  resetChatOpenAIClient: vi.fn(),
  getLLMModelId: () => 'test-model',
  getFallbackChatOpenAIClient: () => null,
  getFallbackLLMModelId: () => 'test-fallback-model',
}));

import { roosyncDashboard, DEFAULT_READ_INTERCOM_CHARS } from '../dashboard.js';

const WS = { type: 'workspace', workspace: 'test-workspace' } as const;
/** Characters a message costs besides its content, as in `sizes`. */
const OVERHEAD = 110;

const ENV: Record<string, string> = {
  CONDENSE_DETACHED: '0',
  ROOSYNC_MACHINE_ID: 'test-machine',
  ROOSYNC_WORKSPACE_ID: 'test-workspace',
};
const WATCHED = [...Object.keys(ENV), 'ROOSYNC_SHARED_PATH'];
let saved: Record<string, string | undefined> = {};
let tmpDir = '';

/** `[Mn] title` then padding, so a message is recognisable and its size chosen. */
function body(n: number, size: number, title = `Rapport ${n}`): string {
  const head = `[M${n}] ${title}\n`;
  return head + 'x'.repeat(Math.max(0, size - head.length));
}

async function append(content: string): Promise<void> {
  const r = await roosyncDashboard({ action: 'append', ...WS, content });
  expect(r.success).toBe(true);
  expect(r.condensed ?? false).toBe(false);
}

async function seed(sizes: number[]): Promise<void> {
  await roosyncDashboard({ action: 'write', ...WS, content: '# Statut', createIfNotExists: true });
  for (let i = 0; i < sizes.length; i++) await append(body(i + 1, sizes[i]));
}

/** Numbers of the messages served, in order. */
function served(result: any): number[] {
  return result.data.intercom.messages.map((m: any) => Number(/^\[M(\d+)\]/.exec(m.content)![1]));
}

/** The lines of the notice that list an omitted message. */
function listed(result: any): string[] {
  return result.markdownContent.split('\n').filter((l: string) => /^- \d+ · /.test(l));
}

describe('roosync_dashboard read — bounded and paged (#5342)', () => {
  beforeEach(async () => {
    saved = Object.fromEntries(WATCHED.map((k) => [k, process.env[k]]));
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'dashboard-read-budget-'));
    Object.assign(process.env, ENV, { ROOSYNC_SHARED_PATH: tmpDir });
  });

  afterEach(async () => {
    for (const k of WATCHED) {
      if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
    }
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('serves everything, and says nothing, when the intercom fits the budget', async () => {
    await seed([500, 500, 500]);
    const r: any = await roosyncDashboard({ action: 'read', ...WS, section: 'intercom' });
    expect(served(r)).toEqual([1, 2, 3]);
    expect(r).not.toHaveProperty('truncation');
    expect(r.markdownContent).not.toContain('servi(s) sur');
  });

  it('a default read keeps the newest messages under the default budget', async () => {
    await seed(Array(8).fill(1890)); // 2 000 each with the overhead: four fit in 8 000
    expect(DEFAULT_READ_INTERCOM_CHARS).toBe(8000);
    const r: any = await roosyncDashboard({ action: 'read', ...WS, section: 'all' });
    expect(served(r)).toEqual([5, 6, 7, 8]);
    expect(r.truncation).toEqual({
      servedMessages: 4, totalMessages: 8, servedChars: 8000, budgetChars: 8000,
      olderOmitted: 4, newerOmitted: 0, resume: { messageEnd: 4 },
    });
    expect(r.messageCount).toBe(8);
    expect(r.markdownContent).toContain('**4 message(s) servi(s) sur 8** (8000 caractères, plafond 8000)');
    expect(r.markdownContent).toContain('`messageEnd:4`');
  });

  it('lists each omitted message on one line, newest first, and flags the one that names the reader', async () => {
    await roosyncDashboard({ action: 'write', ...WS, content: '# Statut', createIfNotExists: true });
    await append(body(1, 1890, '@test-machine:test-workspace regarde ceci'));
    await append(body(2, 1890, 'T'.repeat(300)));
    for (let n = 3; n <= 6; n++) await append(body(n, 1890));
    const r: any = await roosyncDashboard({ action: 'read', ...WS, section: 'intercom' });
    expect(served(r)).toEqual([3, 4, 5, 6]);
    const lines = listed(r);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/^- 2 · \d{4}-\d{2}-\d{2}T\d{2}:\d{2}Z · test-machine\|test-workspace · \[M2\] T+… \(1890 c\.\)$/);
    expect(lines[0].length).toBeLessThan(230);
    expect(lines[1]).toMatch(/^- 1 · .* · \[M1\] .* \(1890 c\.\) \*\*← vous mentionne\*\*$/);
  });

  it('following `resume` rebuilds the whole intercom: no gap, no repeat', async () => {
    const sizes = [300, 2500, 90, 1200, 1890, 3900, 700, 60, 3300, 1500, 800];
    await seed(sizes);
    let pages: number[] = [];
    let messageEnd: number | undefined;
    let calls = 0;
    do {
      const r: any = await roosyncDashboard({
        action: 'read', ...WS, section: 'intercom', maxChars: 3000, ...(messageEnd ? { messageEnd } : {}),
      });
      const page = served(r);
      expect(page.length).toBeGreaterThan(0);
      if (page.length > 1) expect(r.truncation.servedChars).toBeLessThanOrEqual(3000);
      expect(r.truncation.newerOmitted).toBe(pages.length);
      pages = [...page, ...pages];
      messageEnd = r.truncation.resume?.messageEnd;
      calls++;
    } while (messageEnd && calls < 20);
    expect(pages).toEqual(sizes.map((_, i) => i + 1));
    expect(calls).toBeGreaterThan(3);
  });

  it('serves a message larger than the budget whole, alone', async () => {
    await seed([200, 3900]);
    const r: any = await roosyncDashboard({ action: 'read', ...WS, section: 'intercom', maxChars: 1000 });
    expect(served(r)).toEqual([2]);
    expect(r.data.intercom.messages[0].content).toHaveLength(3900);
    expect(r.truncation).toMatchObject({ servedChars: 3900 + OVERHEAD, budgetChars: 1000, olderOmitted: 1 });
  });

  it('the one-message page the notice announces returns that message', async () => {
    await seed(Array(8).fill(1890));
    const r: any = await roosyncDashboard({ action: 'read', ...WS, section: 'intercom', messageEnd: 2, intercomLimit: 1 });
    expect(served(r)).toEqual([2]);
    expect(r.truncation).toMatchObject({ olderOmitted: 1, newerOmitted: 6, resume: { messageEnd: 1 } });
    expect(r.markdownContent).toContain('6 plus récent(s) : relire sans `messageEnd`.');
  });

  it('maxChars 0 lifts the budget; intercomLimit still bounds the count', async () => {
    await seed(Array(8).fill(1890));
    const all: any = await roosyncDashboard({ action: 'read', ...WS, section: 'intercom', maxChars: 0 });
    expect(served(all)).toHaveLength(8);
    expect(all).not.toHaveProperty('truncation');
    const six: any = await roosyncDashboard({ action: 'read', ...WS, section: 'intercom', maxChars: 0, intercomLimit: 6 });
    expect(served(six)).toEqual([3, 4, 5, 6, 7, 8]);
    expect(six.truncation).toMatchObject({ budgetChars: null, olderOmitted: 2 });
    expect(six.markdownContent).not.toContain('plafond');
  });

  it('the budget also applies under intercomLimit: the smaller of the two wins', async () => {
    await seed(Array(8).fill(1890));
    const r: any = await roosyncDashboard({ action: 'read', ...WS, section: 'intercom', intercomLimit: 7 });
    expect(served(r)).toEqual([5, 6, 7, 8]);
  });

  it('a json read has NO default budget, and obeys an explicit one', async () => {
    await seed(Array(8).fill(1890));
    const all: any = await roosyncDashboard({ action: 'read', ...WS, section: 'intercom', format: 'json' });
    expect(served(all)).toHaveLength(8);
    expect(all).not.toHaveProperty('truncation');
    const some: any = await roosyncDashboard({ action: 'read', ...WS, section: 'intercom', format: 'json', maxChars: 4000 });
    expect(served(some)).toEqual([7, 8]);
    expect(some.truncation.resume).toEqual({ messageEnd: 6 });
    // A cut output keeps its first keys (#5042): what is missing is said before `data`.
    const keys = Object.keys(some);
    expect(keys.indexOf('truncation')).toBeLessThan(keys.indexOf('data'));
  });

  it('refuses a page past the end of the list instead of serving another one', async () => {
    await seed([200, 200]);
    await expect(roosyncDashboard({ action: 'read', ...WS, section: 'intercom', messageEnd: 3 }))
      .rejects.toThrow(/messageEnd \(3\) dépasse la liste \(2 message\(s\)\)/);
  });

  it('mentionsOnly filters BEFORE the page: an old mention is not cut out by newer traffic', async () => {
    await roosyncDashboard({ action: 'write', ...WS, content: '# Statut', createIfNotExists: true });
    await append(body(1, 400, '@test-machine:test-workspace question'));
    for (let n = 2; n <= 8; n++) await append(body(n, 1890));
    const r: any = await roosyncDashboard({ action: 'read', ...WS, section: 'intercom', mentionsOnly: true });
    expect(served(r)).toEqual([1]);
    expect(r).not.toHaveProperty('truncation');
  });

  it('lists at most 40 omitted messages and counts the others', async () => {
    await seed(Array(50).fill(60));
    const r: any = await roosyncDashboard({ action: 'read', ...WS, section: 'intercom', intercomLimit: 2 });
    const lines = listed(r);
    expect(lines).toHaveLength(40);
    expect(lines[0]).toMatch(/^- 48 · /);
    expect(lines[39]).toMatch(/^- 9 · /);
    expect(r.markdownContent).toContain('- … et 8 message(s) plus ancien(s).');
  });

  it('a status read is untouched: no page, no notice', async () => {
    await seed(Array(8).fill(1890));
    const r: any = await roosyncDashboard({ action: 'read', ...WS, section: 'status' });
    expect(r).not.toHaveProperty('truncation');
    expect(r.markdownContent).not.toContain('servi(s) sur');
  });
});
