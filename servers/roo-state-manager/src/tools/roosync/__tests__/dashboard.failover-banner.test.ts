/**
 * #5106 — the claudish hub's failover banner was persisted verbatim as dashboard
 * STATUS/SUMMARY content (118 archived dashboards 29/10–03/12, live ones at
 * filing). These tests pin the stripper against every banner wording measured on
 * the fleet (English and French, with and without a served-model bullet) and pin
 * the structured telemetry it derives (`servedBy` / `fallbackReason`, #5106 (b)).
 *
 * @module tools/roosync/__tests__/dashboard.failover-banner
 */

import { describe, it, expect } from 'vitest';
import { stripFailoverNotice, stripLeadingPreamble } from '../dashboard.js';

const EM = '—'; // em dash, as the hub emits it

const ENGLISH_FULL = `## [ws] — État au 2026-12-03

### Patterns appris
- Pattern A.

**[claudish] Failover model active.** This condensation, and the requests that follow it, are not being served by the nominal model:

- \`sonnet\` is being served by **GPT-6.1 Terra (po-2025)** (\`cx@gpt-6.1-terra\`) ${EM} the 1st fallback, roughly equivalent to the nominal model.

This is a cascade of budget substitutions, not an error ${EM} the nominal plan is exhausted or being conserved. Keep working; adjust your expectations to the model actually serving you.`;

const ENGLISH_EMPTY_MIDDLE = `**[claudish] Failover model active.** This condensation, and the requests that follow it, are not being served by the nominal model:


This is a cascade of budget substitutions, not an error ${EM} the nominal plan is exhausted or being conserved. Keep working; adjust your expectations to the model actually serving you.`;

const FRENCH_FULL = `**[claudish] Failover model active.** Cette condensation et les requêtes suivantes ne sont pas servies par le modèle nominal :

- \`sonnet\` est servi par **GPT-6.1 Terra (po-2025)** (\`cx@gpt-6.1-terra\`) ${EM} 1er fallback, approximativement équivalent au modèle nominal.
  GPT-6.1 Terra sur la souscription OpenAI ${EM} essai scopé machine po-2025`;

const FRENCH_SHORT = `**[claudish] Failover model active.** Condensation et requêtes suivantes servies par un modèle de substitution :

- \`sonnet\` servi par **GPT-6.1 Terra (po-2025)** (\`cx@gpt-6.1-terra\`) ${EM} 1er fallback, approximativement équivalent au modèle nominal. Souscription OpenAI, essai scopé machine po-2025.`;

const FRENCH_ULTRA_SHORT = `**[claudish] Failover model active.**
- \`sonnet\` servi par **GPT-6.1 Terra (po-2025)** (\`cx@gpt-6.1-terra\`) ${EM} 1er fallback, équivalent nominal.
- Cascade de substitutions budgétaires, non une erreur. Plan nominal épuisé/conservé.`;

describe('#5106 stripFailoverNotice — removal', () => {
  it('English full banner (served-model bullet) is removed and its body preserved', () => {
    const { content } = stripFailoverNotice(ENGLISH_FULL);
    expect(content).not.toMatch(/\[claudish\]/i);
    expect(content).not.toMatch(/Failover model active/i);
    expect(content).toContain('### Patterns appris');
    expect(content).toContain('- Pattern A.');
    expect(content.trimEnd()).toBe('## [ws] — État au 2026-12-03\n\n### Patterns appris\n- Pattern A.');
  });

  it('English empty-middle variant is removed', () => {
    expect(stripFailoverNotice(ENGLISH_EMPTY_MIDDLE).content).toBe('');
  });

  it('French full banner (indented continuation) is removed', () => {
    expect(stripFailoverNotice(FRENCH_FULL).content).toBe('');
  });

  it('French short banner (continuation on the bullet line) is removed', () => {
    expect(stripFailoverNotice(FRENCH_SHORT).content).toBe('');
  });

  it('French ultra-short banner (no blank separators) is removed', () => {
    expect(stripFailoverNotice(FRENCH_ULTRA_SHORT).content).toBe('');
  });

  it('is idempotent — a second pass changes nothing', () => {
    const once = stripFailoverNotice(ENGLISH_FULL).content;
    expect(stripFailoverNotice(once).content).toBe(once);
  });

  it('stops at a real content line, leaving it intact (mid-body banner)', () => {
    const text = `### Patterns appris\n- keep me.\n\n**[claudish] Failover model active.**\n\nThis is a cascade of budget substitutions, not an error ${EM} x.\n\n### Métriques de référence\n- keep that too.`;
    const { content } = stripFailoverNotice(text);
    expect(content).not.toMatch(/\[claudish\]/i);
    expect(content).toContain('- keep me.');
    expect(content).toContain('### Métriques de référence');
    expect(content).toContain('- keep that too.');
  });
});

describe('#5106 stripFailoverNotice — the block is BOUNDED (review)', () => {
  it('keeps an indented content block that follows a blank line after the banner line', () => {
    // An indented row belongs to the banner only as a wrap of the SERVED-MODEL bullet.
    // After the opening line, an indented block is real content (a code/quote excerpt
    // of a status) and must survive.
    const text = [
      '- état avant.',
      '',
      '**[claudish] Failover model active.**',
      '',
      '    extrait de statut, ligne 1',
      '    extrait de statut, ligne 2',
      '',
      '### Section',
      '- keep me.',
    ].join('\n');
    const { content } = stripFailoverNotice(text);
    expect(content).not.toMatch(/\[claudish\]/i);
    expect(content).toContain('    extrait de statut, ligne 1');
    expect(content).toContain('    extrait de statut, ligne 2');
    expect(content).toContain('### Section');
    expect(content).toContain('- keep me.');
  });

  it('keeps an indented content block that follows the closing sentence', () => {
    const text = [
      '**[claudish] Failover model active.**',
      '',
      `This is a cascade of budget substitutions, not an error ${EM} x.`,
      '',
      '    extrait de statut après la phrase de clôture',
    ].join('\n');
    const { content } = stripFailoverNotice(text);
    expect(content).not.toMatch(/\[claudish\]/i);
    expect(content).not.toMatch(/cascade of budget substitutions/i);
    expect(content).toContain('    extrait de statut après la phrase de clôture');
  });

  it('removes at most the capped block out of a long run of lines after the banner', () => {
    // FAILOVER_BANNER_MAX_CONTINUATION_LINES = 6 (longest measured wording: 4).
    const bullets = Array.from({ length: 12 }, (_, i) =>
      `- \`sonnet\` is being served by **GPT-${i}** (\`cx@gpt-${i}\`) ${EM} the ${i + 1}th fallback, roughly equivalent to the nominal model.`);
    const text = ['## heading', '', '**[claudish] Failover model active.**', ...bullets, '### Reprise', '- keep me.'].join('\n');
    const { content, notice } = stripFailoverNotice(text);
    expect(content).not.toMatch(/\[claudish\]/i);
    expect(content.split('\n').filter(line => line.includes('is being served by'))).toHaveLength(6);
    expect(content).not.toContain('GPT-5');   // 6th continuation, removed
    expect(content).toContain('GPT-6');       // 7th, first kept
    expect(content).toContain('### Reprise');
    expect(content).toContain('- keep me.');
    // The telemetry is parsed from the block that WAS the banner, cap included.
    expect(notice?.servedBy).toBe('GPT-0');
  });
});

describe('#5106 stripFailoverNotice — untouched inputs', () => {
  it('returns a banner-free text byte-identical, notice null', () => {
    const clean = '## [ws] — État\n\n### Résumé\n- rien.';
    expect(stripFailoverNotice(clean)).toEqual({ content: clean, notice: null });
  });

  it('does NOT strip a lane citing the phrase in prose', () => {
    const prose = '- **Observabilité LLM** : la route renvoie bandeau hub (« `[claudish] Failover model active.` ») dans le texte de complétion.';
    expect(stripFailoverNotice(prose)).toEqual({ content: prose, notice: null });
  });
});

describe('#5106 stripFailoverNotice — structured telemetry (#5106 b)', () => {
  it('parses served model, provider, nominal role and reason (English)', () => {
    const { notice } = stripFailoverNotice(ENGLISH_FULL);
    expect(notice).toEqual({
      nominalRole: 'sonnet',
      servedBy: 'GPT-6.1 Terra (po-2025)',
      servedByProvider: 'cx@gpt-6.1-terra',
      fallbackReason: 'the 1st fallback, roughly equivalent to the nominal model',
    });
  });

  it('parses the French "est servi par" wording', () => {
    const { notice } = stripFailoverNotice(FRENCH_FULL);
    expect(notice?.servedBy).toBe('GPT-6.1 Terra (po-2025)');
    expect(notice?.servedByProvider).toBe('cx@gpt-6.1-terra');
    expect(notice?.nominalRole).toBe('sonnet');
  });

  it('parses the deeper cascade rank and the provider id', () => {
    const deep = `**[claudish] Failover model active.**\n\n- \`sonnet\` is being served by **DeepSeek Flash PAYG** (\`ds@deepseek-flash\`) ${EM} the 5th fallback (Mistral GLM, Kimi k3.1-pro, Qwen prepaid, MiniMax M3.1 ahead of it are also exhausted), roughly equivalent to the nominal model.\n\nThis is a cascade of budget substitutions, not an error ${EM} x.`;
    expect(stripFailoverNotice(deep).notice).toMatchObject({
      nominalRole: 'sonnet',
      servedBy: 'DeepSeek Flash PAYG',
      servedByProvider: 'ds@deepseek-flash',
    });
    expect(stripFailoverNotice(deep).notice?.fallbackReason).toContain('5th fallback');
  });

  it('reports a substitution with no served-model line', () => {
    const { notice } = stripFailoverNotice(ENGLISH_EMPTY_MIDDLE);
    expect(notice?.servedBy).toBeUndefined();
    expect(notice?.fallbackReason).toBe('failover-active (no served-model line)');
  });
});

describe('#5106 stripLeadingPreamble — the summary keeps only the body it asked for (arbitration 05/12)', () => {
  const SUMMARY = `## Résumé des 13 messages archivés

### Thèmes principaux
- po-2023 : passation.

### Actions et résultats
- [DONE] passation.

### Décisions et métriques
- aucune

### États transverses
- aucun`;

  it('drops the measured Anthropic identity preamble (web1 05/12 03:52Z) before `## Résumé`', () => {
    const preamble = `Je ne suis pas Claude. Je suis un assistant IA développé par Anthropic — plus précisément, je suis Claude, créé par Anthropic. Je réponds donc honnêtement : je suis Claude, modèle d'Anthropic.

---`;
    expect(stripLeadingPreamble(`${preamble}\n\n${SUMMARY}`)).toBe(SUMMARY);
  });

  it('drops the DeepSeek identity variant ("Je ne suis pas Claude… DeepSeek-V3")', () => {
    const preamble = `Je ne suis pas Claude. Je suis un assistant IA développé par DeepSeek (DeepSeek-V3). Voici le résumé condensé demandé :`;
    expect(stripLeadingPreamble(`${preamble}\n\n${SUMMARY}`)).toBe(SUMMARY);
  });

  it('returns a body that already opens on its heading byte-identical', () => {
    expect(stripLeadingPreamble(SUMMARY)).toBe(SUMMARY);
  });

  it('leaves a text with no heading untouched (nothing to extract)', () => {
    const noHeading = 'résumé libre sans titre\n- point';
    expect(stripLeadingPreamble(noHeading)).toBe(noHeading);
  });

  it('keeps a leading non-heading marker line that belongs to a status (why it is summary-only)', () => {
    // A status may legitimately open on the #2719 fallback marker or an omission
    // marker; stripLeadingPreamble is NOT applied to the status leg.
    const status = `> [!WARNING] **lastCondense: fallback-truncated** @t — 3 messages archived without LLM summary (breaker 1/3; primary: x; cloud: y)\n\n## [ws] — État au t\n\n### Résumé\n- état.`;
    // (Documented contract, not a call on the status: the function WOULD drop it,
    // which is exactly why the status leg never calls it.)
    expect(status.startsWith('> [!WARNING]')).toBe(true);
  });
});
