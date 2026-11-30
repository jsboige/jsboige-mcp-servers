/**
 * #4596 — under `UNIFIED_STORE_CHANNEL_PG_PRIMARY=1`, the MessageManager
 * constructor must NOT create `messages/{,inbox,sent,archive}` in the shared
 * tree.
 *
 * Measured context: shell `messages` and `inventories` directories were found
 * in the shared tree while PG served the channel — the empty shells a booting
 * host leaves behind, each one an export candidate for the dashboard mirror.
 *
 * The contract pinned here:
 *   1. PG_PRIMARY + writable PG         → nothing is created;
 *   2. negative control: the SAME fixture, seat not PG_PRIMARY → the four
 *      directories ARE created (so case 1 is a decision, not a dead fixture);
 *   3. kill-switch `UNIFIED_STORE_ENSURE_DIRS_GUARD=0` → the previous
 *      always-create behaviour is restored under PG_PRIMARY.
 *
 * The gates are the real ones: `isChannelPgPrimary` reads the environment.
 */

import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, existsSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';

import { MessageManager } from '../MessageManager.js';

const ENV_KEYS = [
  'ROOSYNC_MACHINE_ID',
  'ROOSYNC_WORKSPACE_ID',
  'UNIFIED_STORE_CHANNEL_PG_PRIMARY',
  'UNIFIED_STORE_DUAL_WRITE',
  'UNIFIED_STORE_PG_URL',
  'UNIFIED_STORE_ENSURE_DIRS_GUARD',
] as const;

let previousEnv: Record<string, string | undefined>;
let sharedPath: string;

function setPgPrimaryEnv(): void {
  process.env.UNIFIED_STORE_CHANNEL_PG_PRIMARY = '1';
  process.env.UNIFIED_STORE_DUAL_WRITE = '1';
  process.env.UNIFIED_STORE_PG_URL = 'postgres://unit-test.invalid:5432/rsm';
}

function createdDirs(): string[] {
  return ['messages', join('messages', 'inbox'), join('messages', 'sent'), join('messages', 'archive')]
    .filter((rel) => existsSync(join(sharedPath, rel)));
}

describe('#4596 — no channel directories under CHANNEL_PG_PRIMARY', () => {
  beforeEach(() => {
    sharedPath = mkdtempSync(join(tmpdir(), 'rsm-4596-'));
    previousEnv = {};
    for (const key of ENV_KEYS) previousEnv[key] = process.env[key];
    process.env.ROOSYNC_MACHINE_ID = 'myia-po-2024';
    process.env.ROOSYNC_WORKSPACE_ID = 'roo-extensions';
    delete process.env.UNIFIED_STORE_CHANNEL_PG_PRIMARY;
    delete process.env.UNIFIED_STORE_DUAL_WRITE;
    delete process.env.UNIFIED_STORE_PG_URL;
    delete process.env.UNIFIED_STORE_ENSURE_DIRS_GUARD;
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      const value = previousEnv[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(sharedPath, { recursive: true, force: true });
  });

  test('PG_PRIMARY: the constructor creates no channel subdirectory', () => {
    setPgPrimaryEnv();

    const manager = new MessageManager(sharedPath);

    expect(manager.bootstrapStatus).toBe('ensured');
    expect(createdDirs()).toEqual([]);
  });

  test('negative control: the same fixture does create them when the seat is not PG_PRIMARY', () => {
    // No PG env at all — the pre-#4596 behaviour must be unchanged, otherwise
    // the zero above would only mean the fixture never creates anything.
    const manager = new MessageManager(sharedPath);

    expect(manager.bootstrapStatus).toBe('ensured');
    expect(createdDirs()).toEqual([
      'messages',
      join('messages', 'inbox'),
      join('messages', 'sent'),
      join('messages', 'archive'),
    ]);
  });

  test('kill-switch UNIFIED_STORE_ENSURE_DIRS_GUARD=0 restores creation under PG_PRIMARY', () => {
    setPgPrimaryEnv();
    process.env.UNIFIED_STORE_ENSURE_DIRS_GUARD = '0';

    new MessageManager(sharedPath);

    expect(createdDirs()).toEqual([
      'messages',
      join('messages', 'inbox'),
      join('messages', 'sent'),
      join('messages', 'archive'),
    ]);
  });
});
