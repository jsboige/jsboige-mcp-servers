/**
 * #5616 — `dualWriteConversationToStore` reports what the writer answered.
 *
 * Before #5616 both writer calls returned void, so a conversation or a batch
 * the store refused answered `{ ok: true }` and the Worker A tick, which freezes
 * its Claude cursor on `ok:false`, never froze: the session was never rescanned.
 * The outcome now carries the writer's own `reason` (exhausted | breaker-skip |
 * deterministic), and the Null writer's `disabled` is still not a failure.
 *
 * No PG connection: the env-gate is OFF (Null writer) and the prototype methods
 * are spied to answer with the outcomes under test.
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { dualWriteConversationToStore } from '../dual-write.js';
import { resetWriterInstance } from '../writer-factory.js';
import { NullUnifiedStoreWriter } from '../UnifiedStoreWriter.js';
import type { StoredConversation } from '../types.js';

function clearUnifiedStoreEnv(): void {
  delete process.env.UNIFIED_STORE_DUAL_WRITE;
  delete process.env.UNIFIED_STORE_PG_URL;
}

function makeSkeleton(withMessages = true): StoredConversation {
  return {
    taskId: 'claude-proj--s1',
    parentTaskId: null,
    messageCount: withMessages ? 2 : 0,
    sequence: withMessages
      ? [
          { role: 'user', content: 'hello', timestamp: '2026-12-01T10:00:00Z' },
          { role: 'assistant', content: 'world', timestamp: '2026-12-01T10:00:01Z' },
        ]
      : [],
    metadata: {
      title: 'Session s1',
      lastActivity: '2026-12-01T10:00:01Z',
      createdAt: '2026-12-01T10:00:00Z',
      messageCount: withMessages ? 2 : 0,
      actionCount: 0,
      totalSize: 10,
      source: 'claude-code',
    },
  } as unknown as StoredConversation;
}

describe('#5616 — dual-write carries the writer outcome', () => {
  let headerSpy: ReturnType<typeof vi.spyOn>;
  let messagesSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    resetWriterInstance();
    vi.unstubAllEnvs();
    clearUnifiedStoreEnv();
    vi.spyOn(console, 'info').mockImplementation(() => {});
    headerSpy = vi.spyOn(NullUnifiedStoreWriter.prototype, 'upsertConversationOnly');
    messagesSpy = vi.spyOn(NullUnifiedStoreWriter.prototype, 'upsertMessages');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    resetWriterInstance();
  });

  test('a: upsertConversationOnly exhausted → ok:false reason exhausted, and messages are not attempted', async () => {
    headerSpy.mockResolvedValue({ ok: false, reason: 'exhausted', detail: 'connection reset by peer' });

    const result = await dualWriteConversationToStore('claude-proj--s1', makeSkeleton());

    expect(result).toEqual({ ok: false, reason: 'exhausted', error: 'connection reset by peer' });
    expect(messagesSpy, 'a header refused stops the write before the messages (FK, no burned retries)').not.toHaveBeenCalled();
  });

  test('b: upsertMessages breaker-skip → ok:false reason breaker-skip', async () => {
    headerSpy.mockResolvedValue({ ok: true, reason: 'written', taskId: 'claude-proj--s1', changed: true });
    messagesSpy.mockResolvedValue({ ok: false, reason: 'breaker-skip', detail: 'circuit breaker OPEN' });

    const result = await dualWriteConversationToStore('claude-proj--s1', makeSkeleton());

    expect(result).toEqual({ ok: false, reason: 'breaker-skip', error: 'circuit breaker OPEN' });
  });

  test('b: upsertMessages exhausted → ok:false reason exhausted', async () => {
    headerSpy.mockResolvedValue({ ok: true, reason: 'written', taskId: 'claude-proj--s1', changed: true });
    messagesSpy.mockResolvedValue({ ok: false, reason: 'exhausted', detail: 'statement timeout' });

    const result = await dualWriteConversationToStore('claude-proj--s1', makeSkeleton());

    expect(result).toEqual({ ok: false, reason: 'exhausted', error: 'statement timeout' });
  });

  test('c: both writes succeed → ok:true, and a header alone needs no messages call', async () => {
    headerSpy.mockResolvedValue({ ok: true, reason: 'written', taskId: 'claude-proj--s1', changed: true });
    messagesSpy.mockResolvedValue({ ok: true, reason: 'written' });

    await expect(dualWriteConversationToStore('claude-proj--s1', makeSkeleton())).resolves.toEqual({ ok: true });
    expect(messagesSpy).toHaveBeenCalledTimes(1);

    messagesSpy.mockClear();
    await expect(dualWriteConversationToStore('claude-proj--s1', makeSkeleton(false))).resolves.toEqual({ ok: true });
    expect(messagesSpy, 'header-only skeleton: no empty upsertMessages').not.toHaveBeenCalled();
  });

  test('c2 (#5616 review): written with rows held → ok:true carrying the held count, not a failure', async () => {
    headerSpy.mockResolvedValue({ ok: true, reason: 'written', taskId: 'claude-proj--s1', changed: true });
    messagesSpy.mockResolvedValue({ ok: true, reason: 'written', held: 3 });

    await expect(dualWriteConversationToStore('claude-proj--s1', makeSkeleton())).resolves.toEqual({ ok: true, held: 3 });
  });

  test('c3 (#5616 review): deterministic with rows held → ok:false with both the refused detail and the held count', async () => {
    headerSpy.mockResolvedValue({ ok: true, reason: 'written', taskId: 'claude-proj--s1', changed: true });
    messagesSpy.mockResolvedValue({ ok: false, reason: 'deterministic', detail: 'row 5 refused', held: 2 });

    await expect(dualWriteConversationToStore('claude-proj--s1', makeSkeleton())).resolves.toEqual({
      ok: false,
      reason: 'deterministic',
      error: 'row 5 refused',
      held: 2,
    });
  });

  describe('rx#6061 — a windowed skeleton has its header raised once its rows are in', () => {
    const windowed = (withMessages = true): StoredConversation => {
      const skeleton = makeSkeleton(withMessages);
      skeleton.metadata.partialRead = true;
      return skeleton;
    };
    let raiseSpy: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
      raiseSpy = vi.spyOn(NullUnifiedStoreWriter.prototype, 'raiseHeaderMessageCount').mockResolvedValue(5000);
      headerSpy.mockResolvedValue({ ok: true, reason: 'written', taskId: 'claude-proj--s1', changed: true });
      messagesSpy.mockResolvedValue({ ok: true, reason: 'written' });
    });

    test('raised once, after the messages: the header upsert ran before them', async () => {
      await expect(dualWriteConversationToStore('claude-proj--s1', windowed())).resolves.toEqual({ ok: true });
      expect(raiseSpy).toHaveBeenCalledTimes(1);
      expect(raiseSpy).toHaveBeenCalledWith('claude-proj--s1');
      expect(raiseSpy.mock.invocationCallOrder[0]).toBeGreaterThan(messagesSpy.mock.invocationCallOrder[0]);
    });

    test('raised too when some rows were held: the others are stored', async () => {
      messagesSpy.mockResolvedValue({ ok: true, reason: 'written', held: 3 });
      await expect(dualWriteConversationToStore('claude-proj--s1', windowed())).resolves.toEqual({ ok: true, held: 3 });
      expect(raiseSpy).toHaveBeenCalledTimes(1);
    });

    test('a raise the store did not answer does not turn the write into a failure', async () => {
      raiseSpy.mockResolvedValue(null);
      await expect(dualWriteConversationToStore('claude-proj--s1', windowed())).resolves.toEqual({ ok: true });
    });

    test('no extra call for a whole read, for a header alone, nor after refused messages', async () => {
      await dualWriteConversationToStore('claude-proj--s1', makeSkeleton());
      await dualWriteConversationToStore('claude-proj--s1', windowed(false));
      messagesSpy.mockResolvedValue({ ok: false, reason: 'exhausted', detail: 'statement timeout' });
      await dualWriteConversationToStore('claude-proj--s1', windowed());
      expect(raiseSpy).not.toHaveBeenCalled();
    });
  });

  test('d: failure on the header alone → ok:false with the writer reason', async () => {
    headerSpy.mockResolvedValue({ ok: false, reason: 'deterministic', detail: 'invalid byte sequence for encoding "UTF8": 0x00' });

    const result = await dualWriteConversationToStore('claude-proj--s1', makeSkeleton());

    expect(result).toEqual({
      ok: false,
      reason: 'deterministic',
      error: 'invalid byte sequence for encoding "UTF8": 0x00',
    });
  });

  test('the Null writer answer (reason disabled) is NOT a failure: ok:true, nothing was expected', async () => {
    // Real Null writer, no spy override — env-gate OFF.
    headerSpy.mockRestore();
    messagesSpy.mockRestore();

    await expect(dualWriteConversationToStore('claude-proj--s1', makeSkeleton())).resolves.toEqual({ ok: true });
  });

  test('a legacy undefined outcome (older writer mocks) is a success, not a false failure', async () => {
    headerSpy.mockResolvedValue(undefined as any);
    messagesSpy.mockResolvedValue(undefined as any);

    await expect(dualWriteConversationToStore('claude-proj--s1', makeSkeleton())).resolves.toEqual({ ok: true });
  });

  test('an unexpected throw stays ok:false with no reason (a reasonless failure freezes the tick)', async () => {
    headerSpy.mockRejectedValue(new Error('factory boom'));

    const result = await dualWriteConversationToStore('claude-proj--s1', makeSkeleton());

    expect(result).toEqual({ ok: false, error: 'factory boom' });
  });
});
