/**
 * roo-extensions #5342 (box 2) — the last three reads of the RooSync tools that had no
 * limit: a `census`, the list of a board's archives, and the list of attachments.
 *
 * Measured on the live build, 2 January 2027: 666 105 characters for one day of the tag
 * DONE (the server cuts any output at 300 000, so that JSON no longer parsed), 47 970
 * for 856 archive names, 190 000 for the attachments of the store.
 *
 * What these tests hold:
 *  - an answer over its budget is cut at a whole element and says what it leaves out;
 *  - following the pointer rebuilds the whole list, each element once;
 *  - a reader that does not know `truncation` cannot take a part for the whole.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

vi.mock('../heartbeat-activity.js', () => ({
  recordRooSyncActivityAsync: vi.fn(),
  recordSchedulerRunAsync: vi.fn(),
}));

const { mockFetchCensus, mockListAttachments } = vi.hoisted(() => ({
  mockFetchCensus: vi.fn(),
  mockListAttachments: vi.fn(),
}));
vi.mock('../../../services/unified-store/roosync-dashboard-store.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../services/unified-store/roosync-dashboard-store.js')>()),
  fetchTaggedDashboardMessages: mockFetchCensus,
}));
vi.mock('../../../services/roosync/AttachmentManager.js', () => ({
  AttachmentManager: vi.fn(() => ({ listAttachments: mockListAttachments })),
}));

import { roosyncDashboard, DEFAULT_JOURNAL_READ_CHARS } from '../dashboard.js';
import { roosyncMessages } from '../messages.js';
import { DEFAULT_ATTACHMENTS_PER_PAGE } from '../roosync-attachments.tool.js';
import type { IntercomMessage } from '../dashboard-schemas.js';

let store: string;

beforeEach(async () => {
  store = await mkdtemp(path.join(os.tmpdir(), 'reads-bound-5342-'));
  vi.stubEnv('ROOSYNC_SHARED_PATH', store);
  vi.stubEnv('UNIFIED_STORE_PG_URL', '');
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(store, { recursive: true, force: true });
});

describe('census (#5342)', () => {
  /** `perInstant` rows share each timestamp; the store answers `created_at >= since`, oldest first. */
  function journal(count: number, perInstant = 1, chars = 900): IntercomMessage[] {
    return Array.from({ length: count }, (_, i) => ({
      id: `row-${i}`,
      timestamp: new Date(Date.UTC(2027, 0, 1) + Math.floor(i / perInstant) * 60_000).toISOString(),
      author: { machineId: 'myia-po-2023', workspace: 'roo-extensions' },
      content: `[DONE] ${'x'.repeat(chars)}`,
      tags: ['DONE'],
    }));
  }
  function serve(rows: IntercomMessage[]): void {
    mockFetchCensus.mockReset().mockImplementation(async (_tags: string[], since: string | null) => ({
      messages: rows.filter((row) => since === null || row.timestamp >= since),
      gap: null,
    }));
  }
  const census = (extra: Record<string, unknown> = {}) =>
    roosyncDashboard({ action: 'census', tags: ['DONE'], ...extra } as never);

  /** Every page of a census, by its own pointer. */
  async function everyPage(extra: Record<string, unknown> = {}) {
    const pages = [await census(extra)];
    while (pages[pages.length - 1].truncation) {
      const { resume } = pages[pages.length - 1].truncation as { resume: { since: string } };
      pages.push(await census({ ...extra, since: resume.since }));
      expect(pages.length).toBeLessThan(200);
    }
    return pages;
  }

  it('over the default budget: the oldest rows, whole, and what is left out', async () => {
    const rows = journal(100);
    serve(rows);

    const res = await census();

    const cut = res.truncation as { servedMessages: number; servedChars: number };
    expect(res.messages).toEqual(rows.slice(0, cut.servedMessages));
    expect(cut).toEqual({
      servedMessages: res.messages!.length,
      totalMessages: 100,
      servedChars: cut.servedChars,
      budgetChars: DEFAULT_JOURNAL_READ_CHARS,
      newerOmitted: 100 - res.messages!.length,
      resume: { since: rows[res.messages!.length].timestamp },
    });
    // The budget is counted on what the MCP edge really renders (registry.ts).
    const rendered = JSON.stringify({ messages: res.messages }, null, 2).length;
    expect(Math.abs(rendered - cut.servedChars)).toBeLessThan(100);
    expect(rendered).toBeLessThan(DEFAULT_JOURNAL_READ_CHARS + 100);
    // The count stays the one of the whole census.
    expect(res.messageCount).toBe(100);
    expect(res.message).toContain(`since: "${rows[res.messages!.length].timestamp}"`);
    expect(res.message).toContain(`${100 - res.messages!.length} plus récent(s) hors de cette réponse`);
  });

  it('following `resume` rebuilds the whole census, each row once', async () => {
    const rows = journal(100);
    serve(rows);
    const pages = await everyPage();
    expect(pages.length).toBeGreaterThan(5);
    expect(pages.flatMap((page) => page.messages!)).toEqual(rows);
  });

  it('rows of one instant are never separated, even over the budget', async () => {
    const rows = journal(60, 20);
    serve(rows);
    const pages = await everyPage({ maxChars: 5_000 });
    expect(pages.map((page) => page.messages!.length)).toEqual([20, 20, 20]);
    expect(pages.flatMap((page) => page.messages!)).toEqual(rows);
  });

  it('a cut answer has no `leadingTokens`: a reader that requires it says « not served »', async () => {
    serve(journal(100));
    expect(await census()).not.toHaveProperty('leadingTokens');
    // A whole answer keeps it, whatever the way it is whole.
    serve(journal(3));
    expect(await census()).toMatchObject({ leadingTokens: true, messageCount: 3 });
    expect(await census()).not.toHaveProperty('truncation');
  });

  it('maxChars: 0 serves everything, as the escalation organ asks', async () => {
    const rows = journal(100);
    serve(rows);
    const res = await census({ maxChars: 0 });
    expect(res.messages).toEqual(rows);
    expect(res.leadingTokens).toBe(true);
    expect(res).not.toHaveProperty('truncation');
  });
});

describe('list of archives (#5342)', () => {
  const KEY = 'workspace-demo';
  const name = (i: number) => `${KEY}-${new Date(Date.UTC(2026, 0, 1) + i * 3_600_000).toISOString().slice(0, 19).replace(/:/g, '-')}.md`;
  const list = (extra: Record<string, unknown> = {}) =>
    roosyncDashboard({ action: 'read_archive', type: 'workspace', workspace: 'demo', ...extra } as never);
  async function seed(count: number): Promise<string[]> {
    const dir = path.join(store, 'dashboards', 'archive');
    await mkdir(dir, { recursive: true });
    const names = Array.from({ length: count }, (_, i) => name(i));
    await Promise.all(names.map((file) => writeFile(path.join(dir, file), '---\n', 'utf-8')));
    return names.reverse();
  }

  it('over the default budget: the newest names, and how to get them all', async () => {
    const names = await seed(900);

    const res = await list();

    expect(res.success).toBe(true);
    const served = res.archives!.length;
    expect(res.archives).toEqual(names.slice(0, served));
    expect(res.truncation).toMatchObject({
      servedArchives: served, totalArchives: 900, budgetChars: DEFAULT_JOURNAL_READ_CHARS, olderOmitted: 900 - served,
    });
    expect(JSON.stringify({ archives: res.archives }, null, 2).length).toBeLessThan(DEFAULT_JOURNAL_READ_CHARS + 100);
    expect(res.message).toContain('900 archive(s) trouvée(s)');
    expect(res.message).toContain('maxChars: 0');

    const whole = await list({ maxChars: 0 });
    expect(whole.archives).toEqual(names);
    expect(whole).not.toHaveProperty('truncation');
  });

  it('under the budget nothing changes', async () => {
    const names = await seed(12);
    const res = await list();
    expect(res.archives).toEqual(names);
    expect(res).not.toHaveProperty('truncation');
    expect(res.message).not.toContain('Lecture bornée');
  });
});

describe('list of attachments (#5342)', () => {
  const attachment = (i: number) => ({
    uuid: `uuid-${i}`,
    originalName: `report-${i}.txt`,
    sizeBytes: 2048,
    mimeType: 'text/plain',
    uploadedAt: new Date(Date.UTC(2026, 0, 1) + i * 3_600_000).toISOString(),
    uploaderMachineId: 'myia-po-2023',
    messageId: `msg-${i}`,
  });
  const list = async (extra: Record<string, unknown> = {}) =>
    (await roosyncMessages({ action: 'attachments_list', ...extra } as never)).content[0].text as string;
  const uuids = (text: string) => [...text.matchAll(/`(uuid-\d+)`/g)].map((match) => match[1]);

  it('one page, the newest first; the pointer leads to each of the others, each once', async () => {
    // Oldest first, as the files answer.
    mockListAttachments.mockResolvedValue(Array.from({ length: 95 }, (_, i) => attachment(i)));

    const first = await list();
    expect(uuids(first)).toHaveLength(DEFAULT_ATTACHMENTS_PER_PAGE);
    expect(uuids(first)[0]).toBe('uuid-94');
    expect(first).toContain('**Total :** 95');
    expect(first).toContain('**Page :** 1 sur 3');

    const seen = uuids(first);
    let text = first;
    for (let next = /`page: (\d+)`/.exec(text); next; next = /`page: (\d+)`/.exec(text)) {
      text = await list({ page: Number(next[1]) });
      seen.push(...uuids(text));
    }
    expect(seen).toEqual(Array.from({ length: 95 }, (_, i) => `uuid-${94 - i}`));
  });

  it('`per_page` is kept in the pointer; a page past the end says so', async () => {
    mockListAttachments.mockResolvedValue(Array.from({ length: 5 }, (_, i) => attachment(i)));
    const two = await list({ per_page: 2 });
    expect(uuids(two)).toEqual(['uuid-4', 'uuid-3']);
    expect(two).toContain('`page: 2` et `per_page: 2`');
    const past = await list({ per_page: 2, page: 9 });
    expect(uuids(past)).toEqual([]);
    expect(past).toContain('Rien à cette page : la dernière est la 3.');
  });

  it('a short list has no page line, and its hints name a published tool', async () => {
    mockListAttachments.mockResolvedValue([attachment(1)]);
    const text = await list();
    expect(text).not.toContain('**Page :**');
    expect(text).toContain('`roosync_messages` avec `action: "attachments_get"`');
    expect(text).not.toContain('roosync_attachments');
  });
});
