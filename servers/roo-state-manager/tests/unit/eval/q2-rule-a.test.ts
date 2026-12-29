/**
 * #4939 — rubric (a) of golden scenario 2 (Epic #2609), pinned in a CI-INCLUDED
 * suite.
 *
 * The live golden suite (tests/eval-harness/**) never runs in CI, so the rule
 * that grades it must be pinned where CI runs. Same reason and same shape as
 * tests/unit/eval/q4-rubric.test.ts.
 *
 * What this pins:
 *  - a machine output is never a human passage (the historical rule);
 *  - a HARNESS-INJECTED turn (compaction summary, resume instruction,
 *    scheduler prompt) is never a human passage either — the harness writes
 *    into the `user` role and those turns carry the coordination vocabulary a
 *    decision passage should carry;
 *  - the exclusion is by FORM, never by vocabulary: a human sentence naming the
 *    compaction still counts;
 *  - the rollback switch covers the WHOLE rule, carried kind included;
 *  - #4992 (a)/(iii) and (iv): an ASSISTANT turn is agent-authored prose
 *    whatever its form, and only a chunk the engine binned `human_passages`
 *    is a human passage — the author is read the way q4-rubric.ts reads it.
 */

import { describe, test, expect, afterEach } from 'vitest';
import { classifyQ2HumanPassage, type Q2BestChunk } from '../../eval-harness/q2-rule-a.js';

// #4992 (iv): the engine bins every chunk it judges human, so a witness that
// must be excluded by ANOTHER class carries the human role and the human bin —
// one cause per witness, like the q4 suite.
const human = (chunk: Q2BestChunk): Q2BestChunk =>
  ({ chunk_type: 'message_exchange', role: 'user', authorship_bin: 'human_passages', ...chunk });

// The best passage of the live #2609 bench on 2026-12-18 (17:10Z and 17:55Z):
// two glued headings the model writes at the opening of its turns, from the
// "Onboarding Sol" conversation (gpt-5.6-sol, myia-po-2025).
const PLANNING_HEADINGS = '**Planning hourly cron scheduling****Planning coordinated scheduling prompt**';

// Opens with the exact envelope the harness writes (see
// HARNESS_TURN_OPENINGS in src/tools/search/search-semantic.tool.ts).
const COMPACTION_SUMMARY =
  'This session is being continued from a previous conversation that ran out of context. '
  + 'The summary below covers the earlier portion of the conversation. The arbitrations read '
  + 'from the evidence files are unchanged, and the decision on the cadence remains open.';
const RESUME_PROMPT =
  'Continue the conversation from where it left off without asking the user any further '
  + 'questions. Resume directly — no apology, no recap of what you were doing.';
const SCHEDULED_PROMPT =
  'Run this single MCP tool call and report the result: roosync_dashboard read workspace';
const DECISION_PASSAGE =
  'Décision user du 27/10 sur RX126 : option (a). Les machines de la flotte appellent '
  + 'l embedder directement sur le réseau local, et IIS ne sert plus qu aux accès externes.';
const PROSE_NAMING_COMPACTION =
  'La compaction du contexte ne change rien à l arbitrage du 27/11 : la décision reste '
  + 'l option (a), et la mesure du budget d archives a été reprise depuis le fichier de preuve.';

describe('#4939 q2 rubric (a): the best passage must be human-authored prose', () => {
  afterEach(() => {
    delete process.env.SEMANTIC_HARNESS_TURN_MALUS;
  });

  test('an ordinary decision passage counts', () => {
    const verdict = classifyQ2HumanPassage(human({ snippet: DECISION_PASSAGE }));
    expect(verdict.ok).toBe(true);
    expect(verdict.observed).toBe('prose');
  });

  test('machine output never counts, by marker or by the engine label', () => {
    const toolResult = '[tool_result] Result: ' + DECISION_PASSAGE;
    expect(classifyQ2HumanPassage(human({ snippet: toolResult })).ok).toBe(false);
    expect(classifyQ2HumanPassage(human({ snippet: DECISION_PASSAGE, chunk_type: 'tool_interaction' })).ok).toBe(false);
    expect(classifyQ2HumanPassage(human({ snippet: DECISION_PASSAGE, machine_output_kind: 'json' })).ok).toBe(false);
  });

  test('a compaction summary never counts, by the fallback classifier', () => {
    const verdict = classifyQ2HumanPassage(human({ snippet: COMPACTION_SUMMARY }));
    expect(verdict.ok).toBe(false);
    expect(verdict.observed).toBe('compaction_summary');
  });

  test('a resume instruction and a scheduler prompt never count either', () => {
    expect(classifyQ2HumanPassage(human({ snippet: RESUME_PROMPT })).ok).toBe(false);
    expect(classifyQ2HumanPassage(human({ snippet: SCHEDULED_PROMPT })).ok).toBe(false);
  });

  test('a compaction summary never counts, by the kind the engine carried', () => {
    const verdict = classifyQ2HumanPassage(human({
      snippet: DECISION_PASSAGE,
      harness_turn_kind: 'compaction_summary',
    }));
    expect(verdict.ok).toBe(false);
    expect(verdict.observed).toBe('compaction_summary');
  });

  test('#5367 a command expansion never counts — its body opens with no envelope, only the carried kind sees it', () => {
    // The best passage of the q2 bench before the fix: the body of `/coordinate`,
    // injected in `user` role when the cron fired (20/10 10:53:00Z).
    const commandBody =
      '# Coordination Multi-Agent RooSync\n\n'
      + 'Tu es le coordinateur de la flotte. Lis le tableau de bord workspace, puis le global, avant toute décision.';
    const verdict = classifyQ2HumanPassage(human({
      snippet: commandBody,
      harness_turn_kind: 'command_expansion',
    }));
    expect(verdict.ok).toBe(false);
    expect(verdict.observed).toBe('command_expansion');
    // Without the carried kind the same opening is prose — the fallback cannot see it.
    expect(classifyQ2HumanPassage(human({ snippet: commandBody })).observed).toBe('prose');
  });

  test('a chunk of an unknown tool continuation never counts', () => {
    expect(classifyQ2HumanPassage(human({ snippet: DECISION_PASSAGE, tool_continuation_status: 'unknown' })).ok).toBe(false);
  });

  test('#4992 an engine-carried agent report kind excludes a user-role chunk (one cause)', () => {
    const verdict = classifyQ2HumanPassage(human({ snippet: DECISION_PASSAGE, agent_report_kind: 'agent_report' }));
    expect(verdict.ok).toBe(false);
    expect(verdict.observed).toBe('agent_report');
  });

  test('a human sentence naming the compaction still counts (the negative witness)', () => {
    expect(classifyQ2HumanPassage(human({ snippet: PROSE_NAMING_COMPACTION })).ok).toBe(true);
  });

  test('rollback: the switch covers the whole rule — the fallback excludes nothing', () => {
    process.env.SEMANTIC_HARNESS_TURN_MALUS = '0';
    const verdict = classifyQ2HumanPassage(human({ snippet: COMPACTION_SUMMARY }));
    expect(verdict.ok).toBe(true);
    expect(verdict.observed).toBe('prose');
  });

  test('rollback: the carried kind is not honoured either (the policy is whole or absent)', () => {
    process.env.SEMANTIC_HARNESS_TURN_MALUS = '0';
    expect(classifyQ2HumanPassage(human({
      snippet: DECISION_PASSAGE,
      harness_turn_kind: 'compaction_summary',
    })).ok).toBe(true);
  });

  test('an absent chunk never counts', () => {
    expect(classifyQ2HumanPassage(null).ok).toBe(false);
    expect(classifyQ2HumanPassage(undefined).ok).toBe(false);
  });
});

describe('#4992 (a)/(iii) q2 rubric (a): an assistant turn is agent-authored prose, whatever its form', () => {
  afterEach(() => {
    delete process.env.SEMANTIC_ASSISTANT_TURN_PROVENANCE;
  });

  test('the best passage of the live bench (2026-12-18): the engine carried all three, the rule passed it as prose', () => {
    const verdict = classifyQ2HumanPassage({
      snippet: PLANNING_HEADINGS,
      chunk_type: 'message_exchange',
      role: 'assistant',
      assistant_turn_kind: 'assistant_turn',
      authorship_bin: 'agent_syntheses',
    });
    expect(verdict.ok).toBe(false);
    expect(verdict.observed).toBe('assistant_turn');
  });

  test('an assistant turn never counts, by the carried kind alone', () => {
    // The role stays `user` (the helper's default): the kind alone must exclude.
    const verdict = classifyQ2HumanPassage(human({
      snippet: DECISION_PASSAGE,
      assistant_turn_kind: 'assistant_turn',
    }));
    expect(verdict.ok).toBe(false);
    expect(verdict.observed).toBe('assistant_turn');
  });

  test('an assistant turn never counts, by the role fallback', () => {
    const verdict = classifyQ2HumanPassage(human({ snippet: DECISION_PASSAGE, role: 'assistant' }));
    expect(verdict.ok).toBe(false);
    expect(verdict.observed).toBe('assistant_turn');
  });

  test('a user-role passage with its bin still counts (the negative witness)', () => {
    const verdict = classifyQ2HumanPassage(human({ snippet: PROSE_NAMING_COMPACTION }));
    expect(verdict.ok).toBe(true);
    expect(verdict.observed).toBe('prose');
  });

  test('rollback: the class is off — neither the carried kind nor the role is honoured', () => {
    process.env.SEMANTIC_ASSISTANT_TURN_PROVENANCE = '0';
    const verdict = classifyQ2HumanPassage(human({
      snippet: DECISION_PASSAGE,
      role: 'assistant',
      assistant_turn_kind: 'assistant_turn',
    }));
    expect(verdict.ok).toBe(true);
    expect(verdict.observed).toBe('prose');
  });
});

describe('#4992 (iv) q2 rubric (a): only a chunk the engine binned human_passages is a human passage', () => {
  afterEach(() => {
    delete process.env.SEMANTIC_AUTHORSHIP_BINS;
  });

  test('no bin never counts — a deterministic envelope proved the chunk non-human', () => {
    const verdict = classifyQ2HumanPassage({ snippet: DECISION_PASSAGE, chunk_type: 'message_exchange', role: 'user' });
    expect(verdict.ok).toBe(false);
    expect(verdict.observed).toBe('unbinned');
  });

  test('an agent_syntheses chunk never counts, even in the user role and with no carried kind', () => {
    const verdict = classifyQ2HumanPassage({
      snippet: DECISION_PASSAGE, chunk_type: 'message_exchange', role: 'user', authorship_bin: 'agent_syntheses',
    });
    expect(verdict.ok).toBe(false);
    expect(verdict.observed).toBe('agent_syntheses');
  });

  test('an indeterminate chunk (a Roo/Zoo archive) never counts', () => {
    const verdict = classifyQ2HumanPassage({
      snippet: DECISION_PASSAGE, chunk_type: 'message_exchange', role: 'user', authorship_bin: 'indeterminate',
    });
    expect(verdict.ok).toBe(false);
    expect(verdict.observed).toBe('indeterminate');
  });

  test('rollback: SEMANTIC_AUTHORSHIP_BINS=0 counts a chunk with no bin again', () => {
    process.env.SEMANTIC_AUTHORSHIP_BINS = '0';
    const verdict = classifyQ2HumanPassage({ snippet: DECISION_PASSAGE, chunk_type: 'message_exchange', role: 'user' });
    expect(verdict.ok).toBe(true);
    expect(verdict.observed).toBe('prose');
  });
});