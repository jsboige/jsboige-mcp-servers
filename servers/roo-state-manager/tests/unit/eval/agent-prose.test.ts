/**
 * #4992 (1): an agent-written REPORT is not human-authored prose — and the
 * exclusion is by the FORM of the opening, never by the wording.
 *
 * Measured on the #2609 bench (2026-11-28, live, submodule 79887626): the head
 * of the page was filled by agent reports — "Round clos…", "[DONE] posté…",
 * "**Tick … — verdict : nominal**", "**Cycle … — synthèse**", "Veille consommée
 * … **Bilan du cycle**" — plus one scheduled prompt written OUTSIDE this
 * repository. Both discriminators the rubric had were null on them
 * (`machine_output_kind` = null, `harness_turn_kind` = null), so agent prose
 * passed as human prose and took the slots the q4 composition reserves for
 * human-authored passages.
 *
 * WHY THE FORM AND NOT THE AUTHORSHIP (2026-11-28 — then decision (a) of
 * 2026-12-13, re-cut as (iii) on 2026-12-14): a blanket authorship exclusion
 * was implemented and MEASURED on the live bench — the three passages that
 * make a q4 wording green ("J'ai lu tes deux réponses…", "Trois arbitrages
 * sont ouverts…", "#2128 est encore ouverte…") are ALSO `role: assistant`, so
 * the authorship MALUS de-ranked the keepers too and took q4 from 1/4 to 0/4.
 * Decision (a) of #4992 (ai-01, 2026-12-13) overturned that call: assistant
 * authorship IS a fourth proof class, and those keepers no longer count as
 * human passages. Decision (iii) (ai-01, 2026-12-14, comment 7683058568) kept
 * the class as PROVENANCE ONLY: the engine carries the kind, it no longer
 * de-ranks and no longer evicts a passage slot. The ranking is that of main;
 * the rubric predicate below is the whole of rule (a), and with it q4 is RED
 * (0/4 with the rule alone, simulated on the main build) — a red that tells
 * the truth where main's green is carried by assistant prose. The assertions
 * below pin that policy; the agent-REPORT discriminator (form) is unchanged
 * and still tested.
 *
 * RX133 (user, 2026-11-01, option c): exclusion by FORM, never by a free
 * substring. The negative witness below is the proof: a HUMAN decision
 * sentence that QUOTES "[DONE]" stays prose.
 *
 * This suite is CI-INCLUDED on purpose: the live golden suite
 * (tests/eval-harness/**) never runs in CI, so the rule itself must be pinned
 * where CI runs (same contract as q2-rule-a.test.ts / q4-rubric.test.ts).
 */

import { describe, test, expect, afterEach } from 'vitest';
import {
	AGENT_REPORT_MALUS_FACTOR,
	classifyAgentReport,
	effectiveAgentReportKind,
	effectiveAgentReportKindOf,
	isAgentReportMalusEnabled,
} from '../../../src/tools/search/search-semantic.tool.js';
import { classifyQ2HumanPassage } from '../../eval-harness/q2-rule-a.js';
import { isHumanDecisionPassage, PASSAGE_FLOOR_CHARS } from '../../eval-harness/q4-rubric.js';

/**
 * The VERBATIM openings the live bench ranked (2026-11-28, 15:39Z). Each one is
 * a report a lane wrote at the end of a cycle, a tick or a tournee.
 */
const ROUND_CLOS =
	'Round clos. Ce qui a été fait : **#1924 → PR #1927.** Le garde des deux tests LLM de '
	+ '`TestGoldenIntegration` testait la *présence* d\'`OPENAI_API_KEY`, pas sa *validité* : '
	+ 'une clé refusée passait, puis le test échouait ensuite sur le job.';
const DONE_POSTED =
	'[DONE] posté sur workspace-CoursIA. Vérifions le registre des questions user :';
const TICK_VERDICT =
	'**Tick 28/09 ~15:30 (ai-01:Maintenance) — verdict : nominal, aucune action requise** '
	+ '- Disques : C 30,6 % · D 20,9 % (⚠️ issue #41 notait 1,4 % de libre).';
const CYCLE_SYNTHESIS =
	'**Cycle 11:23 — synthèse** Calme plat vérifié : rien à merger (master `f69029c4`, #666 en '
	+ 'HOLD seule), triage vide, aucun post worker Argumentum nouveau.';
const VEILLE_BILAN =
	'Veille consommée (sa sortie est déjà publiée). Cycle complet, rien en vol. **Bilan du cycle** : '
	+ 'périmètre vert — hub `ok/hub`, watchdog 4 ticks OK, 9 619 req/6h, 0 erreur, et **aucun '
	+ '`[LEAK]`** détecté sur la fenêtre.';
const QUERY_ECHO =
	'Requête : `\'coordinator cron cadence decision 3h deep dispatch\'`, workspace all. '
	+ 'Rejouons en direct pour capturer le hit top-1 :';
/** The english form of the same report — measured live (2026-11-28, q4 wording 1). */
const CYCLE_COMPLETE_EN =
	'Cycle complete. Cron `52aa67d6` (4h) alive, no re-arm needed. **Ce cycle** — aucun merge, '
	+ 'par construction : #1071 (po-2024, CI verte, CLEAN) est retenue post-tag par son propre auteur.';

/**
 * Two more measured openings, verbatim from the live #2609 query of 2026-12-07
 * 23:57Z (q4 wording `registry`, `roosync_search` semantic, workspace `*`,
 * exclude_tool_results). Both are `role: assistant` with every kind null, and
 * both took a slot of the top 3 while the rubric counted them as prose:
 *
 *  - top-1: "Cycle bouclé. Récap : …" — the French participle the anchored
 *    family did not know (it only carried "Cycle complet");
 *  - top-3: "Rien à recréer : le cron a survécu…" — a no-op report.
 *
 * They are truncated at the opening: the anchor is the head, and the full turn
 * is in the index.
 */
const CYCLE_BOUCLE =
	'Cycle bouclé. Récap : Cron `0e4a387f` recréé (`23 */5 * * *`), liste vérifiée vide avant '
	+ '(le reboot a bien tué l\'ancien job en mémoire) : aucun doublon.';
const RIEN_A_RECREER =
	'Rien à recréer : le cron a **survécu à la mise à jour** — la session a été reprise, pas tuée, '
	+ 'et son cron session-only est toujours enregistré.';

/**
 * NEGATIVE WITNESSES for the two new anchors: the WORD the anchor keys on is
 * present, the FORM is not. A human decision sentence may name the lifecycle of
 * the registry, or say there is nothing to report.
 */
const HUMAN_CYCLE_LIFECYCLE =
	'Cycle de vie du registre : la décision reste ouverte tant que le user n\'a pas répondu, et la '
	+ 'cadence ne change pas.';
const HUMAN_NOTHING_TO_REPORT =
	'Rien à signaler sur l\'arbitrage #4992 : la question reste ouverte au registre jusqu\'à la '
	+ 'réponse du user.';

/**
 * The three passages that make a q4 wording green. They are ALSO
 * `role: assistant` — the measured reason the authorship rule was rejected on
 * 2026-11-28, and the exact chunks decision (a) of 2026-12-13 now excludes.
 * They stay as the witnesses of the rule: the report classifier must still
 * spare them (form), the q4 rubric must not count them (authorship).
 */
const KEEPER_REGISTRE =
	'J\'ai lu tes deux réponses et traité les messages. Le registre n\'a plus de question ouverte. '
	+ '**#53 (clés des fournisseurs pour po-2028) : envoyées** au coordination, reste la question '
	+ 'des accès du fournisseur de paiement, qui attend toujours une décision.';
const KEEPER_ARBITRAGES =
	'Trois arbitrages sont ouverts. Je vérifie d\'abord leur état actuel, pour vous donner des chiffres '
	+ 'frais et non ceux de ce matin : #2693 (re-scoper), #1171 (différé) et Copilot (pilote borné '
	+ 'ou standing-by accepté).';
const KEEPER_ISSUE =
	'#2128 est encore ouverte alors que l\'arbitrage est acté depuis des tours — sur le dashboard '
	+ 'seulement, pas sur la surface qu\'un tiers peut ouvrir. Je lis l\'issue avant d\'y statuer.';

/**
 * NEGATIVE WITNESS (the issue asks for it by name): a real HUMAN decision
 * sentence that QUOTES "[DONE]". It carries the coordination vocabulary and is
 * well above the passage floor — ONLY the form of the opening can spare it.
 */
const HUMAN_QUOTING_DONE =
	'La décision sur #4915 est prise : le [DONE] posté par la lane n\'engage pas l\'arbitrage, la '
	+ 'cadence reste à 4 h et la question reste ouverte au registre jusqu\'à la réponse du user.';

describe('#4992 the agent REPORT classifier: authorship AND form', () => {
	afterEach(() => {
		delete process.env.SEMANTIC_AGENT_REPORT_MALUS;
	});

	test('every measured report opening is classified, whatever its role', () => {
		expect(classifyAgentReport(ROUND_CLOS, 'assistant')).toBe('agent_report');
		expect(classifyAgentReport(DONE_POSTED, 'assistant')).toBe('agent_report');
		expect(classifyAgentReport(TICK_VERDICT, 'assistant')).toBe('agent_report');
		expect(classifyAgentReport(CYCLE_SYNTHESIS, 'assistant')).toBe('agent_report');
		expect(classifyAgentReport(VEILLE_BILAN, 'assistant')).toBe('agent_report');
		expect(classifyAgentReport(QUERY_ECHO, 'assistant')).toBe('agent_report');
		expect(classifyAgentReport(CYCLE_COMPLETE_EN, 'assistant')).toBe('agent_report');
	});

	test('the two openings measured on 2026-12-07 are classified too', () => {
		expect(classifyAgentReport(CYCLE_BOUCLE, 'assistant')).toBe('agent_report');
		expect(classifyAgentReport(RIEN_A_RECREER, 'assistant')).toBe('agent_report');
		// The role gate still holds: the same forms in the user role stay prose.
		expect(classifyAgentReport(CYCLE_BOUCLE, 'user')).toBeNull();
		expect(classifyAgentReport(RIEN_A_RECREER, 'user')).toBeNull();
	});

	test('the two new anchors key on the form, not on the word', () => {
		expect(classifyAgentReport(HUMAN_CYCLE_LIFECYCLE, 'assistant')).toBeNull();
		expect(classifyAgentReport(HUMAN_NOTHING_TO_REPORT, 'assistant')).toBeNull();
	});

	test('the three measured keepers are NOT reports — the form separates them', () => {
		expect(classifyAgentReport(KEEPER_REGISTRE, 'assistant')).toBeNull();
		expect(classifyAgentReport(KEEPER_ARBITRAGES, 'assistant')).toBeNull();
		expect(classifyAgentReport(KEEPER_ISSUE, 'assistant')).toBeNull();
	});

	test('the negative witness is NOT a report, even though it quotes "[DONE]"', () => {
		expect(classifyAgentReport(HUMAN_QUOTING_DONE, 'user')).toBeNull();
		expect(classifyAgentReport(HUMAN_QUOTING_DONE, 'assistant')).toBeNull();
	});

	test('authorship ALONE is not the anchor — a report written in the user role is not one', () => {
		// The role gate keeps a HUMAN turn that opens with a dashboard tag prose.
		expect(classifyAgentReport(DONE_POSTED, 'user')).toBeNull();
		// And a report in the assistant role IS one: the form is the discriminator.
		expect(classifyAgentReport(ROUND_CLOS, 'assistant')).toBe('agent_report');
	});

	test('the anchor is the OPENING: a report quoted inside a sentence is prose', () => {
		const QUOTED = 'Hier, un agent a écrit : ' + ROUND_CLOS;
		expect(classifyAgentReport(QUOTED, 'assistant')).toBeNull();
	});

	test('the malus factor is the one the issue names (×0.85, like machine output)', () => {
		expect(AGENT_REPORT_MALUS_FACTOR).toBe(0.85);
	});
});

describe('#4992 q4 rubric (a): an agent report is not a human decision passage', () => {
	afterEach(() => {
		delete process.env.SEMANTIC_AGENT_REPORT_MALUS;
		// decision (a)/(iii) adds a second class: the rollback tests below turn it off.
		delete process.env.SEMANTIC_ASSISTANT_TURN_PROVENANCE;
		// decision (iv) adds the authorship bins: the rollback tests turn them off too.
		delete process.env.SEMANTIC_AUTHORSHIP_BINS;
	});

	test('the report that carries the coordination vocabulary never counts', () => {
		// QUERY_ECHO holds "decision" — without the rule it PASSES the vocabulary
		// gate and is counted as a human decision passage. That is the red witness.
		expect(QUERY_ECHO.length).toBeGreaterThanOrEqual(PASSAGE_FLOOR_CHARS);
		expect(QUERY_ECHO).toMatch(/arbitrage|arbitration|décision|decision|en attente|pending|ouverte?/i);
		expect(isHumanDecisionPassage({ snippet: QUERY_ECHO, chunk_type: 'message_exchange', role: 'assistant' })).toBe(false);
	});

	test('a report never counts, by the kind the engine carried', () => {
		expect(isHumanDecisionPassage({
			snippet: KEEPER_REGISTRE,
			chunk_type: 'message_exchange',
			role: 'assistant',
			agent_report_kind: 'agent_report',
		})).toBe(false);
	});

	test('the three measured keepers no longer count: authorship supersedes form (decision (a), 2026-12-13)', () => {
		// GREEN under the 2026-11-28 policy (the form spared them), RED now. With
		// the rule alone — decision (iii), no score factor, no slot eviction —
		// this IS the q4 red: 0/4 with the rule alone, simulated on the main
		// build (roo-extensions#4992, comment 7683058568), pinned here.
		expect(isHumanDecisionPassage({ snippet: KEEPER_REGISTRE, chunk_type: 'message_exchange', role: 'assistant' })).toBe(false);
		expect(isHumanDecisionPassage({ snippet: KEEPER_ARBITRAGES, chunk_type: 'message_exchange', role: 'assistant' })).toBe(false);
		expect(isHumanDecisionPassage({ snippet: KEEPER_ISSUE, chunk_type: 'message_exchange', role: 'assistant' })).toBe(false);
		// The same text under the user role is still prose: only authorship moved.
		expect(isHumanDecisionPassage({ snippet: KEEPER_ARBITRAGES, chunk_type: 'message_exchange', role: 'user', authorship_bin: 'human_passages' })).toBe(true);
	});

	test('the negative witness: a human decision sentence quoting "[DONE]" still counts', () => {
		expect(HUMAN_QUOTING_DONE.length).toBeGreaterThanOrEqual(PASSAGE_FLOOR_CHARS);
		expect(isHumanDecisionPassage({ snippet: HUMAN_QUOTING_DONE, chunk_type: 'message_exchange', role: 'user', authorship_bin: 'human_passages' })).toBe(true);
		// Decision (a): the same sentence in the assistant role is agent-authored,
		// so it is not a HUMAN passage — the form witness survives at `user`.
		expect(isHumanDecisionPassage({ snippet: HUMAN_QUOTING_DONE, chunk_type: 'message_exchange', role: 'assistant' })).toBe(false);
	});

	test('rollback: the switch covers the whole handling — the rule counts it again', () => {
		// The chunk is `role: assistant`, so the report policy's rollback is only
		// observable with the authorship class off too: one class off does not
		// resurrect another class's exclusion (one class, one exclusion). Since
		// decision (iv) the bins are a third layer: the whole authorship chain
		// (iii + iv) must be off for the chunk to count again.
		process.env.SEMANTIC_AGENT_REPORT_MALUS = '0';
		process.env.SEMANTIC_ASSISTANT_TURN_PROVENANCE = '0';
		process.env.SEMANTIC_AUTHORSHIP_BINS = '0';
		expect(isHumanDecisionPassage({ snippet: QUERY_ECHO, chunk_type: 'message_exchange', role: 'assistant' })).toBe(true);
	});

	test('rollback: the carried kind is not honoured either (the policy is whole or absent)', () => {
		process.env.SEMANTIC_AGENT_REPORT_MALUS = '0';
		// Same interaction as above: the authorship chain (iii + iv) must be off
		// for the carried report kind to be honoured again.
		process.env.SEMANTIC_ASSISTANT_TURN_PROVENANCE = '0';
		process.env.SEMANTIC_AUTHORSHIP_BINS = '0';
		expect(isHumanDecisionPassage({
			snippet: KEEPER_REGISTRE,
			chunk_type: 'message_exchange',
			role: 'assistant',
			agent_report_kind: 'agent_report',
		})).toBe(true);
	});
});

describe('#4992 q2 rubric (a): the best passage must not be an agent report', () => {
	afterEach(() => {
		delete process.env.SEMANTIC_AGENT_REPORT_MALUS;
		// decision (a)/(iii) and (iv): the rule reads the author too, so the
		// rollback test below turns those classes off, like the q4 block above.
		delete process.env.SEMANTIC_ASSISTANT_TURN_PROVENANCE;
		delete process.env.SEMANTIC_AUTHORSHIP_BINS;
	});

	test('an agent report is reported under its own kind, not as prose', () => {
		const verdict = classifyQ2HumanPassage({ snippet: QUERY_ECHO, chunk_type: 'message_exchange', role: 'assistant' });
		expect(verdict.ok).toBe(false);
		expect(verdict.observed).toBe('agent_report');
	});

	test('the carried kind is enough — the snippet may start anywhere', () => {
		const verdict = classifyQ2HumanPassage({
			snippet: '…suite du tour précédent, la cadence reste à 4 h et la question est ouverte.',
			chunk_type: 'message_exchange',
			role: 'assistant',
			agent_report_kind: 'agent_report',
		});
		expect(verdict.ok).toBe(false);
		expect(verdict.observed).toBe('agent_report');
	});

	test('the negative witness: a human decision sentence quoting "[DONE]" stays prose', () => {
		// decision (iv): the sentence is human-authored, so the engine binned it
		// `human_passages` — a chunk with no bin is not a human passage.
		const verdict = classifyQ2HumanPassage({ snippet: HUMAN_QUOTING_DONE, chunk_type: 'message_exchange', role: 'user', authorship_bin: 'human_passages' });
		expect(verdict.ok).toBe(true);
		expect(verdict.observed).toBe('prose');
	});

	test('a keeper is spared by its FORM; its AUTHOR is what the rule reads (decision (a))', () => {
		// The measured keeper is `role: assistant`: authorship supersedes form,
		// so q2 excludes it under its own kind, exactly like q4 above. The same
		// text under the human author is still prose — the form spares it.
		const verdict = classifyQ2HumanPassage({ snippet: KEEPER_ARBITRAGES, chunk_type: 'message_exchange', role: 'user', authorship_bin: 'human_passages' });
		expect(verdict.ok).toBe(true);
		expect(verdict.observed).toBe('prose');
		const asAssistant = classifyQ2HumanPassage({ snippet: KEEPER_ARBITRAGES, chunk_type: 'message_exchange', role: 'assistant', authorship_bin: 'human_passages' });
		expect(asAssistant.ok).toBe(false);
		expect(asAssistant.observed).toBe('assistant_turn');
	});

	test('rollback: the switch covers the whole handling', () => {
		// The chunk is `role: assistant`, so the report policy's rollback is only
		// observable with the authorship classes off too (one class, one
		// exclusion) — the same interaction as the q4 rollbacks above.
		process.env.SEMANTIC_AGENT_REPORT_MALUS = '0';
		process.env.SEMANTIC_ASSISTANT_TURN_PROVENANCE = '0';
		process.env.SEMANTIC_AUTHORSHIP_BINS = '0';
		const verdict = classifyQ2HumanPassage({ snippet: QUERY_ECHO, chunk_type: 'message_exchange', role: 'assistant' });
		expect(verdict.ok).toBe(true);
		expect(verdict.observed).toBe('prose');
	});
});

describe('#4992 the policy helpers', () => {
	afterEach(() => {
		delete process.env.SEMANTIC_AGENT_REPORT_MALUS;
	});

	test('the switch is read at call time', () => {
		expect(isAgentReportMalusEnabled()).toBe(true);
		process.env.SEMANTIC_AGENT_REPORT_MALUS = '0';
		expect(isAgentReportMalusEnabled()).toBe(false);
	});

	test('the policy form returns null when the switch is off, whatever the content', () => {
		process.env.SEMANTIC_AGENT_REPORT_MALUS = '0';
		expect(effectiveAgentReportKind(ROUND_CLOS, 'assistant')).toBeNull();
		expect(effectiveAgentReportKindOf('agent_report', ROUND_CLOS, 'assistant')).toBeNull();
	});

	test('the carried kind is honoured when the policy is on', () => {
		expect(effectiveAgentReportKindOf('agent_report', KEEPER_REGISTRE, 'assistant')).toBe('agent_report');
		expect(effectiveAgentReportKindOf(null, ROUND_CLOS, 'assistant')).toBe('agent_report');
	});
});
