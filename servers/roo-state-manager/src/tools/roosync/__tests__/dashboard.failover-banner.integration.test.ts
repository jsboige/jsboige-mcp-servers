/**
 * #5106 (end to end) — when the cloud hub serves a condensation, it appends its
 * failover banner to the completion text. That banner was being persisted as the
 * dashboard's STATUS and as the CONDENSATION-SUMMARY message body. This drives a
 * real condensation through the cloud tier (mocked at the client boundary) with a
 * banner-appended answer, and proves:
 *   - the written dashboard carries NO banner (it is stripped before the write);
 *   - the real answer survives;
 *   - the served model lands as structured telemetry (#5106 b) — in the append
 *     diagnostic (`condeDiagnostic[].llm`) AND in the archive frontmatter.
 *
 * @module tools/roosync/__tests__/dashboard.failover-banner.integration
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, rm, readFile, readdir } from 'fs/promises';
import * as path from 'path';
import * as os from 'os';

const mockPrimaryCreate = vi.fn();
const mockGetPrimaryClient = vi.fn();
const mockFallbackCreate = vi.fn();
const mockGetFallbackClient = vi.fn();

vi.mock('@/services/openai', () => ({
  getChatOpenAIClient: () => mockGetPrimaryClient(),
  resetChatOpenAIClient: vi.fn(),
  getLLMModelId: () => 'test-primary-model',
  getFallbackChatOpenAIClient: () => mockGetFallbackClient(),
  getFallbackLLMModelId: () => 'claude-sonnet-5-5',
}));

import { roosyncDashboard, resetCondenseCircuitBreaker } from '../dashboard.js';

const EM = '—';
// A valid intercom summary (the four imposed sections).
const SUMMARY_BODY = `## Résumé des 3 messages archivés

### Thèmes principaux
- un thème réel des messages archivés

### Actions et résultats
- [DONE] test

### Décisions et métriques
- aucune

### États transverses
- aucun`;
// A valid status body (the status leg's own answer).
const STATUS_BODY = `## [ws] — État au 2026-12-05

### Résumé
- état réel du statut.`;
// The hub's failover banner — the TAIL of a completion it served with a substitute.
const BANNER = `\n\n**[claudish] Failover model active.** This condensation, and the requests that follow it, are not being served by the nominal model:\n\n- \`sonnet\` is being served by **GPT-6.1 Terra (po-2025)** (\`cx@gpt-6.1-terra\`) ${EM} the 1st fallback, roughly equivalent to the nominal model.\n\nThis is a cascade of budget substitutions, not an error ${EM} the nominal plan is exhausted or being conserved. Keep working; adjust your expectations to the model actually serving you.`;
// The model-identity preamble measured by web1 (05/12 03:52Z) BEFORE the summary.
const IDENTITY_PREAMBLE = `Je ne suis pas Claude. Je suis un assistant IA développé par Anthropic — plus précisément, je suis Claude, créé par Anthropic. Je réponds donc honnêtement : je suis Claude, modèle d'Anthropic.

---`;

interface CondenseDiag { outcome: string; llm?: { status?: { servedBy?: string; servedByProvider?: string }; summary?: { servedBy?: string } } }

describe('#5106 failover banner — end to end through the cloud tier', { timeout: 120000 }, () => {
  let tmpDir: string;

  beforeEach(async () => {
    process.env.CONDENSE_DETACHED = '0';
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'dashboard-failover-e2e-'));
    process.env.ROOSYNC_SHARED_PATH = tmpDir;
    process.env.ROOSYNC_MACHINE_ID = 'test-machine';
    process.env.ROOSYNC_WORKSPACE_ID = 'ws';
    process.env.DASHBOARD_CONDENSE_STATUS_MODE = 'always';
    delete process.env.CONDENSE_STATUS_CLOUD_FIRST;
    delete process.env.CONDENSE_SUMMARY_CLOUD_FIRST;
    delete process.env.OPENAI_BASE_URL;
    // Pin the OpenAI chat-completions route (the seat's .env may set `anthropic`),
    // so the cloud tier is mocked at `chat.completions.create`.
    delete process.env.FALLBACK_API_FORMAT;
    fallbackUnauthorizedToPrimary();
    // Cloud (both legs, cloud-first by default). Each answer carries the banner as
    // its tail; the SUMMARY also opens on the measured identity preamble.
    mockGetFallbackClient.mockReturnValue({ chat: { completions: { create: mockFallbackCreate } } });
    mockFallbackCreate.mockImplementation(async (req: { messages: Array<{ role: string; content: string }> }) => {
      const isSummary = req.messages.some(m => m.role === 'system' && m.content.includes('inter-agents'));
      const content = isSummary ? `${IDENTITY_PREAMBLE}\n\n${SUMMARY_BODY}${BANNER}` : `${STATUS_BODY}${BANNER}`;
      return { choices: [{ message: { content }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 10 } };
    });
    resetCondenseCircuitBreaker();
  });

  afterEach(async () => {
    delete process.env.DASHBOARD_CONDENSE_STATUS_MODE;
    delete process.env.ROOSYNC_SHARED_PATH;
    delete process.env.ROOSYNC_MACHINE_ID;
    delete process.env.ROOSYNC_WORKSPACE_ID;
    mockPrimaryCreate.mockReset();
    mockGetPrimaryClient.mockReset();
    mockFallbackCreate.mockReset();
    mockGetFallbackClient.mockReset();
    await rm(tmpDir, { recursive: true, force: true });
  });

  function fallbackUnauthorizedToPrimary(): void {
    mockGetPrimaryClient.mockReturnValue({ chat: { completions: { create: mockPrimaryCreate } } });
    mockPrimaryCreate.mockRejectedValue(Object.assign(new Error('401 Unauthorized'), { status: 401 }));
  }

  async function driveUntilCondensed(): Promise<CondenseDiag[]> {
    const filler = 'X'.repeat(3000);
    for (let i = 0; i < 25; i++) {
      const r = await roosyncDashboard({ action: 'append', type: 'workspace', content: `${filler} message-${i}` }) as
        { condensed?: boolean; condenseDiagnostic?: CondenseDiag[] };
      if (r.condensed) return r.condenseDiagnostic ?? [];
    }
    throw new Error('dashboard never condensed within 25 appends');
  }

  it('strips the banner and the identity preamble from the written dashboard, and stamps servedBy telemetry', async () => {
    await roosyncDashboard({ action: 'write', type: 'workspace', content: '# Init', createIfNotExists: true });
    const diags = await driveUntilCondensed();

    // 1. The live dashboard carries NO banner, in status or in the summary message.
    const md = await readFile(path.join(tmpDir, 'dashboards', 'workspace-ws.md'), 'utf8');
    expect(md).not.toMatch(/\[claudish\]/i);
    expect(md).not.toMatch(/Failover model active/i);
    expect(md).not.toMatch(/cascade of budget substitutions/i);
    // 2. No model-identity prose survives (arbitration 05/12 — the expanded (a)).
    expect(md).not.toMatch(/Je ne suis pas Claude/i);
    expect(md).not.toMatch(/développé par Anthropic/i);
    // 3. Both real answers survive the strips.
    expect(md).toContain('### Thèmes principaux');
    expect(md).toContain('un thème réel des messages archivés');
    expect(md).toContain('## [ws] — État au 2026-12-05');
    expect(md).toContain('état réel du statut.');
    // 4. The CONDENSATION-SUMMARY message opens on its heading — nothing before it.
    //    (The dashboard writer escapes a leading `## ` to `\#\# ` in message bodies
    //    by design, see dashboard-section-heading-escape; unescape before checking.)
    const summaryMsgIdx = md.indexOf('**CONDENSATION-SUMMARY**');
    expect(summaryMsgIdx).toBeGreaterThanOrEqual(0);
    const afterSummaryTag = md.slice(summaryMsgIdx).split('\n').slice(1).join('\n').trimStart()
      .replace(/^\\#\\# /gm, '## ');
    expect(afterSummaryTag.startsWith('## Résumé')).toBe(true);

    // 5. Structured telemetry on the append diagnostic (#5106 b).
    const withLlm = diags.find(d => d.llm?.status || d.llm?.summary);
    expect(withLlm).toBeTruthy();
    expect(withLlm!.llm!.status!.servedBy).toBe('GPT-6.1 Terra (po-2025)');
    expect(withLlm!.llm!.status!.servedByProvider).toBe('cx@gpt-6.1-terra');
    expect(withLlm!.llm!.summary!.servedBy).toBe('GPT-6.1 Terra (po-2025)');

    // 6. Structured telemetry survives on disk, in the success-path archive frontmatter.
    const archiveDir = path.join(tmpDir, 'dashboards', 'archive');
    const archives = (await readdir(archiveDir)).filter(f => f.startsWith('workspace-ws-') && !f.includes('fallback'));
    expect(archives.length).toBeGreaterThanOrEqual(1);
    const archive = await readFile(path.join(archiveDir, archives[0]), 'utf8');
    expect(archive).toContain('statusServedBy: GPT-6.1 Terra (po-2025)');
    expect(archive).toContain('summaryServedBy: GPT-6.1 Terra (po-2025)');
    // The archive's own copy of the messages/status carries no banner either.
    expect(archive).not.toMatch(/\[claudish\] Failover model active/i);
  });
});
