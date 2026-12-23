/**
 * #5148 — pinned dashboard blocks at the TOOL layer.
 *
 * The pinned store is replaced by an in-memory double here (same contract:
 * `fetchPinnedView` answers a `PinnedView`, `writePinnedBlock` appends a head
 * and enforces the caps), so the condensation harness can run a REAL
 * condensation pass and prove the round trip the issue asks for:
 *
 *   (t1) update section="pinned" writes the lane's block; read serves it FIRST
 *        (## Pinned above ## Status), byte for byte;
 *   (t2) a pinned block SURVIVES a real condensation byte for byte and the
 *        condensation never calls the pinned writer (WYSIWYG, not a copy);
 *   (t3) caps refuse, naming the numbers, nothing written;
 *   (t4) content='' removes the block (trace retained by the store);
 *   (t5) mode != replace is refused (a block is a declaration, not a log);
 *   (t6) the PINNED tag is reserved on append (no phantom block);
 *   (t7) a pinned read is never served partial (PG gap) — and 'all' keeps the
 *        historical shape while naming the outage.
 *
 * @module tools/roosync/__tests__/dashboard-pinned
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, rm, readFile } from 'fs/promises';
import * as path from 'path';
import * as os from 'os';

const {
  mockFetchPinnedView,
  mockWritePinnedBlock,
  mockPinnedCaps,
  mockRecordRooSyncActivityAsync,
} = vi.hoisted(() => ({
  mockFetchPinnedView: vi.fn(),
  mockWritePinnedBlock: vi.fn(),
  mockPinnedCaps: vi.fn(),
  mockRecordRooSyncActivityAsync: vi.fn(),
}));

vi.mock('@/services/unified-store/roosync-dashboard-pinned.js', async (importOriginal) => {
  const actual = await importOriginal<any>();
  return {
    ...actual,
    fetchPinnedView: mockFetchPinnedView,
    writePinnedBlock: mockWritePinnedBlock,
    pinnedCaps: mockPinnedCaps,
  };
});

const mockPrimaryCreate = vi.fn();
const mockGetPrimaryClient = vi.fn();

vi.mock('@/services/openai', () => ({
  getChatOpenAIClient: () => mockGetPrimaryClient(),
  resetChatOpenAIClient: vi.fn(),
  getLLMModelId: () => 'test-primary-model',
  getFallbackChatOpenAIClient: () => null,
  getFallbackLLMModelId: () => 'test-fallback-model',
}));

vi.mock('../heartbeat-activity.js', () => ({
  recordRooSyncActivityAsync: mockRecordRooSyncActivityAsync,
}));

import { roosyncDashboard, resetCondenseCircuitBreaker } from '../dashboard.js';
import { toPinnedView } from '@/services/unified-store/roosync-dashboard-pinned.js';

const testTmpBase = path.join(os.tmpdir(), 'dashboard-pinned-');

const DEFAULT_CAPS = { maxBlockBytes: 2048, maxDashboardBytes: 65536, staleDays: 7 };

interface Lane {
  machine: string;
  workspace: string;
  content: string;
  updatedAt: string;
  id: number;
}

let lanes: Map<string, Lane>;
let nextId: number;
let gap: 'no-url' | 'timeout' | 'error' | null;
let caps: { maxBlockBytes: number; maxDashboardBytes: number; staleDays: number };
let absentOnce: boolean;

function heads() {
  return [...lanes.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([lane, l]) => ({
      id: l.id,
      message_id: `${lane}:pinned-test`,
      author_machine: l.machine,
      author_workspace: l.workspace,
      content: l.content,
      tags: ['PINNED'],
      created_at: l.updatedAt,
    }));
}

function totalBytes(): number {
  return [...lanes.values()].reduce((sum, l) => sum + Buffer.byteLength(l.content, 'utf8'), 0);
}

describe('#5148 pinned dashboard blocks', { timeout: 60000 }, () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(testTmpBase);
    process.env.ROOSYNC_SHARED_PATH = tmpDir;
    process.env.ROOSYNC_MACHINE_ID = 'test-machine';
    process.env.ROOSYNC_WORKSPACE_ID = 'test-workspace';
    process.env.CONDENSE_DETACHED = '0';
    process.env.DASHBOARD_CONDENSE_STATUS_MODE = 'always';
    delete process.env.OPENAI_API_KEY;
    delete process.env.OPENAI_BASE_URL;
    delete process.env.OPENAI_CHAT_MODEL_ID;

    lanes = new Map();
    nextId = 1;
    gap = null;
    caps = { ...DEFAULT_CAPS };
    absentOnce = false;

    mockGetPrimaryClient.mockReset();
    mockPrimaryCreate.mockReset();
    mockRecordRooSyncActivityAsync.mockReset();
    resetCondenseCircuitBreaker();

    mockPinnedCaps.mockImplementation(() => caps);
    mockFetchPinnedView.mockImplementation(async (_key: string, c: typeof caps) => {
      if (gap) return { blocks: [], dashboardBytes: 0, caps: c, gap };
      return toPinnedView(heads(), c);
    });
    mockWritePinnedBlock.mockImplementation(async (args: any) => {
      if (absentOnce) {
        absentOnce = false;
        return { ok: false, reason: 'dashboard-absent', detail: 'aucune ligne PG', heads: null };
      }
      const lane = `${args.machine}:${args.workspace}`;
      const bytes = Buffer.byteLength(args.content, 'utf8');
      const prev = lanes.get(lane);
      if (prev && prev.content === args.content) {
        return { ok: true, reason: 'unchanged', blockBytes: bytes, dashboardBytes: totalBytes(), heads: heads() };
      }
      const prevBytes = prev ? Buffer.byteLength(prev.content, 'utf8') : 0;
      const laneCap = Math.max(args.caps.maxBlockBytes, prevBytes);
      if (bytes > laneCap) {
        return {
          ok: false,
          reason: 'cap-block',
          detail: `bloc ${bytes} octets > limite ${laneCap} (ROOSYNC_PINNED_BLOCK_MAX_BYTES)`,
          blockBytes: bytes,
          dashboardBytes: totalBytes(),
          heads: heads(),
        };
      }
      const otherBytes = totalBytes() - prevBytes;
      if (otherBytes + bytes > args.caps.maxDashboardBytes) {
        return {
          ok: false,
          reason: 'cap-dashboard',
          detail: `total ${otherBytes + bytes} octets > limite ${args.caps.maxDashboardBytes} (ROOSYNC_PINNED_DASHBOARD_MAX_BYTES)`,
          blockBytes: bytes,
          dashboardBytes: totalBytes(),
          heads: heads(),
        };
      }
      lanes.set(lane, {
        machine: args.machine,
        workspace: args.workspace,
        content: args.content,
        updatedAt: new Date().toISOString(),
        id: nextId++,
      });
      return { ok: true, reason: 'written', blockBytes: bytes, dashboardBytes: totalBytes(), heads: heads() };
    });
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
    delete process.env.ROOSYNC_SHARED_PATH;
    delete process.env.ROOSYNC_MACHINE_ID;
    delete process.env.ROOSYNC_WORKSPACE_ID;
    delete process.env.CONDENSE_DETACHED;
    delete process.env.DASHBOARD_CONDENSE_STATUS_MODE;
  });

  const block = '## Ma lane (test-machine)\n\n- point A\n- point B\n';

  async function createDashboard(type: 'global' | 'workspace' = 'global') {
    const r = await roosyncDashboard({ action: 'update', type, section: 'status', content: '# Statut' });
    expect(r.success).toBe(true);
  }

  // ─── (t1) write + read, pinned first ─────────────────────────────

  it('(t1) update section="pinned" écrit le bloc ; read le sert AVANT ## Status, octet pour octet', async () => {
    await createDashboard();

    const upd = await roosyncDashboard({ action: 'update', type: 'global', section: 'pinned', content: block });
    expect(upd.success).toBe(true);
    expect(upd.message).toContain('écrit');
    expect(upd.pinnedUpdate).toMatchObject({ reason: 'written', blockBytes: Buffer.byteLength(block, 'utf8') });
    expect(upd.pinnedCount).toBe(1);
    expect(mockRecordRooSyncActivityAsync).toHaveBeenCalledWith(
      'dashboard-write',
      expect.objectContaining({ key: 'global', action: 'update', section: 'pinned' })
    );

    const read = await roosyncDashboard({ action: 'read', type: 'global', section: 'pinned' });
    expect(read.success).toBe(true);
    expect(read.pinnedCount).toBe(1);
    expect(read.pinned![0].lane).toBe('test-machine:test-workspace');
    expect(read.markdownContent).toContain('## Pinned');
    expect(read.markdownContent).toContain(block);

    const all = await roosyncDashboard({ action: 'read', type: 'global', section: 'all' });
    const md = all.markdownContent ?? '';
    expect(md.indexOf('## Pinned')).toBeGreaterThanOrEqual(0);
    expect(md.indexOf('## Pinned')).toBeLessThan(md.indexOf('## Status'));
    expect(md).toContain(block); // no summary; the heading escape only prefixes a backslash
  });

  it('re-poster le même bloc → « inchangé », aucune nouvelle écriture', async () => {
    await createDashboard();
    await roosyncDashboard({ action: 'update', type: 'global', section: 'pinned', content: block });
    const again = await roosyncDashboard({ action: 'update', type: 'global', section: 'pinned', content: block });
    expect(again.success).toBe(true);
    expect(again.message).toContain('inchangé');
    expect(mockWritePinnedBlock).toHaveBeenCalledTimes(2); // both calls; the store answered unchanged
    expect(again.pinnedUpdate?.reason).toBe('unchanged');
  });

  it('#5236 — bloc épinglé sans author sur le tableau d\'une autre lane : la lane est le siège, pas le workspace cible', async () => {
    await createDashboard();
    const upd = await roosyncDashboard({
      action: 'update',
      type: 'workspace',
      workspace: 'pin-create',
      section: 'pinned',
      content: block,
    });
    expect(upd.success).toBe(true);
    // L'ancienne ligne rangeait le bloc sous test-machine:pin-create (le workspace cible).
    expect([...lanes.keys()]).toEqual(['test-machine:test-workspace']);
  });

  it('dashboard absent en PG → le handler le crée (createIfNotExists) puis réessaie le bloc', async () => {
    absentOnce = true;
    const upd = await roosyncDashboard({
      action: 'update',
      type: 'workspace',
      workspace: 'pin-create',
      section: 'pinned',
      content: block,
    });
    expect(upd.success).toBe(true);
    expect(upd.message).toContain('écrit');
    const file = await readFile(path.join(tmpDir, 'dashboards', 'workspace-pin-create.md'), 'utf8');
    expect(file).toContain('Dashboard');
    expect(mockWritePinnedBlock).toHaveBeenCalledTimes(2); // absent, then written
  });

  it('fichier présent mais ligne PG absente : le second refus NOMME le remède (ms#2097, po-2027)', async () => {
    await createDashboard();
    mockWritePinnedBlock.mockImplementation(async () => (
      { ok: false, reason: 'dashboard-absent', detail: 'aucune ligne PG', heads: null }
    ));
    const upd = await roosyncDashboard({ action: 'update', type: 'global', section: 'pinned', content: block });
    expect(upd.success).toBe(false);
    expect(upd.message).toContain('existe sur ce siège mais PostgreSQL n\'en a pas la ligne');
    expect(upd.message).toContain('update section:"status"');
    expect(mockWritePinnedBlock).toHaveBeenCalledTimes(2); // retried once, then named
  });

  // ─── (t2) byte-for-byte survival through a REAL condensation ─────

  it('(t2) le bloc épinglé survit à une condensation réelle OCTET POUR OCTET (et la passe ne l’écrit jamais)', async () => {
    mockGetPrimaryClient.mockReturnValue({
      chat: { completions: { create: mockPrimaryCreate } },
    });
    mockPrimaryCreate.mockResolvedValue({
      choices: [{ message: { content: '## Statut condensé\n\n- résumé durable' } }],
    });

    await createDashboard();
    const upd = await roosyncDashboard({ action: 'update', type: 'global', section: 'pinned', content: block });
    expect(upd.success).toBe(true);
    const writesBefore = mockWritePinnedBlock.mock.calls.length;

    // Drive a real condensation: 20 × 3 KB appends cross the 92 % threshold.
    const filler = 'X'.repeat(3000);
    let condensed = false;
    for (let i = 0; i < 20 && !condensed; i++) {
      const r = await roosyncDashboard({ action: 'append', type: 'global', content: `${filler} message-${i}` });
      condensed = (r as any).condensed === true;
    }
    expect(condensed).toBe(true);

    // The declaration is untouched, byte for byte (a copy or a reserialization
    // would show up here), and the condensation never called the pinned writer.
    expect(lanes.get('test-machine:test-workspace')!.content).toBe(block);
    expect(mockWritePinnedBlock.mock.calls.length).toBe(writesBefore);

    // And the read still serves it first, verbatim.
    const all = await roosyncDashboard({ action: 'read', type: 'global', section: 'all' });
    const md = all.markdownContent ?? '';
    expect(md).toContain(block);
    expect(md.indexOf('## Pinned')).toBeLessThan(md.indexOf('## Status'));
    expect(all.pinnedCount).toBe(1);
  });

  // ─── (t3) caps ───────────────────────────────────────────────────

  it('(t3) bloc trop gros → REFUSÉ, les chiffres sont nommés, rien n’est écrit', async () => {
    await createDashboard();
    const tooBig = 'x'.repeat(2049);
    const r = await roosyncDashboard({ action: 'update', type: 'global', section: 'pinned', content: tooBig });
    expect(r.success).toBe(false);
    expect(r.message).toContain('REFUSÉ');
    expect(r.message).toContain('2049 octets > limite 2048');
    expect(r.pinnedUpdate?.reason).toBe('cap-block');
    expect(lanes.size).toBe(0);
  });

  it('(t3b) total des blocs au-delà du budget → REFUSÉ (cap-dashboard)', async () => {
    await createDashboard();
    caps = { ...DEFAULT_CAPS, maxDashboardBytes: 100 };
    // Another lane's block already occupies 80 bytes — seeded, because writing
    // another machine's block passes assertStampsMachine (trusted-caller gate).
    lanes.set('other-machine:w', {
      machine: 'other-machine',
      workspace: 'w',
      content: 'y'.repeat(80),
      updatedAt: new Date().toISOString(),
      id: nextId++,
    });
    const r = await roosyncDashboard({ action: 'update', type: 'global', section: 'pinned', content: 'z'.repeat(80) });
    expect(r.success).toBe(false);
    expect(r.pinnedUpdate?.reason).toBe('cap-dashboard');
    expect(r.message).toContain('160 octets > limite 100');
  });

  // ─── (t4) removal ────────────────────────────────────────────────

  it('(t4) content="" retire le bloc ; la lecture suivante n’en montre aucun', async () => {
    await createDashboard();
    await roosyncDashboard({ action: 'update', type: 'global', section: 'pinned', content: block });

    const removed = await roosyncDashboard({ action: 'update', type: 'global', section: 'pinned', content: '' });
    expect(removed.success).toBe(true);
    expect(removed.message).toContain('retiré');

    const read = await roosyncDashboard({ action: 'read', type: 'global', section: 'pinned' });
    expect(read.pinnedCount).toBe(0);
    expect(read.markdownContent).toContain('Aucun bloc épinglé');
  });

  // ─── (t5) mode ───────────────────────────────────────────────────

  it('(t5) mode append/prepend refusé : un bloc se remplace en entier', async () => {
    await createDashboard();
    const r = await roosyncDashboard({
      action: 'update',
      type: 'global',
      section: 'pinned',
      content: block,
      mode: 'append',
    });
    expect(r.success).toBe(false);
    expect(r.message).toContain('EN ENTIER');
    expect(mockWritePinnedBlock).not.toHaveBeenCalled();
  });

  it('content undefined refusé (une chaîne vide, elle, est un retrait)', async () => {
    await expect(
      roosyncDashboard({ action: 'update', type: 'global', section: 'pinned' })
    ).rejects.toThrow(/content est requis pour action=update/);
  });

  // ─── (t6) reserved tag ───────────────────────────────────────────

  it.each([['PINNED'], ['pinned'], ['[PINNED]'], ['[pinned]']])(
    '(t6) append refuse le tag réservé %s — pas de bloc fantôme',
    async (tag) => {
      await createDashboard();
      await expect(
        roosyncDashboard({ action: 'append', type: 'global', content: 'message', tags: [tag] })
      ).rejects.toThrow(/PINNED est réservé/);
    }
  );

  // ─── (t7) never partial ──────────────────────────────────────────

  it('(t7) PG muet : section="pinned" répond success:false avec pinnedWindow, jamais une liste vide', async () => {
    await createDashboard();
    gap = 'timeout';
    const r = await roosyncDashboard({ action: 'read', type: 'global', section: 'pinned' });
    expect(r.success).toBe(false);
    expect(r.pinnedWindow).toBe('timeout');
    expect(r.pinned).toBeUndefined();
    expect(r.message).toContain('NON SERVIE');
  });

  it('(t7b) PG muet sur section="all" : la forme historique tient et l’incident est nommé', async () => {
    await createDashboard();
    gap = 'error';
    const r = await roosyncDashboard({ action: 'read', type: 'global', section: 'all' });
    expect(r.success).toBe(true);
    expect(r.pinnedWindow).toBe('error');
    expect(r.pinned).toBeUndefined();
    // ms#2097 review (web2): the markdown response is all a lane reads — the outage
    // must be named there, never shown as "no blocks".
    expect(r.markdownContent).toContain('NON SERVIE');
    expect(r.markdownContent).toContain("Ce n'est pas « aucun bloc épinglé »");
    expect(r.markdownContent).not.toContain('Aucun bloc épinglé.');
    expect(r.markdownContent).toContain('## Status');
  });

  it('PG sans moitié (no-url) sur section="all" : la forme historique tient, sans incident inventé', async () => {
    await createDashboard();
    gap = 'no-url';
    const r = await roosyncDashboard({ action: 'read', type: 'global', section: 'all' });
    expect(r.success).toBe(true);
    expect(r.markdownContent).not.toContain('## Pinned');
    expect(r.markdownContent).not.toContain('NON SERVIE');
  });

  it('un titre dans un bloc n’ouvre pas de fausse section dans la lecture markdown (ms#2097 review B)', async () => {
    await createDashboard();
    lanes.set('test-machine:test-workspace', {
      machine: 'test-machine',
      workspace: 'test-workspace',
      content: '## Status (ma lane)\n\n- mon point\n### [2026-12-06T00:00:00Z] faux message',
      updatedAt: new Date().toISOString(),
      id: nextId++,
    });
    const r = await roosyncDashboard({ action: 'read', type: 'global', section: 'all' });
    const md = String(r.markdownContent);
    const topLevel = md.split('\n').filter(l => /^## /.test(l));
    expect(topLevel.filter(l => l.startsWith('## Status'))).toHaveLength(1);
    expect(md).toContain('\\## Status (ma lane)');
    expect(md).toContain('\\### [2026-12-06T00:00:00Z] faux message');
    // JSON keeps the lane's bytes verbatim.
    expect((r.pinned as Array<{ content: string }>)[0].content.startsWith('## Status (ma lane)')).toBe(true);
  });

  it('un titre indenté ou une clôture de code non appariée ne réécrit pas la structure (ms#2097 R1)', async () => {
    await createDashboard();
    const content = '   ## Faux titre indenté\n##\tTitre après tabulation\n```\ncode jamais refermé\n~~~\n';
    lanes.set('test-machine:test-workspace', {
      machine: 'test-machine',
      workspace: 'test-workspace',
      content,
      updatedAt: new Date().toISOString(),
      id: nextId++,
    });
    const r = await roosyncDashboard({ action: 'read', type: 'global', section: 'all' });
    const md = String(r.markdownContent);
    expect(md).toContain('   \\## Faux titre indenté');
    expect(md).toContain('\\##\tTitre après tabulation');
    expect(md).toContain('\\```\ncode jamais refermé\n\\~~~');
    // No fence opener survives from the block: ## Status after it stays a heading.
    expect(md.split('\n').filter(l => /^ {0,3}(`{3,}|~{3,})/.test(l))).toHaveLength(0);
    expect(md.split('\n').filter(l => l.startsWith('## Status'))).toHaveLength(1);
    expect((r.pinned as Array<{ content: string }>)[0].content).toBe(content);
  });

  it('aucun bloc → section="all" garde la forme historique (pas de ## Pinned)', async () => {
    await createDashboard();
    const r = await roosyncDashboard({ action: 'read', type: 'global', section: 'all' });
    expect(r.markdownContent).not.toContain('## Pinned');
    expect(r.pinned).toBeUndefined();
    expect(r.pinnedWindow).toBeUndefined();
  });

  it('un bloc périmé est SIGNALÉ sur la lecture, jamais supprimé', async () => {
    await createDashboard();
    lanes.set('test-machine:test-workspace', {
      machine: 'test-machine',
      workspace: 'test-workspace',
      content: block,
      updatedAt: new Date(Date.now() - 30 * 86_400_000).toISOString(),
      id: nextId++,
    });
    const r = await roosyncDashboard({ action: 'read', type: 'global', section: 'pinned' });
    expect(r.pinnedCount).toBe(1);
    expect(r.markdownContent).toContain('périmé');
    expect(lanes.size).toBe(1); // nothing deleted
  });

  // ─── #5057 — plain read of global: index + own block; update: own block ──

  it('#5057 — read global section="all" : index de tous les blocs + le bloc de l’appelant seul', async () => {
    await createDashboard();
    const other = '**Q-other-1** (2 j) — question secrète de l’autre lane\nsuite CONFIDENTIELLE\n';
    lanes.set('other-machine:w', {
      machine: 'other-machine',
      workspace: 'w',
      content: other,
      updatedAt: new Date(Date.now() - 2 * 86_400_000).toISOString(),
      id: nextId++,
    });
    await roosyncDashboard({ action: 'update', type: 'global', section: 'pinned', content: '**Q-mine** (0 j) — ma question\n' });

    const all = await roosyncDashboard({ action: 'read', type: 'global', section: 'all' });
    expect((all.pinned ?? []).map(b => b.lane)).toEqual(['test-machine:test-workspace']);
    expect(all.pinnedCount).toBe(2);
    const index = all.pinnedIndex ?? [];
    expect(index.map(e => e.lane)).toEqual(['other-machine:w', 'test-machine:test-workspace']);
    expect(index[0]).toMatchObject({ questions: 1, bytes: Buffer.byteLength(other, 'utf8') });
    expect(index[1].questions).toBe(1);
    expect(JSON.stringify(all)).not.toContain('CONFIDENTIEL');
    const md = String(all.markdownContent);
    expect(md).toContain('other-machine:w');
    expect(md).not.toContain('CONFIDENTIEL');
    expect(md).toContain('**Q-mine**');
    expect(md).toContain('section:"pinned"');

    const full = await roosyncDashboard({ action: 'read', type: 'global', section: 'pinned' });
    expect((full.pinned ?? []).map(b => b.lane)).toEqual(['other-machine:w', 'test-machine:test-workspace']);
    expect(full.pinnedIndex).toBeUndefined();
    expect(JSON.stringify(full)).toContain('CONFIDENTIEL');
  });

  it('#5057 — update ne renvoie que le bloc de l’appelant et les totaux', async () => {
    await createDashboard();
    lanes.set('other-machine:w', {
      machine: 'other-machine',
      workspace: 'w',
      content: 'bloc voisin CONFIDENTIEL',
      updatedAt: new Date().toISOString(),
      id: nextId++,
    });
    const upd = await roosyncDashboard({ action: 'update', type: 'global', section: 'pinned', content: block });
    expect(upd.success).toBe(true);
    expect((upd.pinned ?? []).map(b => b.lane)).toEqual(['test-machine:test-workspace']);
    expect(upd.pinnedCount).toBe(2);
    expect(JSON.stringify(upd)).not.toContain('CONFIDENTIEL');
  });

  it('#5057 — read global section="all" sans bloc appelant : index seul, pas de contenu d’autrui', async () => {
    await createDashboard();
    lanes.set('other-machine:w', {
      machine: 'other-machine',
      workspace: 'w',
      content: '**Q-x** question\n',
      updatedAt: new Date().toISOString(),
      id: nextId++,
    });
    const all = await roosyncDashboard({ action: 'read', type: 'global', section: 'all' });
    expect(all.pinned).toEqual([]);
    expect(all.pinnedCount).toBe(1);
    expect(all.pinnedIndex).toHaveLength(1);
    expect(all.pinnedIndex![0].questions).toBe(1);
    expect(all.markdownContent).toContain('pas de bloc épinglé');
    expect(all.markdownContent).not.toContain('**Q-x** question');
  });

  it('#5057 — un autre tableau (workspace) garde la liste complète des blocs', async () => {
    await createDashboard('workspace');
    lanes.set('other-machine:test-workspace', {
      machine: 'other-machine',
      workspace: 'test-workspace',
      content: 'bloc voisin',
      updatedAt: new Date().toISOString(),
      id: nextId++,
    });
    const all = await roosyncDashboard({ action: 'read', type: 'workspace', section: 'all' });
    expect((all.pinned ?? []).map(b => b.lane)).toEqual(['other-machine:test-workspace']);
    expect(all.pinnedIndex).toBeUndefined();
  });
});
