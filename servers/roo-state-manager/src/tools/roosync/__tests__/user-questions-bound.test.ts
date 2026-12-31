/**
 * roo-extensions #5342 (case 2) — a `user_questions` read is bounded.
 *
 * Measured before this change (myia-po-2024, 31/12): the action returned 68 439
 * characters for 46 lanes, with no bound of its own. It has no markdown form,
 * so a default had to be chosen for every read.
 *
 * What these tests hold:
 *  - a read serves whole lanes under a character budget, counted on what the
 *    MCP edge really renders;
 *  - what is left out is SAID (counts, then lane ids) and reachable: following
 *    `resume` page after page rebuilds the whole list, each lane once;
 *  - a cut output keeps its first keys (#5042): the block precedes the view;
 *  - `maxChars: 0` lifts the budget; a degraded answer carries no block.
 *
 * The collector is never launched: its output is built here.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, rm } from 'fs/promises';
import * as path from 'path';
import * as os from 'os';

const { mockCollectUserQuestions } = vi.hoisted(() => ({ mockCollectUserQuestions: vi.fn() }));

vi.mock('../user-questions.js', async (importOriginal) => {
  const actual = await importOriginal<any>();
  return { ...actual, collectUserQuestions: mockCollectUserQuestions };
});

vi.mock('@/services/openai', () => ({
  getChatOpenAIClient: () => { throw new Error('No chat API key configured'); },
  resetChatOpenAIClient: vi.fn(),
  getLLMModelId: () => 'test-model',
  getFallbackChatOpenAIClient: () => null,
  getFallbackLLMModelId: () => 'test-fallback-model',
}));

import { roosyncDashboard } from '../dashboard.js';
import {
  DEFAULT_USER_QUESTIONS_CHARS,
  MAX_LISTED_REMAINING_LANES,
  describeUserQuestionsTruncation,
  formatUserQuestionsView,
  pageUserQuestionsView,
  type UserQuestionsTruncation,
  type UserQuestionsView,
} from '../user-questions.js';
import { DashboardArgsSchema, dashboardToolMetadata } from '../dashboard-schemas.js';

// ─── Fixtures ──────────────────────────────────────────────────────────────

const laneId = (n: number): string => `machine-${String(n).padStart(3, '0')}|workspace`;

/** A text of `chars` characters made of words: nothing a masker would cut. */
function text(chars: number): string {
  const unit = 'texte de la question posée au user ';
  return unit.repeat(Math.ceil(chars / unit.length)).slice(0, chars);
}

/**
 * A collector `--json` output reduced to its substance: `lanes` lanes of
 * `questions` questions each, `excerptChars` per excerpt. Lanes are already
 * sorted by id, as the collector serves them.
 */
function collectorOutput(lanes: number, questions: number, excerptChars: number): Record<string, unknown> {
  return {
    generated_at: '2026-12-31T12:00:00Z',
    lanes: Array.from({ length: lanes }, (_, index) => ({
      lane: laneId(index + 1),
      entry_ts: '2026-12-12T10:00:00+00:00',
      entry_age_days: 1,
      source: 'live',
      questions: Array.from({ length: questions }, (_, q) => ({
        qid: `Q-${index + 1}-${q + 1}`, age_days: 2, state: q % 2 === 0 ? 'open' : 'closed',
        excerpt: `Question ${index + 1}-${q + 1} : ${text(excerptChars)}`,
      })),
      question_count_open: Math.ceil(questions / 2),
      question_count_closed: Math.floor(questions / 2),
      unparsed_format: false,
      status: 'open',
    })),
    superseded_entries: 0,
    off_global: [],
    warnings: [],
    journal: { served: true, elapsed_s: 1, count: 10, unserved: [], paged: { global: 1 } },
  };
}

const viewOf = (raw: Record<string, unknown>): UserQuestionsView => formatUserQuestionsView(raw, 7);

/** The view as the MCP edge renders it: two-space JSON, as the reply wraps it. */
const rendered = (view: UserQuestionsView): number => JSON.stringify({ userQuestions: view }, null, 2).length;

/** The big view: 300 lanes, far beyond any budget. */
const bigView = (): UserQuestionsView => viewOf(collectorOutput(300, 2, 200));

/** Walks the pages from a first one; returns the ids served, in order, and the number of calls. */
function walk(view: UserQuestionsView, first: Partial<Record<'maxChars' | 'lanesFrom', unknown>> = {}) {
  const served: string[] = [];
  let lanesFrom: string | undefined = first.lanesFrom as string | undefined;
  let calls = 0;
  let last: UserQuestionsTruncation | undefined;
  for (;;) {
    const page = pageUserQuestionsView(view, { maxChars: first.maxChars as number | undefined, ...(lanesFrom ? { lanesFrom } : {}) });
    served.push(...page.view.lanes.map((lane) => lane.lane));
    last = page.truncation;
    calls++;
    if (!page.truncation?.resume) break;
    if (calls > 1000) throw new Error('the walk does not end');
    lanesFrom = page.truncation.resume.lanesFrom;
  }
  return { served, calls, last };
}

// ─── The page, pure ────────────────────────────────────────────────────────

describe('pageUserQuestionsView — the page (#5342)', () => {
  it('serves everything, and says nothing, when the view fits the default budget', () => {
    const view = viewOf(collectorOutput(3, 2, 100));
    const page = pageUserQuestionsView(view);
    expect(page).not.toHaveProperty('truncation');
    expect(page.view).toBe(view);
  });

  it('a default read serves whole lanes under the default budget, whatever the volume', () => {
    expect(DEFAULT_USER_QUESTIONS_CHARS).toBe(16_000);
    const view = bigView();
    expect(rendered(view)).toBeGreaterThan(300_000);
    const { view: page, truncation } = pageUserQuestionsView(view);
    expect(truncation.servedLanes).toBeGreaterThan(1);
    expect(truncation.servedLanes).toBeLessThan(300);
    // The characters are counted on the rendering, not on a compact line.
    expect(truncation.servedChars).toBe(rendered(page));
    expect(truncation.servedChars).toBeLessThanOrEqual(DEFAULT_USER_QUESTIONS_CHARS);
    // Whole lanes, in order — never a lane cut in two.
    expect(page.lanes).toEqual(view.lanes.slice(0, truncation.servedLanes));
    // `totals` and `provenance` stay those of the WHOLE view: what exists.
    expect(page.totals).toEqual(view.totals);
    expect(page.totals.lanes).toBe(300);
    expect(page.provenance).toEqual(view.provenance);
    expect(truncation).toMatchObject({
      totalLanes: 300, earlierLanes: 0, budgetChars: DEFAULT_USER_QUESTIONS_CHARS,
      remainingLanes: 300 - truncation.servedLanes,
      resume: { lanesFrom: view.lanes[truncation.servedLanes].lane },
    });
    // What is left out is counted: a cut page never reads « that is all ».
    const remaining = view.lanes.slice(truncation.servedLanes);
    expect(truncation.remainingQuestions).toBe(remaining.reduce((sum, lane) => sum + lane.questions.length, 0));
    expect(truncation.remainingOpen).toBe(remaining.reduce((sum, lane) => sum + lane.open, 0));
    expect(truncation.remainingOpen).toBeGreaterThan(0);
    expect(truncation.remainingLaneIds).toEqual(remaining.slice(0, MAX_LISTED_REMAINING_LANES).map((lane) => lane.lane));
  });

  it('the block adds up: earlier + served + remaining = total', () => {
    const view = bigView();
    const { view: page, truncation } = pageUserQuestionsView(view);
    expect(truncation.earlierLanes + truncation.servedLanes + truncation.remainingLanes).toBe(truncation.totalLanes);
    expect(truncation.totalLanes).toBe(page.totals.lanes);
  });

  it('lists at most 40 remaining lanes and counts the others', () => {
    const view = bigView();
    const { truncation } = pageUserQuestionsView(view);
    expect(MAX_LISTED_REMAINING_LANES).toBe(40);
    expect(truncation.remainingLanes).toBeGreaterThan(40);
    expect(truncation.remainingLaneIds).toHaveLength(40);
  });

  it('following `resume` rebuilds the whole list: no gap, no repeat', () => {
    const view = bigView();
    const { served, calls, last } = walk(view);
    expect(served).toEqual(view.lanes.map((lane) => lane.lane));
    expect(new Set(served).size).toBe(300);
    expect(calls).toBeGreaterThan(20);
    // The last page says it is the last one.
    expect(last).toMatchObject({ earlierLanes: 300 - last!.servedLanes, remainingLanes: 0, resume: null });
    expect(last!.servedLanes).toBeGreaterThan(0);
  });

  it('maxChars 0 lifts the budget: everything, and no block', () => {
    const view = bigView();
    const page = pageUserQuestionsView(view, { maxChars: 0 });
    expect(page).not.toHaveProperty('truncation');
    expect(page.view.lanes).toHaveLength(300);
    const small = pageUserQuestionsView(view, { maxChars: 20_000 });
    expect(small.truncation!.budgetChars).toBe(20000);
    expect(small.truncation!.servedChars).toBeLessThanOrEqual(20_000);
  });

  it('serves a lane larger than the budget whole, alone — and says it', () => {
    const view = viewOf(collectorOutput(4, 80, 700));
    const { view: page, truncation } = pageUserQuestionsView(view);
    expect(rendered(page)).toBeGreaterThan(80_000);
    expect(page.lanes).toEqual([view.lanes[0]]);
    expect(truncation!.servedChars).toBeGreaterThan(16_000);
    expect(truncation).toMatchObject({
      servedLanes: 1, totalLanes: 4, budgetChars: 16_000, resume: { lanesFrom: view.lanes[1].lane },
    });
    expect(describeUserQuestionsTruncation(truncation!)).toContain('dépassé par une lane servie entière');
  });

  it('lanesFrom starts the page at the first lane whose id is at or after it', () => {
    const view = viewOf(collectorOutput(6, 1, 50));
    const third = pageUserQuestionsView(view, { lanesFrom: view.lanes[3].lane, maxChars: 1 });
    expect(third.view.lanes).toEqual([view.lanes[3]]);
    expect(third.truncation).toMatchObject({
      servedLanes: 1, earlierLanes: 3, remainingLanes: 2, resume: { lanesFrom: view.lanes[4].lane },
    });
    // Between two ids: the next lane. The anchor may carry spaces.
    const between = pageUserQuestionsView(view, { lanesFrom: ' machine-002|workspace-zz ', maxChars: 1 });
    expect(between.view.lanes).toEqual([view.lanes[2]]);
    expect(between.truncation!.earlierLanes).toBe(2);
    // The page from the first lane with no budget: a block that says where it starts.
    const fromFirst = pageUserQuestionsView(view, { lanesFrom: view.lanes[0].lane, maxChars: 0 });
    expect(fromFirst).not.toHaveProperty('truncation');
  });

  it('a pointer past the last lane gives an empty page that says so — never another one', () => {
    const view = viewOf(collectorOutput(6, 1, 50));
    const { view: page, truncation } = pageUserQuestionsView(view, { lanesFrom: 'zzz' });
    expect(page.lanes).toEqual([]);
    expect(truncation).toMatchObject({
      servedLanes: 0, totalLanes: 6, earlierLanes: 6, remainingLanes: 0, remainingQuestions: 0, remainingOpen: 0,
      remainingLaneIds: [], resume: null,
    });
    // It does not read « zero question »: the totals are those of the whole view.
    expect(page.totals).toEqual(view.totals);
    expect(page.totals.lanes).toBe(6);
    expect(describeUserQuestionsTruncation(truncation!, 'zzz')).toContain('aucune lane à partir de « zzz » : les 6 sont avant.');
  });

  it('a lane that appears before the pointer does not shift the next page', () => {
    const before = viewOf(collectorOutput(6, 1, 50));
    const pointer = pageUserQuestionsView(before, { maxChars: 1 }).truncation!.resume!.lanesFrom;
    expect(pointer).toBe(before.lanes[1].lane);
    const raw = collectorOutput(6, 1, 50);
    (raw.lanes as unknown[]).push({ ...(raw.lanes as Record<string, unknown>[])[0], lane: 'machine-000|workspace' });
    const after = viewOf(raw);
    expect(after.lanes.map((lane) => lane.lane).slice(0, 2)).toEqual(['machine-000|workspace', before.lanes[0].lane]);
    const next = pageUserQuestionsView(after, { lanesFrom: pointer, maxChars: 0 });
    expect(next.view.lanes).toEqual(after.lanes.slice(2));
    expect(next.truncation).toMatchObject({ earlierLanes: 2, remainingLanes: 0, budgetChars: 0, resume: null });
  });

  it('off_global and warnings are served whole, and count in the budget', () => {
    const raw = collectorOutput(3, 1, 50);
    raw.off_global = Array.from({ length: 400 }, (_, i) => ({
      lane: `machine-${i}|workspace`, dashboard: `machine-${i}.md`, ts: '2026-12-10T08:00:00+00:00', age_days: 2,
      excerpt: `[ASK-USER] machine-${i} : ${text(150)}`,
    }));
    raw.warnings = Array.from({ length: 200 }, (_, i) => `machine-${i}|workspace : ${text(150)}`);
    const view = viewOf(raw);
    const { view: page, truncation } = pageUserQuestionsView(view);
    expect(page.off_global).toEqual(view.off_global);
    expect(page.warnings).toEqual(view.warnings);
    // The first lane is still served: a page is never empty.
    expect(page.lanes).toEqual([view.lanes[0]]);
    expect(truncation!.servedChars).toBe(rendered(page));
    expect(truncation!.servedChars).toBeGreaterThan(16_000);
    expect(truncation!.remainingLanes).toBe(2);
  });

  it('a lane no id can point at alone stays with the one before it', () => {
    const raw = collectorOutput(4, 1, 50);
    const lanes = raw.lanes as Record<string, unknown>[];
    // Same id as its predecessor: a pointer could not tell them apart.
    lanes.splice(2, 0, { ...lanes[1], status: 'duplicate' });
    const view = viewOf(raw);
    expect(view.lanes.map((lane) => lane.lane)).toEqual([laneId(1), laneId(2), laneId(2), laneId(3), laneId(4)]);
    const page = pageUserQuestionsView(view, { lanesFrom: laneId(2), maxChars: 1 });
    expect(page.view.lanes).toEqual([view.lanes[1], view.lanes[2]]);
    expect(page.truncation!.resume).toEqual({ lanesFrom: laneId(3) });
    // The walk ends, and serves each lane once.
    const { served, calls } = walk(view, { maxChars: 1 });
    expect(served).toEqual(view.lanes.map((lane) => lane.lane));
    expect(calls).toBe(4);
  });

  it('an empty view stays empty, with no block', () => {
    const page = pageUserQuestionsView(viewOf(collectorOutput(0, 0, 0)));
    expect(page.view.lanes).toEqual([]);
    expect(page).not.toHaveProperty('truncation');
  });
});

// ─── The reply, through the tool ───────────────────────────────────────────

const ENV: Record<string, string> = {
  CONDENSE_DETACHED: '0',
  ROOSYNC_MACHINE_ID: 'test-machine',
  ROOSYNC_WORKSPACE_ID: 'test-workspace',
};
const WATCHED = [...Object.keys(ENV), 'ROOSYNC_SHARED_PATH'];
let saved: Record<string, string | undefined> = {};
let tmpDir = '';

describe('roosync_dashboard user_questions — a bounded reply (#5342)', () => {
  beforeEach(async () => {
    saved = Object.fromEntries(WATCHED.map((k) => [k, process.env[k]]));
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'user-questions-bound-'));
    Object.assign(process.env, ENV, { ROOSYNC_SHARED_PATH: tmpDir });
    mockCollectUserQuestions.mockReset();
  });

  afterEach(async () => {
    for (const k of WATCHED) {
      if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
    }
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('a default read is bounded, and the block precedes the view (#5042)', async () => {
    mockCollectUserQuestions.mockResolvedValue({ kind: 'served', view: bigView() });
    const r: any = await roosyncDashboard({ action: 'user_questions' });
    expect(r.success).toBe(true);
    expect(r.userQuestions.lanes.length).toBeGreaterThan(1);
    expect(r.userQuestions.lanes.length).toBeLessThan(300);
    expect(r.userQuestions.totals.lanes).toBe(300);
    expect(r.truncation).toMatchObject({ totalLanes: 300, earlierLanes: 0, budgetChars: DEFAULT_USER_QUESTIONS_CHARS });
    expect(r.truncation.servedLanes).toBe(r.userQuestions.lanes.length);
    // A cut output keeps its first keys: what is missing is said before the view.
    const keys = Object.keys(r);
    expect(keys.indexOf('truncation')).toBeLessThan(keys.indexOf('userQuestions'));
    expect(keys.indexOf('truncation')).toBeGreaterThan(keys.indexOf('request'));
    // The whole reply — block and message included — stays close to the budget.
    expect(JSON.stringify(r, null, 2).length).toBeLessThan(DEFAULT_USER_QUESTIONS_CHARS + 2500);
  });

  it('the message says what is left out, and the two ways to read it', async () => {
    mockCollectUserQuestions.mockResolvedValue({ kind: 'served', view: bigView() });
    const r: any = await roosyncDashboard({ action: 'user_questions' });
    const t = r.truncation;
    expect(r.message).toContain(`${t.servedLanes} lane(s) servie(s) sur 300 (`);
    expect(r.message).toContain(`${t.remainingLanes} lane(s) restante(s), hors de cette réponse : ${t.remainingOpen} question(s) ouverte(s)`);
    expect(r.message).toContain(`Suite : même appel avec lanesFrom: "${t.resume.lanesFrom}". Tout servir : maxChars: 0.`);
    // The summary before it still counts the whole selection.
    expect(r.message).toContain('sur 300 lane(s)');
  });

  it('following `resume` through the tool rebuilds the whole list: no gap, no repeat', async () => {
    mockCollectUserQuestions.mockResolvedValue({ kind: 'served', view: bigView() });
    const served: string[] = [];
    let lanesFrom: string | undefined;
    let calls = 0;
    for (;;) {
      const r: any = await roosyncDashboard({ action: 'user_questions', ...(lanesFrom ? { lanesFrom } : {}) });
      expect(r.success).toBe(true);
      served.push(...r.userQuestions.lanes.map((lane: any) => lane.lane));
      calls++;
      if (!r.truncation?.resume) break;
      if (calls > 1000) throw new Error('the walk does not end');
      lanesFrom = r.truncation.resume.lanesFrom;
    }
    expect(served).toHaveLength(300);
    expect(new Set(served).size).toBe(300);
    expect(served).toEqual([...served].sort());
    expect(calls).toBeGreaterThan(20);
  });

  it('the page the pointer announces is the one that is served', async () => {
    const view = bigView();
    mockCollectUserQuestions.mockResolvedValue({ kind: 'served', view });
    const first: any = await roosyncDashboard({ action: 'user_questions' });
    const pointer: string = first.truncation.resume.lanesFrom;
    const second: any = await roosyncDashboard({ action: 'user_questions', lanesFrom: pointer });
    expect(second.userQuestions.lanes[0].lane).toBe(pointer);
    expect(second.truncation).toMatchObject({ earlierLanes: first.truncation.servedLanes });
    expect(second.truncation.remainingLanes).toBe(300 - first.truncation.servedLanes - second.truncation.servedLanes);
  });

  it('maxChars 0 lifts the budget: everything, no block, no word of a bound', async () => {
    mockCollectUserQuestions.mockResolvedValue({ kind: 'served', view: bigView() });
    const r: any = await roosyncDashboard({ action: 'user_questions', maxChars: 0 });
    expect(r.userQuestions.lanes).toHaveLength(300);
    expect(r).not.toHaveProperty('truncation');
    expect(r.message).not.toContain('Lecture bornée');
  });

  it('a page past the last lane is said in the message', async () => {
    mockCollectUserQuestions.mockResolvedValue({ kind: 'served', view: viewOf(collectorOutput(6, 1, 50)) });
    const r: any = await roosyncDashboard({ action: 'user_questions', lanesFrom: 'zzz' });
    expect(r.success).toBe(true);
    expect(r.userQuestions.lanes).toEqual([]);
    expect(r.message).toContain('aucune lane à partir de « zzz » : les 6 sont avant.');
    expect(r.userQuestions.totals.lanes).toBe(6);
  });

  it('a view that fits keeps its exact shape: no block, no suffix', async () => {
    mockCollectUserQuestions.mockResolvedValue({ kind: 'served', view: viewOf(collectorOutput(3, 2, 100)) });
    const r: any = await roosyncDashboard({ action: 'user_questions' });
    expect(r).not.toHaveProperty('truncation');
    expect(r.message).not.toContain('Lecture bornée');
    expect(r.userQuestions.lanes).toHaveLength(3);
  });

  it('a degraded answer is unchanged: no view, no block', async () => {
    mockCollectUserQuestions.mockResolvedValue({
      kind: 'degraded',
      degraded: {
        cause: 'timeout',
        detail: 'le collecteur a dépassé le délai',
        invocation: {
          python: 'python', pythonSource: 'default', collector: null,
          collectorLookedFor: 'x', collectorSource: 'derived', timeoutMs: 600_000,
        },
        elapsedMs: 3,
      },
    });
    const r: any = await roosyncDashboard({ action: 'user_questions' });
    expect(r.success).toBe(false);
    expect(r).not.toHaveProperty('truncation');
    expect(r).not.toHaveProperty('userQuestions');
    expect(r.message).toBe('user_questions NON servi — le collecteur a dépassé le délai');
  });
});

// ─── The schema ────────────────────────────────────────────────────────────

describe('DashboardArgsSchema — the two paging arguments (#5342)', () => {
  it('accepts lanesFrom, and maxChars as a number or an integer literal (#5757)', () => {
    expect(DashboardArgsSchema.safeParse({ action: 'user_questions', lanesFrom: 'a|b', maxChars: '0' }).success).toBe(true);
    expect(DashboardArgsSchema.safeParse({ action: 'user_questions', maxChars: 0 }).success).toBe(true);
    expect(DashboardArgsSchema.safeParse({ action: 'read', type: 'global', lanesFrom: 'ignored by read' }).success).toBe(true);
  });

  it('refuses a negative or fractional maxChars, and a lanesFrom that is not a string', () => {
    for (const maxChars of [-1, 1.5, 'abc', ' 17 ']) {
      expect(DashboardArgsSchema.safeParse({ action: 'user_questions', maxChars }).success).toBe(false);
    }
    expect(DashboardArgsSchema.safeParse({ action: 'user_questions', lanesFrom: 5 }).success).toBe(false);
  });

  it('publishes lanesFrom as a string, and names user_questions in maxChars', () => {
    const props = (dashboardToolMetadata.inputSchema as any).properties;
    expect(props.lanesFrom.type).toBe('string');
    expect(props.maxChars.description).toContain('user_questions');
    expect(props.maxChars.description).toContain('0 = no limit');
  });
});
