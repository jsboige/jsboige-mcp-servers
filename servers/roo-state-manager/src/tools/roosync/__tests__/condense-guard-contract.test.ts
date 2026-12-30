import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  condenseTextIfTooLarge,
  bulletContractFor,
  guardCorrectiveContract,
  guardCorrectivePasses,
  cloudCondenseWithRetry,
  CONDENSE_CUT_MARKER,
} from '../dashboard.js';

// #4872 (30/11, ai-01:vllm) — the Summary leg's size guard asks a COUNTABLE
// contract (K bullets × M characters) instead of a byte target, and corrects a
// complete over-cap answer on its own text. Measured on the real 10.23 KB input
// (51 bullets, cap 5 KB): the byte instruction gave 0/3 under the cap (every
// answer ended on max_tokens), the contract 3/3 complete and 3/3 under it.

const mockChatCreate = vi.fn();
const mockGetChatClient = vi.fn();
const mockFallbackCreate = vi.fn();
// The chain under test: a comma-separated model list, like FALLBACK_LLM_MODEL_ID.
const mockModels = { id: 'test-fallback-model' };
const mockGetFallbackClient = vi.fn();

vi.mock('@/services/openai', () => ({
  getChatOpenAIClient: () => mockGetChatClient(),
  resetChatOpenAIClient: vi.fn(),
  getLLMModelId: () => 'test-model',
  getFallbackChatOpenAIClient: () => mockGetFallbackClient(),
  getFallbackLLMModelId: () => mockModels.id,
}));

const CAP = 2 * 1024;
const bytes = (s: string) => Buffer.byteLength(s, 'utf8');
const HEADINGS = ['themes principaux', 'actions et resultats', 'decisions et metriques', 'etats transverses'];
const headingLines = HEADINGS.map(h => `## ${h}`).join('\n') + '\n';
const bullets = (n: number, len: number) => Array.from({ length: n }, () => `- ${'X'.repeat(len - 2)}`).join('\n');
/** Over-cap bullet-structured input: 20 bullets × 300 B, every section present. */
const inputText = `${headingLines}${bullets(20, 300)}`;
/** A COMPLETE first answer that respects the bullet count but overshoots per bullet: 20 × 100 B. */
const firstAnswer = `${headingLines}${bullets(20, 100)}`; // ≈ 2.25 KB > CAP
/**
 * #5930 (2): the same complete answer, but ABOVE the light-overshoot threshold
 * (> 1.10 × CAP): 20 bullets × 140 B ≈ 2.92 KB ≈ 1.42 × CAP. The corrective
 * regime keeps its turn on a heavy overshoot; a light one (firstAnswer, ≈ 1.03)
 * is trimmed by whole bullets with no new call (see condense-cap-enforcement).
 */
const heavyAnswer = `${headingLines}${bullets(20, 140)}`;
/** The corrective answer: 20 × 40 B — under the cap. */
const shortAnswer = `${headingLines}${bullets(20, 40)}`;

const saved = {
  apiFormat: process.env.FALLBACK_API_FORMAT,
  tighter: process.env.CONDENSE_TIGHTER_PASS,
  passes: process.env.CONDENSE_GUARD_CORRECTIVE_PASSES,
};

beforeEach(() => {
  process.env.CONDENSE_TIGHTER_PASS = '1';
  delete process.env.CONDENSE_GUARD_CORRECTIVE_PASSES;
  process.env.FALLBACK_API_FORMAT = 'openai';
  mockChatCreate.mockReset();
  mockGetChatClient.mockReset();
  mockGetChatClient.mockReturnValue({ chat: { completions: { create: mockChatCreate } } });
  mockFallbackCreate.mockReset();
  mockModels.id = 'test-fallback-model';
  mockGetFallbackClient.mockReset();
  mockGetFallbackClient.mockReturnValue({ chat: { completions: { create: mockFallbackCreate } } });
});

afterEach(() => {
  for (const [key, value] of [['FALLBACK_API_FORMAT', saved.apiFormat], ['CONDENSE_TIGHTER_PASS', saved.tighter], ['CONDENSE_GUARD_CORRECTIVE_PASSES', saved.passes]] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

const cloudReply = (content: string) => ({ choices: [{ message: { content }, finish_reason: 'stop' }] });
const cloudCut = (content: string) => ({ choices: [{ message: { content }, finish_reason: 'max_tokens' }] });
const systemOf = (call: { messages: Array<{ content: unknown }> }) => String(call.messages[0].content);
const userOf = (call: { messages: Array<{ content: unknown }> }) => String(call.messages[1].content);
const runSummary = (text: string = inputText) =>
  condenseTextIfTooLarge(text, CAP, 'Summary', undefined, HEADINGS, true);

async function captureConsole<T>(method: 'log' | 'info' | 'error', run: () => Promise<T>): Promise<{ result: T; lines: string[] }> {
  const entries: string[] = [];
  const spy = vi.spyOn(console, method as 'log').mockImplementation((...args: any[]) => {
    entries.push(args.map(String).join(' '));
  });
  try {
    return { result: await run(), lines: entries.flatMap(e => e.split('\n')) };
  } finally {
    spy.mockRestore();
  }
}

describe('bulletContractFor — the contract is arithmetic, not an instruction', () => {
  it('is null for prose (fewer than 3 top-level bullets): the historical path stays', () => {
    expect(bulletContractFor('a\nb\nc', CAP, true)).toBeNull();
    expect(bulletContractFor(`- a\n- b`, CAP, true)).toBeNull();
  });

  it('keeps every bullet when the cap can hold them at a comfortable length (5 bullets → K=5, M=332)', () => {
    const c = bulletContractFor(bullets(5, 300), CAP, true);
    expect(c).not.toBeNull();
    expect(c!.K).toBe(5);
    expect(c!.M).toBe(332);
    expect(c!.systemPrompt).toContain('TOUTES les 5 puces');
    expect(c!.systemPrompt).toContain('332 caractères');
  });

  it('caps the bullet count at what the cap holds (20 bullets → K=15) and spreads the rest over M', () => {
    const c = bulletContractFor(bullets(20, 300), CAP, true);
    expect(c!.count).toBe(20);
    expect(c!.K).toBe(15);
    expect(c!.M).toBe(110); // (2048 − 300) / (15 × 1.05)
    expect(c!.systemPrompt).not.toContain('TOUTES les');
    expect(c!.systemPrompt).toContain('15 puces les plus importantes');
    // The production figures the contract was measured with (cap 5 KB, 51 bullets).
    const prod = bulletContractFor(bullets(51, 300), 5120, true);
    expect(prod!.K).toBe(41);
    expect(prod!.M).toBe(111);
  });

  it('never plans more bytes than the cap: K × M × 1.05 + overhead ≤ cap', () => {
    for (const [n, cap] of [[3, 5120], [51, 5120], [200, 5120], [20, 2048], [12, 600]] as const) {
      const c = bulletContractFor(bullets(n, 300), cap, true)!;
      expect(c.K * c.M * 1.05 + 300).toBeLessThanOrEqual(cap);
    }
  });

  it('carries the section note only when the caller imposes sections', () => {
    expect(bulletContractFor(bullets(5, 300), CAP, true)!.systemPrompt).toContain('CONSERVE les titres de sections');
    expect(bulletContractFor(bullets(5, 300), CAP, false)!.systemPrompt).not.toContain('CONSERVE les titres de sections');
  });
});

describe('guardCorrectiveContract — the next pass is computed from the measured overshoot', () => {
  it('divides M by the overshoot (10 % margin) and keeps every bullet', () => {
    const first = bulletContractFor(inputText, CAP, true)!; // M = 110
    const next = guardCorrectiveContract(firstAnswer, CAP, first.M, true)!;
    expect(next.K).toBe(20);
    // overshoot ≈ 2.25 KB / 2 KB ≈ 1.10 → floor(110 / 1.10 × 0.9) = 90; the count allows 73.
    expect(next.M).toBe(73);
    expect(next.systemPrompt).toContain('TOUTES les 20 puces');
  });

  it('never exceeds the floor of 40 characters per bullet', () => {
    const c = guardCorrectiveContract(`${headingLines}${bullets(20, 300)}`, CAP, 110, true)!;
    expect(c.K).toBe(20);
    expect(c.M).toBe(40);
  });

  it('keeps only the most important bullets when even the minimum length cannot hold them all', () => {
    const answer = `${headingLines}${bullets(40, 60)}`;
    expect(bytes(answer)).toBeGreaterThan(CAP);
    const c = guardCorrectiveContract(answer, CAP, 111, true)!;
    expect(c.count).toBe(40);
    expect(c.K).toBe(13); // first-pass contract at 90 % of the cap
    expect(c.systemPrompt).toContain('13 puces les plus importantes');
  });

  it('is null when the answer is no longer bullet-structured (non-converger)', () => {
    expect(guardCorrectiveContract(`${headingLines}une phrase.`, CAP, 111, true)).toBeNull();
  });
});

describe('guardCorrectivePasses — the env switch', () => {
  it('defaults to 2', () => {
    expect(guardCorrectivePasses()).toBe(2);
    process.env.CONDENSE_GUARD_CORRECTIVE_PASSES = '';
    expect(guardCorrectivePasses()).toBe(2);
  });
  it('reads an integer, floors, and ignores garbage', () => {
    process.env.CONDENSE_GUARD_CORRECTIVE_PASSES = '3';
    expect(guardCorrectivePasses()).toBe(3);
    process.env.CONDENSE_GUARD_CORRECTIVE_PASSES = '2.9';
    expect(guardCorrectivePasses()).toBe(2);
    process.env.CONDENSE_GUARD_CORRECTIVE_PASSES = '0';
    expect(guardCorrectivePasses()).toBe(0);
    process.env.CONDENSE_GUARD_CORRECTIVE_PASSES = '-1';
    expect(guardCorrectivePasses()).toBe(2);
    process.env.CONDENSE_GUARD_CORRECTIVE_PASSES = 'abc';
    expect(guardCorrectivePasses()).toBe(2);
  });
});

describe('condenseTextIfTooLarge — the Summary leg under the contract', () => {
  it('the first request carries the contract and a budget the answer can COMPLETE in', async () => {
    mockFallbackCreate.mockResolvedValueOnce(cloudReply(shortAnswer));
    const out = await runSummary();
    expect(out).toBe(shortAnswer);
    expect(mockFallbackCreate).toHaveBeenCalledTimes(1);
    const call = mockFallbackCreate.mock.calls[0][0];
    expect(systemOf(call)).toContain('15 puces les plus importantes');
    expect(systemOf(call)).toContain('au plus 110 caractères par puce');
    expect(systemOf(call)).toContain('jamais coupée en milieu de phrase');
    expect(systemOf(call)).not.toContain('5 Ko'); // no byte target for the model
    expect(call.max_tokens).toBe(2560); // ceil(2048 × 1.25), under the 7200 ceiling
    expect(userOf(call)).toBe('/no_think\n' + inputText); // #2426 thinking-off prefix
  });

  it('a COMPLETE over-cap answer gets a corrective pass on its OWN text, and that answer is the output', async () => {
    mockFallbackCreate
      .mockResolvedValueOnce(cloudReply(heavyAnswer))
      .mockResolvedValueOnce(cloudReply(shortAnswer));
    const out = await runSummary();
    expect(out).toBe(shortAnswer);
    expect(mockFallbackCreate).toHaveBeenCalledTimes(2);
    const second = mockFallbackCreate.mock.calls[1][0];
    expect(second.model).toBe(mockFallbackCreate.mock.calls[0][0].model); // same model, not a chain hop
    expect(systemOf(second)).toContain('TOUTES les 20 puces');
    expect(systemOf(second)).toContain('au plus 69 caractères par puce'); // computed from the heavy overshoot (≈1.42×)
    expect(userOf(second)).toBe('/no_think\n' + heavyAnswer); // the model shortens its own answer
    expect(mockChatCreate).not.toHaveBeenCalled(); // the primary is never reached
    expect(out).not.toContain(CONDENSE_CUT_MARKER);
  });
});

describe('condenseTextIfTooLarge — what the contract regime refuses', () => {
  it('a corrective answer that drops a required section is rejected: the previous answer stays the candidate', async () => {
    mockFallbackCreate
      .mockResolvedValueOnce(cloudReply(heavyAnswer))
      .mockResolvedValueOnce(cloudReply(`${HEADINGS.slice(0, 3).map(h => `## ${h}`).join('\n')}\n${bullets(20, 40)}`));
    const { lines } = await captureConsole('error', () => runSummary());
    expect(mockFallbackCreate).toHaveBeenCalledTimes(2);
    expect(lines.some(l => l.includes('#4872 corrective pass rejected by the caller guard — the previous answer stays the candidate'))).toBe(true);
  });

  it('a corrective answer that does not shrink by 10 % makes the model a non-converger (no third call to it)', async () => {
    mockFallbackCreate
      .mockResolvedValueOnce(cloudReply(heavyAnswer))
      .mockResolvedValueOnce(cloudReply(heavyAnswer.replace(/X/g, 'Y')));
    const { lines } = await captureConsole('error', () => runSummary());
    expect(mockFallbackCreate).toHaveBeenCalledTimes(2);
    expect(lines.some(l => l.includes('#4872 corrective pass did not shrink the answer by 10 % — non-converger, moving to the next model'))).toBe(true);
  });

  it('a CUT corrective answer is not a condensation: the chain moves on', async () => {
    mockFallbackCreate
      .mockResolvedValueOnce(cloudReply(heavyAnswer))
      .mockResolvedValueOnce(cloudCut(shortAnswer));
    const { lines } = await captureConsole('error', () => runSummary());
    expect(mockFallbackCreate).toHaveBeenCalledTimes(2);
    expect(lines.some(l => l.includes('#4872 corrective pass did not complete — moving to the next model'))).toBe(true);
  });
});

describe('condenseTextIfTooLarge — the contract stays inside its scope', () => {
  it('the Status leg (no imposed sections) keeps its historical instruction', async () => {
    mockFallbackCreate.mockResolvedValueOnce(cloudReply('under cap'));
    await condenseTextIfTooLarge(inputText, CAP, 'Status', undefined, undefined, true);
    const prompt = systemOf(mockFallbackCreate.mock.calls[0][0]);
    expect(prompt).toContain('2 Ko');
    expect(prompt).not.toContain('puces');
    expect(mockFallbackCreate.mock.calls[0][0].max_tokens).toBe(1024); // cap / 2, the #4872 (c) budget
  });

  it('a Summary over prose keeps the historical instruction', async () => {
    mockFallbackCreate.mockResolvedValueOnce(cloudReply('under cap'));
    await condenseTextIfTooLarge('X'.repeat(8000), CAP, 'Summary', undefined, HEADINGS, true);
    expect(systemOf(mockFallbackCreate.mock.calls[0][0])).not.toContain('puces');
  });

  it('CONDENSE_GUARD_CORRECTIVE_PASSES=0 retires the corrective passes and restores the byte instruction', async () => {
    process.env.CONDENSE_GUARD_CORRECTIVE_PASSES = '0';
    mockFallbackCreate.mockResolvedValueOnce(cloudReply('under cap'));
    await runSummary();
    const call = mockFallbackCreate.mock.calls[0][0];
    expect(systemOf(call)).toContain('2 Ko');
    expect(systemOf(call)).not.toContain('puces');
    expect(call.max_tokens).toBe(1024);
  });

  it('CONDENSE_TIGHTER_PASS=0 retires the corrective passes with the tighter pass', async () => {
    process.env.CONDENSE_TIGHTER_PASS = '0';
    mockFallbackCreate.mockResolvedValueOnce(cloudReply('under cap'));
    await runSummary();
    expect(systemOf(mockFallbackCreate.mock.calls[0][0])).not.toContain('puces');
  });
});

describe('cloudCondenseWithRetry — the corrective path reports everything it billed (review ms#2035)', () => {
  const withUsage = (content: string, finish: 'stop' | 'max_tokens', output: number, input = 100) =>
    ({ choices: [{ message: { content }, finish_reason: finish }], usage: { prompt_tokens: input, completion_tokens: output } });
  const runChain = () => {
    const first = bulletContractFor(inputText, CAP, true)!;
    return cloudCondenseWithRetry(first.systemPrompt, inputText, {
      maxTokens: 2560, temperature: 0.3, passDeadlineMs: Date.now() + 60_000, // absolute deadline, like the caller's
      validate: () => null, maxSizeBytes: CAP,
      corrective: {
        maxPasses: 2, maxTokens: 2560,
        promptFor: (answer: string) => guardCorrectiveContract(answer, CAP, first.M, true)?.systemPrompt ?? null,
      },
    });
  };

  it('a model that fails its corrective pass is billed in full when the NEXT model converges', async () => {
    mockModels.id = 'm1,m2';
    mockFallbackCreate
      .mockResolvedValueOnce(withUsage(heavyAnswer, 'stop', 1000))   // m1: complete, over the cap
      .mockResolvedValueOnce(withUsage(shortAnswer, 'max_tokens', 2000, 500)) // m1: corrective pass, cut
      .mockResolvedValueOnce(withUsage(shortAnswer, 'stop', 50, 100)); // m2: converges
    const r = await runChain();
    expect(r !== null && 'content' in r).toBe(true);
    expect(r!.usage).toEqual({ input: 700, output: 3050 });
    expect(mockFallbackCreate).toHaveBeenCalledTimes(3);
  });

  it('a chain that fails entirely still reports the first answer and every corrective pass', async () => {
    mockFallbackCreate
      .mockResolvedValueOnce(withUsage(heavyAnswer, 'stop', 1000))
      .mockResolvedValueOnce(withUsage(heavyAnswer.replace(/X/g, 'Y'), 'stop', 900)); // non-converger
    const r = await runChain();
    expect(r !== null && !('content' in r)).toBe(true);
    expect(r!.usage).toEqual({ input: 200, output: 1900 });
    if (r === null || 'content' in r) throw new Error('expected a failed chain');
    expect(r.attempts).toBe(2);
  });

  it('a converged corrective pass reports both round-trips', async () => {
    mockFallbackCreate
      .mockResolvedValueOnce(withUsage(heavyAnswer, 'stop', 1000))
      .mockResolvedValueOnce(withUsage(shortAnswer, 'stop', 400));
    const r = await runChain();
    expect(r !== null && 'content' in r && r.viaCorrectivePass).toBe(1);
    expect(r!.usage).toEqual({ input: 200, output: 1400 });
    expect(mockFallbackCreate).toHaveBeenCalledTimes(2);
  });

  it('a first answer under the cap is one round-trip, usage unchanged', async () => {
    mockFallbackCreate.mockResolvedValueOnce(withUsage(shortAnswer, 'stop', 40));
    const r = await runChain();
    expect(r!.usage).toEqual({ input: 100, output: 40 });
    expect(mockFallbackCreate).toHaveBeenCalledTimes(1);
  });
});
