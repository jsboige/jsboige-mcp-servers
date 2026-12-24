/**
 * #5705 — the cloud fallback chain is re-read after the `.env` refresh at each attempt.
 *
 * Incident (po-2026, 23/12 16:28Z): a long-lived host whose `.env` had just been
 * rewritten (FALLBACK_LLM_MODEL_ID) served its whole first status leg on the OLD
 * chain (glm-5.4 → timeout, qwen3.8-flash → 429) while the summary leg of the same
 * pass, started after the refresh, already read the new one (deepseek-flash).
 * Cause: getFallbackModelChain() was evaluated ONCE at the loop head, before the
 * stat-guarded refresh ran (that only happened later, inside
 * getFallbackChatOpenAIClient()). The fix refreshes before every snapshot and
 * re-reads the chain at every attempt.
 *
 * Both tests fail on the pre-fix code (first attempt on the stale chain, retry on
 * the stale chain) and pass after it. The real chat-key-refresh and the real
 * getFallbackLLMModelId run here; only the network client is faked.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { cloudCondenseWithRetry } from '../dashboard.js';
import { setChatEnvPathForTest } from '@/services/chat-key-refresh.js';

const { mockCreate } = vi.hoisted(() => ({ mockCreate: vi.fn() }));

// Keep the real getFallbackLLMModelId (reads process.env, fed by the real refresh);
// fake only the fallback client so no HTTP request leaves the test.
vi.mock('@/services/openai', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    getFallbackChatOpenAIClient: () => ({ chat: { completions: { create: mockCreate } } }),
  };
});

describe('#5705 fallback chain re-read after .env refresh', { timeout: 30000 }, () => {
  const origEnv = { ...process.env };
  let tmpDir: string;
  let envPath: string;
  let calls: string[];

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dashboard-fallback-chain-env-'));
    envPath = path.join(tmpDir, '.env');
    calls = [];
    setChatEnvPathForTest(envPath); // baseline: the file does not exist yet
    delete process.env.FALLBACK_LLM_MODEL_ID;
    delete process.env.FALLBACK_API_FORMAT;
    delete process.env.FALLBACK_API_KEY;
    delete process.env.ZAI_API_KEY;
    process.env.ROOSYNC_MACHINE_ID = 'test-machine';
    mockCreate.mockReset();
  });

  afterEach(() => {
    setChatEnvPathForTest(null);
    process.env = { ...origEnv };
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('a .env rewritten before the first attempt: the pass starts on the new chain', async () => {
    // Host env still carries the chain the process booted with.
    process.env.FALLBACK_LLM_MODEL_ID = 'glm-5.4,qwen3.8-flash';
    fs.writeFileSync(envPath, 'FALLBACK_LLM_MODEL_ID=deepseek-flash,claude-sonnet-5-5\n', 'utf8');
    mockCreate.mockImplementation(async (body: any) => {
      calls.push(body.model);
      return { choices: [{ message: { content: '# OK' }, finish_reason: 'stop' }] };
    });

    const result = await cloudCondenseWithRetry('sys', 'user', { maxTokens: 16, temperature: 0 });

    expect(calls).toEqual(['deepseek-flash']);
    expect(result).toMatchObject({ model: 'deepseek-flash', content: '# OK' });
  });

  it('a .env rewritten between two attempts: the second attempt takes the new chain', async () => {
    process.env.FALLBACK_LLM_MODEL_ID = 'glm-5.4,qwen3.8-flash';
    mockCreate.mockImplementation(async (body: any) => {
      calls.push(body.model);
      if (body.model === 'glm-5.4') {
        // The rewrite lands while the first attempt is failing, before the retry backoff ends.
        fs.writeFileSync(envPath, 'FALLBACK_LLM_MODEL_ID=deepseek-flash,claude-sonnet-5-5\n', 'utf8');
        const error: any = new Error('429 quota exhausted');
        error.status = 429;
        throw error;
      }
      return { choices: [{ message: { content: '# OK' }, finish_reason: 'stop' }] };
    });

    const result = await cloudCondenseWithRetry('sys', 'user', { maxTokens: 16, temperature: 0 });

    expect(calls).toEqual(['glm-5.4', 'deepseek-flash']);
    expect(result).toMatchObject({ model: 'deepseek-flash' });
  });

  // The rewrite lands while the pass is leaving the first model: the second turn must
  // start at the head of the new chain, even when that chain is shorter than the old one.
  it.each([
    ['a shorter chain', 'deepseek-flash'],
    ['a chain of the same length', 'deepseek-flash,claude-sonnet-5-5'],
  ])('a .env rewritten on the last attempt of the first model, %s: the new head is tried', async (_label, newChain) => {
    process.env.FALLBACK_LLM_MODEL_ID = 'glm-5.4,qwen3.8-flash';
    mockCreate.mockImplementation(async (body: any) => {
      calls.push(body.model);
      if (body.model !== 'deepseek-flash') {
        fs.writeFileSync(envPath, `FALLBACK_LLM_MODEL_ID=${newChain}\n`, 'utf8');
        const error: any = new Error('400 model retired'); // not retryable: the chain moves on
        error.status = 400;
        throw error;
      }
      return { choices: [{ message: { content: '# OK' }, finish_reason: 'stop' }] };
    });

    const result = await cloudCondenseWithRetry('sys', 'user', { maxTokens: 16, temperature: 0 });

    expect(calls).toEqual(['glm-5.4', 'deepseek-flash']);
    expect(result).toMatchObject({ model: 'deepseek-flash', content: '# OK' });
  });

  it('an unchanged chain keeps its order: every model has its turn once, then the pass fails', async () => {
    process.env.FALLBACK_LLM_MODEL_ID = 'glm-5.4,qwen3.8-flash';
    mockCreate.mockImplementation(async (body: any) => {
      calls.push(body.model);
      const error: any = new Error('400 model retired');
      error.status = 400;
      throw error;
    });

    const result = await cloudCondenseWithRetry('sys', 'user', { maxTokens: 16, temperature: 0 });

    expect(calls).toEqual(['glm-5.4', 'qwen3.8-flash']);
    expect(result).toMatchObject({ attempts: 2 });
  });
});
