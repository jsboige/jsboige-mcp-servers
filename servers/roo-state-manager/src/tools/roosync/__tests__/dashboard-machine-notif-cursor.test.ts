/**
 * #5139 — the read-path advance of the machine cursor, through the real handler.
 *
 * `handleRead` (~10172-10191) calls `advanceMachineSeenCursor` on an EFFECTIVE
 * read of the reader's own machine dashboard; `readMachineIntercomMessages`
 * (~3372) serves the canonical `machine-<id>` intercom snapshot. Both were only
 * verified by reading the source. These tests drive the exported
 * `roosyncDashboard` read action against a real tmpdir store (the PG half is
 * mocked to `null`, the file half is real) and assert the PERSISTED cursor —
 * never a direct call to the advance helper.
 *
 * Covered:
 *  - section `intercom` | `all` | absent on the OWN machine → the cursor
 *    advances to `seenUpTo` (max message timestamp, seeded with the dashboard's
 *    `lastModified` — NOT "now");
 *  - an empty dashboard → the cursor advances to `lastModified` (the seed);
 *  - section `status` → no advance;
 *  - a read of ANOTHER machine's dashboard → no advance;
 *  - a failing read (dashboard introuvable) → no advance;
 *  - `readMachineIntercomMessages` serves the canonical dashboard, or null.
 *
 * The harness mirrors dashboard-retirement.test.ts / dashboard-read-fork-twin.test.ts:
 * per-test tmpdir store, env saved and restored, PG gates closed, store module
 * spied at the boundary.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as path from 'path';
import * as os from 'os';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';

const { pgReadSpy, getRetirementSpy } = vi.hoisted(() => ({
  pgReadSpy: vi.fn(),
  getRetirementSpy: vi.fn(),
}));

vi.mock('../../../services/unified-store/roosync-dashboard-store.js', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    readDashboardFromPg: pgReadSpy,
    getDashboardRetirement: getRetirementSpy,
  };
});

// #858 / #864: LLM client (condensation) inert — no condensation expected.
vi.mock('@/services/openai', () => ({
  getChatOpenAIClient: () => { throw new Error('No chat API key configured'); },
  resetChatOpenAIClient: vi.fn(),
  getLLMModelId: () => 'test-model',
  getFallbackChatOpenAIClient: () => null,
  getFallbackLLMModelId: () => 'test-fallback-model',
}));

import { roosyncDashboard, readMachineIntercomMessages } from '../dashboard.js';
import {
  advanceMachineSeenCursor,
  resetGlobalNotifQueueForTests,
} from '../../../notifications/GlobalNotifState.js';

const LOCAL = 'myia-po-2025';
const WORKSPACE = 'roo-extensions';
const OTHER_MACHINE = 'myia-po-2024';

/** Seed below every fixture timestamp — a starting point distinct from "now". */
const SEED = '2026-10-20T09:00:00.000Z';
const LAST_MODIFIED = '2026-10-20T11:00:00.000Z';
const NEWEST = '2026-10-20T12:00:00.000Z';

let testDir = '';
let dashboardsDir = '';
let stateDir = '';

const WATCHED_ENV = [
  'ROOSYNC_SHARED_PATH',
  'ROOSYNC_MACHINE_ID',
  'ROOSYNC_WORKSPACE_ID',
  'ROOSYNC_TRUSTED_CALLER_IDS',
  'GLOBAL_NOTIF_STATE_DIR',
  'UNIFIED_STORE_DASHBOARD_READ_PG',
  'UNIFIED_STORE_DUAL_WRITE',
  'UNIFIED_STORE_PG_URL',
  'UNIFIED_STORE_CHANNEL_READ_PG',
  'UNIFIED_STORE_CHANNEL_PG_PRIMARY',
  'APPEND_LOCK_ACQUIRE_BUDGET_MS',
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
  'EMBEDDING_API_KEY',
  'EMBEDDING_API_BASE_URL',
] as const;
let savedEnv: Partial<Record<typeof WATCHED_ENV[number], string | undefined>> = {};

interface SeedMessage {
  id: string;
  timestamp: string;
  machineId?: string;
  workspace?: string;
  content: string;
}

/** Write a machine dashboard .md in the real store format. */
function seedMachineDashboard(filename: string, lastModified: string, messages: SeedMessage[]): void {
  mkdirSync(dashboardsDir, { recursive: true });
  const fm = [
    '---',
    'type: machine',
    `lastModified: '${lastModified}'`,
    'lastModifiedBy:',
    '  machineId: seeder',
    '  workspace: test',
    '---',
    '',
    '## Status',
    '',
    '*Statut de fixture*',
    '',
    `## Intercom (${messages.length} messages)`,
    ''
  ].join('\n');
  const body = messages
    .map(m => `### [${m.timestamp}] ${m.machineId ?? LOCAL}|${m.workspace ?? 'other-workspace'}\n[msg: ${m.id}]\n\n${m.content}`)
    .join('\n\n---\n\n');
  writeFileSync(
    path.join(dashboardsDir, filename),
    `${fm}\n${messages.length ? body : '*Aucun message.*'}\n`,
    'utf8'
  );
}

const cursorFile = (): string => path.join(stateDir, 'global-notif-cursor.json');

/** The persisted cursor for a reader, read straight from the shared file. */
function persistedMachineCursor(machineId = LOCAL, workspace = WORKSPACE): string | undefined {
  const raw = JSON.parse(readFileSync(cursorFile(), 'utf8'));
  return raw.lastMachineSeenAt?.[`${machineId}|${workspace}`];
}

beforeEach(async () => {
  testDir = mkdtempSync(path.join(os.tmpdir(), 'rsm-machine-cursor-'));
  dashboardsDir = path.join(testDir, 'shared-state', 'dashboards');
  mkdirSync(path.join(testDir, 'shared-state'), { recursive: true });
  stateDir = mkdtempSync(path.join(os.tmpdir(), 'rsm-machine-cursor-state-'));

  savedEnv = {};
  for (const key of WATCHED_ENV) savedEnv[key] = process.env[key];
  process.env.ROOSYNC_SHARED_PATH = path.join(testDir, 'shared-state');
  process.env.ROOSYNC_MACHINE_ID = LOCAL;
  process.env.ROOSYNC_WORKSPACE_ID = WORKSPACE;
  process.env.ROOSYNC_TRUSTED_CALLER_IDS = '';
  process.env.GLOBAL_NOTIF_STATE_DIR = stateDir;
  delete process.env.UNIFIED_STORE_DASHBOARD_READ_PG;
  delete process.env.UNIFIED_STORE_DUAL_WRITE;
  delete process.env.UNIFIED_STORE_PG_URL;
  delete process.env.UNIFIED_STORE_CHANNEL_READ_PG;
  delete process.env.UNIFIED_STORE_CHANNEL_PG_PRIMARY;
  delete process.env.APPEND_LOCK_ACQUIRE_BUDGET_MS;
  delete process.env.OPENAI_API_KEY;
  delete process.env.OPENAI_BASE_URL;
  delete process.env.EMBEDDING_API_KEY;
  delete process.env.EMBEDDING_API_BASE_URL;

  resetGlobalNotifQueueForTests();
  pgReadSpy.mockReset();
  pgReadSpy.mockResolvedValue(null); // the PG half does not serve — file half only
  getRetirementSpy.mockReset();
  getRetirementSpy.mockResolvedValue(null); // fail-open by default

  // A reader that has read before: the advance must move THIS value forward.
  await advanceMachineSeenCursor(LOCAL, WORKSPACE, SEED);
});

afterEach(() => {
  for (const key of WATCHED_ENV) {
    const value = savedEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(testDir, { recursive: true, force: true });
  rmSync(stateDir, { recursive: true, force: true });
});

const ownMachineMessages = (): SeedMessage[] => [
  { id: 'old', timestamp: '2026-10-20T10:30:00.000Z', content: '[INFO] déjà lu' },
  { id: 'newest', timestamp: NEWEST, content: '[ASK] le plus récent' },
];

describe('#5139 — own-machine read advances the machine cursor through handleRead', () => {
  it('section intercom → cursor = max message timestamp (not now)', async () => {
    seedMachineDashboard(`machine-${LOCAL}.md`, LAST_MODIFIED, ownMachineMessages());

    const result = await roosyncDashboard({ action: 'read', type: 'machine', section: 'intercom' }) as any;

    expect(result.success).toBe(true);
    expect(persistedMachineCursor()).toBe(NEWEST);
  });

  it('section all → cursor = max message timestamp', async () => {
    seedMachineDashboard(`machine-${LOCAL}.md`, LAST_MODIFIED, ownMachineMessages());

    const result = await roosyncDashboard({ action: 'read', type: 'machine', section: 'all' }) as any;

    expect(result.success).toBe(true);
    expect(persistedMachineCursor()).toBe(NEWEST);
  });

  it('absent section (defaults to all) → cursor = max message timestamp', async () => {
    seedMachineDashboard(`machine-${LOCAL}.md`, LAST_MODIFIED, ownMachineMessages());

    const result = await roosyncDashboard({ action: 'read', type: 'machine' }) as any;

    expect(result.success).toBe(true);
    expect(persistedMachineCursor()).toBe(NEWEST);
  });

  it('empty dashboard → cursor = lastModified (the seed), never "now"', async () => {
    seedMachineDashboard(`machine-${LOCAL}.md`, LAST_MODIFIED, []);

    const result = await roosyncDashboard({ action: 'read', type: 'machine', section: 'intercom' }) as any;

    expect(result.success).toBe(true);
    expect(persistedMachineCursor()).toBe(LAST_MODIFIED);
    // "now" is well past the fixture clock: the seed is proven distinct from it.
    expect(Date.parse(LAST_MODIFIED)).toBeLessThan(Date.now());
  });
});

describe('#5139 — reads that must NOT advance the machine cursor', () => {
  it('section status is a header glance, not the news → no advance', async () => {
    seedMachineDashboard(`machine-${LOCAL}.md`, LAST_MODIFIED, ownMachineMessages());

    const result = await roosyncDashboard({ action: 'read', type: 'machine', section: 'status' }) as any;

    expect(result.success).toBe(true);
    expect(persistedMachineCursor()).toBe(SEED);
  });

  it('reading ANOTHER machine’s dashboard never marks the reader’s own mail read', async () => {
    seedMachineDashboard(`machine-${OTHER_MACHINE}.md`, LAST_MODIFIED, [
      { id: 'o1', timestamp: NEWEST, machineId: OTHER_MACHINE, content: '[ASK] pour po-2024' },
    ]);

    const result = await roosyncDashboard({
      action: 'read', type: 'machine', machineId: OTHER_MACHINE, section: 'intercom',
    }) as any;

    expect(result.success).toBe(true);
    expect(persistedMachineCursor()).toBe(SEED);
    // No cursor is invented for the machine that was read, either.
    expect(persistedMachineCursor(OTHER_MACHINE)).toBeUndefined();
  });

  it('a failing read (dashboard introuvable) returns early → no advance', async () => {
    // No `machine-<local>.md` seeded: handleRead returns the early not-found error.
    const result = await roosyncDashboard({ action: 'read', type: 'machine', section: 'intercom' }) as any;

    expect(result.success).toBe(false);
    expect(String(result.message)).toContain('introuvable');
    expect(persistedMachineCursor()).toBe(SEED);
  });
});

describe('#5139 — readMachineIntercomMessages serves the canonical snapshot', () => {
  it('returns the intercom of the canonical machine-<id> dashboard', async () => {
    seedMachineDashboard(`machine-${LOCAL}.md`, LAST_MODIFIED, ownMachineMessages());

    const messages = await readMachineIntercomMessages(LOCAL);

    expect(messages).not.toBeNull();
    expect(messages).toHaveLength(2);
    expect(messages!.map(m => m.id)).toEqual(['old', 'newest']);
  });

  it('returns null when the machine dashboard does not exist', async () => {
    expect(await readMachineIntercomMessages(LOCAL)).toBeNull();
  });

  it('an alias-shaped machineId is never folded onto the canonical dashboard', async () => {
    seedMachineDashboard(`machine-${LOCAL}.md`, LAST_MODIFIED, ownMachineMessages());

    // `myia-po-2025 (1)` is a DriveFS alias key, not the reader's own id.
    expect(await readMachineIntercomMessages(`${LOCAL} (1)`)).toBeNull();
  });

  it('a DriveFS alias twin never feeds the notification read — even when read would serve it', async () => {
    // Only the twin exists (canonical file absent): the read TOOL serves it
    // under its #4439 label, but the notification snapshot stays canonical.
    seedMachineDashboard(`machine-${LOCAL} (1).md`, LAST_MODIFIED, ownMachineMessages());

    const read = await roosyncDashboard({ action: 'read', type: 'machine', section: 'intercom' }) as any;
    expect(read.success).toBe(true);
    expect(read.resolved_from_fork).toBe(`machine-${LOCAL} (1)`);

    expect(await readMachineIntercomMessages(LOCAL)).toBeNull();
  });

  it('a newer alias twin never leaks into the canonical snapshot', async () => {
    seedMachineDashboard(`machine-${LOCAL}.md`, LAST_MODIFIED, ownMachineMessages());
    seedMachineDashboard(`machine-${LOCAL} (1).md`, '2026-10-20T13:00:00.000Z', [
      { id: 'alias1', timestamp: '2026-10-20T13:00:00.000Z', content: '[ASK] écrit sous la clé alias' },
    ]);

    const messages = await readMachineIntercomMessages(LOCAL);

    expect(messages).not.toBeNull();
    expect(messages!.map(m => m.id)).toEqual(['old', 'newest']);
  });
});
