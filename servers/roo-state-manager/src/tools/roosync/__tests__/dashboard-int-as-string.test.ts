/**
 * roo-extensions #5757 (b) — an integer given as a string is read as that integer.
 *
 * Measured before this change (ai-01, hermes-agent lane, 24/12): a process that
 * serialised `messageEnd` and `maxChars` as strings got
 * `invalid_type — expected number, received string`, and its client's circuit
 * breaker (3 failures in a row) then cut its MCP session. The same call, sent as
 * numbers from another process, worked.
 *
 * What these tests hold:
 *  - a string that is an integer literal is read as that integer, for the three
 *    numeric parameters of a read (`messageEnd`, `maxChars`, `intercomLimit`);
 *  - any other string is refused with the message it had before, and carries its
 *    path (the checks of the base schema still speak: range, integer);
 *  - the published JSON Schema is not touched by this: it still advertises
 *    numbers, never a string, never a union.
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

import { roosyncDashboard } from '../dashboard.js';
import { DashboardArgsSchema, dashboardToolMetadata } from '../dashboard-schemas.js';

const READ = { action: 'read', type: 'workspace', section: 'intercom' } as const;

/** The refusal a non-numeric value always had. */
const INVALID_TYPE = { code: 'invalid_type', message: 'Expected number, received string' };

describe('DashboardArgsSchema — an integer given as a string (#5757)', () => {
  it.each([
    ['messageEnd', '17', 17],
    ['messageEnd', '+7', 7],
    ['maxChars', '0', 0],
    ['maxChars', '8000', 8000],
    ['intercomLimit', '4', 4],
  ])('reads %s="%s" as %i', (key, value, expected) => {
    const result = DashboardArgsSchema.safeParse({ ...READ, [key]: value });
    expect(result.success).toBe(true);
    if (result.success) expect(typeof result.data[key]).toBe('number');
    if (result.success) expect(result.data[key]).toBe(expected);
  });

  it.each([
    ['messageEnd', 17],
    ['maxChars', 0],
    ['intercomLimit', 4],
  ])('still reads %s given as the number %i', (key, value) => {
    const result = DashboardArgsSchema.safeParse({ ...READ, [key]: value });
    expect(result.success).toBe(true);
    if (result.success) expect(result.data[key]).toBe(value);
  });

  it.each(['abc', '3.5', '1e3', '', ' 17 ', '0x11', '17px'])('refuses %j with the message it always had', (value) => {
    for (const key of ['messageEnd', 'maxChars', 'intercomLimit'] as const) {
      const result = DashboardArgsSchema.safeParse({ ...READ, [key]: value });
      expect(result.success, `${key}=${JSON.stringify(value)}`).toBe(false);
      if (result.success) continue;
      expect(result.error.issues[0]).toMatchObject({ ...INVALID_TYPE, path: [key] });
    }
  });

  it('the checks of the base schema still speak on a literal that is out of range, with its path', () => {
    const zero = DashboardArgsSchema.safeParse({ ...READ, messageEnd: '0' });
    expect(zero.success).toBe(false);
    if (!zero.success) expect(zero.error.issues[0]).toMatchObject({ code: 'too_small', path: ['messageEnd'] });

    const negative = DashboardArgsSchema.safeParse({ ...READ, maxChars: '-1' });
    expect(negative.success).toBe(false);
    if (!negative.success) expect(negative.error.issues[0]).toMatchObject({ code: 'too_small', path: ['maxChars'] });
  });

  it('does not read a boolean or an object as a number', () => {
    for (const value of [true, {}, [], null]) {
      const result = DashboardArgsSchema.safeParse({ ...READ, messageEnd: value });
      expect(result.success, `messageEnd=${JSON.stringify(value)}`).toBe(false);
    }
  });

  it('the published schema still advertises numbers: no string, no union', () => {
    const props = (dashboardToolMetadata.inputSchema as any).properties;
    expect(props.messageEnd).toMatchObject({ type: 'integer', minimum: 1 });
    expect(props.maxChars).toMatchObject({ type: 'integer', minimum: 0 });
    // `intercomLimit` has no `.int()` check: it is published as `number`, as before.
    expect(props.intercomLimit.type).toBe('number');
    for (const key of ['messageEnd', 'maxChars', 'intercomLimit']) {
      expect(props[key].type).not.toBe('string');
      expect(props[key]).not.toHaveProperty('anyOf');
      expect(props[key]).not.toHaveProperty('oneOf');
    }
  });
});

describe('roosync_dashboard read — integer given as a string (#5757)', () => {
  const WS = { type: 'workspace', workspace: 'test-workspace' } as const;
  const ENV: Record<string, string> = {
    CONDENSE_DETACHED: '0',
    ROOSYNC_MACHINE_ID: 'test-machine',
    ROOSYNC_WORKSPACE_ID: 'test-workspace',
  };
  const WATCHED = [...Object.keys(ENV), 'ROOSYNC_SHARED_PATH'];
  let saved: Record<string, string | undefined> = {};
  let tmpDir = '';

  beforeEach(async () => {
    saved = Object.fromEntries(WATCHED.map((k) => [k, process.env[k]]));
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'dashboard-int-as-string-'));
    Object.assign(process.env, ENV, { ROOSYNC_SHARED_PATH: tmpDir });
    await roosyncDashboard({ action: 'write', ...WS, content: '# Statut', createIfNotExists: true });
    for (const n of [1, 2, 3]) {
      const r = await roosyncDashboard({ action: 'append', ...WS, content: `[M${n}] Rapport ${n}` });
      expect(r.success).toBe(true);
    }
  });

  afterEach(async () => {
    for (const k of WATCHED) {
      if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
    }
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('a read whose three numeric parameters arrive as strings is served like the numbers', async () => {
    const r: any = await roosyncDashboard({
      action: 'read', ...WS, section: 'intercom',
      messageEnd: '2', maxChars: '0', intercomLimit: '1',
    });
    expect(r.success).toBe(true);
    const served = r.data.intercom.messages.map((m: any) => Number(/^\[M(\d+)\]/.exec(m.content)![1]));
    expect(served).toEqual([2]);
  });

  it('a string that is not an integer is still refused as invalid arguments, naming the cause', async () => {
    await expect(roosyncDashboard({ action: 'read', ...WS, section: 'intercom', messageEnd: 'abc' }))
      .rejects.toThrow(/Invalid arguments/);
    await expect(roosyncDashboard({ action: 'read', ...WS, section: 'intercom', maxChars: '1e3' }))
      .rejects.toThrow(/Expected number, received string/);
  });
});
