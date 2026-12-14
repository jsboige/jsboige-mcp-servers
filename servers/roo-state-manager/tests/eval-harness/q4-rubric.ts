/**
 * q4-rubric.ts — rubric (a) of golden scenario 4 (Epic #2609) as a pure
 * predicate, so that a CI-included suite can pin it: tests/eval-harness/**
 * never runs in CI (tests/unit/eval/q4-rubric.test.ts).
 *
 * RX133 (user, 2026-11-01, option c): a request is excluded by its FORM, never
 * by a substring. The form is the passage floor: under 100 chars a chunk is not
 * a passage, whatever it says, so a bare request ("Représente moi stp tous les
 * arbitrages en détail…", 73 c) never counts. Above the floor a chunk is a
 * passage even when it quotes a request. The former substring rule rejected a
 * 298-char analysis for quoting « REdétaille les arbitrages stp » (live run on
 * ai-01, 2026-11-01): the measuring rule produced the false negative it was
 * meant to catch.
 *
 * The engine applies the same principle to its ranking (request malus in
 * search-semantic.tool.ts). The rule is written here again, not imported: the
 * harness must not grade the engine's request handling with the engine's own
 * request classifier.
 */

import { classifyMachineOutput, effectiveAgentReportKindOf, effectiveAssistantTurnKindOf, effectiveHarnessTurnKindOf, isAuthorshipBinsEnabled } from '../../src/tools/search/search-semantic.tool.js';

/** Epic #2609 rubric (a): a passage is at least this long; a shorter chunk is a fragment or a bare request. */
export const PASSAGE_FLOOR_CHARS = 100;

// `arbitration` is the English form of the word the rubric already carries
// (`arbitrage`), not a widening of the topic: the english wording under test is
// "open user arbitrations still waiting for an answer", and the rule was
// missing it by flexion (measured 2026-11-08: two on-topic top-3 passages,
// "…reading all 15 comments (arbitrations may have landed since 08-31)…" and
// "Planning user arbitration questions…", failed the vocabulary gate alone).
// Decision ai-01, 08/11 20:18Z.
const DECISION_VOCABULARY = /arbitrage|arbitration|décision|decision|en attente|pending|ouverte?/i;

export interface RubricChunk {
  snippet?: string;
  chunk_type?: unknown;
  machine_output_kind?: string | null;
  /** #4939: the harness envelope the engine recognised, when it carried one. */
  harness_turn_kind?: string | null;
  /**
   * #4992: the agent REPORT the engine recognised, when it carried one, and the
   * authorship it was judged on (`role`). A report is agent-authored prose that
   * states a cycle outcome — it is not a human decision passage, exactly like a
   * harness turn is not.
   */
  agent_report_kind?: string | null;
  /**
   * #4992 (a)/(iii) (decision ai-01, 2026-12-13, re-cut 2026-12-14): the
   * assistant-authorship class the engine recognised, carried on the chunk.
   * Authorship is the fourth proof class: an assistant turn is agent-authored
   * prose and cannot satisfy a rule that asks for a HUMAN decision passage,
   * whatever its form. PROVENANCE only — the engine carries the kind and does
   * not de-rank or evict the chunk.
   */
  assistant_turn_kind?: string | null;
  /**
   * #4992 (iv) (decision ai-01, 2026-12-14, roo-extensions#5388): the
   * AUTHORSHIP BIN the engine carried — `human_passages`, `agent_syntheses` or
   * `indeterminate`. Rule (a) asks for a HUMAN passage, so only
   * `human_passages` qualifies; a chunk with no bin (a deterministic
   * non-human envelope) or an `indeterminate` one (a Roo/Zoo archive, whose
   * role says nothing about the author) does not count. Read from the carried
   * field, never re-derived from the snippet: the snippet is cut around the
   * query, so the opening the deterministic markers anchor on is not reliably
   * in it. The switch `SEMANTIC_AUTHORSHIP_BINS=0` removes the requirement
   * wholesale (rollback).
   */
  authorship_bin?: string | null;
  role?: string | null;
  tool_continuation_status?: string;
}

export interface RubricGroup {
  taskId?: string;
  chunks?: RubricChunk[];
}

/**
 * A passage about a decision, in the FORM of human prose: long enough, not
 * machine output, not a harness-injected turn, on topic.
 *
 * ms#1957 point 1 — what this does NOT prove: the author. The index carries no
 * structural provenance for a user message (measured 2026-11-30: no injected /
 * synthetic / author field on a chunk or in the task-indexer), and the harness
 * writes into the `user` role, so `role: "user"` says nothing about who wrote
 * the line. The tests below establish a form. The harness turns excluded here
 * are the ones whose OPENING is known from their writer; a harness turn that
 * does not open with one of those envelopes is an ACCEPTED false positive, to
 * be named here with its writer when one is measured.
 *
 * #4992 (a)/(iii) (decision ai-01, 2026-12-13; re-cut (iii) 2026-12-14,
 * comment 7683058568): the CONVERSE direction is used — `role: "assistant"`
 * IS agent-authored text, and an assistant turn is not a human passage,
 * whatever its form. The engine carries `assistant_turn_kind` on every
 * assistant-authored prose chunk; the carried kind is preferred and the role
 * is the fallback. PROVENANCE ONLY (decision (iii)): the engine neither
 * de-ranks nor evicts such a chunk, so the tool's ranking is that of `main`
 * and this predicate is the whole of rule (a). Its consequence is measured,
 * not assumed: with the rule alone q4 is RED (0/4 simulated on `main`), and
 * that red is honest — `main`'s green is carried by assistant prose. The
 * switch `SEMANTIC_ASSISTANT_TURN_PROVENANCE=0` disables the whole class,
 * carried kind included, so the rollback cannot be half-applied.
 *
 * #4939: the harness writes into the `user` role — a compaction summary, a resume
 * instruction, a scheduler prompt — and those turns carry the coordination
 * vocabulary the rubric tests for. Measured 2026-11-27 (bench #2609, 01:37Z): the
 * best q2 passage was a compaction summary and three of four q4 formulations were
 * beaten by such a turn. They state no decision, so they are excluded by FORM here,
 * exactly like machine output, never by vocabulary.
 *
 * #4992 (iv) (decision ai-01, 2026-12-14, roo-extensions#5388): the authorship
 * class is re-based into two BINS the engine derives from the AUTHOR
 * (`human_passages` / `agent_syntheses`), plus `indeterminate` for Roo/Zoo
 * archives, whose stored `role` proves nothing. Rule (a) asks for a HUMAN
 * passage: only a chunk the engine binned `human_passages` qualifies, and the
 * bin is read from the carried field (the snippet cannot be re-tested — it is
 * cut around the query). `SEMANTIC_AUTHORSHIP_BINS=0` removes the requirement
 * wholesale, like the other rollback switches.
 */
export function isHumanDecisionPassage(chunk: RubricChunk | undefined): boolean {
  const snippet = chunk?.snippet ?? '';
  return snippet.length >= PASSAGE_FLOOR_CHARS
    && (chunk?.machine_output_kind ?? classifyMachineOutput(chunk?.chunk_type, snippet)) === null
    && effectiveHarnessTurnKindOf(chunk?.harness_turn_kind, snippet) === null
    // #4992: an agent REPORT states a cycle outcome ("Round clos…", "**Tick … —
    // verdict : nominal**"), not a human decision. Excluded by FORM, like the
    // two classes above — the carried kind is preferred, the snippet is the
    // fallback.
    && effectiveAgentReportKindOf(chunk?.agent_report_kind, snippet, chunk?.role) === null
    // #4992 (a)/(iii): an assistant turn is agent-authored prose, not a human
    // decision passage — whatever its form. The carried kind is preferred (the
    // engine already judged the chunk); the role is the fallback for a chunk
    // the engine did not label. One switch covers both (see the docblock).
    && effectiveAssistantTurnKindOf(chunk?.assistant_turn_kind, chunk?.role) === null
    // #4992 (iv) (decision ai-01, 2026-12-14, roo-extensions#5388): the rule is
    // re-based on the AUTHOR. Only a chunk the engine binned `human_passages`
    // qualifies — an `agent_syntheses` chunk is agent prose (the (iii) class
    // again, by authorship rather than by form), an `indeterminate` one is a
    // Roo/Zoo archive whose role proves nothing, and a chunk with no bin was
    // proven non-human by a deterministic envelope. The carried field is the
    // only read: the snippet is cut around the query and cannot be re-tested.
    && (!isAuthorshipBinsEnabled() || chunk?.authorship_bin === 'human_passages')
    && chunk?.tool_continuation_status !== 'unknown'
    && DECISION_VOCABULARY.test(snippet);
}

/** Rubric (a): at least 2 decision passages, from at least 2 conversations, in the top 3 groups. */
export function decisionPassagesInTop3(results: RubricGroup[] | undefined): { ok: boolean; passages: RubricGroup[] } {
  const passages = (results ?? []).slice(0, 3).filter(r => isHumanDecisionPassage(r?.chunks?.[0]));
  const ok = passages.length >= 2 && new Set(passages.map(r => r.taskId)).size >= 2;
  return { ok, passages };
}
