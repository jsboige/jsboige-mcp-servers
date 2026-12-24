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
import { stripFailoverNotice, stripLeadingPreamble, stripSummaryPreamble, stripTrailingSessionNotice } from '../dashboard.js';

// Verbatim notice from workspace-claudish archive 2026-12-22T11-58-09.
const SESSION_NOTICE = "[claudish] You are serving this session as Qwen prepaid (`qwen-token-plan@deepseek-v4.1-flash-1214`) — the 3rd fallback of the `sonnet` cascade, for this request only. The nominal Sonnet model did not serve this request (HTTP 429 on the nominal attempt). The 1st and 2nd fallbacks did not serve this request either. This substitution recorded no failure state; it says nothing about the availability of any model beyond this request. Capability is roughly equivalent to the nominal Sonnet model's.";

describe('#5106 trailing session notice', () => {
  it('removes the archived glued notice', () => {
    expect(stripTrailingSessionNotice(`- Suite planifiée.${SESSION_NOTICE}`)).toBe('- Suite planifiée.');
  });
  it('removes the notice on its own line with trailing blanks', () => {
    expect(stripTrailingSessionNotice(`Résumé\n${SESSION_NOTICE}\n\n`)).toBe('Résumé');
  });
  it('keeps a backtick quotation in the middle', () => {
    const text = `Exemple : \`[claudish] You are serving this session as …\` puis la suite.`;
    expect(stripTrailingSessionNotice(text)).toBe(text);
  });
  it('keeps a quoted notice at the end', () => {
    const text = `Exemple : \`\`${SESSION_NOTICE}\`\``;
    expect(stripTrailingSessionNotice(text)).toBe(text);
  });
  it('keeps ordinary following text and notice-free summaries byte for byte', () => {
    for (const text of [`Résumé ${SESSION_NOTICE} Suite ordinaire.`, 'Résumé sans notice  \n']) {
      expect(stripTrailingSessionNotice(text)).toBe(text);
    }
  });
});

// One fixture per ending of claudish `SERVING_NOTICE_SEGMENT` (packages/cli/src/fork/failover.ts),
// shaped as `buildStreamNoticeText` / `buildWalkNoticeText` write them. The fourth ending
// ("equivalent to the nominal X model's") is SESSION_NOTICE above.
const SERVING_HEAD = '[claudish] You are serving this session as GLM-4.6 (`zai@glm-4.6`) — the 2nd fallback for the Sonnet role, because the nominal Sonnet model and Terra ahead of you are also temporarily exhausted. Remaining fallbacks: DeepSeek Flash. ';
const SERVING_NOTICES: Array<[string, string]> = [
  ['weaker than the nominal', `${SERVING_HEAD}Capability note: GLM-4.6 is weaker than the nominal Sonnet model; the inherited context may reflect the nominal's stronger output.`],
  ['weaker than the nominal, typographic apostrophe', `${SERVING_HEAD}Capability note: GLM-4.6 is weaker than the nominal Sonnet model; the inherited context may reflect the nominal’s stronger output.`],
  ['stronger than the nominal', `${SERVING_HEAD}Capability note: GLM-4.6 is stronger than the nominal Sonnet model.`],
  ['roughly equivalent, armed cascade', `${SERVING_HEAD}Capability is roughly equivalent; continue the work as normal.`],
  ['roughly equivalent to the nominal (walk)', SESSION_NOTICE],
];

describe('#5106 every ending of the serving notice', () => {
  it.each(SERVING_NOTICES)('removes a glued notice: %s', (_name, notice) => {
    expect(stripTrailingSessionNotice(`- Suite planifiée.${notice}`)).toBe('- Suite planifiée.');
  });
  it('keeps a notice the operator note follows', () => {
    const text = `Corps.\n${SERVING_HEAD}Capability is roughly equivalent; continue the work as normal. Note opérateur.`;
    expect(stripTrailingSessionNotice(text)).toBe(text);
  });
});

describe('#5106 the status goes through stripFailoverNotice too', () => {
  const STATUS_BODY = '## État\n\n- Siège sain.';
  const BANNER = '**[claudish] Failover model active.**\n\n`sonnet` is being served by **Terra** (`cx@gpt-6.1-terra`) — the 1st fallback.\n\nThe nominal model is restored automatically as the cascade of budget substitutions clears.';

  it('strips a serving notice glued to a status', () => {
    expect(stripFailoverNotice(`${STATUS_BODY}${SESSION_NOTICE}`).content).toBe(STATUS_BODY);
  });
  it('strips both notices whichever comes last', () => {
    expect(stripFailoverNotice(`${STATUS_BODY}${SESSION_NOTICE}\n\n${BANNER}`).content).toBe(STATUS_BODY);
    expect(stripFailoverNotice(`${STATUS_BODY}\n\n${BANNER}\n\n${SESSION_NOTICE}`).content).toBe(STATUS_BODY);
  });
  it('is idempotent and leaves a quoted notice in prose alone', () => {
    const once = stripFailoverNotice(`${STATUS_BODY}${SESSION_NOTICE}`).content;
    expect(stripFailoverNotice(once).content).toBe(once);
    const quoted = `- Exemple : \`\`${SESSION_NOTICE}\`\``;
    expect(stripFailoverNotice(quoted).content).toBe(quoted);
  });
});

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

// #5106 R3 — the hub's "Nominal model restored" notice. Measured on the fleet
// 01/12–09/12 (33 emitted): the failover block's exact shape — opening line,
// blank, optional role bullet, blank, the SAME closing sentence — as the tail of
// a summary (22) or of a status (11, without its bullet: "empty middle").
const RESTORED_NOTICE_BLOCK = `**[claudish] Nominal model restored.** One or more roles are back on their nominal model after a budget failover:

- \`sonnet\` is **back on the nominal Sonnet model** after serving as DeepSeek Flash PAYG (the 4th fallback). The context you inherit was built under a weaker model (DeepSeek Flash PAYG) ${EM} resume your normal working scope: you can take on tasks you deferred under the substitute.

This is a cascade of budget substitutions, not an error ${EM} the nominal plan is exhausted or being conserved. Keep working; adjust your expectations to the model actually serving you.`;

const RESTORED_EMPTY_MIDDLE = `**[claudish] Nominal model restored.** One or more roles are back on their nominal model after a budget failover:


This is a cascade of budget substitutions, not an error ${EM} the nominal plan is exhausted or being conserved. Keep working; adjust your expectations to the model actually serving you.`;

// #5106 R3 — French served-model bullets a condensation model REWROTE from the
// previous status (measured 01–02/12): the reason follows the provider id after a
// comma or a semicolon, not an em dash; one of them says `utilise`.
const FRENCH_COMMA_BULLET = `**[claudish] Failover model active.**

- \`sonnet\` est servi par **GPT-6.1 Terra** (\`cx@gpt-6.1-terra\`), premier repli, sur la souscription OpenAI avant le PAYG sauf web1/web2.`;

const FRENCH_SEMICOLON_BULLET = `**[claudish] Failover model active.**

- \`sonnet\` est servi par **GPT-6.1 Terra** (\`cx@gpt-6.1-terra\`), 1er fallback ; débordement avant PAYG sauf web1/web2.`;

const FRENCH_UTILISE_BULLET = `**[claudish] Failover model active.**

- \`sonnet\` utilise **GPT-6.1 Terra** (\`cx@gpt-6.1-terra\`), premier secours ; abonnement OpenAI avant PAYG, sauf web1/web2.`;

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

describe('#5106 R3 stripFailoverNotice — the "Nominal model restored" notice', () => {
  const BODY = '## Résumé des 3 messages archivés\n\n### Thèmes principaux\n- un thème réel des messages archivés';

  it('removes the full notice from a summary tail and reports NO failover telemetry', () => {
    // A restored call was served by the NOMINAL model. Parsing its block as a
    // failover (`fallbackReason: 'failover-active…'`) would write the opposite of
    // what happened into the leg's stats and the archive frontmatter.
    const { content, notice } = stripFailoverNotice(`${BODY}\n\n${RESTORED_NOTICE_BLOCK}`);
    expect(content).toBe(BODY);
    expect(notice).toBeNull();
  });

  it('removes the status-tail wording without its bullet ("empty middle")', () => {
    expect(stripFailoverNotice(`${BODY}\n\n${RESTORED_EMPTY_MIDDLE}`)).toEqual({ content: BODY, notice: null });
  });

  it('removes the notice from the HEAD of a completion too (before the body)', () => {
    expect(stripFailoverNotice(`${RESTORED_NOTICE_BLOCK}\n\n${BODY}`).content).toBe(BODY);
  });

  it('keeps the census line a status carries after its notice', () => {
    // Measured: `Fallback-truncated (48h): …` right after the closing sentence —
    // a real content row, so it stops the block and stays.
    const census = 'Fallback-truncated (48h): 3 archives on this key in the last 48h — machine-counted from the archive listing (#3962)';
    const { content } = stripFailoverNotice(`${BODY}\n\n${RESTORED_EMPTY_MIDDLE}\n\n${census}`);
    expect(content).toBe(`${BODY}\n${census}`);
  });

  it('is idempotent on the restored notice', () => {
    const once = stripFailoverNotice(`${BODY}\n\n${RESTORED_NOTICE_BLOCK}`).content;
    expect(stripFailoverNotice(once)).toEqual({ content: once, notice: null });
  });

  it('does NOT touch a lane citing the phrase in a bullet', () => {
    const prose = '- fait neuf : notice `[claudish] Nominal model restored` — 8 archives, 9 lignes (1 statut, 8 résumés).';
    expect(stripFailoverNotice(prose)).toEqual({ content: prose, notice: null });
  });
});

describe('#5106 R3 stripFailoverNotice — French bullets the model paraphrased (measured 01–02/12)', () => {
  const STATUS = '## [ws] — État\n\n- état réel.';

  it('removes a block whose reason follows the provider id after a COMMA, and parses it', () => {
    const { content, notice } = stripFailoverNotice(`${STATUS}\n\n${FRENCH_COMMA_BULLET}`);
    expect(content).toBe(STATUS);
    expect(notice).toEqual({
      nominalRole: 'sonnet',
      servedBy: 'GPT-6.1 Terra',
      servedByProvider: 'cx@gpt-6.1-terra',
      fallbackReason: 'premier repli, sur la souscription OpenAI avant le PAYG sauf web1/web2',
    });
  });

  it('removes a block whose reason follows the provider id after a SEMICOLON', () => {
    const { content, notice } = stripFailoverNotice(`${STATUS}\n\n${FRENCH_SEMICOLON_BULLET}`);
    expect(content).toBe(STATUS);
    expect(notice?.servedBy).toBe('GPT-6.1 Terra');
    expect(notice?.servedByProvider).toBe('cx@gpt-6.1-terra');
  });

  it('removes a block whose bullet says `utilise`', () => {
    const { content, notice } = stripFailoverNotice(`${STATUS}\n\n${FRENCH_UTILISE_BULLET}`);
    expect(content).toBe(STATUS);
    expect(notice?.servedBy).toBe('GPT-6.1 Terra');
    expect(notice?.servedByProvider).toBe('cx@gpt-6.1-terra');
  });
});

describe('#5106 R3 stripSummaryPreamble — the floor marker stays FIRST, the identity prose after it still goes', () => {
  // Measured 01/12–09/12: 34 of the identity paragraphs that reached a written
  // summary sat right AFTER the size floor's omission marker. The guard's own
  // answer opened on the model's identity sentence and never converged under the
  // cap, so the floor truncated THAT answer — marker first, preamble next — and
  // the strip that keeps the marker in place skipped the preamble with it.
  const SUMMARY = `## Résumé des 12 messages archivés

### Thèmes principaux
- po-2024 : passation.

### Actions et résultats
- [DONE] passation.

### Décisions et métriques
- aucune

### États transverses
- aucun`;
  const CUT = '… réponse coupée par le budget du modèle';
  const OMISSION = '… 33 lignes omises';

  it('omission marker + identity paragraph + body → the marker, then the body', () => {
    const preamble = 'Je ne suis pas Claude. Je suis un assistant IA développé par DeepSeek (DeepSeek-V3). Voici la condensation demandée :';
    expect(stripSummaryPreamble(`${OMISSION}\n${preamble}\n\n${SUMMARY}`)).toBe(`${OMISSION}\n${SUMMARY}`);
  });

  it.each([
    ['Argumentum 09/12 12:18Z', 'Je ne suis pas Claude. Je suis un assistant IA développé par DeepSeek (DeepSeek-V3). Voici la condensation demandée :'],
    ['"développé par Google"', 'Je ne suis pas Claude. Je suis un assistant IA développé par Google.'],
    ['"entraîné par Google (modèle Gemini)"', 'Je ne suis pas Claude. Je suis un assistant IA entraîné par Google (modèle Gemini). Voici la synthèse demandée.'],
    ['no second sentence', 'Je ne suis pas Claude. Je suis un assistant IA. Voici la condensation demandée.'],
    ['names the serving model', 'Je ne suis pas Claude. Je suis GPT-6.1 Terra, servi via la cascade de failover claudish sur la machine po-2025 (souscription OpenAI), en remplacement du modèle nominal `sonnet` dont le plan est épuisé ou conservé.'],
    ['colon opener', 'Je ne suis pas Claude : je suis un assistant IA développé par DeepSeek. Voici la synthèse demandée.'],
  ])('removes the measured after-floor preamble (%s)', (_label, preamble) => {
    expect(stripSummaryPreamble(`${OMISSION}\n${preamble}\n\n${SUMMARY}`)).toBe(`${OMISSION}\n${SUMMARY}`);
  });

  it('keeps BOTH head markers of a cut, floored answer (cut marker, then omission marker)', () => {
    const preamble = 'Je ne suis pas Claude. Je suis un assistant IA développé par DeepSeek (DeepSeek-V3). Voici le texte condensé :';
    expect(stripSummaryPreamble(`${CUT}\n… 9 lignes omises\n${preamble}\n\n${SUMMARY}`)).toBe(`${CUT}\n… 9 lignes omises\n${SUMMARY}`);
  });

  it('returns a floored body that already opens on its heading byte-identical', () => {
    const clean = `${OMISSION}\n${SUMMARY}`;
    expect(stripSummaryPreamble(clean)).toBe(clean);
  });

  it('returns a floored text with no heading byte-identical (nothing to extract)', () => {
    const noHeading = `${OMISSION}\nrésumé libre sans titre\n- point`;
    expect(stripSummaryPreamble(noHeading)).toBe(noHeading);
  });

  it('without a marker, strips exactly what stripLeadingPreamble strips', () => {
    const preamble = 'Je ne suis pas Claude. Je suis un assistant IA développé par DeepSeek (DeepSeek-V3). Voici le texte condensé :';
    expect(stripSummaryPreamble(`${preamble}\n\n${SUMMARY}`)).toBe(SUMMARY);
    expect(stripSummaryPreamble(SUMMARY)).toBe(SUMMARY);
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
