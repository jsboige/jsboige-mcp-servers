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
// #5106 R3 — the hub's "Nominal model restored" notice: the failover block's shape
// with its own opening line and role bullet (measured 33× on the fleet since 01/12).
const RESTORED_NOTICE = `\n\n**[claudish] Nominal model restored.** One or more roles are back on their nominal model after a budget failover:\n\n- \`sonnet\` is **back on the nominal Sonnet model** after serving as DeepSeek Flash PAYG (the 4th fallback). The context you inherit was built under a weaker model (DeepSeek Flash PAYG) ${EM} resume your normal working scope: you can take on tasks you deferred under the substitute.\n\nThis is a cascade of budget substitutions, not an error ${EM} the nominal plan is exhausted or being conserved. Keep working; adjust your expectations to the model actually serving you.`;
// The model-identity preamble measured by web1 (05/12 03:52Z) BEFORE the summary.
const IDENTITY_PREAMBLE = `Je ne suis pas Claude. Je suis un assistant IA développé par Anthropic — plus précisément, je suis Claude, créé par Anthropic. Je réponds donc honnêtement : je suis Claude, modèle d'Anthropic.

---`;
// A four-section summary OVER the 5 KB summary cap: the generating leg's answer is
// valid, so the pass reaches the summary SIZE GUARD (`condenseTextIfTooLarge` — a
// SECOND LLM call on the summary leg) with it.
const OVERSIZED_SUMMARY = `## Résumé des 3 messages archivés

### Thèmes principaux
${Array.from({ length: 60 }, (_, i) => `- thème ${i} : synthèse factuelle d'une décision réelle des messages archivés, avec la machine et la date.`).join('\n')}

### Actions et résultats
- [DONE] test

### Décisions et métriques
- aucune

### États transverses
- aucun`;
// System prompt of the summary size guard's own call (the countable contract #4872,
// or the historical instruction) — tells it apart from both generating legs.
const SIZE_GUARD_PROMPT = /Raccourcis le texte suivant|Condense le texte sous \d+ Ko/;

interface CondenseDiag { outcome: string; llm?: { status?: { servedBy?: string; servedByProvider?: string; fallbackReason?: string }; summary?: { servedBy?: string; fallbackReason?: string } } }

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

  // The CONDENSATION-SUMMARY message body as persisted. (The dashboard writer escapes
  // a leading `## ` to `\#\# ` in message bodies by design, see
  // dashboard-section-heading-escape; unescape before checking.)
  function summaryMessageBody(md: string): string {
    const idx = md.indexOf('**CONDENSATION-SUMMARY**');
    expect(idx).toBeGreaterThanOrEqual(0);
    return md.slice(idx).split('\n').slice(1).join('\n').trimStart().replace(/^\\#\\# /gm, '## ');
  }

  // #4872 switch hermeticity for the size-guard tests: the guard's two switches are
  // pinned to their defaults (a seat .env may cut them). Returns the restore.
  function pinGuardSwitches(): () => void {
    const savedTighterPass = process.env.CONDENSE_TIGHTER_PASS;
    const savedCorrectivePasses = process.env.CONDENSE_GUARD_CORRECTIVE_PASSES;
    process.env.CONDENSE_TIGHTER_PASS = '1';
    process.env.CONDENSE_GUARD_CORRECTIVE_PASSES = '2';
    return () => {
      if (savedTighterPass === undefined) delete process.env.CONDENSE_TIGHTER_PASS;
      else process.env.CONDENSE_TIGHTER_PASS = savedTighterPass;
      if (savedCorrectivePasses === undefined) delete process.env.CONDENSE_GUARD_CORRECTIVE_PASSES;
      else process.env.CONDENSE_GUARD_CORRECTIVE_PASSES = savedCorrectivePasses;
    };
  }

  // The cloud tier answers from the SYSTEM prompt it is handed: the summary
  // generating leg (`inter-agents`), the summary size guard (SIZE_GUARD_PROMPT), or
  // the status leg.
  function mockCloud(answerFor: (systemPrompt: string) => string): void {
    mockFallbackCreate.mockImplementation(async (req: { messages: Array<{ role: string; content: string }> }) => {
      const system = req.messages.find(m => m.role === 'system')?.content ?? '';
      return { choices: [{ message: { content: answerFor(system) }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 10 } };
    });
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

    // 7. #5166 — the CONDENSATION notice NAMES the model that answered. It says
    //    who SERVED the call (read from the banner), not the role that was
    //    requested: `claude-sonnet-5-5` is the cloud tier's model id in this
    //    harness, and naming it would repeat the constat (vllm#651) — « via
    //    cloud » read as a cloud synthesis when the answer came from elsewhere.
    const noticeIdx = md.indexOf('**CONDENSATION**');
    expect(noticeIdx).toBeGreaterThanOrEqual(0);
    const notice = md.slice(noticeIdx, noticeIdx + 1500);
    expect(notice).toContain('servi par GPT-6.1 Terra (po-2025)');
    expect(notice).not.toContain('servi par claude-sonnet-5-5');
    // The route marker is untouched: the name is added after it, never in its place.
    expect(notice).toContain('via cloud (cloud-first #4434)');
  });

  // #5106 R3: the "Nominal model restored" notice (measured 11× as a status tail)
  // follows the same rule as the failover banner.
  it.each([
    ['failover banner', BANNER, /\[claudish\] Failover model active/i],
    ['"Nominal model restored" notice', RESTORED_NOTICE, /\[claudish\] Nominal model restored/i],
  ])('does not re-archive a %s the PREVIOUS status already carries (first condensation after deploy — criterion (a))', async (_label, notice, opening) => {
    // A standing status that carries the hub's notice, as real statuses did
    // before this fix shipped. The first condensation after deploy must NOT copy
    // it into the archive's "Statut avant condensation" section: criterion (a) of
    // #5106 is grep -l "Failover model active" over 48 h of archives = 0, and the
    // first window would otherwise fail from the start (review ai-01 07/12).
    await roosyncDashboard({ action: 'write', type: 'workspace', content: `# Init${notice}`, createIfNotExists: true });
    // Sanity: the notice is genuinely on disk in the standing status before we condense.
    const seeded = await readFile(path.join(tmpDir, 'dashboards', 'workspace-ws.md'), 'utf8');
    expect(seeded).toMatch(opening);

    await driveUntilCondensed();

    const archiveDir = path.join(tmpDir, 'dashboards', 'archive');
    const archives = (await readdir(archiveDir)).filter(f => f.startsWith('workspace-ws-'));
    expect(archives.length).toBeGreaterThanOrEqual(1);
    // Every archived copy of the previous status is notice-free (success or fallback path).
    for (const name of archives) {
      const archive = await readFile(path.join(archiveDir, name), 'utf8');
      expect(archive, name).not.toMatch(opening);
    }
  });

  it('R3 — the FALLBACK archive path (LLM unavailable) copies no notice from the previous status either', async () => {
    // Both archive writers strip the previous status on their own (success path
    // and truncation fallback): drive the fallback one explicitly.
    await roosyncDashboard({ action: 'write', type: 'workspace', content: `# Init${BANNER}${RESTORED_NOTICE}`, createIfNotExists: true });
    // A non-retried client error on the cloud tier, the primary being 401: no leg
    // converges, the pass falls back to truncation.
    mockFallbackCreate.mockRejectedValue(Object.assign(new Error('400 Bad Request'), { status: 400 }));
    await driveUntilCondensed();

    const archiveDir = path.join(tmpDir, 'dashboards', 'archive');
    const fallbacks = (await readdir(archiveDir)).filter(f => f.startsWith('workspace-ws-') && f.includes('fallback'));
    expect(fallbacks.length).toBeGreaterThanOrEqual(1); // the fallback path genuinely ran
    for (const name of fallbacks) {
      const archive = await readFile(path.join(archiveDir, name), 'utf8');
      expect(archive, name).not.toMatch(/\[claudish\]/i);
    }
  });

  it('strips a preamble and a banner written afresh by the summary SIZE GUARD (its own LLM call)', async () => {
    // Review of the first cut: the summary size guard (`condenseTextIfTooLarge`) is a
    // SECOND LLM call on the summary leg, and its answer was only stripped of the
    // banner — a model answering that prompt could write a fresh identity preamble
    // and it was persisted as the head of the CONDENSATION-SUMMARY message.
    const restore = pinGuardSwitches();
    try {
      // The guard's own answer: a valid four-section body under the cap — the only
      // text carrying this marker, so its presence proves the guard's answer is the
      // one that was persisted.
      const GUARD_SUMMARY = `## Résumé des 3 messages archivés

### Thèmes principaux
- corps condensé par le garde de taille

### Actions et résultats
- [DONE] test

### Décisions et métriques
- aucune

### États transverses
- aucun`;
      expect(Buffer.byteLength(OVERSIZED_SUMMARY, 'utf8')).toBeGreaterThan(5 * 1024);
      expect(Buffer.byteLength(`${IDENTITY_PREAMBLE}\n\n${GUARD_SUMMARY}${BANNER}`, 'utf8')).toBeLessThanOrEqual(5 * 1024);
      mockCloud(system => {
        if (system.includes('inter-agents')) return OVERSIZED_SUMMARY; // the GENERATING leg
        // The summary size guard's call — a preamble AND a banner before/after the body.
        if (SIZE_GUARD_PROMPT.test(system)) return `${IDENTITY_PREAMBLE}\n\n${GUARD_SUMMARY}${BANNER}`;
        return `${STATUS_BODY}${BANNER}`;
      });
      await roosyncDashboard({ action: 'write', type: 'workspace', content: '# Init', createIfNotExists: true });
      const diags = await driveUntilCondensed();
      const md = await readFile(path.join(tmpDir, 'dashboards', 'workspace-ws.md'), 'utf8');

      // 1. The guard DID answer, and its answer is the persisted summary.
      expect(md).toContain('- corps condensé par le garde de taille');
      expect(md).not.toContain('thème 59 :');
      // 2. Its banner and its fresh identity preamble are both gone.
      expect(md).not.toMatch(/\[claudish\]/i);
      expect(md).not.toMatch(/Failover model active/i);
      expect(md).not.toMatch(/Je ne suis pas Claude/i);
      expect(md).not.toMatch(/développé par Anthropic/i);
      // 3. The CONDENSATION-SUMMARY message opens on its heading — nothing before it.
      expect(summaryMessageBody(md).startsWith('## Résumé')).toBe(true);
      // 4. The guard's banner fed the leg's telemetry (the generating leg carried none).
      const withLlm = diags.find(d => d.llm?.summary);
      expect(withLlm).toBeTruthy();
      expect(withLlm!.llm!.summary!.servedBy).toBe('GPT-6.1 Terra (po-2025)');
    } finally {
      restore();
    }
  });

  it('keeps the size floor’s own omission marker at the head of the summary (it is not a preamble)', async () => {
    // When the guard's LLM never converges, the summary comes out of
    // `truncateWithOmissionMarker` — `… N lignes omises` FIRST, on purpose (the reader
    // sees the hole before the document). The summary preamble strip must not eat that
    // line: it is instrumentation, not model prose, and everything above the next
    // heading would go with it.
    const restore = pinGuardSwitches();
    try {
      mockCloud(system => {
        if (system.includes('inter-agents')) return OVERSIZED_SUMMARY; // the GENERATING leg
        // The guard's model answers without the imposed sections: never a candidate,
        // the chain fails and the deterministic floor takes over.
        if (SIZE_GUARD_PROMPT.test(system)) return 'réponse du garde sans les sections imposées';
        return `${STATUS_BODY}${BANNER}`;
      });
      await roosyncDashboard({ action: 'write', type: 'workspace', content: '# Init', createIfNotExists: true });
      await driveUntilCondensed();
      const md = await readFile(path.join(tmpDir, 'dashboards', 'workspace-ws.md'), 'utf8');
      expect(summaryMessageBody(md)).toMatch(/^… \d+ lignes omises\n/);
    } finally {
      restore();
    }
  });

  it('R3 — strips the "Nominal model restored" notice from both legs and stamps NO failover telemetry', async () => {
    // A restored call was served by the NOMINAL model. Parsed as a failover, its
    // block would land in the leg's stats and the archive frontmatter as a
    // substitution that did not happen.
    mockCloud(system => (system.includes('inter-agents') ? `${SUMMARY_BODY}${RESTORED_NOTICE}` : `${STATUS_BODY}${RESTORED_NOTICE}`));
    await roosyncDashboard({ action: 'write', type: 'workspace', content: '# Init', createIfNotExists: true });
    const diags = await driveUntilCondensed();
    const md = await readFile(path.join(tmpDir, 'dashboards', 'workspace-ws.md'), 'utf8');

    // 1. Neither the status nor the summary message carries the notice.
    expect(md).not.toMatch(/\[claudish\]/i);
    expect(md).not.toMatch(/Nominal model restored/i);
    expect(md).not.toMatch(/back on the nominal/i);
    expect(md).not.toMatch(/cascade of budget substitutions/i);
    // 2. Both real answers survive.
    expect(md).toContain('## [ws] — État au 2026-12-05');
    expect(md).toContain('état réel du statut.');
    expect(md).toContain('### Thèmes principaux');
    expect(md).toContain('un thème réel des messages archivés');
    // 3. No failover telemetry on either leg.
    const withLlm = diags.find(d => d.llm);
    expect(withLlm).toBeTruthy();
    for (const leg of ['status', 'summary'] as const) {
      expect(withLlm!.llm![leg]!.servedBy).toBeUndefined();
      expect(withLlm!.llm![leg]!.fallbackReason).toBeUndefined();
    }
    // 4. Nor on disk, in the success-path archive.
    const archiveDir = path.join(tmpDir, 'dashboards', 'archive');
    const archives = (await readdir(archiveDir)).filter(f => f.startsWith('workspace-ws-') && !f.includes('fallback'));
    expect(archives.length).toBeGreaterThanOrEqual(1);
    const archive = await readFile(path.join(archiveDir, archives[0]), 'utf8');
    expect(archive).not.toMatch(/^statusServedBy:/m);
    expect(archive).not.toMatch(/^summaryServedBy:/m);
    expect(archive).not.toMatch(/Nominal model restored/i);
    // 5. The CONDENSATION notice names no substitute.
    const noticeIdx = md.indexOf('**CONDENSATION**');
    expect(noticeIdx).toBeGreaterThanOrEqual(0);
    expect(md.slice(noticeIdx, noticeIdx + 1500)).not.toContain('back on the nominal');
  });

  it('R3 — a summary the size guard floored keeps its omission marker FIRST and loses the identity prose the guard wrote after it', async () => {
    // Measured 34× since 01/12: the guard's own answer opens on the model's
    // identity sentence and never converges under the cap, so the deterministic
    // floor truncates THAT answer — marker first, preamble next. The strip that
    // keeps the marker in place used to skip the preamble with it.
    const savedTighterPass = process.env.CONDENSE_TIGHTER_PASS;
    const savedCorrectivePasses = process.env.CONDENSE_GUARD_CORRECTIVE_PASSES;
    // Every summary-guard call (first attempt and tighter pass) receives the
    // GENERATING leg's answer as its text; no corrective pass.
    process.env.CONDENSE_TIGHTER_PASS = '1';
    process.env.CONDENSE_GUARD_CORRECTIVE_PASSES = '0';
    try {
      // Argumentum, 09/12 12:18Z — the line that followed « … 33 lignes omises ».
      const GUARD_PREAMBLE = 'Je ne suis pas Claude. Je suis un assistant IA développé par DeepSeek (DeepSeek-V3). Voici la condensation demandée :';
      // The guard's answer: that preamble, then a body it DID shrink — but not
      // under the cap. Smaller than the source, it is the floor's candidate.
      const GUARD_ANSWER = `${GUARD_PREAMBLE}\n\n## Résumé des 3 messages archivés\n\n### Thèmes principaux\n${Array.from({ length: 50 }, (_, i) => `- thème ${i} : synthèse factuelle d'une décision réelle des messages archivés, avec la machine et la date.`).join('\n')}\n\n### Actions et résultats\n- [DONE] test\n\n### Décisions et métriques\n- aucune\n\n### États transverses\n- aucun`;
      const bytes = (s: string) => Buffer.byteLength(s, 'utf8');
      expect(bytes(OVERSIZED_SUMMARY)).toBeGreaterThan(5 * 1024);
      expect(bytes(GUARD_ANSWER)).toBeGreaterThan(5 * 1024);
      expect(bytes(GUARD_ANSWER)).toBeLessThan(bytes(OVERSIZED_SUMMARY));
      const answer = (content: string) => ({ choices: [{ message: { content }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 10 } });
      mockFallbackCreate.mockImplementation(async (req: { messages: Array<{ role: string; content: string }> }) => {
        const system = req.messages.find(m => m.role === 'system')?.content ?? '';
        if (system.includes('inter-agents')) return answer(OVERSIZED_SUMMARY); // the GENERATING leg
        const user = req.messages.filter(m => m.role === 'user').map(m => m.content).join('\n');
        if (user.includes('thème 59')) return answer(GUARD_ANSWER); // the summary SIZE GUARD
        return answer(STATUS_BODY);
      });
      await roosyncDashboard({ action: 'write', type: 'workspace', content: '# Init', createIfNotExists: true });
      await driveUntilCondensed();
      const md = await readFile(path.join(tmpDir, 'dashboards', 'workspace-ws.md'), 'utf8');

      // The floor DID truncate the guard's answer (marker first)…
      const body = summaryMessageBody(md);
      expect(body).toMatch(/^… \d+ lignes omises\n/);
      // …and the identity sentence that followed the marker is gone: the body of
      // the summary opens on its heading, right after the marker.
      expect(body).toMatch(/^… \d+ lignes omises\n## Résumé des 3 messages archivés/);
      expect(md).not.toMatch(/Je ne suis pas Claude/i);
    } finally {
      if (savedTighterPass === undefined) delete process.env.CONDENSE_TIGHTER_PASS;
      else process.env.CONDENSE_TIGHTER_PASS = savedTighterPass;
      if (savedCorrectivePasses === undefined) delete process.env.CONDENSE_GUARD_CORRECTIVE_PASSES;
      else process.env.CONDENSE_GUARD_CORRECTIVE_PASSES = savedCorrectivePasses;
    }
  });
});
