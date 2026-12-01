/**
 * #4434 G9 — witnesses of the execution grain (decision ai-01 c.7280397209, 30/11):
 *   (b) the summary floor cuts « États transverses » LAST;
 *   (d) the #3771 scrub runs BEFORE the summary cap, and the status cap is
 *       re-applied AFTER the pass's last addition (#4942).
 *
 * Contract of this file — each witness is RED on the base and GREEN on the head:
 *   (b) « États transverses » amputated of its prefix on the base;
 *   (d) bytes of the scrub lost to the floor / published over the cap on the base.
 * Each `= 0` switch restores the base behaviour: those tests pass on BOTH sides.
 * The file imports ONLY symbols the base already exports, so that it runs there
 * too and fails by ASSERTION — never on a missing export. Replaying it on the
 * base commit is part of the grain (red count = the witness count).
 *
 * Caps under test (dashboard.ts MAX_SUMMARY_SIZE_BYTES / MAX_STATUS_SIZE_BYTES):
 * 5 KiB and 15 KiB — no threshold is moved by G9.
 *
 * Mutant contract: in `truncateBySections`, dropping the « États transverses »
 * protection turns (b1) red; making the section untouchable (never cut, even when
 * no ordinary line remains) turns (b3) red; in the condense pass, moving the summary
 * scrub back after the cap turns (d1)/(d3) red; removing the status re-cap turns
 * (d5) red; dropping its `statusUpdated` guard turns (d7) red; removing the
 * flagged-line pass-through of `scrubFabricatedGitHubStates` turns (d0) red.
 *
 * The end-to-end harness mirrors dashboard.summary-primary-guard.test.ts (mocked
 * '@/services/openai' seam, primary client only, detached condense off).
 *
 * @module tools/roosync/__tests__/dashboard.g9-witness
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, rm, readFile, readdir, mkdir, writeFile } from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import {
  roosyncDashboard,
  resetCondenseCircuitBreaker,
  truncateWithOmissionMarker,
  scrubFabricatedGitHubStates,
} from '../dashboard.js';
import { parseDashboardMarkdown } from '../dashboard-markdown.js';

const mockPrimaryCreate = vi.fn();
const mockGetPrimaryClient = vi.fn();

vi.mock('@/services/openai', () => ({
  getChatOpenAIClient: () => mockGetPrimaryClient(),
  resetChatOpenAIClient: vi.fn(),
  getLLMModelId: () => 'test-primary-model',
  // No cloud tier on this seat: the primary is the only leg.
  getFallbackChatOpenAIClient: () => null,
  getFallbackLLMModelId: () => 'glm-5.3-flash',
}));

const bytes = (s: string): number => Buffer.byteLength(s, 'utf8');
const CAP_SUMMARY = 5 * 1024;
const CAP_STATUS = 15 * 1024;
const OMISSION_HEAD_RE = /^… (\d+) lignes omises\n/;
const CENSUS_1 = 'Fallback-truncated (48h): 1 archive on this key in the last 48h — machine-counted from the archive listing (#3962)';
/** What the census line costs a status: its blank-line separator and itself (118 B). */
const CENSUS_COST = bytes(`\n\n${CENSUS_1}`);
/** Size of the status in base order: under the cap from the model, + 270 B of audit prefixes, + the census line. */
const OVER_CAP_STATUS = CAP_STATUS + 270 + CENSUS_COST;
const count = (text: string, needle: string): number => text.split(needle).length - 1;

/** Runs `fn` with one env switch set, then restores the previous value. */
async function withSwitch<T>(name: string, value: string, fn: () => Promise<T>): Promise<T> {
  const prior = process.env[name];
  process.env[name] = value;
  try {
    return await fn();
  } finally {
    if (prior === undefined) delete process.env[name];
    else process.env[name] = prior;
  }
}

/**
 * `lines`, then one padded bullet, then `tail` — the whole text weighs exactly
 * `target` bytes. The padding bullet sits at the bottom of the section it inflates.
 */
function sized(lines: string[], target: number, tail: string[] = []): string {
  const sep = tail.length > 0 ? 4 : 3; // the newlines around the bullet, and its "- "
  const remaining = target - bytes(lines.join('\n')) - (tail.length > 0 ? bytes(tail.join('\n')) : 0) - sep;
  if (remaining < 0) throw new Error(`fixture overflows its target by ${-remaining} bytes`);
  return [...lines, '- ' + 'd'.repeat(remaining), ...tail].join('\n');
}

describe('#4434 G9 — witnesses: red on the base, green on the head', () => {
  describe('(b) the summary floor cuts « États transverses » LAST', () => {
    // Two ordinary lines (~45 B each) and the biggest section, « États transverses »,
    // whose two state lines (~75 B each) are the precious content.
    const text = [
      '### Thèmes principaux',
      '- ordinary one ' + 'a'.repeat(30),
      '- ordinary two ' + 'b'.repeat(30),
      '### États transverses',
      '- state one ' + 'x'.repeat(60),
      '- state two ' + 'y'.repeat(60),
      '- last',
    ].join('\n');

    it('(b1) keeps the transverse states and cuts the ordinary lines instead', () => {
      const result = truncateWithOmissionMarker(text, bytes(text) - 25, 'Summary');
      // Base: the biggest section is cut first, from its top — the prefix of
      // « États transverses » is the part that goes.
      expect(result).toContain('- state one');
      expect(result).toContain('- state two');
      expect(result).toContain('### États transverses');
      expect(result).not.toContain('- ordinary one');
      expect(bytes(result)).toBeLessThanOrEqual(bytes(text) - 25);
    });

    it('(b2) CONDENSE_SUMMARY_TRANSVERSE_LAST=0 restores the base floor', () => {
      const result = (() => {
        process.env.CONDENSE_SUMMARY_TRANSVERSE_LAST = '0';
        try {
          return truncateWithOmissionMarker(text, bytes(text) - 25, 'Summary');
        } finally {
          delete process.env.CONDENSE_SUMMARY_TRANSVERSE_LAST;
        }
      })();
      expect(result).not.toContain('- state one');
      expect(result).toContain('- ordinary one');
    });

    it('(b3) « États transverses » is cut LAST, not never: it gives its lines back once no ordinary line remains', () => {
      // 290 bytes raw. The cap needs the two ordinary lines (94 B) AND one state
      // line (73 B): with both ordinary lines gone the text still weighs 196.
      expect(bytes(text)).toBe(290);
      const result = truncateWithOmissionMarker(text, 150, 'Summary');
      // Cut from its top, lowest state line and last line kept, count true.
      expect(result).toBe('… 3 lignes omises\n### Thèmes principaux\n### États transverses\n- state two ' + 'y'.repeat(60) + '\n- last');
    });
  });

  describe('(d) the #3771 scrub is idempotent — it now runs twice', () => {
    it('(d0) a flagged line passes the second pass unchanged: no stacked prefix, not counted twice', () => {
      const first = scrubFabricatedGitHubStates('- PR #1234 MERGÉ par ai-01', []);
      const second = scrubFabricatedGitHubStates(first.scrubbed, []);
      expect(first.stripped).toBe(1);
      expect(first.scrubbed).toBe('- [unsourced state stripped #3771] PR #1234 MERGÉ par ai-01');
      expect(second.stripped).toBe(0);
      expect(second.scrubbed).toBe(first.scrubbed);
    });
  });

  describe('(d) end to end — the published summary and status honor their caps', { timeout: 180000 }, () => {
    let tmpDir: string;

    beforeEach(async () => {
      process.env.CONDENSE_DETACHED = '0';
      tmpDir = await mkdtemp(path.join(os.tmpdir(), 'dashboard-g9-witness-'));
      process.env.ROOSYNC_SHARED_PATH = tmpDir;
      process.env.ROOSYNC_MACHINE_ID = 'test-machine';
      process.env.ROOSYNC_WORKSPACE_ID = 'test-workspace';
      process.env.DASHBOARD_CONDENSE_STATUS_MODE = 'always';
      delete process.env.OPENAI_API_KEY;
      delete process.env.OPENAI_BASE_URL;
      delete process.env.OPENAI_CHAT_MODEL_ID;
      delete process.env.EMBEDDING_API_KEY;
      delete process.env.EMBEDDING_API_BASE_URL;
      delete process.env.FALLBACK_API_FORMAT;
      delete process.env.CONDENSE_STATUS_CLOUD_FIRST;
      process.env.CONDENSE_SUMMARY_CLOUD_FIRST = '0';
      mockGetPrimaryClient.mockReturnValue({ chat: { completions: { create: mockPrimaryCreate } } });
      mockPrimaryCreate.mockReset();
      resetCondenseCircuitBreaker();
    });

    afterEach(async () => {
      delete process.env.DASHBOARD_CONDENSE_STATUS_MODE;
      delete process.env.CONDENSE_SUMMARY_CLOUD_FIRST;
      await rm(tmpDir, { recursive: true, force: true });
      delete process.env.ROOSYNC_SHARED_PATH;
      delete process.env.ROOSYNC_MACHINE_ID;
      delete process.env.ROOSYNC_WORKSPACE_ID;
    });

    /**
     * The model answers the digest leg and the status leg with the fixtures. A
     * re-condense request carries the digest itself (SUMMARY_TAG): the model answers
     * it with an oversized fixture, so the original input reaches the floor.
     */
    function modelAnswers(fixture: { summary: string; status: string }): void {
      mockPrimaryCreate.mockImplementation(async (req: any) => {
        const serialized = JSON.stringify(req?.messages ?? []);
        const content = serialized.includes('messages retirés du dashboard à synthétiser')
          ? fixture.summary
          : serialized.includes('G9WITNESS-SUM')
            ? fixture.summary + 'X'.repeat(CAP_SUMMARY)
            : fixture.status;
        return { choices: [{ message: { content }, finish_reason: 'stop' }] };
      });
    }

    async function condenseOnce(): Promise<void> {
      const filler = 'X'.repeat(3000);
      let condensed = false;
      for (let i = 0; i < 30 && !condensed; i++) {
        const result = await roosyncDashboard({ action: 'append', type: 'global', content: `${filler} message-${i}` }) as any;
        if (result.condensed) condensed = true;
      }
      expect(condensed).toBe(true);
    }

    async function fillUntilCondensed(): Promise<void> {
      await roosyncDashboard({ action: 'write', type: 'global', content: '# Init' });
      await condenseOnce();
    }

    /** One `-fallback.md` archive an hour old on this key → the census line stamps « 1 archive ». */
    async function seedFallbackArchive(): Promise<void> {
      const stamp = new Date(Date.now() - 3600_000).toISOString().replace(/[:.]/g, '-').substring(0, 19);
      const dir = path.join(tmpDir, 'dashboards', 'archive');
      await mkdir(dir, { recursive: true });
      await writeFile(path.join(dir, `global-${stamp}-fallback.md`), '', 'utf8');
    }

    /** What the pass published: the live status block and the digest body (header line stripped). */
    async function readPublished(): Promise<{ status: string; summary: string }> {
      const raw = await readFile(path.join(tmpDir, 'dashboards', 'global.md'), 'utf8');
      const dashboard = parseDashboardMarkdown(raw, 'global');
      const digest = dashboard.intercom.messages.find(m => m.content.includes('CONDENSATION-SUMMARY'));
      if (!digest) throw new Error('no CONDENSATION-SUMMARY published');
      return { status: dashboard.status.markdown, summary: digest.content.split('\n').slice(2).join('\n') };
    }

    async function newestPlainArchive(): Promise<string> {
      const dir = path.join(tmpDir, 'dashboards', 'archive');
      const files = (await readdir(dir))
        .filter(f => /^global-.*\.md$/.test(f) && !f.includes('-fallback'))
        .sort();
      return readFile(path.join(dir, files[files.length - 1]), 'utf8');
    }

    // ── the digest, inline form: the scrub REPLACES the assertion and frees bytes ──
    const INLINE_N = 60;
    function inlineSummary(): string {
      return sized([
        '## Résumé des messages archivés',
        '',
        '### Thèmes principaux',
        ...Array.from({ length: INLINE_N }, (_, i) => `- #${1000 + i} : MERGÉ sur la branche principale du dépôt central`),
        '',
        '### Actions et résultats',
        '- G9WITNESS-SUM actions',
      ], CAP_SUMMARY + 350, [
        '',
        '### Décisions et métriques',
        '- G9WITNESS-SUM décisions',
        '',
        '### États transverses',
        '- fenêtre UAC Q70 attendue sur ai-01 (21/11)',
      ]);
    }

    it('(d1) digest: the bytes the scrub frees are not lost to the floor (inline)', async () => {
      const raw = inlineSummary();
      const scrubbed = scrubFabricatedGitHubStates(raw, []).scrubbed;
      // The fixture states the defect: too big raw, well under the cap once scrubbed.
      expect(bytes(raw)).toBe(CAP_SUMMARY + 350);
      expect(bytes(scrubbed)).toBeLessThan(CAP_SUMMARY - 2000);
      modelAnswers({ summary: raw, status: '## Statut\n\nnominal' });
      await fillUntilCondensed();

      const { summary } = await readPublished();
      // Base: floored at its raw size (the top state lines of Thèmes cut), THEN
      // scrubbed — the freed bytes came too late for the lines the floor dropped.
      expect(summary).not.toContain('lignes omises');
      expect(count(summary, '[unsourced #3771]')).toBe(INLINE_N);
      expect(summary).toContain('### États transverses');
      expect(summary).toBe(scrubbed);
      expect(bytes(summary)).toBeLessThanOrEqual(CAP_SUMMARY);
    });

    it('(d2) digest: CONDENSE_SCRUB_BEFORE_CAP=0 restores the base order (scrub after the floor)', async () => {
      const raw = inlineSummary();
      modelAnswers({ summary: raw, status: '## Statut\n\nnominal' });
      await withSwitch('CONDENSE_SCRUB_BEFORE_CAP', '0', () => fillUntilCondensed());
      const { summary } = await readPublished();
      expect(summary).toMatch(OMISSION_HEAD_RE);
      expect(count(summary, '[unsourced #3771]')).toBeLessThan(INLINE_N);
      expect(count(summary, '[unsourced #3771]')).toBe(INLINE_N - Number(summary.match(OMISSION_HEAD_RE)![1]));
    });

    // ── the digest, bullet form: the scrub KEEPS the line and adds an audit prefix ──
    const BULLET_N = 10;
    const AUDIT_PREFIX = '[unsourced state stripped #3771]';
    function bulletSummary(): string {
      return sized([
        '## Résumé des messages archivés',
        '',
        '### Thèmes principaux',
        '- G9WITNESS-SUM thème',
        '',
        '### Actions et résultats',
        ...Array.from({ length: BULLET_N }, (_, i) => `- PR #${2000 + i} MERGÉ par la branche principale`),
        '',
        '### Décisions et métriques',
        ...Array.from({ length: 40 }, (_, i) => `- décision ${i} : ${'d'.repeat(80)}`),
      ], CAP_SUMMARY - 100, [
        '',
        '### États transverses',
        '- fenêtre UAC Q70 attendue sur ai-01 (21/11)',
      ]);
    }

    it('(d3) digest: audit prefixes are not published over the cap (bullet)', async () => {
      const raw = bulletSummary();
      const scrubbed = scrubFabricatedGitHubStates(raw, []).scrubbed;
      // Under the cap raw, over it once flagged: 10 × 33 bytes of audit prefix.
      expect(bytes(raw)).toBe(CAP_SUMMARY - 100);
      expect(bytes(scrubbed)).toBe(CAP_SUMMARY + 230);
      modelAnswers({ summary: raw, status: '## Statut\n\nnominal' });
      await fillUntilCondensed();

      const { summary } = await readPublished();
      // Base: never floored (the raw digest fits), scrubbed last — published over the cap.
      expect(bytes(summary)).toBeLessThanOrEqual(CAP_SUMMARY);
      // The floor's count is true: it counts exactly the lines the digest lost.
      const marker = summary.match(OMISSION_HEAD_RE);
      expect(marker).not.toBeNull();
      expect(Number(marker![1])).toBe(scrubbed.split('\n').length - summary.split('\n').length + 1);
      // Every fabricated assertion survived the cut, flagged ONCE (the scrub ran twice).
      const flagged = summary.split('\n').filter(l => l.includes('PR #20'));
      expect(flagged.length).toBe(BULLET_N);
      for (const line of flagged) expect(line.startsWith(`- ${AUDIT_PREFIX} `)).toBe(true);
      expect(count(summary, AUDIT_PREFIX)).toBe(BULLET_N);
      expect(summary).toContain('### États transverses');
    });

    it('(d4) digest: CONDENSE_SCRUB_BEFORE_CAP=0 publishes the prefixes over the cap (base)', async () => {
      const raw = bulletSummary();
      modelAnswers({ summary: raw, status: '## Statut\n\nnominal' });
      await withSwitch('CONDENSE_SCRUB_BEFORE_CAP', '0', () => fillUntilCondensed());
      const { summary } = await readPublished();
      expect(bytes(summary)).toBe(CAP_SUMMARY + 230);
      expect(count(summary, AUDIT_PREFIX)).toBe(BULLET_N);
      expect(summary).not.toContain('lignes omises');
    });

    // ── the status: regenerated under the cap, over it once the pass has added to it ──
    const STATUS_BULLET_N = 10;
    /** A sectioned status (the floor needs ≥ 2 headings) whose « Faits récents » carries the fabricated assertions on top. */
    function statusFixture(): { raw: string; lines: number } {
      const head = [
        '## Statut',
        '',
        '### Faits récents',
        ...Array.from({ length: STATUS_BULLET_N }, (_, i) => `- PR #${3000 + i} MERGÉ par la branche principale`),
        ...Array.from({ length: 100 }, (_, i) => `- ligne ${i} : ${'é'.repeat(50)}`),
      ];
      const tail = ['', '- dernière ligne des faits', '', '### Divers', '- divers un', '- divers deux'];
      const raw = sized(head, CAP_STATUS - 60, tail);
      return { raw, lines: raw.split('\n').length };
    }

    it('(d5) status: the cap is re-applied after the census line — additions kept, body cut, count true', async () => {
      const { raw, lines } = statusFixture();
      // Under the cap from the model, over it after the pass: 10 audit prefixes
      // (+33 B each) and the census line.
      expect(bytes(raw)).toBe(CAP_STATUS - 60);
      expect(bytes(scrubFabricatedGitHubStates(raw, []).scrubbed)).toBe(CAP_STATUS + 270);
      modelAnswers({ summary: bulletSummary(), status: raw });
      await roosyncDashboard({ action: 'write', type: 'global', content: '# Init' });
      await seedFallbackArchive();
      await condenseOnce();

      const { status } = await readPublished();
      // Base: the status is capped before the scrub, the markers and the census —
      // and published over the cap (#4942: up to 16 012 bytes for 15 360).
      expect(bytes(status)).toBeLessThanOrEqual(CAP_STATUS);
      // The census line — the pass's last addition — is kept, byte for byte.
      const census = status.split('\n').find(l => l.startsWith('Fallback-truncated (48h):'));
      expect(census).toBe(CENSUS_1);
      // Published = omission marker + body + blank + census line: the count is the
      // exact number of lines the status lost.
      const marker = status.match(OMISSION_HEAD_RE);
      expect(marker).not.toBeNull();
      expect(Number(marker![1])).toBe(lines - (status.split('\n').length - 3));
      // The cut starts at the top of the largest section: the audit lines go first.
      expect(count(status, AUDIT_PREFIX)).toBe(STATUS_BULLET_N - Number(marker![1]));
      // The re-cap is on disk with the pass.
      const archive = await newestPlainArchive();
      const recap = archive.match(/statusRecap:\n\s+beforeBytes: (\d+)\n\s+afterBytes: (\d+)\n/);
      expect(recap).not.toBeNull();
      expect(Number(recap![1])).toBe(OVER_CAP_STATUS);
      expect(Number(recap![2])).toBe(bytes(status));
    });

    it('(d6) status: CONDENSE_STATUS_RECAP=0 publishes the status over the cap (base)', async () => {
      const { raw } = statusFixture();
      modelAnswers({ summary: bulletSummary(), status: raw });
      await roosyncDashboard({ action: 'write', type: 'global', content: '# Init' });
      await seedFallbackArchive();
      await withSwitch('CONDENSE_STATUS_RECAP', '0', () => condenseOnce());
      const { status } = await readPublished();
      expect(bytes(status)).toBe(OVER_CAP_STATUS);
      expect(status).not.toContain('lignes omises');
      expect(count(status, AUDIT_PREFIX)).toBe(STATUS_BULLET_N);
    });

    it('(d7) status: a kept status (#4205 skip) is never re-capped, even over the cap', async () => {
      // A status the pass keeps is not a production of this pass: the census
      // line is not stamped on it (review ms#1483) and its body is not cut either.
      // The #1502 marker is appended to it as on the base — which can leave it
      // over the cap until the next regenerated pass.
      const seeded = sized([
        '## Statut',
        '',
        '### Faits récents',
        '- vllm est UP et DOWN',
        ...Array.from({ length: 110 }, (_, i) => `- ligne ${i} : ${'é'.repeat(50)}`),
      ], CAP_STATUS - 10, ['', '### Divers', '- divers un', '- divers deux']);
      await roosyncDashboard({ action: 'write', type: 'global', content: seeded });
      // Default mode (on-change) + messages carrying no state signal → skip #4205.
      delete process.env.DASHBOARD_CONDENSE_STATUS_MODE;
      modelAnswers({ summary: bulletSummary(), status: '## Statut\n\nne doit pas servir' });
      await condenseOnce();

      const { status } = await readPublished();
      expect(status).toContain('<!-- #1502 CONTRADICTION: vllm');
      expect(bytes(status)).toBeGreaterThan(CAP_STATUS);
      expect(status).not.toContain('lignes omises');
      const archive = await newestPlainArchive();
      expect(archive).toContain('statusUpdated: false');
      expect(archive).not.toContain('statusRecap:');
    });
  });
});
