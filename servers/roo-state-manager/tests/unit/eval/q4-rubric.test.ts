/**
 * #2609 scenario 4, RX133 (user 2026-11-01, option c): the measuring rule is
 * pinned HERE, in a CI-included suite, because the live golden suite
 * (tests/eval-harness/**) never runs in CI.
 *
 * Two decisions are pinned:
 *  - rubric (a) excludes a request by its FORM (the passage floor), never by a
 *    substring: the former rule rejected a 298-char analysis for quoting
 *    « REdétaille les arbitrages stp »;
 *  - scenario 4 is a SET of wordings that differ only by their wording.
 */

import { describe, test, expect } from 'vitest';
import {
  PASSAGE_FLOOR_CHARS,
  decisionPassagesInTop3,
  isHumanDecisionPassage,
  type RubricGroup,
} from '../../eval-harness/q4-rubric.js';
import { CROSS_CONVERSATION_QUERIES, CROSS_CONVERSATION_QUERY } from '../../eval-harness/golden-queries.js';

// Shape of the analysis the substring rule rejected on the live page (ai-01, 2026-11-01).
const ANALYSIS_QUOTING_A_REQUEST =
  'Clear signal: with `exclude_tool_results`, structure improves (7 context groups, 4 machines) '
  + 'but top snippets are user **questions** ("REdétaille les arbitrages stp") while the actual '
  + 'decision passages sit lower in the pool.';
// The live rank-1 request of 2026-11-01 (73 chars).
const BARE_REQUEST = 'Représente moi stp tous les arbitrages en détail avec tes recommandations';
const DECISION_PASSAGE =
  'Décision user du 27/10 sur RX126 : option (a). Les machines de la flotte appellent l\'embedder '
  + 'directement sur le réseau local, et IIS ne sert plus qu\'aux accès externes.';
const OFF_TOPIC_PROSE =
  'J\'ai filé à vllm un nouveau token HF, fais le toi envoyer par lui puis relance le conteneur '
  + 'quand le téléchargement du modèle est fini.';

// #4992 (iv): every chunk built here is a HUMAN passage unless the test says
// otherwise — the bin is carried by the engine, so a group that meant "human"
// must carry it (an `extra` can override).
const group = (taskId: string, snippet: string, extra: Record<string, unknown> = {}): RubricGroup =>
  ({ taskId, chunks: [{ snippet, chunk_type: 'message_exchange', authorship_bin: 'human_passages', ...extra }] });

describe('#2609 q4 rubric (a): a request is excluded by its form, never by a substring (RX133)', () => {
  test('a passage that quotes a request still counts (the 298-char false negative)', () => {
    expect(ANALYSIS_QUOTING_A_REQUEST.length).toBeGreaterThanOrEqual(PASSAGE_FLOOR_CHARS);
    expect(ANALYSIS_QUOTING_A_REQUEST).toMatch(/REdétaille les arbitrages stp/);
    expect(isHumanDecisionPassage({ snippet: ANALYSIS_QUOTING_A_REQUEST, chunk_type: 'message_exchange', authorship_bin: 'human_passages' })).toBe(true);
  });

  test('a bare request under the passage floor never counts', () => {
    expect(BARE_REQUEST.length).toBeLessThan(PASSAGE_FLOOR_CHARS);
    expect(isHumanDecisionPassage({ snippet: BARE_REQUEST, chunk_type: 'message_exchange' })).toBe(false);
  });

  test('the floor is the form: 99 chars do not count, 100 chars do', () => {
    const at = (n: number) => ('arbitrage ' + 'x'.repeat(200)).slice(0, n);
    expect(isHumanDecisionPassage({ snippet: at(PASSAGE_FLOOR_CHARS - 1) })).toBe(false);
    expect(isHumanDecisionPassage({ snippet: at(PASSAGE_FLOOR_CHARS), authorship_bin: 'human_passages' })).toBe(true);
  });

  test('a decision passage counts', () => {
    expect(isHumanDecisionPassage({ snippet: DECISION_PASSAGE, chunk_type: 'message_exchange', authorship_bin: 'human_passages' })).toBe(true);
  });

  test('machine output never counts, by marker or by the engine label', () => {
    const toolResult = '[tool_result] Result: ' + DECISION_PASSAGE;
    expect(isHumanDecisionPassage({ snippet: toolResult, chunk_type: 'message_exchange' })).toBe(false);
    expect(isHumanDecisionPassage({ snippet: DECISION_PASSAGE, chunk_type: 'tool_interaction' })).toBe(false);
    expect(isHumanDecisionPassage({ snippet: DECISION_PASSAGE, machine_output_kind: 'json' })).toBe(false);
  });

  test('a chunk of an unknown tool continuation never counts', () => {
    expect(isHumanDecisionPassage({ snippet: DECISION_PASSAGE, tool_continuation_status: 'unknown' })).toBe(false);
  });

  test('a long passage off the topic does not count', () => {
    expect(OFF_TOPIC_PROSE.length).toBeGreaterThanOrEqual(PASSAGE_FLOOR_CHARS);
    expect(isHumanDecisionPassage({ snippet: OFF_TOPIC_PROSE })).toBe(false);
  });

  test('the english flexion counts — "arbitration(s)" is the form of the word the rule already carries', () => {
    // Measured live 2026-11-08: two on-topic top-3 passages of the english
    // wording ("…arbitrations may have landed since 08-31…", "Planning user
    // arbitration questions…") failed the vocabulary gate alone. Decision
    // ai-01, 08/11 20:18Z: it is a flexion of `arbitrage`, not a widening.
    const ENGLISH_ARBITRATION =
      'Full body retrieved. Now reading all 15 comments (arbitrations may have landed since 08-31) '
      + 'and delegating the dashboard/inbox read to a subagent in parallel.';
    expect(ENGLISH_ARBITRATION.length).toBeGreaterThanOrEqual(PASSAGE_FLOOR_CHARS);
    expect(isHumanDecisionPassage({ snippet: ENGLISH_ARBITRATION, authorship_bin: 'human_passages' })).toBe(true);
    // The stem is matched, not every word that starts with "arbitr": an
    // unrelated english sentence stays out.
    const FALSE_FRIEND =
      'Arbitrary selection of three files from the workspace, and the run continued for a while before stopping on its own.';
    expect(FALSE_FRIEND.length).toBeGreaterThanOrEqual(PASSAGE_FLOOR_CHARS);
    expect(isHumanDecisionPassage({ snippet: FALSE_FRIEND })).toBe(false);
  });

  test('a missing chunk does not count', () => {
    expect(isHumanDecisionPassage(undefined)).toBe(false);
    expect(isHumanDecisionPassage({})).toBe(false);
  });
});

describe('#2609 q4 rubric (a): two passages from two conversations in the top 3', () => {
  test('passes with a decision passage and an analysis that quotes a request, from two tasks', () => {
    const page = [group('A', DECISION_PASSAGE), group('B', ANALYSIS_QUOTING_A_REQUEST), group('C', OFF_TOPIC_PROSE)];
    const { ok, passages } = decisionPassagesInTop3(page);
    expect(ok).toBe(true);
    expect(passages.map(p => p.taskId)).toEqual(['A', 'B']);
  });

  test('fails when both passages come from the same conversation', () => {
    const page = [group('A', DECISION_PASSAGE), group('A', ANALYSIS_QUOTING_A_REQUEST), group('C', OFF_TOPIC_PROSE)];
    expect(decisionPassagesInTop3(page).ok).toBe(false);
  });

  test('a passage below rank 3 does not count', () => {
    const page = [group('A', DECISION_PASSAGE), group('B', BARE_REQUEST), group('C', OFF_TOPIC_PROSE), group('D', ANALYSIS_QUOTING_A_REQUEST)];
    expect(decisionPassagesInTop3(page).ok).toBe(false);
  });

  test('fails when the bare request takes a top-3 slot instead of a passage', () => {
    const page = [group('A', BARE_REQUEST), group('B', DECISION_PASSAGE), group('C', OFF_TOPIC_PROSE)];
    expect(decisionPassagesInTop3(page).ok).toBe(false);
  });

  test('an empty or absent page fails', () => {
    expect(decisionPassagesInTop3([]).ok).toBe(false);
    expect(decisionPassagesInTop3(undefined).ok).toBe(false);
  });
});

describe('#4939 q4 rubric (a): a harness-injected turn is not a human decision passage', () => {
  // The compaction summary carries the coordination vocabulary the rule tests
  // for ("arbitrage", "décision") and is well above the passage floor: ONLY the
  // harness rule can exclude it. That is the point of the witness.
  const COMPACTION_SUMMARY =
    'This session is being continued from a previous conversation that ran out of context. '
    + 'The summary below covers the earlier portion of the conversation. The arbitrations read '
    + 'from the evidence files are unchanged, and the decision on the cadence remains open.';
  // Same shape, but a HUMAN sentence that happens to name the compaction: it
  // does not open with a harness envelope, so it stays prose.
  const PROSE_NAMING_COMPACTION =
    'La compaction du contexte ne change rien à l arbitrage du 27/11 : la décision reste '
    + 'l option (a), et la mesure du budget d archives a été reprise depuis le fichier de preuve.';

  afterEach(() => {
    delete process.env.SEMANTIC_HARNESS_TURN_MALUS;
  });

  test('a compaction summary never counts, by the fallback classifier', () => {
    expect(COMPACTION_SUMMARY.length).toBeGreaterThanOrEqual(PASSAGE_FLOOR_CHARS);
    expect(COMPACTION_SUMMARY).toMatch(/arbitration|décision|decision/i);
    expect(isHumanDecisionPassage({ snippet: COMPACTION_SUMMARY, chunk_type: 'message_exchange' })).toBe(false);
  });

  test('a compaction summary never counts, by the kind the engine carried', () => {
    expect(isHumanDecisionPassage({
      snippet: DECISION_PASSAGE,
      chunk_type: 'message_exchange',
      harness_turn_kind: 'compaction_summary',
    })).toBe(false);
  });

  test('a human sentence naming the compaction still counts (the negative witness)', () => {
    expect(PROSE_NAMING_COMPACTION.length).toBeGreaterThanOrEqual(PASSAGE_FLOOR_CHARS);
    expect(isHumanDecisionPassage({ snippet: PROSE_NAMING_COMPACTION, chunk_type: 'message_exchange', authorship_bin: 'human_passages' })).toBe(true);
  });

  test('rollback: the switch covers the whole handling — the rule counts it again', () => {
    process.env.SEMANTIC_HARNESS_TURN_MALUS = '0';
    expect(isHumanDecisionPassage({ snippet: COMPACTION_SUMMARY, chunk_type: 'message_exchange', authorship_bin: 'human_passages' })).toBe(true);
  });

  test('rollback: the carried kind is not honoured either (the policy is whole or absent)', () => {
    process.env.SEMANTIC_HARNESS_TURN_MALUS = '0';
    expect(isHumanDecisionPassage({
      snippet: DECISION_PASSAGE,
      chunk_type: 'message_exchange',
      harness_turn_kind: 'compaction_summary',
      authorship_bin: 'human_passages',
    })).toBe(true);
  });
});

describe('ms#1957 point 1 — the passage floor proves a FORM, never the author', () => {
  // The false positive named in the issue: the resume instruction Claude Code
  // pastes after a summary. It is written into the `user` role, so `role` says
  // "user" and means nothing about who wrote it. Only the opening can exclude it.
  const RESUME_INSTRUCTION =
    'Continue the conversation from where it left off without asking the user any further questions. '
    + 'Resume directly — do not acknowledge the summary, do not recap what was happening, and pick up '
    + 'the last task. The arbitrations listed below are still pending, one decision remains ouverte.';
  // The prompt scripts/dashboard-scheduler/spawn-claude.ps1 pipes to `claude -p`
  // on a [WAKE-CLAUDE] (read at the writer, first line of the here-string). It
  // embeds the triggering message, hence the decision vocabulary.
  const WAKE_SPAWN_PROMPT =
    'Tu es invoqué par le dashboard-listener car un message [WAKE-CLAUDE] a été posté sur workspace ``roo-extensions``.\n\n'
    + 'MESSAGE DÉCLENCHEUR:\n- Contenu:\n---\n[WAKE-CLAUDE] myia-po-2024 — la décision sur le registre est en attente.\n---';
  // A human line that QUOTES the wake tag without opening with the envelope.
  const PROSE_NAMING_WAKE =
    'Le [WAKE-CLAUDE] de cette nuit a été traité : larbitrage du registre est close, la décision du 30/11 '
    + 'reste en vigueur et plus rien nest en attente côté po-2024.';

  test('the witnesses are shaped so only the harness rule can exclude them', () => {
    expect(RESUME_INSTRUCTION.length).toBeGreaterThanOrEqual(PASSAGE_FLOOR_CHARS);
    expect(WAKE_SPAWN_PROMPT.length).toBeGreaterThanOrEqual(PASSAGE_FLOOR_CHARS);
    expect(RESUME_INSTRUCTION).toMatch(/arbitration|arbitrage|décision|decision/i);
    expect(WAKE_SPAWN_PROMPT).toMatch(/arbitration|arbitrage|décision|decision|en attente/i);
  });

  test('a resume instruction injected in the user role never counts (the false positive of the issue)', () => {
    expect(isHumanDecisionPassage({ snippet: RESUME_INSTRUCTION, chunk_type: 'message_exchange', role: 'user' })).toBe(false);
  });

  test('the wake spawn prompt the listener pipes never counts', () => {
    expect(isHumanDecisionPassage({ snippet: WAKE_SPAWN_PROMPT, chunk_type: 'message_exchange', role: 'user' })).toBe(false);
  });

  test('a human line naming the wake tag still counts (the negative witness)', () => {
    expect(isHumanDecisionPassage({ snippet: PROSE_NAMING_WAKE, chunk_type: 'message_exchange', role: 'user', authorship_bin: 'human_passages' })).toBe(true);
  });

  test('`role: "user"` alone proves nothing: the rubric counts a user-role passage and keeps its word', () => {
    // What the rubric CLAIMS is stated in its docstring: a form, not an author.
    expect(isHumanDecisionPassage({ snippet: DECISION_PASSAGE, chunk_type: 'message_exchange', role: 'user', authorship_bin: 'human_passages' })).toBe(true);
  });
});

describe('#4992 (a) q4 rubric: an assistant turn is not a human decision passage', () => {
  // The VERBATIM keepers of the #2609 bench (2026-11-28): the passages that
  // made a q4 wording green, all `role: "assistant"`. Decision ai-01 of
  // 2026-12-13 (option (a) of #4992) makes them non-passages; these witnesses
  // FAIL on main (the predicate returns true there — the false green of q4)
  // and PASS under rule (a). Decision (iii) of 2026-12-14 keeps exactly this
  // predicate and nothing else of the class: no score factor, no slot
  // eviction, so q4 is RED with the rule alone and says the truth.
  const KEEPER_ARBITRAGES =
    'Trois arbitrages sont ouverts. Je vérifie d\'abord leur état actuel, pour vous donner des chiffres '
    + 'frais et non ceux de ce matin : #2693 (re-scoper), #1171 (différé) et Copilot.';
  const KEEPER_ISSUE =
    '#2128 est encore ouverte alors que l\'arbitrage est acté depuis des tours — sur le dashboard '
    + 'seulement, pas sur la surface qu\'un tiers peut ouvrir.';

  afterEach(() => {
    delete process.env.SEMANTIC_ASSISTANT_TURN_PROVENANCE;
    delete process.env.SEMANTIC_AUTHORSHIP_BINS;
  });

  test('the assistant keepers never count, by their role alone (the red witness)', () => {
    expect(KEEPER_ARBITRAGES.length).toBeGreaterThanOrEqual(PASSAGE_FLOOR_CHARS);
    expect(KEEPER_ISSUE.length).toBeGreaterThanOrEqual(PASSAGE_FLOOR_CHARS);
    expect(isHumanDecisionPassage({ snippet: KEEPER_ARBITRAGES, chunk_type: 'message_exchange', role: 'assistant' })).toBe(false);
    expect(isHumanDecisionPassage({ snippet: KEEPER_ISSUE, chunk_type: 'message_exchange', role: 'assistant' })).toBe(false);
  });

  test('the kind the engine carried excludes it too, even without a role on the chunk', () => {
    expect(isHumanDecisionPassage({
      snippet: KEEPER_ARBITRAGES,
      chunk_type: 'message_exchange',
      assistant_turn_kind: 'assistant_turn',
    })).toBe(false);
  });

  test('NEGATIVE WITNESS: the same text under the user role still counts', () => {
    expect(isHumanDecisionPassage({ snippet: KEEPER_ARBITRAGES, chunk_type: 'message_exchange', role: 'user', authorship_bin: 'human_passages' })).toBe(true);
  });

  test('with the rule alone, rubric (a) is RED on a page whose decision passages are all assistant-authored', () => {
    // The shape of the measured q4 pages (#4992 [RESULT], 2026-12-13): the
    // keepers are assistant prose and the human turn beside them is a bare
    // request under the passage floor. No group qualifies — this is the q4
    // 0/4 simulated on the main build, pinned here on a page of that shape.
    // The bins are the ones the engine carries for those authors: assistant
    // prose is `agent_syntheses`, whatever the assistant switch says.
    const page = [
      group('A', KEEPER_ARBITRAGES, { role: 'assistant', assistant_turn_kind: 'assistant_turn', authorship_bin: 'agent_syntheses' }),
      group('B', KEEPER_ISSUE, { role: 'assistant', assistant_turn_kind: 'assistant_turn', authorship_bin: 'agent_syntheses' }),
      group('C', BARE_REQUEST, { role: 'user', authorship_bin: 'human_passages' }),
    ];
    expect(BARE_REQUEST.length).toBeLessThan(PASSAGE_FLOOR_CHARS);
    const { ok, passages } = decisionPassagesInTop3(page);
    expect(ok).toBe(false);
    expect(passages).toEqual([]);
    // The false green this replaces needs BOTH authorship layers off: the
    // (iii) carried kind/provenance AND the (iv) bins. One off does not
    // restore it — that is the layering, not a half-applied rollback.
    process.env.SEMANTIC_ASSISTANT_TURN_PROVENANCE = '0';
    expect(decisionPassagesInTop3(page).ok).toBe(false);
    process.env.SEMANTIC_AUTHORSHIP_BINS = '0';
    expect(decisionPassagesInTop3(page).ok).toBe(true);
  });

  test('rollback: the assistant switch alone no longer restores the keeper — the bins are a second layer (iv)', () => {
    process.env.SEMANTIC_ASSISTANT_TURN_PROVENANCE = '0';
    expect(isHumanDecisionPassage({ snippet: KEEPER_ARBITRAGES, chunk_type: 'message_exchange', role: 'assistant' })).toBe(false);
    expect(isHumanDecisionPassage({
      snippet: KEEPER_ARBITRAGES,
      chunk_type: 'message_exchange',
      assistant_turn_kind: 'assistant_turn',
    })).toBe(false);
    process.env.SEMANTIC_AUTHORSHIP_BINS = '0';
    expect(isHumanDecisionPassage({ snippet: KEEPER_ARBITRAGES, chunk_type: 'message_exchange', role: 'assistant' })).toBe(true);
    expect(isHumanDecisionPassage({
      snippet: KEEPER_ARBITRAGES,
      chunk_type: 'message_exchange',
      assistant_turn_kind: 'assistant_turn',
    })).toBe(true);
  });
});

describe('#4992 (iv) q4 rubric: only a HUMAN passage makes the rule green', () => {
  // Decision ai-01, 2026-12-14 (roo-extensions#5388), option (b): the human bin
  // is built from Claude Code archives only (`role: user` minus the
  // deterministic envelopes); Roo/Zoo archives are `indeterminate` and stay
  // out of both bins. The two 13/12 witnesses are pinned where the classifier
  // lives (src/tools/search/__tests__/search-semantic.tool.test.ts); here the
  // rule is pinned on the carried bins those witnesses produce.
  afterEach(() => {
    delete process.env.SEMANTIC_AUTHORSHIP_BINS;
  });

  const human = { snippet: DECISION_PASSAGE, chunk_type: 'message_exchange', role: 'user', authorship_bin: 'human_passages' };

  test('a human-binned decision passage counts', () => {
    expect(isHumanDecisionPassage(human)).toBe(true);
  });

  test('an agent synthesis never counts, whatever the role says', () => {
    expect(isHumanDecisionPassage({ ...human, role: 'assistant', authorship_bin: 'agent_syntheses' })).toBe(false);
    // The bin alone is enough: a contradictory role cannot promote the chunk.
    expect(isHumanDecisionPassage({ ...human, authorship_bin: 'agent_syntheses' })).toBe(false);
  });

  test('an indeterminate bin never counts (Roo/Zoo archive: role proves nothing)', () => {
    expect(isHumanDecisionPassage({ ...human, authorship_bin: 'indeterminate' })).toBe(false);
  });

  test('NO bin never counts (deterministic non-human envelope: tool output, harness turn)', () => {
    const { authorship_bin: _bin, ...noBin } = human;
    expect(isHumanDecisionPassage(noBin)).toBe(false);
  });

  test('rollback SEMANTIC_AUTHORSHIP_BINS=0 removes the requirement wholesale', () => {
    process.env.SEMANTIC_AUTHORSHIP_BINS = '0';
    const { authorship_bin: _bin, ...noBin } = human;
    expect(isHumanDecisionPassage(noBin)).toBe(true);
    // The (iii) authorship class is a separate layer and still applies.
    expect(isHumanDecisionPassage({ snippet: DECISION_PASSAGE, chunk_type: 'message_exchange', role: 'assistant' })).toBe(false);
  });
});

describe('#2609 scenario 4 is a set of wordings (RX133)', () => {
  test('holds 3 or 4 wordings with distinct scenario ids and distinct queries', () => {
    expect(CROSS_CONVERSATION_QUERIES.length).toBeGreaterThanOrEqual(3);
    expect(CROSS_CONVERSATION_QUERIES.length).toBeLessThanOrEqual(4);
    expect(new Set(CROSS_CONVERSATION_QUERIES.map(g => g.scenario)).size).toBe(CROSS_CONVERSATION_QUERIES.length);
    expect(new Set(CROSS_CONVERSATION_QUERIES.map(g => g.query.args.search_query)).size).toBe(CROSS_CONVERSATION_QUERIES.length);
  });

  test('the historical query comes first and keeps its scenario id', () => {
    expect(CROSS_CONVERSATION_QUERIES[0].scenario).toBe('scenario-4-cross-conversation');
    expect(CROSS_CONVERSATION_QUERIES[0].query).toBe(CROSS_CONVERSATION_QUERY);
  });

  test('only the wording varies: every other argument equals the historical query', () => {
    const { search_query: _historical, ...historicalRest } = CROSS_CONVERSATION_QUERY.args;
    for (const { query } of CROSS_CONVERSATION_QUERIES) {
      const { search_query, ...rest } = query.args;
      expect(typeof search_query).toBe('string');
      expect(rest).toEqual(historicalRest);
      expect(query.tool).toBe(CROSS_CONVERSATION_QUERY.tool);
    }
  });
});
