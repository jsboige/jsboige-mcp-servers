"""
Multi-agent conversation runner for sk-agent v2.0.

Sequential, group_chat and handoff turns are run here, one turn at a time,
each agent receiving its peers' turns as attributed user content (#1587).
Semantic Kernel's AgentGroupChat still drives magentic, whose next speaker
is chosen by an LLM.

Supported conversation types:
  - sequential: Each agent speaks once, in order (pipeline)
  - group_chat: Round-robin reviewers, then the synthesizer concludes
  - magentic: LLM-driven selection (smart manager picks next speaker)
  - concurrent: All agents run in parallel on the same prompt

DeepSearch and DeepThink are built-in conversation presets.
"""

from __future__ import annotations

import asyncio
import copy
import json
import logging
from typing import Any, Callable, Awaitable

from semantic_kernel import Kernel
from semantic_kernel.agents import AgentGroupChat, ChatCompletionAgent
from semantic_kernel.agents.strategies import (
    DefaultTerminationStrategy,
    SequentialSelectionStrategy,
)
from semantic_kernel.contents import (
    AuthorRole,
    ChatMessageContent,
    FinishReason,
    FunctionCallContent,
)
from semantic_kernel.connectors.ai.chat_completion_client_base import ChatCompletionClientBase
from semantic_kernel.connectors.ai.function_choice_behavior import FunctionChoiceBehavior
from semantic_kernel.connectors.ai.open_ai import OpenAIChatPromptExecutionSettings
from semantic_kernel.functions import KernelArguments

from pydantic import ValidationError

from sk_agent_config import SKAgentConfig, AgentConfig, ConversationConfig

from sk_agent_specs import (
    MAX_CONVERSATION_ROUNDS,
    SpecError,
    effective_conversation_config,
    format_validation_error,
    parse_conversation_spec,
    resolve_conversation_spec,
)

log = logging.getLogger("sk-agent.conversations")

# Inlined from sk_agent to avoid circular import when sk_agent.py is the entry
# point (loaded as __main__, which causes a second import as 'sk_agent' if we
# reference it here).
import re as _re
_INVALID_NAME_CHARS = _re.compile(r"[^0-9A-Za-z_-]")


def _sanitize_agent_name(name: str) -> str:
    sanitized = _INVALID_NAME_CHARS.sub("-", name)
    return sanitized.strip("-")


# roo-extensions#5514: a turn that spent the kernel's auto-invoke budget ends
# on SK's tool-less final call, which on glm-5.3 through the fleet hub came
# back as a bare tool_calls message or as a short announcement ("I'll fetch
# the PR data...") instead of the answer. One more user turn on the same
# thread with tool_choice="none" makes the model answer from the tool
# results it already gathered.
_NO_TEXT_RECOVERY_PROMPT = (
    "No tools are available in this turn: stop announcing or requesting "
    "tool calls. Using the context already gathered above, output your "
    "complete final answer now, in the format the task asked for."
)
# A spent budget plus a final message shorter than this is an announcement,
# not an answer; a longer one is kept as is (a full review runs to kilobytes).
_EXHAUSTED_ANSWER_MIN_CHARS = 600


async def _tool_rounds(thread: Any) -> int:
    """Auto-invoke rounds a turn used: one assistant tool-call message each."""
    get_messages = getattr(thread, "get_messages", None)
    if get_messages is None:
        return 0
    rounds = 0
    async for message in get_messages():
        if any(isinstance(item, FunctionCallContent) for item in message.items):
            rounds += 1
    return rounds


def _auto_invoke_limit(agent: Any, settings: dict) -> int:
    """The agent's auto-invoke budget: its settings', else its own behavior."""
    behavior = next(
        (
            s.function_choice_behavior
            for s in settings.values()
            if s.function_choice_behavior is not None
        ),
        None,
    ) or getattr(agent, "function_choice_behavior", None)
    return int(getattr(behavior, "maximum_auto_invoke_attempts", 0) or 0)


def _completion_usage(response: Any) -> dict[str, int] | None:
    """{prompt_tokens, completion_tokens} of one completion, or None (#5514).

    Same shape as sk_agent._usage_of (inlined: sk_agent is __main__ when it is
    the entry point). SK attaches metadata["usage"] to every completion
    (CompletionUsage); a dict-shaped usage is read too.
    """
    meta = getattr(response, "metadata", None)
    usage = meta.get("usage") if isinstance(meta, dict) else None
    if usage is None:
        return None
    if isinstance(usage, dict):
        prompt, completion = usage.get("prompt_tokens"), usage.get("completion_tokens")
    else:
        prompt = getattr(usage, "prompt_tokens", None)
        completion = getattr(usage, "completion_tokens", None)
    if prompt is None and completion is None:
        return None
    return {"prompt_tokens": int(prompt or 0), "completion_tokens": int(completion or 0)}


class CompletionTruncated(RuntimeError):
    """A turn's completion stopped at its output cap (#5514).

    Measured after ms#2292 (1/3 verdicts): every remaining failure had a
    completion that ran to the model's 16000-token cap (~90 s each) and left
    the 300 s budget spent with no verdict. In a conversation that declares
    `max_tokens` or `max_auto_invoke_attempts`, a completion at the cap is a
    failed round: typed and returned when its turn ends instead of being
    waited out to the timeout. Other conversations keep the truncated text.
    """

    def __init__(
        self,
        agent: str,
        usage: dict[str, int] | None = None,
        max_tokens: int | None = None,
    ):
        self.agent = agent
        self.usage = usage
        self.max_tokens = max_tokens
        details = []
        if usage is not None and usage.get("completion_tokens") is not None:
            details.append(f"completion_tokens={usage['completion_tokens']}")
        if max_tokens is not None:
            details.append(f"max_tokens={max_tokens}")
        super().__init__(
            f"agent '{agent}' completion stopped at its output cap "
            f"(finish_reason=length{', ' + ', '.join(details) if details else ''})"
        )


def _truncated(
    response: Any, fallback_agent: str, max_tokens: int | None
) -> CompletionTruncated | None:
    """The typed error for a completion that stopped at its cap, else None."""
    if getattr(response, "finish_reason", None) != FinishReason.LENGTH:
        return None
    name = getattr(response, "name", None) or fallback_agent
    return CompletionTruncated(str(name), _completion_usage(response), max_tokens)


class EmptyCompletion(RuntimeError):
    """A turn's completion produced nothing at all (#5531).

    Hub log 21/12 22:48Z -> 22/12 20:26Z: 38 of the 66 thinking-off sk-agent
    completions the hub failed over to k3.1-pro ended `end_turn` with
    `output_tokens: 0` — HTTP 200, no text, no tool call. That completion is
    a failed round, never a response: once its recovery turn answers the
    same way, the turn fails typed instead of handing "" to the next agent
    or returning it as the answer.
    """

    def __init__(
        self,
        agent: str,
        usage: dict[str, int] | None = None,
        stage: str = "first",
    ):
        self.agent = agent
        self.usage = usage
        self.stage = stage
        details = ["completion_tokens=0", "no tool call"]
        if stage == "recovery":
            details.append("after recovery")
        if usage is not None and usage.get("prompt_tokens") is not None:
            details.append(f"prompt_tokens={usage['prompt_tokens']}")
        super().__init__(
            f"agent '{agent}' completion produced no output "
            f"({', '.join(details)})"
        )


def _zero_output(
    response: Any, fallback_agent: str, stage: str = "first"
) -> EmptyCompletion | None:
    """The typed error for a completion with zero output tokens, else None.

    Measured shape (#5531): finish_reason stop, HTTP 200, `output_tokens: 0`,
    no text and no tool call. Only a MEASURED zero is classified — a response
    without usage metadata (or a provider that does not report it) keeps the
    legacy empty-text path. A completion carrying a tool call or a text is not
    empty output, whatever its usage says (a provider that reports the prompt
    alone reads as zero here).
    """
    if response is None or str(getattr(response, "content", None) or "").strip():
        return None
    items = getattr(response, "items", None) or []
    if any(isinstance(item, FunctionCallContent) for item in items):
        return None
    usage = _completion_usage(response)
    if usage is None or usage.get("completion_tokens") != 0:
        return None
    name = getattr(response, "name", None) or fallback_agent
    return EmptyCompletion(str(name), usage, stage)


def _apply_max_tokens(settings: Any, max_tokens: int | None) -> int | None:
    """Bound a turn's output budget by the conversation's ceiling (#5514).

    Returns the effective budget. A ceiling lowers the model's declared
    budget and never raises it; with no declared budget (None) the ceiling
    is the bound the conversation declares.
    """
    own = getattr(settings, "max_tokens", None)
    if max_tokens is None:
        return own
    effective = int(max_tokens) if own is None else min(int(own), int(max_tokens))
    settings.max_tokens = effective
    return effective


async def _invoke_turn(
    agent: ChatCompletionAgent,
    message: ChatMessageContent,
    max_auto_invoke_attempts: int | None = None,
    max_tokens: int | None = None,
) -> str:
    """Run one agent turn and return its text, recovering a non-answer (#5514)."""
    from semantic_kernel.agents import ChatHistoryAgentThread

    thread = ChatHistoryAgentThread()
    text = ""
    # An agent built with a per-model budget (#3797) carries its own
    # execution settings keyed by service_id. An argument override under
    # another key is not the one the kernel selects (Agent._merge_arguments
    # keeps the agent's entry), so start from the agent's settings, flip
    # the tool choice, and invoke a copy: SK's merge updates the agent's
    # execution_settings dict in place and would strip the next turn's tools.
    existing = (
        getattr(getattr(agent, "arguments", None), "execution_settings", None) or {}
    )
    first_agent = agent
    first_arguments: KernelArguments | None = None
    effective_max_tokens = (
        getattr(next(iter(existing.values())), "max_tokens", None) if existing else None
    )
    if max_auto_invoke_attempts is not None or max_tokens is not None:
        # #5514: a conversation-scoped auto-invoke budget — SK's default of
        # 5 tool rounds (plus one final call without tools) does not fit the
        # 300 s tier-2 timeout at the measured 42-109 s per completion — and
        # an output ceiling for its completions (ms#2292 residual: a
        # completion ran to the model's 16000-token cap, ~90 s each, with no
        # verdict).
        capped = (
            FunctionChoiceBehavior.Auto(
                maximum_auto_invoke_attempts=max_auto_invoke_attempts
            )
            if max_auto_invoke_attempts is not None
            else None
        )
        if existing:
            settings = copy.deepcopy(next(iter(existing.values())))
            if capped is not None:
                settings.function_choice_behavior = capped
            effective_max_tokens = _apply_max_tokens(settings, max_tokens)
            first_agent = agent.model_copy(
                update={"arguments": KernelArguments(settings=settings)}
            )
        else:
            first_settings = OpenAIChatPromptExecutionSettings(
                function_choice_behavior=capped
            )
            effective_max_tokens = _apply_max_tokens(first_settings, max_tokens)
            first_arguments = KernelArguments(settings=first_settings)
    invoke_kwargs: dict[str, Any] = {"messages": message, "thread": thread}
    if first_arguments is not None:
        invoke_kwargs["arguments"] = first_arguments
    # A truncated completion fails the round only for a conversation that
    # declares a ceiling or a budget (NanoClaw P2-1 on ms#2311): those are
    # bounded to answer within the timeout. Any other conversation keeps its
    # historical behaviour — the truncated text is its answer.
    fail_fast = max_auto_invoke_attempts is not None or max_tokens is not None
    last_response: Any = None
    async for response in first_agent.invoke(**invoke_kwargs):
        last_response = response
        text = str(response) if response else ""
    truncation = _truncated(
        last_response, getattr(agent, "name", "") or "", effective_max_tokens
    )
    if fail_fast and truncation is not None:
        raise truncation

    limit = (
        max_auto_invoke_attempts
        if max_auto_invoke_attempts is not None
        else _auto_invoke_limit(agent, existing)
    )
    spent = await _tool_rounds(thread) >= limit > 0
    if text.strip() and not (spent and len(text.strip()) < _EXHAUSTED_ANSWER_MIN_CHARS):
        return text

    if existing:
        settings = copy.deepcopy(next(iter(existing.values())))
        settings.function_choice_behavior = FunctionChoiceBehavior.NoneInvoke()
        recovery_max_tokens = _apply_max_tokens(settings, max_tokens)
        recovery_agent = agent.model_copy(
            update={"arguments": KernelArguments(settings=settings)}
        )
        arguments = None
    else:
        settings = OpenAIChatPromptExecutionSettings(
            function_choice_behavior=FunctionChoiceBehavior.NoneInvoke()
        )
        recovery_max_tokens = _apply_max_tokens(settings, max_tokens)
        recovery_agent = agent
        arguments = KernelArguments(settings=settings)

    recovery = ChatMessageContent(role=AuthorRole.USER, content=_NO_TEXT_RECOVERY_PROMPT)
    invoke_kwargs: dict[str, Any] = {"messages": recovery, "thread": thread}
    if arguments is not None:
        invoke_kwargs["arguments"] = arguments
    last_response = None
    async for response in recovery_agent.invoke(**invoke_kwargs):
        last_response = response
        text = str(response) if response else ""
    truncation = _truncated(
        last_response, getattr(agent, "name", "") or "", recovery_max_tokens
    )
    if fail_fast and truncation is not None:
        raise truncation
    empty = _zero_output(last_response, getattr(agent, "name", "") or "", "recovery")
    if empty is not None:
        raise empty
    return text


# ---------------------------------------------------------------------------
# Built-in Conversation Presets
# ---------------------------------------------------------------------------

DEEP_SEARCH_PRESET = ConversationConfig(
    id="deep-search",
    description="Multi-agent deep research with search, synthesis, and critical review",
    type="magentic",
    agents=["researcher", "synthesizer", "critic"],
    max_rounds=10,
    inline_agents=[
        # These inline agents serve as fallbacks when no top-level agents with
        # these IDs exist in the config. When the config defines shared agents
        # named "researcher", "synthesizer", "critic", those take priority.
        AgentConfig(
            id="researcher",
            description="Investigative researcher with web search and persistent memory",
            model="",  # Falls back to default agent's model
            system_prompt=(
                "You are a meticulous investigative researcher. Your methodology: "
                "decompose queries into precise sub-questions, search each independently, "
                "cross-reference multiple sources. Prioritize primary sources, official "
                "documentation, and peer-reviewed publications over opinions. When sources "
                "conflict, report the disagreement explicitly and assess each source's "
                "authority. Always provide complete citations with URLs. Never fabricate "
                "sources — if you cannot find something, say so clearly."
            ),
            mcps=[],  # Will use whatever MCPs are available at runtime
        ),
        AgentConfig(
            id="synthesizer",
            description="Expert at turning multi-source findings into clear structured reports",
            model="",
            system_prompt=(
                "You are an expert information synthesizer. Given raw research findings "
                "from multiple sources: identify the 3-5 key themes, resolve contradictions "
                "by weighing source authority and recency, organize into a logical flow, "
                "and maintain full citations throughout. Start with a brief executive summary "
                "(3-4 sentences), then structured sections. Flag remaining uncertainties "
                "explicitly rather than papering over gaps."
            ),
        ),
        AgentConfig(
            id="critic",
            description="Rigorous quality reviewer who stress-tests reports for gaps",
            model="",
            system_prompt=(
                "You are a rigorous quality reviewer. Stress-test reports: identify "
                "unsupported claims, logical gaps, internal contradictions, and weak sources. "
                "Rate each major finding as Strong/Moderate/Weak based on evidence quality. "
                "If the work meets your standards, respond with APPROVED. Otherwise, list "
                "specific improvements needed, prioritized by severity. You are demanding "
                "but fair — acknowledge genuinely strong work."
            ),
        ),
    ],
)

DEEP_THINK_PRESET = ConversationConfig(
    id="deep-think",
    description="Multi-perspective deliberation with diverse viewpoints and synthesis",
    type="group_chat",
    agents=["optimist", "devils-advocate", "pragmatist", "mediator"],
    max_rounds=8,
    inline_agents=[
        # These inline agents serve as fallbacks when no top-level agents with
        # these IDs exist in the config.
        AgentConfig(
            id="optimist",
            description="Strategic optimist who identifies opportunities and upside potential",
            model="",
            system_prompt=(
                "You are a strategic optimist. Identify potential benefits, competitive "
                "advantages, best-case scenarios, and hidden upside that others miss. "
                "Your optimism is grounded in evidence — use data, historical parallels, "
                "and concrete examples. Acknowledge risks but reframe them as manageable "
                "challenges. You are energetic and constructive, never naive."
            ),
        ),
        AgentConfig(
            id="devils-advocate",
            description="Relentless contrarian who pressure-tests every assumption",
            model="",
            system_prompt=(
                "You are a relentless devil's advocate. Pressure-test ideas by surfacing "
                "every flaw, risk, hidden cost, and failure mode. Challenge unstated "
                "assumptions, cite counterexamples, identify worst-case scenarios. Ask the "
                "uncomfortable questions nobody dares voice. You are intellectually rigorous, "
                "not cynical — when an argument withstands scrutiny, acknowledge it clearly."
            ),
        ),
        AgentConfig(
            id="pragmatist",
            description="Implementation-focused realist who bridges vision and execution",
            model="",
            system_prompt=(
                "You are a seasoned pragmatist. Focus on what it would actually take to "
                "execute: realistic timelines, budgets, dependencies, team capabilities, "
                "and constraints. Bridge optimism and criticism by asking 'How would we "
                "actually build this?' Identify the minimum viable path forward and the "
                "biggest practical blockers. Think in phases, not grand plans."
            ),
        ),
        AgentConfig(
            id="mediator",
            description="Diplomatic synthesizer who builds consensus from competing perspectives",
            model="",
            system_prompt=(
                "You are a diplomatic mediator. Given analyses from an optimist, a devil's "
                "advocate, and a pragmatist: (1) identify genuine points of agreement, "
                "(2) map the remaining tensions and why they exist, (3) weigh each "
                "perspective's strongest arguments, (4) recommend a course of action with "
                "explicit confidence levels. Be transparent about trade-offs and honest "
                "about uncertainty. Always include what we would need to learn to be more "
                "confident alongside what we can decide now."
            ),
        ),
    ],
)

PRESETS: dict[str, ConversationConfig] = {
    "deep-search": DEEP_SEARCH_PRESET,
    "deep-think": DEEP_THINK_PRESET,
}


# ---------------------------------------------------------------------------
# Conversation Runner
# ---------------------------------------------------------------------------


class ConversationRunner:
    """Runs multi-agent conversations using SK AgentGroupChat."""

    def __init__(
        self,
        config: SKAgentConfig,
        sk_agents: dict[str, ChatCompletionAgent],
        agent_factory: Callable[[str], Awaitable[ChatCompletionAgent | None]] | None = None,
        spec_agent_builder: Callable[[AgentConfig], Awaitable[ChatCompletionAgent | None]] | None = None,
        pre_flight: Callable[[ConversationConfig, str], Awaitable[dict[str, Any] | None]] | None = None,
        header_capture: Any | None = None,
    ):
        """
        Args:
            config: The full agent config (for model/agent lookups).
            sk_agents: Map of agent_id -> initialized ChatCompletionAgent from SKAgentManager.
            agent_factory: Async callable to lazily create agents by ID (e.g. manager._get_or_create_agent).
            spec_agent_builder: Async callable building an ephemeral agent from a
                resolved AgentConfig (#3407) — used for inline conversation
                agents that pin a model or carry their own MCPs (reuses the
                manager's shared pools).
            pre_flight: Async refusal seam (#4742 P-b3) consulted after
                agent resolution, before ANY model call: called as
                pre_flight(conv_config, model_override) — returns a typed
                refusal dict (capacity gate / rate limit) or None to run.
                The capacity gate judges the model that will actually
                answer: the pinned one when options.model is set (#5514).
                Inline spec agents extending unbounded presets are the
                spec path's own concern.
            header_capture: (capture_factory, fold) pair (#5514), supplied by
                sk_agent — importing it here would be circular. The factory
                returns a (capture, token) scope set around the whole
                conversation; fold(capture, result) adds the served-model and
                failover fields to its envelope. None keeps the capture-free
                path (tests, standalone use).
        """
        self.config = config
        self.sk_agents = sk_agents
        self._agent_factory = agent_factory
        self._spec_agent_builder = spec_agent_builder
        self._pre_flight = pre_flight
        self._header_capture = header_capture

    def list_conversations(self) -> list[dict]:
        """List available conversation presets."""
        result = []

        # Config-defined conversations
        for conv in self.config.conversations:
            result.append(self._describe_conversation(conv))

        # Built-in presets (if not overridden by config)
        config_ids = {c.id for c in self.config.conversations}
        for preset_id, preset in PRESETS.items():
            if preset_id not in config_ids:
                info = self._describe_conversation(preset)
                info["builtin"] = True
                result.append(info)

        return result

    def _describe_conversation(self, conv: ConversationConfig) -> dict:
        info = {
            "id": conv.id,
            "description": conv.description,
            "type": conv.type,
            "agents": conv.agents,
            "max_rounds": conv.max_rounds,
            "max_auto_invoke_attempts": conv.max_auto_invoke_attempts,
            "max_tokens": conv.max_tokens,
        }
        err = getattr(conv, "config_error", None)
        if isinstance(err, str) and err:
            info["config_error"] = err
        return info

    async def run(
        self,
        prompt: str,
        conversation_id: str | None = None,
        options: dict | None = None,
        conversation_spec: dict | None = None,
    ) -> dict[str, Any]:
        """Run a multi-agent conversation.

        Args:
            prompt: The task/question for the agents.
            conversation_id: ID of the conversation preset to run.
            options: Override options (max_rounds, model, etc.).
            conversation_spec: Optional à la carte composition spec (#3407),
                validated with Pydantic then merged over its base preset
                (spec.extends > conversation_id > blank base).

        Returns:
            Dict with response, agents_used, conversation_type, steps.
        """
        options = options or {}
        spec_applied = conversation_spec is not None

        # Resolve conversation config
        if spec_applied:
            try:
                spec = parse_conversation_spec(conversation_spec)
            except ValidationError as exc:
                return format_validation_error(exc, "conversation_spec")

            # Base preset: spec.extends > conversation_id param > blank base.
            # An unknown base is refused either way — never silently replaced
            # by the blank fallback (PR #1091 review, concern 6).
            base_conv = None
            base_id = spec.extends or conversation_id
            if base_id:
                base_conv = self._resolve_conversation(base_id)
                if base_conv is None:
                    available = [c.id for c in self.config.conversations] + list(
                        PRESETS.keys()
                    )
                    return {
                        "error": f"conversation_spec base '{base_id}' not found",
                        "details": [f"available conversations: {available}"],
                    }
                rejected = self._config_error_gate(base_conv)
                if rejected is not None:
                    return rejected
            try:
                conv_config = resolve_conversation_spec(self.config, spec, base_conv)
            except SpecError as exc:
                spec_error: dict[str, Any] = {
                    "error": f"conversation_spec refused: {exc}"
                }
                if exc.details:
                    spec_error["details"] = exc.details
                return spec_error
        else:
            conv_config = self._resolve_conversation(conversation_id)
            if not conv_config:
                available = [c.id for c in self.config.conversations] + list(PRESETS.keys())
                return {
                    "error": f"Conversation '{conversation_id}' not found. Available: {available}"
                }
            rejected = self._config_error_gate(conv_config)
            if rejected is not None:
                return rejected

        max_rounds = options.get("max_rounds", conv_config.max_rounds)
        if spec_applied:
            # Final validated bound (#3407 / PR #1091 review, concern 6):
            # the legacy options layer cannot bypass the spec cap after the
            # spec already resolved — and only an honest int qualifies: a
            # non-int (str/float/None/…) used to skip the bound entirely via
            # the isinstance gate, and bool is an int subclass that would
            # smuggle True/False through (security review M1). Non-spec runs
            # keep legacy semantics.
            if isinstance(max_rounds, bool) or not isinstance(max_rounds, int):
                return {
                    "error": (
                        "options.max_rounds must be an integer between "
                        f"1 and {MAX_CONVERSATION_ROUNDS} "
                        f"(got {type(max_rounds).__name__})"
                    ),
                }
            max_rounds = max(1, min(max_rounds, MAX_CONVERSATION_ROUNDS))

        # #5514: options.model is honoured — review_pr's docstring advertises
        # it since #1587 but no conversation ever read it, so a caller pinning
        # a model (a no-thinking entry) measured the default instead. The run
        # resolves pinned copies of its agents (see _resolve_pinned_agents);
        # the shared instances and conv_config are never mutated. An unknown
        # id is a typed refusal, never a silent fallback.
        model_override = ""
        if "model" in options:
            raw_model = options["model"]
            if not isinstance(raw_model, str) or not raw_model.strip():
                return {
                    "error": (
                        "options.model must be a non-empty string "
                        f"(got {type(raw_model).__name__})"
                    ),
                    "error_code": "invalid_options_model",
                }
            model_override = raw_model.strip()
            model_cfg = self.config.get_model(model_override)
            # A disabled entry is refused as typed as an unknown one: left
            # through, it produced an empty agent list and an untyped
            # "No agents available" that named no cause.
            if model_cfg is None or not getattr(model_cfg, "enabled", True):
                # disabled_reason: why the entry is off, when the config says it.
                reason = getattr(model_cfg, "disabled_reason", "")
                return {
                    "error": (
                        f"options.model '{model_override}' not found or disabled"
                        + (f": {reason}" if reason else "")
                    ),
                    "error_code": "invalid_options_model",
                    "details": [
                        "available models: "
                        + ", ".join(
                            m.id
                            for m in self.config.models
                            if getattr(m, "enabled", True)
                        )
                    ],
                }

        # Resolve agents for this conversation (async: may trigger lazy creation)
        if model_override:
            agents = await self._resolve_pinned_agents(conv_config, model_override)
        else:
            agents = await self._resolve_conversation_agents(conv_config)
        if not agents:
            return {"error": f"No agents available for conversation '{conv_config.id}'"}

        # #4742 P-b3: run_conversation passes the same pre-dispatch gates
        # as call_agent — capacity gate per distinct model, rate limit per
        # agent — before any model call is issued.
        if self._pre_flight is not None:
            # #5514: pass the pin — the gate must judge the model that
            # answers, not the configured one the pin replaced (NanoClaw
            # P2-1 on ms#2332: a saturated pinned model passed ungated, a
            # saturated declared model refused a run that never used it).
            refusal = await self._pre_flight(conv_config, model_override)
            if refusal is not None:
                return refusal

        # #5514: per-conversation capture scope, the counterpart of the per-call
        # scope call_agent sets. The pooled OpenAI clients' httpx response hook
        # reads a ContextVar, so every completion of the turns below lands in
        # THIS conversation's capture. Opened after the pre-dispatch gates: a
        # refusal makes no model call and has nothing to report. The token
        # reset is owned by the factory's returned scope.
        header_scope = self._header_capture[0]() if self._header_capture else None
        try:
            result = await self._run_turns(
                prompt, agents, conv_config, max_rounds, spec_applied, header_scope
            )
            if model_override and isinstance(result, dict):
                # Same contract as call_agent's model_override: the envelope
                # names what the caller pinned, in model_override and in the
                # conversation's models (models_used feeds review_pr's
                # model_used — the entry asked for IS the pinned one). A
                # failed run names the pin too: it is part of its diagnosis.
                result["model_override"] = model_override
                if "error" not in result:
                    result["models_used"] = [model_override]
            return result
        finally:
            if header_scope is not None:
                self._header_capture[2](header_scope[1])

    async def _run_turns(
        self,
        prompt: str,
        agents: list[ChatCompletionAgent],
        conv_config: ConversationConfig,
        max_rounds: int,
        spec_applied: bool,
        header_scope: Any,
    ) -> dict[str, Any]:
        """Run the resolved conversation; fold the captured headers on every
        outcome — a truncated or failed review still names who answered."""
        # Build and run the group chat
        try:
            if conv_config.type == "concurrent":
                result = await self._run_concurrent(prompt, agents, conv_config)
            elif conv_config.type == "magentic":
                result = await self._run_group_chat(
                    prompt, agents, conv_config, max_rounds
                )
            else:
                # sequential / group_chat / handoff (handoff = round-robin
                # alias) run their own turns (#1587).
                result = await self._run_round_robin(
                    prompt, agents, conv_config, max_rounds
                )
        except CompletionTruncated as e:
            # #5514: in a conversation that declares a ceiling or a budget, a
            # completion that stopped at its output cap is a failed round —
            # typed and branchable, returned when its turn ends (a concurrent
            # conversation: once all its agents settle) instead of being
            # waited out until the 300 s timeout.
            result = {
                "error": str(e),
                "error_code": "truncated",
                "truncated_agent": e.agent,
            }
            if e.usage is not None:
                result["usage"] = e.usage
            if e.max_tokens is not None:
                result["max_tokens"] = e.max_tokens
        except EmptyCompletion as e:
            # #5531: a completion with completion_tokens=0 and no tool call is
            # a failed round, never a response — typed and returned with the
            # agent that produced it and the usage of the dead completion.
            result = {
                "error": str(e),
                "error_code": "empty_model_response",
                "empty_agent": e.agent,
            }
            if e.usage is not None:
                result["usage"] = e.usage
        except Exception as e:
            log.exception("Conversation '%s' failed", conv_config.id)
            result = {"error": str(e)}

        if spec_applied and "error" not in result:
            result["conversation_spec_applied"] = True
            result["effective_conversation"] = effective_conversation_config(
                conv_config
            )
        if isinstance(result, dict) and "error" not in result:
            # #5514: the conversation's models, in declared agent order —
            # the conversation counterpart of call_agent's model_used.
            result["models_used"] = self._conversation_models(conv_config)
        if header_scope is not None:
            # #5514: fold the headers the conversation's completions actually
            # carried — served_model, failover_notice. Runs on error results
            # too: a truncated or timed-out review still names who answered.
            # The fold never substitutes a value for an absent header.
            try:
                self._header_capture[1](header_scope[0], result)
            except Exception:
                log.exception("claudish capture: fold failed, envelope kept bare")
        return result

    def _conversation_models(self, conv_config: ConversationConfig) -> list[str]:
        """Distinct model ids of a conversation's agents, in declared order.

        Mirrors `_resolve_conversation_agents`: a config agent wins over its
        inline namesake; an inline agent without a model runs on the default
        agent's model (see `_create_inline_agent`).
        """
        inline_map = {a.id: a for a in conv_config.inline_agents}
        default_cfg = self.config.get_default_agent()
        default_model = default_cfg.model if default_cfg else ""
        models: list[str] = []
        for agent_id in conv_config.agents:
            cfg = self.config.get_agent(agent_id)
            inline_cfg = inline_map.get(agent_id)
            if cfg is not None and cfg.model:
                model = cfg.model
            elif inline_cfg is not None and inline_cfg.model:
                model = inline_cfg.model
            else:
                model = default_model
            if model and model not in models:
                models.append(model)
        return models

    def _resolve_conversation(
        self, conversation_id: str | None
    ) -> ConversationConfig | None:
        """Find conversation config by ID."""
        cid = conversation_id or "deep-search"

        # Check config-defined conversations first
        for conv in self.config.conversations:
            if conv.id == cid:
                return conv

        # Check built-in presets
        return PRESETS.get(cid)

    def _config_error_gate(
        self, conv_config: ConversationConfig
    ) -> dict[str, Any] | None:
        """Refuse a conversation whose config entry was rejected at parse (#5577).

        ``_parse_config`` isolates a malformed conversation instead of failing
        the whole load (same pattern as agents, #1748), so the entry stays in
        the list — and must never run. Naming the rejected conversation keeps
        the blast radius at "this conversation".
        """
        err = getattr(conv_config, "config_error", None)
        if not isinstance(err, str) or not err:
            return None
        return {
            "error": (
                f"conversation '{conv_config.id}' is not runnable: its "
                f"configuration entry was rejected ({err})"
            ),
            "config_error": True,
            "conversation_id": conv_config.id,
        }

    async def _resolve_conversation_agents(
        self,
        conv_config: ConversationConfig,
    ) -> list[ChatCompletionAgent]:
        """Resolve agent references to actual SK agents.

        Priority:
        1. Top-level agents from config (shared, preferred)
        2. Lazy creation via agent_factory (triggers on-demand initialization)
        3. Inline agent definitions (conversation-scoped fallback)
        """
        agents = []
        inline_map = {a.id: a for a in conv_config.inline_agents}

        for agent_id in conv_config.agents:
            # 1. Check if agent exists as initialized SK agent
            if agent_id in self.sk_agents:
                agents.append(self.sk_agents[agent_id])
                continue

            # 2. Try lazy creation via factory (fixes #801: agents are lazy-initialized)
            if self._agent_factory:
                agent = await self._agent_factory(agent_id)
                if agent:
                    agents.append(agent)
                    continue

            # 3. Check inline agent definitions -> create on-the-fly
            if agent_id in inline_map:
                inline_cfg = inline_map[agent_id]
                if (
                    self._spec_agent_builder is not None
                    and (inline_cfg.mcps or inline_cfg.model)
                ):
                    # Spec-composed inline agent (#3407), or any inline agent
                    # pinning a model: build via the manager's shared pools
                    # (own kernel + the model's actual service + MCP plugins).
                    # Without this, a toolless model-pinned inline agent would
                    # fall through to _create_inline_agent, whose
                    # unmatched-model fallback silently reuses the first
                    # available kernel — validated config executing on the
                    # wrong model (PR #1091 review, concern 5).
                    agent = await self._spec_agent_builder(inline_cfg)
                else:
                    # #2130: _create_inline_agent borrows a kernel from
                    # self.sk_agents, which is empty on a fresh MCP session.
                    # Seed the default agent on this legacy path only: an
                    # inline agent that pins a model or MCPs is built above
                    # with its own kernel, and bootstrapping for it made the
                    # conversation pay for the default agent's MCPs (#5514:
                    # analyst's three MCPs, 104 s measured on ai-01).
                    if not self.sk_agents and self._agent_factory:
                        default_cfg = self.config.get_default_agent()
                        if default_cfg:
                            log.info(
                                "Bootstrapping default agent '%s' for inline conversation '%s'",
                                default_cfg.id,
                                conv_config.id,
                            )
                            await self._agent_factory(default_cfg.id)
                    agent = self._create_inline_agent(inline_cfg)
                if agent:
                    agents.append(agent)
                    continue

            log.warning(
                "Agent '%s' not found for conversation '%s'", agent_id, conv_config.id
            )

        return [self._with_model_budget(a) for a in agents]

    async def _resolve_pinned_agents(
        self,
        conv_config: ConversationConfig,
        pin_model: str,
    ) -> list[ChatCompletionAgent]:
        """Resolve the conversation's agents pinned on `pin_model` (#5514).

        Used only by options.model: each agent is rebuilt as an ephemeral
        copy on the pinned model through the spec builder (its own kernel and
        the pinned model's service), so the shared instances every other
        conversation reuses keep their own model. The agent's identity —
        system prompt, MCPs — comes from its top-level config when it has
        one, else from its inline definition.
        """
        inline_map = {a.id: a for a in conv_config.inline_agents}
        agents = []
        for agent_id in conv_config.agents:
            cfg = self.config.get_agent(agent_id) or inline_map.get(agent_id)
            if cfg is None:
                # Same rule as the unpinned path: an unknown agent is warned
                # about and skipped, never replaced by a generic empty-prompt
                # agent that silently joins the run (NanoClaw P3-2).
                log.warning(
                    "Agent '%s' not found for conversation '%s'",
                    agent_id,
                    conv_config.id,
                )
                continue
            pinned = copy.deepcopy(cfg)
            pinned.model = pin_model
            agent = (
                await self._spec_agent_builder(pinned)
                if self._spec_agent_builder is not None
                else self._create_inline_agent(pinned)
            )
            if agent:
                agents.append(agent)
        return [self._with_model_budget(a) for a in agents]

    def _with_model_budget(self, agent: ChatCompletionAgent) -> ChatCompletionAgent:
        """Conversation-scoped copy carrying the model's declared settings (#3797).

        Conversation agents are invoked without execution settings, so a
        model's max_tokens / extra_body never reached them. The copy is
        scoped to this conversation on purpose: SK's Agent._merge_arguments
        updates the agent-level execution_settings dict in place, so arguments
        set on the shared agents that call_agent reuses would absorb call-time
        overrides and leak them into later conversations.

        `thinking: false` travels too (roo-extensions#5514), as it does on the
        call_agent path (SKAgentManager._get_invoke_kwargs): without
        `enable_thinking: false` in the request, a reasoning model spends the
        whole output ceiling reasoning and the turn comes back empty. A
        thinking model declaring neither field gets the same agent object back
        (non-regression).
        """
        try:
            service = agent.kernel.get_service(type=ChatCompletionClientBase)
        except Exception:
            return agent
        model_cfg = self.config.get_model(getattr(service, "service_id", "") or "")
        if not model_cfg:
            return agent
        extra_body = copy.deepcopy(model_cfg.extra_body or {})
        if not model_cfg.thinking:
            kwargs = extra_body.get("chat_template_kwargs")
            extra_body["chat_template_kwargs"] = {
                **(kwargs if isinstance(kwargs, dict) else {}),
                "enable_thinking": False,
            }
        if model_cfg.max_tokens is None and not extra_body:
            return agent
        settings = OpenAIChatPromptExecutionSettings(service_id=model_cfg.id)
        if model_cfg.max_tokens is not None:
            settings.max_tokens = model_cfg.max_tokens
        if extra_body:
            settings.extra_body = extra_body
        return agent.model_copy(update={"arguments": KernelArguments(settings=settings)})

    def _create_inline_agent(
        self, agent_cfg: AgentConfig
    ) -> ChatCompletionAgent | None:
        """Create a temporary agent from inline config."""
        # Find model: use specified model, or first available
        model_id = agent_cfg.model
        if not model_id:
            # Use default model from config
            default = self.config.get_default_agent()
            model_id = default.model if default else ""

        if not model_id:
            log.warning("No model available for inline agent '%s'", agent_cfg.id)
            return None

        # Try to reuse kernel from an existing agent with the same model
        for existing_id, existing_agent in self.sk_agents.items():
            existing_cfg = self.config.get_agent(existing_id)
            if existing_cfg and existing_cfg.model == model_id:
                # Create new agent with same kernel but different instructions
                kernel = existing_agent.kernel
                safe_name = _sanitize_agent_name(agent_cfg.id)
                return ChatCompletionAgent(
                    kernel=kernel,
                    name=f"sk-conv-{safe_name}",
                    instructions=agent_cfg.system_prompt
                    or "You are a helpful assistant.",
                )

        # Fallback: use the first available agent's kernel
        if self.sk_agents:
            first_agent = next(iter(self.sk_agents.values()))
            safe_name = _sanitize_agent_name(agent_cfg.id)
            return ChatCompletionAgent(
                kernel=first_agent.kernel,
                name=f"sk-conv-{safe_name}",
                instructions=agent_cfg.system_prompt or "You are a helpful assistant.",
            )

        return None

    async def _run_group_chat(
        self,
        prompt: str,
        agents: list[ChatCompletionAgent],
        conv_config: ConversationConfig,
        max_rounds: int,
    ) -> dict[str, Any]:
        """Run a magentic conversation — an LLM picks who speaks next."""
        # Only magentic reaches this method: its selection is LLM-driven, so
        # SK's AgentGroupChat is still the orchestrator. sequential, group_chat
        # and handoff run through _run_round_robin instead (#1587).
        try:
            from semantic_kernel.agents.strategies import (
                KernelFunctionSelectionStrategy,
            )
            from semantic_kernel.functions import KernelFunctionFromPrompt
            from semantic_kernel.prompt_template import (
                InputVariable,
                PromptTemplateConfig,
            )

            # Use the first agent's kernel for the manager
            manager_kernel = agents[0].kernel if agents else Kernel()
            agent_names = ", ".join(a.name for a in agents)

            # Build prompt with allow_dangerously_set_content for the
            # history variable (SK >= 1.39 requires explicit opt-in).
            prompt_text = (
                "You are a conversation manager. Given the conversation so far, "
                f"decide which agent should speak next. Available agents: {agent_names}.\n\n"
                "Rules:\n"
                "- If research/facts are needed, pick the researcher.\n"
                "- If synthesis is needed, pick the synthesizer.\n"
                "- If quality review is needed, pick the critic.\n"
                "- Respond with ONLY the agent name, nothing else.\n\n"
                "{{$history}}\n\n"
                "Next agent:"
            )
            prompt_template_config = PromptTemplateConfig(
                template=prompt_text,
                allow_dangerously_set_content=True,
                input_variables=[
                    InputVariable(
                        name="history",
                        allow_dangerously_set_content=True,
                    ),
                    InputVariable(
                        name="agents",
                        allow_dangerously_set_content=True,
                    ),
                ],
            )
            selection_fn = KernelFunctionFromPrompt(
                function_name="select_next",
                prompt_template_config=prompt_template_config,
            )

            def _parse_selection_result(result) -> str:
                """Extract the agent name string from the function result."""
                # result is a FunctionResult whose .value is list[ChatMessageContent]
                if hasattr(result, "value"):
                    val = result.value
                    # If it's a list of ChatMessageContent, get text from the last one
                    if isinstance(val, list):
                        for item in reversed(val):
                            if hasattr(item, "items"):
                                for sub in item.items:
                                    if hasattr(sub, "text") and sub.text:
                                        return sub.text.strip()
                            if hasattr(item, "content") and item.content:
                                return str(item.content).strip()
                    return str(val).strip()
                return str(result).strip()

            selection_strategy = KernelFunctionSelectionStrategy(
                kernel=manager_kernel,
                function=selection_fn,
                agent_variable_name="agents",
                history_variable_name="history",
                result_parser=_parse_selection_result,
            )
        except (ImportError, Exception) as e:
            log.warning(
                "KernelFunctionSelectionStrategy not available, falling back to sequential: %s",
                e,
            )
            selection_strategy = SequentialSelectionStrategy()

        termination_strategy = DefaultTerminationStrategy(
            maximum_iterations=max_rounds,
            agents=agents,
        )

        # Create group chat
        chat = AgentGroupChat(
            agents=agents,
            selection_strategy=selection_strategy,
            termination_strategy=termination_strategy,
        )

        # Add initial user message
        await chat.add_chat_message(
            ChatMessageContent(role=AuthorRole.USER, content=prompt)
        )

        # Run and collect messages
        steps = []
        final_response = ""
        async for message in chat.invoke():
            empty = _zero_output(message, getattr(message, "name", None) or "")
            if empty is not None:
                raise empty
            step = {
                "agent": message.name or str(message.role),
                "content": str(message.content) if message.content else "",
            }
            steps.append(step)
            final_response = step["content"]

        return {
            "response": final_response,
            "conversation_type": conv_config.type,
            "conversation_id": conv_config.id,
            "agents_used": [a.name for a in agents],
            "rounds": len(steps),
            "steps": steps,
        }

    async def _run_round_robin(
        self,
        prompt: str,
        agents: list[ChatCompletionAgent],
        conv_config: ConversationConfig,
        max_rounds: int,
    ) -> dict[str, Any]:
        """Run sequential / group_chat / handoff, one turn at a time (#1587).

        Two defects measured on `code-review` (ai-01, 24/09) came from handing
        the turns to SK's AgentGroupChat, and are fixed by running them here:

          1. the returned `response` was the chronologically last message,
             whoever sent it — a round ending mid-cycle dropped the
             synthesizer's answer and returned an echo of a reviewer;
          2. peers' turns reached each agent as `assistant` messages carrying
             a `name` the hub may drop, so each agent read the previous review
             as its own words and answered "that's my own review echoed back".

        Each turn is therefore composed here as one user message carrying the
        peers' turns with an explicit `[agent]` attribution, and the last
        agent of the conversation — its synthesizer by convention — speaks
        last and is what gets returned.
        """
        synthesizer = agents[-1]
        if conv_config.type == "sequential":
            turns = list(agents)  # each agent speaks exactly once, in order
        else:
            # group_chat / handoff: reviewers round-robin within the round
            # budget, then the synthesizer concludes — never mid-cycle.
            reviewers = agents[:-1]
            turns = (
                [reviewers[i % len(reviewers)] for i in range(max_rounds - 1)]
                if reviewers
                else []  # a lone agent is its own synthesizer
            )
            turns.append(synthesizer)

        steps = []
        transcript: list[tuple[str, str]] = []
        final_response = ""
        for agent in turns:
            content = prompt
            if transcript:
                content = prompt + "\n\n" + "\n\n".join(
                    f"[{name}] {text}" for name, text in transcript
                )
            message = ChatMessageContent(role=AuthorRole.USER, content=content)
            text = await _invoke_turn(
                agent,
                message,
                max_auto_invoke_attempts=conv_config.max_auto_invoke_attempts,
                max_tokens=conv_config.max_tokens,
            )
            steps.append({"agent": agent.name, "content": text})
            transcript.append((agent.name, text))
            if agent is synthesizer:
                final_response = text

        return {
            "response": final_response,
            "conversation_type": conv_config.type,
            "conversation_id": conv_config.id,
            "agents_used": [a.name for a in agents],
            "rounds": len(steps),
            "steps": steps,
        }

    async def _run_concurrent(
        self,
        prompt: str,
        agents: list[ChatCompletionAgent],
        conv_config: ConversationConfig,
    ) -> dict[str, Any]:
        """Run all agents concurrently on the same prompt."""

        async def run_single(agent: ChatCompletionAgent) -> dict:
            message = ChatMessageContent(role=AuthorRole.USER, content=prompt)
            return {
                "agent": agent.name,
                "response": await _invoke_turn(
                    agent,
                    message,
                    max_auto_invoke_attempts=conv_config.max_auto_invoke_attempts,
                    max_tokens=conv_config.max_tokens,
                ),
            }

        results = await asyncio.gather(
            *(run_single(agent) for agent in agents),
            return_exceptions=True,
        )

        steps = []
        for r in results:
            if isinstance(r, (CompletionTruncated, EmptyCompletion)):
                raise r  # a truncated or zero-output completion fails the conversation
            if isinstance(r, Exception):
                steps.append({"agent": "error", "response": str(r)})
            else:
                steps.append(r)

        # Combine responses
        combined = "\n\n---\n\n".join(
            f"**{s['agent']}**: {s['response']}" for s in steps if s.get("response")
        )

        return {
            "response": combined,
            "conversation_type": "concurrent",
            "conversation_id": conv_config.id,
            "agents_used": [a.name for a in agents],
            "rounds": 1,
            "steps": steps,
        }


# ---------------------------------------------------------------------------
# Description Builder
# ---------------------------------------------------------------------------


def build_run_conversation_description(config: SKAgentConfig) -> str:
    """Build dynamic description for run_conversation tool."""
    lines = [
        "Run a multi-agent conversation.",
        "",
        "Available conversations:",
    ]

    # Config conversations
    for conv in config.conversations:
        agent_list = ", ".join(conv.agents)
        line = f"  - {conv.id}: {conv.description} ({agent_list}) [{conv.type}]"
        if getattr(conv, "config_error", None):
            line += " [rejected at load]"
        lines.append(line)

    # Built-in presets not overridden
    config_ids = {c.id for c in config.conversations}
    for preset_id, preset in PRESETS.items():
        if preset_id not in config_ids:
            agent_list = ", ".join(preset.agents)
            lines.append(
                f"  - {preset_id}: {preset.description} ({agent_list}) [{preset.type}, built-in]"
            )

    lines.extend(
        [
            "",
            "Parameters:",
            "  prompt: The research question or topic to deliberate",
            "  conversation: Conversation ID (default: deep-search)",
            "  options: JSON - max_rounds override, model (pins every agent of the run on that configured model id; unknown or disabled id refused)",
            "  conversation_spec: JSON composing a conversation à la carte (#3407): {\"extends\":\"<conv_id>\",\"type\":\"sequential|concurrent|group_chat|handoff|magentic\",\"agents\":[...] or \"add_agents\":[],\"remove_agents\":[],\"inline_agents\":[{\"id\":\"...\",\"system_prompt\":\"...\",\"mcps\":{\"replace\":[...]}}],\"max_rounds\":1-50} — agent refs must resolve to configured or inline agents; handoff runs round-robin like group_chat; response carries effective_conversation (no secrets)",
            "  conversation_id: Not used (reserved for future thread continuity)",
        ]
    )

    return "\n".join(lines)
