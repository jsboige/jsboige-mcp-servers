/**
 * q2-rule-a.ts — rubric (a) of golden scenario 2 (Epic #2609) as a pure
 * predicate, so that a CI-included suite can pin it: the live golden suite
 * (tests/eval-harness/**) never runs in CI.
 *
 * Same shape and same reason as q4-rubric.ts: the live suite grades a live
 * page, the rule itself must be pinned where CI runs
 * (tests/unit/eval/q2-rule-a.test.ts).
 *
 * #4939: the harness writes into the `user` role — a compaction summary, a
 * resume instruction, a scheduler prompt — and those turns carry the
 * coordination vocabulary a decision passage should carry. Measured 2026-11-27
 * (bench #2609, 01:37Z): on q2 the best passage WAS a compaction summary. It
 * states no human decision, so the rule excludes it by FORM, exactly like
 * machine output, never by vocabulary.
 *
 * The engine's own classification is preferred when the chunk carries it
 * (`machine_output_kind`, `harness_turn_kind`); the classifier is the fallback
 * for a chunk that carries neither.
 *
 * #4992 (a)/(iii) and (iv) (decisions ai-01, 2026-12-13 and 2026-12-14): the
 * rule asks for a HUMAN passage, so it also reads the AUTHOR — the way
 * q4-rubric.ts does since the same decisions. An assistant turn is
 * agent-authored prose whatever its form (`assistant_turn_kind`, role
 * fallback), and only a chunk the engine binned `human_passages` qualifies
 * (#4992 (iv), switch `SEMANTIC_AUTHORSHIP_BINS=0` removes that requirement
 * wholesale). Measured live on the #2609 bench (2026-12-18, 17:10Z and 17:55Z):
 * the best passage of q2 was `**Planning hourly cron scheduling****Planning
 * coordinated scheduling prompt**` — role `assistant`, carried kind
 * `assistant_turn`, bin `agent_syntheses` — and this rule passed it as prose,
 * because only the report FORM was read. PROVENANCE ONLY, as on q4: the rule
 * grades the page, the engine's ranking is unchanged.
 */

import {
  classifyMachineOutput,
  effectiveAgentReportKindOf,
  effectiveAssistantTurnKindOf,
  effectiveHarnessTurnKindOf,
  isAuthorshipBinsEnabled,
} from '../../src/tools/search/search-semantic.tool.js';

export interface Q2BestChunk {
  snippet?: string;
  chunk_type?: unknown;
  machine_output_kind?: string | null;
  /** #4939: the harness envelope the engine recognised, when it carried one. */
  harness_turn_kind?: string | null;
  /**
   * #4992: the agent REPORT the engine recognised, when it carried one, and the
   * authorship it was judged on (`role`).
   */
  agent_report_kind?: string | null;
  /**
   * #4992 (a)/(iii): the assistant-authorship class the engine recognised,
   * when it carried one; the role (`assistant`) is the fallback.
   */
  assistant_turn_kind?: string | null;
  /**
   * #4992 (iv): the authorship bin the engine carried — `human_passages`,
   * `agent_syntheses` or `indeterminate`; absent when a deterministic envelope
   * proved the chunk non-human. Only `human_passages` qualifies, and the bin
   * is read from the carried field, never re-derived from the snippet.
   */
  authorship_bin?: string | null;
  role?: string | null;
  tool_continuation_status?: string;
}

export interface Q2HumanPassageVerdict {
  ok: boolean;
  /** What was seen: a kind (machine, harness, report, assistant), the bin that excluded, or 'prose'. */
  observed: string;
}

/**
 * Rubric (a) of q2: the best passage must be human-authored prose — not
 * machine output, not a harness-injected turn, not an agent report, not an
 * assistant turn, not a chunk the engine left out of the `human_passages`
 * bin, and not of unknown tool continuation.
 */
export function classifyQ2HumanPassage(bestChunk: Q2BestChunk | null | undefined): Q2HumanPassageVerdict {
  const snippet = bestChunk?.snippet ?? '';
  const machineKind = bestChunk?.machine_output_kind ?? classifyMachineOutput(bestChunk?.chunk_type, snippet);
  const harnessKind = effectiveHarnessTurnKindOf(bestChunk?.harness_turn_kind, snippet);
  // #4992: an agent REPORT is agent-authored prose, not a human-authored
  // passage. Excluded by FORM, like the two classes above.
  const agentKind = effectiveAgentReportKindOf(bestChunk?.agent_report_kind, snippet, bestChunk?.role);
  // #4992 (a)/(iii): an assistant turn is agent-authored prose, whatever its
  // form. Carried kind preferred, role fallback (see q4-rubric.ts, same class).
  const assistantKind = effectiveAssistantTurnKindOf(bestChunk?.assistant_turn_kind, bestChunk?.role);
  // #4992 (iv): only a chunk the engine binned `human_passages` is a human
  // passage; no bin (a deterministic envelope) and both other bins do not count.
  const binKind = isAuthorshipBinsEnabled() && bestChunk?.authorship_bin !== 'human_passages'
    ? bestChunk?.authorship_bin ?? 'unbinned'
    : null;
  // An absent chunk is not evidence: the rule grades a passage, and nothing was
  // found. The live suite carries the other gates of rubric (a) — the passage
  // floor and the known-answer vocabulary — separately; this predicate grades
  // the AUTHORSHIP only.
  const ok = !!bestChunk
    && snippet.length > 0
    && machineKind === null
    && harnessKind === null
    && agentKind === null
    && assistantKind === null
    && binKind === null
    && bestChunk?.tool_continuation_status !== 'unknown';
  return { ok, observed: !bestChunk ? 'absent' : harnessKind ?? machineKind ?? agentKind ?? assistantKind ?? binKind ?? 'prose' };
}
