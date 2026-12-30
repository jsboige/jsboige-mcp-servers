/**
 * Regression guard for the #2598 follow-up: Mechanism 2 (the dedicated "status too
 * big" condenser, condenseTextIfTooLarge) MUST make its byte cap a HARD guarantee.
 *
 * Before this fix, condenseTextIfTooLarge was best-effort: on the success path it
 * returned the LLM output WITHOUT re-checking its size, and on no-client / empty /
 * exception it returned the oversized original. The 15 KB status cap was decorative,
 * so a status could grow to ~21 KB (CoursIA-2, 2026-06-15) and wedge the dashboard
 * at the preemptive condensation threshold — re-condensing on every post.
 *
 * These tests assert the invariant the bug violated: every exit path yields
 * output <= maxSizeBytes, whatever the (mocked) LLM does.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { condenseTextIfTooLarge, truncateToMaxSize, condenseGuardProvenance, CONDENSE_CUT_MARKER } from '../dashboard.js';

// Mirror the LLM-client mock used by dashboard.test.ts.
const mockChatCreate = vi.fn();
const mockGetChatClient = vi.fn();
// #4872: the cloud chain's client is mockable too — inert (null) by default so the
// deterministic HARD-cap behavior these tests guard remains unchanged; the
// cloud-first describe below flips it to a simulated cloud client.
const mockFallbackCreate = vi.fn();
const mockGetFallbackClient = vi.fn();

vi.mock('@/services/openai', () => ({
  getChatOpenAIClient: () => mockGetChatClient(),
  resetChatOpenAIClient: vi.fn(),
  getLLMModelId: () => 'test-model',
  // #2719: cloud fallback is inert in this suite (returns null) so the
  // deterministic HARD-cap behavior these tests guard remains unchanged.
  getFallbackChatOpenAIClient: () => mockGetFallbackClient(),
  getFallbackLLMModelId: () => 'test-fallback-model',
}));

const CAP = 2 * 1024; // small cap keeps fixtures tiny; the function takes the cap as a param

// Over-cap, multi-line input so the deterministic floor has real lines to drop.
const oversizedText = (`${'X'.repeat(100)}\n`).repeat(80); // 80 lines × 101 B ≈ 8 KB
const oversizedLLMReply = (`${'Y'.repeat(120)}\n`).repeat(80); // still ≈ 9.7 KB > CAP
const bytes = (s: string) => Buffer.byteLength(s, 'utf8');
const savedFallbackApiFormat = process.env.FALLBACK_API_FORMAT;
// #4872 switch hermeticity: the seat .env could cut the tighter pass — pin it ON.
const savedTighterPass = process.env.CONDENSE_TIGHTER_PASS;

beforeEach(() => {
  process.env.CONDENSE_TIGHTER_PASS = '1';
  mockChatCreate.mockReset();
  // Default: LLM available, wired to mockChatCreate.
  mockGetChatClient.mockReset();
  mockGetChatClient.mockReturnValue({ chat: { completions: { create: mockChatCreate } } });
  // Default: cloud chain unconfigured (#2719 inert), same as before #4872.
  mockGetFallbackClient.mockReset();
  mockGetFallbackClient.mockReturnValue(null);
  mockFallbackCreate.mockReset();
  delete process.env.OPENAI_BASE_URL;
  // #4872 hermeticity (ai-01 review, file-scope pin convention ms#1551): the seat .env
  // carries FALLBACK_API_FORMAT=anthropic — without a pin, cloudCondenseOnce takes the
  // /messages route and the chat-completions mock is never called (2/14 red on Windows).
  process.env.FALLBACK_API_FORMAT = 'openai';
});

afterEach(() => {
  if (savedFallbackApiFormat === undefined) delete process.env.FALLBACK_API_FORMAT;
  else process.env.FALLBACK_API_FORMAT = savedFallbackApiFormat;
  if (savedTighterPass === undefined) delete process.env.CONDENSE_TIGHTER_PASS;
  else process.env.CONDENSE_TIGHTER_PASS = savedTighterPass;
});

describe('truncateToMaxSize (deterministic floor #2463)', () => {
  it('returns text unchanged when already under cap', () => {
    const t = 'line1\nline2\nline3';
    expect(truncateToMaxSize(t, CAP, 'Status')).toBe(t);
  });

  it('truncates multi-line over-cap text to <= cap', () => {
    const out = truncateToMaxSize(oversizedText, CAP, 'Status');
    expect(bytes(out)).toBeLessThanOrEqual(CAP);
    expect(bytes(out)).toBeGreaterThan(0);
  });

  it('hard-truncates a single giant line to <= cap', () => {
    const out = truncateToMaxSize('Z'.repeat(20 * 1024), 1 * 1024, 'Status');
    expect(bytes(out)).toBeLessThanOrEqual(1 * 1024);
  });
});

describe('condenseTextIfTooLarge — cap is a hard guarantee', () => {
  it('returns input unchanged (no LLM call) when already under cap', async () => {
    const small = 'already small';
    const out = await condenseTextIfTooLarge(small, CAP, 'Status');
    expect(out).toBe(small);
    expect(mockChatCreate).not.toHaveBeenCalled();
  });

  it('returns the LLM output when it converges under the cap on attempt 1', async () => {
    mockChatCreate.mockResolvedValue({ choices: [{ message: { content: 'condensed under cap' } }] });
    const out = await condenseTextIfTooLarge(oversizedText, CAP, 'Status');
    expect(out).toBe('condensed under cap');
    expect(mockChatCreate).toHaveBeenCalledTimes(1);
  });

  it('falls back to deterministic truncation when the LLM stays over cap (the #2598 bug)', async () => {
    mockChatCreate.mockResolvedValue({ choices: [{ message: { content: oversizedLLMReply } }] });
    const out = await condenseTextIfTooLarge(oversizedText, CAP, 'Status');
    expect(bytes(out)).toBeLessThanOrEqual(CAP); // never returns the oversized LLM reply
    expect(mockChatCreate).toHaveBeenCalledTimes(2); // one bounded retry before the floor
  });

  it('falls back to deterministic truncation when no LLM client is available', async () => {
    mockGetChatClient.mockImplementation(() => { throw new Error('No chat API key configured'); });
    const out = await condenseTextIfTooLarge(oversizedText, CAP, 'Status');
    expect(bytes(out)).toBeLessThanOrEqual(CAP);
    expect(mockChatCreate).not.toHaveBeenCalled();
  });

  it('falls back to deterministic truncation when the LLM call throws', async () => {
    mockChatCreate.mockRejectedValue(new Error('gateway 502'));
    const out = await condenseTextIfTooLarge(oversizedText, CAP, 'Status');
    expect(bytes(out)).toBeLessThanOrEqual(CAP);
    expect(mockChatCreate).toHaveBeenCalledTimes(2);
  });

  it('falls back to deterministic truncation when the LLM returns empty content', async () => {
    mockChatCreate.mockResolvedValue({ choices: [{ message: { content: '' } }] });
    const out = await condenseTextIfTooLarge(oversizedText, CAP, 'Status');
    expect(bytes(out)).toBeLessThanOrEqual(CAP);
    expect(mockChatCreate).toHaveBeenCalledTimes(2);
  });

  it('prefers the smallest over-cap candidate for the floor (retry shrinks but still over)', async () => {
    // Attempt 1 returns a big reply, attempt 2 a smaller (still over-cap) one — the
    // floor should run on the smaller candidate, and the result must be <= cap.
    const bigger = (`${'Y'.repeat(120)}\n`).repeat(80);  // ≈ 9.7 KB
    const smaller = (`${'Y'.repeat(120)}\n`).repeat(30);  // ≈ 3.6 KB, still > 2 KB cap
    mockChatCreate
      .mockResolvedValueOnce({ choices: [{ message: { content: bigger } }] })
      .mockResolvedValueOnce({ choices: [{ message: { content: smaller } }] });
    const out = await condenseTextIfTooLarge(oversizedText, CAP, 'Status');
    expect(bytes(out)).toBeLessThanOrEqual(CAP);
    expect(mockChatCreate).toHaveBeenCalledTimes(2);
  });
});

describe('#4872 — cloud-first order for the size guard', () => {
  const cloudReply = (content: string) => ({ choices: [{ message: { content }, finish_reason: 'stop' }] });

  it('cloudFirst sends the FIRST attempt to the cloud — the primary is never called', async () => {
    // The issue's failing-on-base assertion: a simulated cloud client is available
    // and the guard is asked cloud-first → attempt 1 goes to the cloud chain. On the
    // base (no cloudFirst order) this FAILS: the primary gets the first call.
    mockGetFallbackClient.mockReturnValue({ chat: { completions: { create: mockFallbackCreate } } });
    mockFallbackCreate.mockResolvedValue(cloudReply('cloud condensed under cap'));
    const out = await condenseTextIfTooLarge(oversizedText, CAP, 'Status', undefined, undefined, true);
    expect(out).toBe('cloud condensed under cap');
    expect(bytes(out)).toBeLessThanOrEqual(CAP);
    expect(mockFallbackCreate).toHaveBeenCalledTimes(1); // first and only attempt: cloud
    expect(mockChatCreate).not.toHaveBeenCalled(); // primary NEVER called
  });

  it('cloudFirst with no cloud client falls back to the primary attempts', async () => {
    // Cloud unconfigured (null client, the #2719 inert default) → the primary LLM
    // remains the repli, then the deterministic floor. Order is cloud-first but the
    // cloud leg is absent: behavior must match the legacy path.
    mockChatCreate.mockResolvedValue({ choices: [{ message: { content: 'primary condensed under cap' } }] });
    const out = await condenseTextIfTooLarge(oversizedText, CAP, 'Status', undefined, undefined, true);
    expect(out).toBe('primary condensed under cap');
    expect(mockChatCreate).toHaveBeenCalledTimes(1);
    expect(mockFallbackCreate).not.toHaveBeenCalled();
  });

  it('#5930 (1): cloudFirst with still-oversized cloud content — no local primary call; the floor cuts the cloud candidate', async () => {
    // #5930 (1): the cloud answered (over the cap) → the smallest candidate is kept
    // and the deterministic floor cuts it. BEFORE this fix the local primary ran
    // after the cloud had already answered (ai-01, 29/12: 126 local calls, 0
    // convergence, 121 s + 109 s per pass after claude-sonnet-5-5 answered 5.2 KB
    // for a 5 KB cap). #4872 (decision 1) still applies: the cloud's over-cap
    // answer gets ONE tighter pass to the SAME model before the chain gives up.
    // Cloud answer over the cap but SMALLER than the source (the production shape:
    // 7.4 KB source → 5.2 KB answer for a 5 KB cap) — the kept candidate.
    const cloudOverCap = (`${'Y'.repeat(120)}
`).repeat(30); // ≈ 3.6 KB > CAP, < 8 KB source
    mockGetFallbackClient.mockReturnValue({ chat: { completions: { create: mockFallbackCreate } } });
    mockFallbackCreate.mockResolvedValue(cloudReply(cloudOverCap));
    mockChatCreate.mockResolvedValue({ choices: [{ message: { content: 'primary condensed under cap' } }] });
    const out = await condenseTextIfTooLarge(oversizedText, CAP, 'Status', undefined, undefined, true);
    expect(mockChatCreate).not.toHaveBeenCalled(); // the local primary never gets a turn
    expect(mockFallbackCreate).toHaveBeenCalledTimes(2); // the answer + its tighter pass
    expect(bytes(out)).toBeLessThanOrEqual(CAP); // hard cap still holds
    expect(out).toContain('Y'.repeat(50)); // the floor cut the CLOUD candidate, not the source text
    expect(out).not.toContain('X'.repeat(50)); // the source text is not what got cut
  });

  it('#5930 (1): cloud silent (the chain fails with no answer) — the local primary keeps its turn', async () => {
    // The repli must stay: when the cloud answered nothing at all, the local primary
    // is the guard's only LLM chance before the deterministic floor.
    class APIConnectionTimeoutError extends Error {}
    mockGetFallbackClient.mockReturnValue({ chat: { completions: { create: mockFallbackCreate } } });
    mockFallbackCreate.mockRejectedValue(new APIConnectionTimeoutError('Request timed out.'));
    mockChatCreate.mockResolvedValue({ choices: [{ message: { content: 'primary condensed under cap' } }] });
    const out = await condenseTextIfTooLarge(oversizedText, CAP, 'Status', undefined, undefined, true);
    expect(out).toBe('primary condensed under cap');
    expect(mockChatCreate).toHaveBeenCalledTimes(1);
  });

  it('default (no cloudFirst flag) keeps the legacy order: primary first, cloud untouched', async () => {
    mockGetFallbackClient.mockReturnValue({ chat: { completions: { create: mockFallbackCreate } } });
    mockChatCreate.mockResolvedValue({ choices: [{ message: { content: 'primary condensed under cap' } }] });
    const out = await condenseTextIfTooLarge(oversizedText, CAP, 'Status');
    expect(out).toBe('primary condensed under cap');
    expect(mockChatCreate).toHaveBeenCalledTimes(1);
    expect(mockFallbackCreate).not.toHaveBeenCalled();
  });

  it('#4872 (a): cloud-first keeps serving the primary while the pass has time left', async () => {
    // Measured defect (ai-01, 23/11): in cloud-first order the trailing cloud block
    // is SKIPPED, but the primary's clamp still subtracted the #3962 cloud reserve —
    // the shared pass deadline is mostly consumed by the time the Summary guard
    // runs, so the 35-82s reserve refused the primary every pass ("pass deadline
    // reached the cloud reserve") while the budget it protected was never spent.
    // Here: 20s left, reserve pinned to 18s → the BASE refuses the primary (< 5s
    // floor) and truncates; cloud-first drops the reserve → the primary runs.
    const savedReserve = process.env.CONDENSE_CLOUD_RESERVE_MS;
    process.env.CONDENSE_CLOUD_RESERVE_MS = '18000';
    try {
      // Timeout-shaped (APIConnectionTimeoutError by constructor.name) =
      // non-retryable for isRetryableFallbackError → the chain fails fast, no
      // backoff sleeps eating the 20s budget the test manipulates.
      class APIConnectionTimeoutError extends Error {}
      mockGetFallbackClient.mockReturnValue({ chat: { completions: { create: mockFallbackCreate } } });
      mockFallbackCreate.mockRejectedValue(new APIConnectionTimeoutError('Request timed out.'));
      mockChatCreate.mockResolvedValue({ choices: [{ message: { content: 'primary condensed under cap' } }] });
      const passDeadline = Date.now() + 20000;
      const out = await condenseTextIfTooLarge(oversizedText, CAP, 'Status', passDeadline, undefined, true);
      expect(out).toBe('primary condensed under cap');
      expect(mockChatCreate).toHaveBeenCalledTimes(1);
    } finally {
      if (savedReserve === undefined) delete process.env.CONDENSE_CLOUD_RESERVE_MS;
      else process.env.CONDENSE_CLOUD_RESERVE_MS = savedReserve;
    }
  });

  it("#4872 (c): the guard's cloud chain sizes its output budget to the cap, not the shared ceiling", async () => {
    // Measured defect (ai-01, 23/11): glm-4.7 spent the shared 7200-token budget
    // reasoning before any text and the attempt expired (~36s for a ~1500-token
    // summary). The guard's cloud chain now asks for cap/2 BYTES of tokens (≈1.5x
    // the largest legitimate sub-cap answer): a 2 KB cap → 1024, not 7200 — an
    // overthinking model fails fast on its output budget (finish_reason 'length'
    // → next model) instead of hanging to the attempt timeout.
    mockGetFallbackClient.mockReturnValue({ chat: { completions: { create: mockFallbackCreate } } });
    mockFallbackCreate.mockResolvedValue(cloudReply('cloud condensed under cap'));
    await condenseTextIfTooLarge(oversizedText, CAP, 'Status', undefined, undefined, true);
    expect(mockFallbackCreate).toHaveBeenCalledTimes(1);
    expect(mockFallbackCreate.mock.calls[0][0].max_tokens).toBe(Math.ceil(CAP / 2));
  });
});

describe('#4872 (b) — the guard lines name their process (pid + served vintage)', () => {
  // A 24 h count can only be attributed to a build if each marker line names its
  // process: several hosts share one journal day and one segment can carry several
  // vintages (measured 25/11: 26/32 truncations, unattributable — c.7147814854).
  const STAMP = /\[pid=\d+ vintage=[^\]\s]+\]/;

  /** Console entries split into physical lines: the stamp must ride the MARKER line. */
  async function captureConsoleError<T>(run: () => Promise<T>): Promise<{ result: T; lines: string[] }> {
    const entries: string[] = [];
    const spy = vi.spyOn(console, 'error').mockImplementation((...args: any[]) => {
      entries.push(args.map(String).join(' '));
    });
    try {
      const result = await run();
      return { result, lines: entries.flatMap(e => e.split('\n')) };
    } finally {
      spy.mockRestore();
    }
  }

  function requireLine(lines: string[], marker: string): string {
    const line = lines.find(l => l.includes(marker));
    expect(line, `missing journal line: ${marker}`).toBeTruthy();
    return line as string;
  }

  it('derives the vintage from the served entry path, and never throws without one', () => {
    // Hosts run `node …/build-<sha16>/index.js` (verified on po-2024, 25/11): the
    // parent directory IS the vintage the measurement needs to tell builds apart.
    expect(condenseGuardProvenance('/srv/rsm/build-9bd1e87c2a5a4eeb/index.js', 4242))
      .toBe('[pid=4242 vintage=build-9bd1e87c2a5a4eeb]');
    expect(condenseGuardProvenance('', 7)).toBe('[pid=7 vintage=unknown]');
  });

  it('defaults the entry to process.argv[1] — the production call passes no argument', () => {
    // Regression: with no default, `condenseGuardProvenance()` stamped
    // `vintage=unknown` on every real host, so a per-build count stayed impossible
    // and the whole stamp was decorative. The guard's own call site is bare.
    const savedEntry = process.argv[1];
    try {
      process.argv[1] = '/srv/rsm/build-9bd1e87c2a5a4eeb/index.js';
      expect(condenseGuardProvenance()).toBe(`[pid=${process.pid} vintage=build-9bd1e87c2a5a4eeb]`);
    } finally {
      process.argv[1] = savedEntry;
    }
  });

  it('trigger, failed attempt and truncation lines all carry the stamp ON the marker line', async () => {
    // Failing-on-base assertion: without (b) these three lines carry neither pid
    // nor vintage — exactly why the 25/11 post-fix window could not be attributed.
    const { result, lines } = await captureConsoleError(async () => {
      mockChatCreate.mockRejectedValue(new Error('gateway 502')); // both primary attempts throw
      return condenseTextIfTooLarge(oversizedText, CAP, 'Status');
    });
    expect(bytes(result)).toBeLessThanOrEqual(CAP);
    expect(requireLine(lines, 'Status exceeds size limit, auto-condensing')).toMatch(STAMP);
    expect(requireLine(lines, 'Auto-condense Status attempt 1 failed')).toMatch(STAMP);
    const truncation = requireLine(lines, 'LLM did not converge');
    expect(truncation).toMatch(STAMP);
    // And it is the live process's own stamp, not a placeholder.
    expect(truncation).toContain(`[pid=${process.pid} vintage=`);
  });

  it('the "pass deadline reached the cloud reserve" line carries it too (one of the criterion markers)', async () => {
    // Unattributed, this marker would stay uncountable per build after the fix.
    const savedReserve = process.env.CONDENSE_CLOUD_RESERVE_MS;
    process.env.CONDENSE_CLOUD_RESERVE_MS = '18000';
    try {
      // 1s of pass left against an 18s reserve → the primary must refuse to start.
      const { lines } = await captureConsoleError(() =>
        condenseTextIfTooLarge(oversizedText, CAP, 'Summary', Date.now() + 1000));
      expect(requireLine(lines, 'pass deadline reached the cloud reserve (#3962)')).toMatch(STAMP);
    } finally {
      if (savedReserve === undefined) delete process.env.CONDENSE_CLOUD_RESERVE_MS;
      else process.env.CONDENSE_CLOUD_RESERVE_MS = savedReserve;
    }
  });

  it('the cloud-first success line carries it as well', async () => {
    mockGetFallbackClient.mockReturnValue({ chat: { completions: { create: mockFallbackCreate } } });
    mockFallbackCreate.mockResolvedValue({ choices: [{ message: { content: 'cloud condensed under cap', finish_reason: 'stop' } }] });
    const { lines } = await captureConsoleError(() =>
      condenseTextIfTooLarge(oversizedText, CAP, 'Summary', undefined, undefined, true));
    expect(requireLine(lines, '#4872 cloud-first condensed Summary under cap')).toMatch(STAMP);
  });
});

/**
 * #4872 — decisions 1 and 2 of ai-01 (28/11 03:56Z), the two that were still
 * missing after the cloud-first phase landed (ms#1862 / ms#1889 / ms#1928):
 *
 *  - DECISION 1: a cloud answer that did NOT converge under the cap (over it, or
 *    cut by the model's own output budget) gets ONE tighter pass to the SAME
 *    model, BEFORE the chain moves to the next model.
 *  - DECISION 2: such an answer — a CUT completion included, it still answered —
 *    is a CANDIDATE for the caller's floor, not a dropped answer. It must pass the
 *    caller's guard (the section contract) like any other candidate.
 *
 * Measured motive (po-2028, 29/11 12:34Z): 49 % of the windows had a cloud
 * answer above the cap, 54 % a cut answer, and the slow local primary failed in
 * 100 % of them — every window ended in a deterministic truncation of the raw
 * input, with the cloud's answer thrown away.
 */
describe('#4872 — the tighter pass and the non-converged candidates (decisions 1 & 2)', () => {
  const cloudReply = (content: string) => ({ choices: [{ message: { content }, finish_reason: 'stop' }] });
  // A completion CUT by the model's own output budget — it ANSWERED, its text is
  // incomplete (isBudgetTruncatedFinish: 'length' | 'max_tokens').
  const cloudCut = (content: string) => ({ choices: [{ message: { content }, finish_reason: 'max_tokens' }] });

  const SECTION_HEADINGS = ['themes principaux', 'actions et resultats', 'decisions et metriques', 'etats transverses'];
  /** An over-cap input that carries every imposed section (the contract is active). */
  const oversizedTextWithSections = ([
    '## THEMES PRINCIPAUX', '## ACTIONS ET RESULTATS', '## DECISIONS ET METRIQUES', '## ETATS TRANSVERSES',
    ...Array.from({ length: 80 }, () => 'X'.repeat(100)),
  ].join('\n'));
  /** A guard-valid answer: every imposed section present. */
  const fullSectionsAnswer = (extra: string) =>
    SECTION_HEADINGS.map(h => `## ${h}`).join('\n') + '\n' + extra;

  async function captureConsoleError<T>(run: () => Promise<T>): Promise<{ result: T; lines: string[] }> {
    const entries: string[] = [];
    const spy = vi.spyOn(console, 'error').mockImplementation((...args: any[]) => {
      entries.push(args.map(String).join(' '));
    });
    try {
      const result = await run();
      return { result, lines: entries.flatMap(e => e.split('\n')) };
    } finally {
      spy.mockRestore();
    }
  }

  it('decision 1: a cut cloud answer gets ONE tighter pass to the same model, and that answer is the output', async () => {
    mockGetFallbackClient.mockReturnValue({ chat: { completions: { create: mockFallbackCreate } } });
    mockFallbackCreate
      .mockResolvedValueOnce(cloudCut('CUT-ANSWER'))
      .mockResolvedValueOnce(cloudReply('tighter pass under cap'));
    const out = await condenseTextIfTooLarge(oversizedText, CAP, 'Status', undefined, undefined, true);
    expect(out).toBe('tighter pass under cap');
    expect(mockFallbackCreate).toHaveBeenCalledTimes(2);
    expect(mockChatCreate).not.toHaveBeenCalled(); // the primary is never reached
    // Same model for both calls (the tighter pass is not a model change).
    expect(mockFallbackCreate.mock.calls[0][0].model).toBe(mockFallbackCreate.mock.calls[1][0].model);
    // The tighter pass targets 80 % of the cap (2 KB → 1.6 KB → 1 Ko) and carries the
    // aggressive note of the primary leg's 2nd attempt; its token budget is sized on
    // that tighter target.
    const tightPrompt = mockFallbackCreate.mock.calls[1][0].messages[0].content as string;
    expect(tightPrompt).toContain('1 Ko');
    expect(tightPrompt).toContain('CRITIQUE');
    expect(mockFallbackCreate.mock.calls[1][0].max_tokens)
      .toBe(Math.min(7200, Math.ceil(Math.floor(CAP * 0.8) / 2)));
  });

  // NON-REGRESSION guard, not the red-on-base test the issue asked for (review
  // ai-01 30/11): on the base the cut answer is ignored, and this test passes there
  // too — same output, same single call. What it pins is that the CANDIDATE regime
  // never makes a section-dropping answer eligible.
  it('decision 2: a cut answer that drops a required section is NOT a candidate', async () => {
    mockGetFallbackClient.mockReturnValue({ chat: { completions: { create: mockFallbackCreate } } });
    // The cut answer lacks 'actions et resultats' → the section contract refuses it
    // (G7a-3): a refusing answer is a per-model failure, not a candidate.
    mockFallbackCreate.mockResolvedValue(cloudCut('themes principaux\ndecisions et metriques\netats transverses\nCUT-DROPS-A-SECTION'));
    mockChatCreate.mockResolvedValue({ choices: [{ message: { content: fullSectionsAnswer('PRIMARY-ANSWER') } }] });
    const out = await condenseTextIfTooLarge(oversizedTextWithSections, CAP, 'Status', undefined, SECTION_HEADINGS, true);
    expect(out).toContain('PRIMARY-ANSWER');
    expect(out).not.toContain('CUT-DROPS-A-SECTION');
    expect(mockFallbackCreate).toHaveBeenCalledTimes(1); // no tighter pass for a refused answer
    expect(mockChatCreate).toHaveBeenCalledTimes(1);
  });

  it('decision 2: the SMALLEST valid cut candidate feeds the floor when nothing else converges', async () => {
    mockGetFallbackClient.mockReturnValue({ chat: { completions: { create: mockFallbackCreate } } });
    // Both cloud answers are cut (the tighter pass too) — both are valid candidates,
    // and the second one is STRICTLY smaller (review ai-01 30/11: equal lengths kept
    // the first whatever the rule, and proved nothing about "smallest").
    mockFallbackCreate
      .mockResolvedValueOnce(cloudCut('CUT-CANDIDATE-A-LONGER'))
      .mockResolvedValueOnce(cloudCut('CUT-B'));
    // The local primary fails — it failed in 100 % of the measured windows.
    mockChatCreate.mockRejectedValue(new Error('gateway 502'));
    const out = await condenseTextIfTooLarge(oversizedText, CAP, 'Status', undefined, undefined, true);
    expect(bytes(out)).toBeLessThanOrEqual(CAP);
    // The smallest valid candidate is the winner, instead of the mechanical
    // truncation of the raw input — and, being cut, the output says so (below).
    expect(out).toBe(`${CONDENSE_CUT_MARKER}\nCUT-B`);
    expect(out).not.toContain('CUT-CANDIDATE-A-LONGER');
    expect(out).not.toContain('X'.repeat(50));
  });

  it('review 30/11: a cut candidate that wins is published WITH the cut marker, inside the cap', async () => {
    // The winner's cut flag follows the WINNER, not the last candidate pushed: here
    // the cut answer is the best one, and the tighter pass answers OVER the cap
    // (not cut) but larger — so the cut candidate wins.
    const cutAnswer = 'CUT-WINNER'.repeat(20); // 200 B: under the cap, alone
    mockGetFallbackClient.mockReturnValue({ chat: { completions: { create: mockFallbackCreate } } });
    mockFallbackCreate
      .mockResolvedValueOnce(cloudCut(cutAnswer))
      .mockResolvedValueOnce(cloudReply('OVER'.repeat(CAP / 2))); // 4 KB > CAP, not cut
    mockChatCreate.mockRejectedValue(new Error('gateway 502'));
    const out = await condenseTextIfTooLarge(oversizedText, CAP, 'Status', undefined, undefined, true);
    expect(bytes(out)).toBeLessThanOrEqual(CAP);
    expect(out).toBe(`${CONDENSE_CUT_MARKER}\n${cutAnswer}`); // the marker first, the body as is
  });

  it('review 30/11: the marker reserves its bytes — a cut winner near the cap still fits', async () => {
    const nearCap = 'C'.repeat(CAP - 10); // 10 B under the cap on its own, 10 B over it with the marker
    mockGetFallbackClient.mockReturnValue({ chat: { completions: { create: mockFallbackCreate } } });
    mockFallbackCreate
      .mockResolvedValueOnce(cloudCut(nearCap))
      .mockResolvedValueOnce(cloudReply('OVER'.repeat(CAP)));
    mockChatCreate.mockRejectedValue(new Error('gateway 502'));
    const out = await condenseTextIfTooLarge(oversizedText, CAP, 'Status', undefined, undefined, true);
    expect(out.startsWith(`${CONDENSE_CUT_MARKER}\n`)).toBe(true);
    expect(bytes(out)).toBeLessThanOrEqual(CAP); // marker + body ≤ cap, hard invariant
    expect(out).not.toContain(`${CONDENSE_CUT_MARKER}\n${nearCap}`); // the body DID give back its bytes
  });

  it('review 30/11: a winner that is NOT cut carries no cut marker', async () => {
    // The non-cut candidate (the tighter pass, over the cap but smaller) wins over the
    // cut first answer — the floor truncates it with the omission marker only.
    mockGetFallbackClient.mockReturnValue({ chat: { completions: { create: mockFallbackCreate } } });
    mockFallbackCreate
      .mockResolvedValueOnce(cloudCut('FIRST-CUT-ANSWER'.repeat(300))) // 4.8 KB, cut
      .mockResolvedValueOnce(cloudReply('TIGHTER-OVER-CAP\n'.repeat(150))); // 2.85 KB, not cut
    mockChatCreate.mockRejectedValue(new Error('gateway 502'));
    const out = await condenseTextIfTooLarge(oversizedText, CAP, 'Status', undefined, undefined, true);
    expect(bytes(out)).toBeLessThanOrEqual(CAP);
    expect(out).not.toContain(CONDENSE_CUT_MARKER);
    expect(out).toContain('TIGHTER-OVER-CAP');
    expect(out).not.toContain('FIRST-CUT-ANSWER');
  });

  it.each([
    ['cloud-first', true],
    ['primary-first', false],
  ])('review 30/11: CONDENSE_TIGHTER_PASS=0 — one cloud call per model, no candidate kept (%s order)', async (_order, cloudFirst) => {
    delete process.env.CONDENSE_TIGHTER_PASS;
    process.env.CONDENSE_TIGHTER_PASS = '0';
    mockGetFallbackClient.mockReturnValue({ chat: { completions: { create: mockFallbackCreate } } });
    // Every cloud answer is a small cut one: with the regime on, the first is kept as
    // a candidate (and would win over the raw input) and a tighter pass follows.
    mockFallbackCreate.mockResolvedValue(cloudCut('CUT-ANSWER'));
    mockChatCreate.mockRejectedValue(new Error('gateway 502'));
    const { result: out, lines } = await captureConsoleError(() =>
      condenseTextIfTooLarge(oversizedText, CAP, 'Status', undefined, undefined, cloudFirst));
    // One call per model: the chain has ONE model in this suite, no tighter pass.
    expect(mockFallbackCreate).toHaveBeenCalledTimes(1);
    expect(mockFallbackCreate.mock.calls[0][0].messages[0].content).not.toContain('CRITIQUE');
    // No candidate: the cut answer is thrown away, as before the regime, and the
    // raw input goes to the deterministic floor.
    expect(out).not.toContain('CUT-ANSWER');
    expect(out).not.toContain(CONDENSE_CUT_MARKER);
    expect(out).toContain('X'.repeat(100));
    expect(bytes(out)).toBeLessThanOrEqual(CAP);
    expect(lines.some(l => l.includes('kept as candidate'))).toBe(false);
    expect(lines.some(l => l.includes('one tighter pass'))).toBe(false);
  });

  it('decision 2: the legacy order (primary first) carries the candidates too', async () => {
    mockGetFallbackClient.mockReturnValue({ chat: { completions: { create: mockFallbackCreate } } });
    mockChatCreate.mockRejectedValue(new Error('gateway 502'));
    mockFallbackCreate
      .mockResolvedValueOnce(cloudCut('CUT-CANDIDATE-LEGACY'))
      .mockResolvedValueOnce(cloudCut('CUT-CANDIDATE-LEGACY-2'));
    const out = await condenseTextIfTooLarge(oversizedText, CAP, 'Status');
    expect(bytes(out)).toBeLessThanOrEqual(CAP);
    expect(out).toBe(`${CONDENSE_CUT_MARKER}\nCUT-CANDIDATE-LEGACY`);
  });

  it('the journal names the cloud answer that did not converge (the missing measurement line)', async () => {
    // The closure criterion of the issue: a cloud answer ABOVE the cap used to be
    // invisible in the journals — nothing said it had answered.
    mockGetFallbackClient.mockReturnValue({ chat: { completions: { create: mockFallbackCreate } } });
    mockFallbackCreate
      .mockResolvedValueOnce(cloudCut('CUT-ANSWER'))
      .mockResolvedValueOnce(cloudReply('tighter pass under cap'));
    const { lines } = await captureConsoleError(() =>
      condenseTextIfTooLarge(oversizedText, CAP, 'Status', undefined, undefined, true));
    const line = lines.find(l => l.includes('#4872 cloud answered but not under the cap'));
    expect(line, 'the "answered but not under the cap" line is missing').toBeTruthy();
    // The line is SELF-DESCRIBING: it says which kind of non-convergence it was
    // (cut by the output budget vs over the cap) and carries the process stamp —
    // the structured fields alone are not rendered in the journal.
    expect(line).toContain('cut by the output budget');
    expect(line).toMatch(/\[pid=\d+ vintage=[^\]\s]+\]/);
  });
});

/**
 * #5930 (2) — a complete, guard-valid answer that overshoots the cap by a LIGHT
 * margin (measured: p20 = 1.10 of 180 real over-cap answers) is trimmed by
 * WHOLE bullets — headings intact, no new model call: no corrective pass, no
 * tighter pass, no retry. When whole bullets cannot fix it (prose), the
 * historical passes keep their turn unchanged.
 */
describe('#5930 (2) — a light overshoot is trimmed by whole bullets, with NO new model call', () => {
  const cloudReply = (content: string) => ({ choices: [{ message: { content }, finish_reason: 'stop' }] });
  const HEADINGS = ['themes principaux', 'actions et resultats', 'decisions et metriques', 'etats transverses'];
  const headingLines = HEADINGS.map(h => `## ${h}`).join('\n') + '\n';
  /** Bullet-structured answer ≈ 2.1 KB: ≈ 1.03 × CAP — in the light margin. */
  const lightBulletAnswer = headingLines + Array.from({ length: 20 }, () => `- ${'X'.repeat(98)}`).join('\n');
  /** Same, HEAVY: ≈ 2.9 KB ≈ 1.42 × CAP — above the light margin. */
  const heavyBulletAnswer = headingLines + Array.from({ length: 20 }, () => `- ${'X'.repeat(138)}`).join('\n');
  /** Over-cap source carrying the four sections and ≥3 bullets (contract active). */
  const sourceWithSections = headingLines + Array.from({ length: 20 }, () => `- S${'s'.repeat(298)}`).join('\n');

  async function captureConsoleError<T>(run: () => Promise<T>): Promise<{ result: T; lines: string[] }> {
    const entries: string[] = [];
    const spy = vi.spyOn(console, 'error').mockImplementation((...args: any[]) => {
      entries.push(args.map(String).join(' '));
    });
    try {
      const result = await run();
      return { result, lines: entries.flatMap(e => e.split('\n')) };
    } finally {
      spy.mockRestore();
    }
  }

  it('fixtures: light is inside the measured margin, heavy is outside it', () => {
    expect(bytes(lightBulletAnswer)).toBeGreaterThan(CAP);
    expect(bytes(lightBulletAnswer)).toBeLessThanOrEqual(Math.floor(CAP * 1.10));
    expect(bytes(heavyBulletAnswer)).toBeGreaterThan(Math.floor(CAP * 1.10));
  });

  it('cloudFirst Summary (contract active): light overshoot → ONE cloud call, no corrective pass, sections intact', async () => {
    mockGetFallbackClient.mockReturnValue({ chat: { completions: { create: mockFallbackCreate } } });
    mockFallbackCreate.mockResolvedValue(cloudReply(lightBulletAnswer));
    const { result: out, lines } = await captureConsoleError(() =>
      condenseTextIfTooLarge(sourceWithSections, CAP, 'Summary', undefined, HEADINGS, true));
    expect(mockFallbackCreate).toHaveBeenCalledTimes(1); // the answer only: no corrective/tighter pass
    expect(mockChatCreate).not.toHaveBeenCalled(); // the primary never gets a turn
    expect(bytes(out)).toBeLessThanOrEqual(CAP);
    const marker = /^… (\d+) lignes omises\n/.exec(out);
    expect(marker, 'the trimmed output must announce its omission').not.toBeNull();
    for (const h of HEADINGS) expect(out).toContain(`## ${h}`); // every section heading intact
    const bulletsLeft = out.split('\n').filter(l => /^- /.test(l)).length;
    expect(bulletsLeft).toBe(20 - Number(marker![1])); // whole bullets out; the count is TRUE
    expect(bulletsLeft).toBeLessThan(20); // at least one bullet left
    expect(lines.some(l => l.includes('#5930 light overshoot — whole bullets removed, no new model call'))).toBe(true);
    expect(lines.some(l => l.includes('light bullet trim condensed'))).toBe(true);
    expect(lines.some(l => l.includes('corrective pass'))).toBe(false); // no pass was bought
  });

  it('cloudFirst Status (no contract): light overshoot → ONE cloud call, the tighter pass never runs', async () => {
    mockGetFallbackClient.mockReturnValue({ chat: { completions: { create: mockFallbackCreate } } });
    mockFallbackCreate.mockResolvedValue(cloudReply(lightBulletAnswer));
    const { result: out, lines } = await captureConsoleError(() =>
      condenseTextIfTooLarge(oversizedText, CAP, 'Status', undefined, undefined, true));
    expect(mockFallbackCreate).toHaveBeenCalledTimes(1);
    expect(mockChatCreate).not.toHaveBeenCalled();
    expect(bytes(out)).toBeLessThanOrEqual(CAP);
    expect(out).toContain('## themes principaux'); // headings intact
    expect(out).toMatch(/^… \d+ lignes omises\n/);
    expect(lines.some(l => l.includes('#5930 light overshoot — whole bullets removed, no new model call'))).toBe(true);
  });

  it('cloudFirst Status: a HEAVY overshoot keeps the historical passes (answer + tighter pass)', async () => {
    mockGetFallbackClient.mockReturnValue({ chat: { completions: { create: mockFallbackCreate } } });
    mockFallbackCreate.mockResolvedValue(cloudReply(heavyBulletAnswer));
    const out = await condenseTextIfTooLarge(oversizedText, CAP, 'Status', undefined, undefined, true);
    expect(mockFallbackCreate).toHaveBeenCalledTimes(2); // the answer + its tighter pass
    expect(bytes(out)).toBeLessThanOrEqual(CAP);
  });

  it('primary (cloud inert): light overshoot → ONE primary call, attempt 2 never runs', async () => {
    mockChatCreate.mockResolvedValue({ choices: [{ message: { content: lightBulletAnswer } }] });
    const { result: out, lines } = await captureConsoleError(() =>
      condenseTextIfTooLarge(oversizedText, CAP, 'Status'));
    expect(mockChatCreate).toHaveBeenCalledTimes(1); // no tighter second attempt
    expect(bytes(out)).toBeLessThanOrEqual(CAP);
    expect(out).toMatch(/^… \d+ lignes omises\n/);
    expect(out).toContain('## etats transverses');
    expect(lines.some(l => l.includes('#5930 light overshoot — whole bullets removed from Status (attempt 1), no retry'))).toBe(true);
  });

  it('a light overshoot that whole bullets cannot fix keeps the historical path (prose → tighter pass)', async () => {
    const proseLight = 'ligne de prose sans puce\n'.repeat(90); // 2250 B: over CAP, inside 1.10, no bullets
    expect(bytes(proseLight)).toBeGreaterThan(CAP);
    expect(bytes(proseLight)).toBeLessThanOrEqual(Math.floor(CAP * 1.10));
    mockGetFallbackClient.mockReturnValue({ chat: { completions: { create: mockFallbackCreate } } });
    mockFallbackCreate.mockResolvedValue(cloudReply(proseLight));
    const out = await condenseTextIfTooLarge(oversizedText, CAP, 'Status', undefined, undefined, true);
    expect(mockFallbackCreate).toHaveBeenCalledTimes(2); // the tighter pass still runs
    expect(bytes(out)).toBeLessThanOrEqual(CAP);
  });
});
