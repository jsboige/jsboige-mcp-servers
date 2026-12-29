"""#1587: the round-robin runner must return the synthesizer's message.

ai-01 measured `code-review` (24/09, container rebuilt at 02:36Z): six turns,
and `response` was perf-reviewer's 5th-turn echo — the synthesizer had spoken
at turn 3. In between, every reviewer answered the previous review as if it
were its own words ("That's my own review echoed back verbatim").

Contract under test, for a 4-agent chat (3 reviewers + synthesizer):
  - each turn reaches its agent as a *user* message, peers attributed
    `[reviewer] …` — never as an unattributed assistant turn;
  - the synthesizer speaks last;
  - `response` is the synthesizer's message, not the round's last.
"""

import asyncio
import copy
import sys
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

sys.path.insert(0, str(Path(__file__).parent))

from sk_agent_config import _parse_config
from sk_conversations import ConversationRunner
from semantic_kernel.connectors.ai.function_choice_behavior import (
    FunctionChoiceBehavior,
    FunctionChoiceType,
)
from semantic_kernel.connectors.ai.open_ai import OpenAIChatPromptExecutionSettings
from semantic_kernel.contents import AuthorRole, ChatMessageContent, FunctionCallContent
from semantic_kernel.functions import KernelArguments

PROMPT = "Review this diff."
SEC, PERF, MAINT, SYNTH = (
    "security-reviewer",
    "perf-reviewer",
    "maintainability-reviewer",
    "code-synthesizer",
)


class _RecordingAgent:
    """ChatCompletionAgent stand-in recording the user content it receives."""

    def __init__(self, name: str, reply: str):
        self.name = name
        self.kernel = MagicMock()
        self.reply = reply
        self.seen: list[str] = []

    def invoke(self, messages=None, thread=None, **kwargs):
        self.seen.append(messages.content)
        reply = self.reply

        class _Response:
            def __str__(self) -> str:
                return reply

        async def _gen():
            yield _Response()

        return _gen()


def _runner(conv_type: str, agent_ids: list[str], max_rounds: int = 6):
    agents = {a: _RecordingAgent(a, f"{a}-reply") for a in agent_ids}
    config = _parse_config(
        {
            "config_version": 2,
            "models": [{"id": "m1", "base_url": "http://test", "model_id": "v1"}],
            "agents": [{"id": a, "model": "m1"} for a in agent_ids],
            "conversations": [
                {
                    "id": "conv",
                    "description": "test",
                    "type": conv_type,
                    "agents": agent_ids,
                    "max_rounds": max_rounds,
                }
            ],
            "default_agent": agent_ids[0],
        }
    )
    return ConversationRunner(config, agents), agents


def _run(conv_type: str, agent_ids: list[str], max_rounds: int = 6):
    runner, agents = _runner(conv_type, agent_ids, max_rounds)
    result = asyncio.run(runner.run(PROMPT, conversation_id="conv"))
    return result, agents


class TestGroupChatRoundRobin:
    def test_synthesizer_speaks_last_and_is_returned(self):
        result, _ = _run("group_chat", [SEC, PERF, MAINT, SYNTH])
        assert "error" not in result
        spoken = [s["agent"] for s in result["steps"]]
        assert spoken[-1] == SYNTH, "the round must not end mid-cycle"
        assert result["response"] == f"{SYNTH}-reply", (
            "the returned message is the synthesizer's, not the round's last"
        )
        assert result["rounds"] == len(result["steps"]) == 6

    def test_reviewers_run_first_then_the_synthesizer(self):
        result, _ = _run("group_chat", [SEC, PERF, MAINT, SYNTH])
        assert [s["agent"] for s in result["steps"]] == [
            SEC, PERF, MAINT, SEC, PERF, SYNTH,
        ]

    def test_peers_reach_each_agent_as_attributed_user_content(self):
        result, agents = _run("group_chat", [SEC, PERF, MAINT, SYNTH])
        assert agents[SEC].seen[0] == PROMPT, "the first turn is the bare prompt"
        second = agents[PERF].seen[0]
        assert "[security-reviewer]" in second, "peers must be attributed, not named"
        assert f"{SEC}-reply" in second

    def test_each_turn_is_a_single_user_message(self):
        result, agents = _run("group_chat", [SEC, PERF, MAINT, SYNTH])
        assert len(agents[SEC].seen) == 2  # two reviewer turns
        assert len(agents[SYNTH].seen) == 1  # one concluding turn
        synth_view = agents[SYNTH].seen[0]
        for name in (SEC, PERF, MAINT):
            assert f"[{name}]" in synth_view
        assert synth_view.count(f"{PERF}-reply") == 2  # both reviewer turns kept

    def test_round_budget_is_honoured(self):
        result, _ = _run("group_chat", [SEC, PERF, MAINT, SYNTH], max_rounds=3)
        assert [s["agent"] for s in result["steps"]] == [SEC, PERF, SYNTH]


class TestSequentialRoundRobin:
    def test_each_agent_speaks_once_in_order(self):
        result, _ = _run("sequential", [SEC, PERF, MAINT, SYNTH])
        assert [s["agent"] for s in result["steps"]] == [SEC, PERF, MAINT, SYNTH]
        assert result["response"] == f"{SYNTH}-reply"

    def test_sequential_ignores_the_round_budget(self):
        result, _ = _run("sequential", [SEC, PERF, SYNTH], max_rounds=99)
        assert result["rounds"] == 3


class TestHandoffRoundRobin:
    def test_handoff_concludes_on_the_synthesizer(self):
        result, _ = _run("handoff", [SEC, PERF, SYNTH], max_rounds=5)
        assert result["steps"][-1]["agent"] == SYNTH
        assert result["response"] == f"{SYNTH}-reply"


class TestSingleAgentConversation:
    def test_lone_agent_is_its_own_synthesizer(self):
        result, agents = _run("group_chat", [SYNTH], max_rounds=6)
        assert [s["agent"] for s in result["steps"]] == [SYNTH]
        assert result["response"] == f"{SYNTH}-reply"
        assert len(agents[SYNTH].seen) == 1


class _EmptyThenRecoverAgent:
    """Turn 1 yields no text (auto-invoke budget spent); the retry answers."""

    def __init__(self, name: str, recovery_reply: str):
        self.name = name
        self.kernel = MagicMock()
        self.recovery_reply = recovery_reply
        self.calls: list[dict] = []

    def invoke(self, messages=None, thread=None, **kwargs):
        self.calls.append(
            {"content": messages.content, "thread": thread, "kwargs": kwargs}
        )
        reply = self.recovery_reply if "arguments" in kwargs else ""

        class _Response:
            def __str__(self) -> str:
                return reply

        async def _gen():
            yield _Response()

        return _gen()


# roo-extensions#5514
class TestEmptyTurnRecovery:
    def _run(self):
        review = '{"verdict": "COMMENT", "confidence": "MEDIUM"}'
        agents = {
            "integration-reviewer": _EmptyThenRecoverAgent(
                "integration-reviewer", review
            ),
            "context-explorer": _RecordingAgent("context-explorer", "context ok"),
            "review-synthesizer-t2": _RecordingAgent("review-synthesizer-t2", "synth"),
        }
        config = _parse_config(
            {
                "config_version": 2,
                "models": [{"id": "m1", "base_url": "http://test", "model_id": "v1"}],
                "agents": [
                    {"id": "integration-reviewer", "model": "m1"},
                    {"id": "context-explorer", "model": "m1"},
                    {"id": "review-synthesizer-t2", "model": "m1"},
                ],
                "conversations": [
                    {
                        "id": "conv",
                        "description": "test",
                        "type": "group_chat",
                        "agents": [
                            "integration-reviewer",
                            "context-explorer",
                            "review-synthesizer-t2",
                        ],
                        "max_rounds": 3,
                    }
                ],
                "default_agent": "integration-reviewer",
            }
        )
        result = asyncio.run(
            ConversationRunner(config, agents).run(PROMPT, conversation_id="conv")
        )
        return result, agents, review

    def test_empty_turn_is_retried_on_the_same_thread_with_tools_off(self):
        """An exhausted turn (empty text) answers on a tool_choice='none' retry."""
        result, agents, review = self._run()
        assert "error" not in result
        ir = agents["integration-reviewer"]
        assert len(ir.calls) == 2
        first, second = ir.calls
        assert "arguments" not in first
        assert second["thread"] is first["thread"], "the retry keeps the thread"
        args = second["kwargs"]["arguments"]
        settings = next(iter(args.execution_settings.values()))
        assert settings.function_choice_behavior.type_ is FunctionChoiceType.NONE

    def test_recovered_text_enters_the_transcript(self):
        result, agents, review = self._run()
        assert result["steps"][0]["content"] == review
        assert review in agents["context-explorer"].seen[0]

    def test_a_turn_with_text_is_not_retried(self):
        _result, agents, _review = self._run()
        # _RecordingAgent records one entry per invoke: a text answer is final
        assert len(agents["context-explorer"].seen) == 1
        assert len(agents["review-synthesizer-t2"].seen) == 1

    def test_result_carries_models_used(self):
        result, _agents, _review = self._run()
        assert result["models_used"] == ["m1"]


class _BudgetedEmptyAgent:
    """An agent carrying per-model execution settings (#3797), like a real one."""

    def __init__(self, name: str, recovery_reply: str):
        self.name = name
        self.kernel = MagicMock()
        self.recovery_reply = recovery_reply
        self.arguments = KernelArguments(
            settings=OpenAIChatPromptExecutionSettings(
                service_id="glm-5.3", max_tokens=4321
            )
        )
        self.calls: list[dict] = []

    def model_copy(self, update=None):
        clone = copy.copy(self)
        if update and "arguments" in update:
            clone.arguments = update["arguments"]
        return clone

    def invoke(self, messages=None, thread=None, **kwargs):
        settings = next(iter(self.arguments.execution_settings.values()))
        recovery = settings.function_choice_behavior is not None and (
            settings.function_choice_behavior.type_ is FunctionChoiceType.NONE
        )
        self.calls.append(
            {
                "content": messages.content,
                "thread": thread,
                "settings": settings,
                "recovery": recovery,
            }
        )
        reply = self.recovery_reply if recovery else ""

        class _Response:
            def __str__(self) -> str:
                return reply

        async def _gen():
            yield _Response()

        return _gen()


class TestBudgetedAgentRecovery:
    def test_retry_overrides_the_agents_own_settings_on_a_copy(self):
        """#5514 + #3797: an override under another service_id loses SK's
        merge and the retry goes out with tool_choice='auto' (measured on
        ai-01: five more tool rounds instead of an answer)."""
        review = '{"verdict": "COMMENT", "confidence": "MEDIUM"}'
        agent = _BudgetedEmptyAgent("integration-reviewer", review)
        config = _parse_config(
            {
                "config_version": 2,
                "models": [
                    {"id": "glm-5.3", "base_url": "http://test", "model_id": "v1"}
                ],
                "agents": [{"id": "integration-reviewer", "model": "glm-5.3"}],
                "conversations": [
                    {
                        "id": "pr-review-tier2",
                        "description": "test",
                        "type": "sequential",
                        "agents": ["integration-reviewer"],
                        "max_rounds": 1,
                    }
                ],
                "default_agent": "integration-reviewer",
            }
        )
        result = asyncio.run(
            ConversationRunner(config, {"integration-reviewer": agent}).run(
                PROMPT, conversation_id="pr-review-tier2"
            )
        )

        assert result["response"] == review
        assert len(agent.calls) == 2
        first, second = agent.calls
        assert first["recovery"] is False
        assert second["recovery"] is True
        assert second["thread"] is first["thread"]
        assert second["settings"].service_id == "glm-5.3"
        assert second["settings"].max_tokens == 4321  # the agent's own budget
        assert (
            second["settings"].function_choice_behavior.type_
            is FunctionChoiceType.NONE
        )
        # the retry ran on a copy: the agent's own settings are untouched
        own = agent.arguments.execution_settings["glm-5.3"]
        assert own.function_choice_behavior is None


class _SpentBudgetAgent:
    """`rounds` tool-call rounds in the thread, then SK's tool-less final text.

    Measured on ms#2248 (roo-extensions#5514): after five rounds the final
    call without tools came back as a short announcement, not as empty text.
    """

    def __init__(self, name: str, final: str, recovery_reply: str, rounds: int = 5):
        self.name = name
        self.kernel = MagicMock()
        self.function_choice_behavior = FunctionChoiceBehavior.Auto()
        self.final = final
        self.recovery_reply = recovery_reply
        self.rounds = rounds
        self.retried = False

    def invoke(self, messages=None, thread=None, **kwargs):
        recovery = "arguments" in kwargs
        reply = self.recovery_reply if recovery else self.final

        async def _gen():
            if recovery:
                self.retried = True
            else:
                for _ in range(self.rounds):
                    await thread.on_new_message(
                        ChatMessageContent(
                            role=AuthorRole.ASSISTANT,
                            content="",
                            items=[FunctionCallContent(name="GitHubPlugin-read_file")],
                        )
                    )

            class _Response:
                def __str__(self) -> str:
                    return reply

            yield _Response()

        return _gen()


class TestSpentBudgetTurnRecovery:
    LONG = '{"verdict": "COMMENT", "summary": "' + "x" * 700 + '"}'

    def _run(self, final: str, rounds: int = 5):
        agent = _SpentBudgetAgent(
            "integration-reviewer", final, '{"verdict": "COMMENT"}', rounds=rounds
        )
        config = _parse_config(
            {
                "config_version": 2,
                "models": [{"id": "m1", "base_url": "http://test", "model_id": "v1"}],
                "agents": [{"id": "integration-reviewer", "model": "m1"}],
                "conversations": [
                    {
                        "id": "conv",
                        "description": "test",
                        "type": "group_chat",
                        "agents": ["integration-reviewer"],
                        "max_rounds": 1,
                    }
                ],
                "default_agent": "integration-reviewer",
            }
        )
        result = asyncio.run(
            ConversationRunner(config, {"integration-reviewer": agent}).run(
                PROMPT, conversation_id="conv"
            )
        )
        return result, agent

    def test_short_final_after_a_spent_budget_is_retried(self):
        result, agent = self._run("I'll fetch the PR data to synthesize the review.")
        assert agent.retried
        assert result["response"] == '{"verdict": "COMMENT"}'

    def test_long_final_after_a_spent_budget_is_kept(self):
        result, agent = self._run(self.LONG)
        assert not agent.retried
        assert result["response"] == self.LONG

    def test_short_final_within_the_budget_is_kept(self):
        """The model stopped by itself: its short answer is its answer."""
        _result, agent = self._run("LGTM", rounds=1)
        assert not agent.retried


class _BudgetRecordingAgent:
    """Records the execution settings each invoke runs under."""

    def __init__(self, name: str, reply: str, with_arguments: bool = True):
        self.name = name
        self.kernel = MagicMock()
        self.reply = reply
        self.arguments = (
            KernelArguments(
                settings=OpenAIChatPromptExecutionSettings(
                    service_id="glm-5.3", max_tokens=4321
                )
            )
            if with_arguments
            else None
        )
        self.seen: list = []

    def model_copy(self, update=None):
        clone = copy.copy(self)
        if update and "arguments" in update:
            clone.arguments = update["arguments"]
        return clone

    def invoke(self, messages=None, thread=None, **kwargs):
        if kwargs.get("arguments") is not None:
            settings = next(iter(kwargs["arguments"].execution_settings.values()))
        else:
            settings = next(iter(self.arguments.execution_settings.values()))
        self.seen.append(settings)
        reply = self.reply

        class _Response:
            def __str__(self) -> str:
                return reply

        async def _gen():
            yield _Response()

        return _gen()


def _budget_config(max_auto_invoke_attempts=None, conv_type="group_chat", max_tokens=None):
    conv = {
        "id": "conv",
        "description": "test",
        "type": conv_type,
        "agents": ["integration-reviewer"],
        "max_rounds": 1,
    }
    if max_auto_invoke_attempts is not None:
        conv["max_auto_invoke_attempts"] = max_auto_invoke_attempts
    if max_tokens is not None:
        conv["max_tokens"] = max_tokens
    return _parse_config(
        {
            "config_version": 2,
            "models": [{"id": "glm-5.3", "base_url": "http://test", "model_id": "v1"}],
            "agents": [{"id": "integration-reviewer", "model": "glm-5.3"}],
            "conversations": [conv],
            "default_agent": "integration-reviewer",
        }
    )


class TestConversationAutoInvokeBudget:
    """roo-extensions#5514: a conversation caps its turns' auto-invoke loop."""

    def test_budget_caps_the_turn_on_a_copy(self):
        agent = _BudgetRecordingAgent(
            "integration-reviewer", '{"verdict": "COMMENT"}'
        )
        runner = ConversationRunner(_budget_config(2), {"integration-reviewer": agent})
        asyncio.run(runner.run(PROMPT, conversation_id="conv"))
        assert len(agent.seen) == 1
        behavior = agent.seen[0].function_choice_behavior
        assert behavior.type_ is FunctionChoiceType.AUTO
        assert behavior.maximum_auto_invoke_attempts == 2
        assert agent.seen[0].max_tokens == 4321  # the agent's own budget kept
        own = agent.arguments.execution_settings["glm-5.3"]
        assert own.function_choice_behavior is None  # shared agent untouched

    def test_budget_applies_without_agent_settings(self):
        agent = _BudgetRecordingAgent(
            "integration-reviewer", '{"verdict": "COMMENT"}', with_arguments=False
        )
        runner = ConversationRunner(_budget_config(2), {"integration-reviewer": agent})
        asyncio.run(runner.run(PROMPT, conversation_id="conv"))
        behavior = agent.seen[0].function_choice_behavior
        assert behavior.type_ is FunctionChoiceType.AUTO
        assert behavior.maximum_auto_invoke_attempts == 2

    def test_budget_reaches_the_concurrent_call_site(self):
        """`_run_concurrent` passes the cap too (its own call site)."""
        agent = _BudgetRecordingAgent(
            "integration-reviewer", '{"verdict": "COMMENT"}'
        )
        runner = ConversationRunner(
            _budget_config(2, conv_type="concurrent"), {"integration-reviewer": agent}
        )
        result = asyncio.run(runner.run(PROMPT, conversation_id="conv"))
        assert result["conversation_type"] == "concurrent"
        assert len(agent.seen) == 1
        behavior = agent.seen[0].function_choice_behavior
        assert behavior.type_ is FunctionChoiceType.AUTO
        assert behavior.maximum_auto_invoke_attempts == 2

    def test_no_budget_leaves_the_turn_unchanged(self):
        agent = _BudgetRecordingAgent(
            "integration-reviewer", '{"verdict": "COMMENT"}'
        )
        runner = ConversationRunner(_budget_config(), {"integration-reviewer": agent})
        asyncio.run(runner.run(PROMPT, conversation_id="conv"))
        assert agent.seen[0].function_choice_behavior is None


class TestConversationMaxTokensCap:
    """roo-extensions#5514: a conversation bounds its turns' output budget.

    Measured on ai-01 after ms#2292 (21/12, 1/3 verdicts): both timeouts had
    completions that ran to glm-5.3's 16000-token cap (~90 s each); the
    successful run's longest completion was 5295 tokens.
    """

    def test_cap_lowers_the_models_budget_on_a_copy(self):
        agent = _BudgetRecordingAgent(
            "integration-reviewer", '{"verdict": "COMMENT"}'
        )
        runner = ConversationRunner(
            _budget_config(2, max_tokens=2000), {"integration-reviewer": agent}
        )
        asyncio.run(runner.run(PROMPT, conversation_id="conv"))
        assert agent.seen[0].max_tokens == 2000  # 4321 lowered to the ceiling
        own = agent.arguments.execution_settings["glm-5.3"]
        assert own.max_tokens == 4321  # shared agent untouched

    def test_cap_never_raises_the_models_budget(self):
        agent = _BudgetRecordingAgent(
            "integration-reviewer", '{"verdict": "COMMENT"}'
        )
        runner = ConversationRunner(
            _budget_config(2, max_tokens=9000), {"integration-reviewer": agent}
        )
        asyncio.run(runner.run(PROMPT, conversation_id="conv"))
        assert agent.seen[0].max_tokens == 4321

    def test_cap_applies_without_agent_settings(self):
        agent = _BudgetRecordingAgent(
            "integration-reviewer", '{"verdict": "COMMENT"}', with_arguments=False
        )
        runner = ConversationRunner(
            _budget_config(2, max_tokens=2000), {"integration-reviewer": agent}
        )
        asyncio.run(runner.run(PROMPT, conversation_id="conv"))
        assert agent.seen[0].max_tokens == 2000

    def test_cap_alone_without_auto_invoke_budget(self):
        """A conversation may bound the output without capping tool rounds."""
        agent = _BudgetRecordingAgent(
            "integration-reviewer", '{"verdict": "COMMENT"}'
        )
        runner = ConversationRunner(
            _budget_config(None, max_tokens=2000), {"integration-reviewer": agent}
        )
        asyncio.run(runner.run(PROMPT, conversation_id="conv"))
        assert agent.seen[0].max_tokens == 2000

    def test_cap_reaches_the_concurrent_call_site(self):
        agent = _BudgetRecordingAgent(
            "integration-reviewer", '{"verdict": "COMMENT"}'
        )
        runner = ConversationRunner(
            _budget_config(2, conv_type="concurrent", max_tokens=2000),
            {"integration-reviewer": agent},
        )
        asyncio.run(runner.run(PROMPT, conversation_id="conv"))
        assert agent.seen[0].max_tokens == 2000


class _FakeCapture:
    """Stands in for sk_agent.ClaudishHeaderCapture (injected, not imported)."""

    def __init__(self):
        self.folded: list[dict] = []


def _capture_config(conv_type: str = "group_chat", model_id: str = "glm-5.3"):
    return _parse_config(
        {
            "config_version": 2,
            "models": [
                {"id": "glm-5.3", "base_url": "http://test", "model_id": "v1"},
                {"id": "glm-5.3-nothink", "base_url": "http://test", "model_id": "v1"},
            ],
            "agents": [{"id": "integration-reviewer", "model": model_id}],
            "conversations": [
                {
                    "id": "conv",
                    "description": "test",
                    "type": conv_type,
                    "agents": ["integration-reviewer"],
                    "max_rounds": 1,
                }
            ],
            "default_agent": "integration-reviewer",
        }
    )


class TestConversationHeaderCapture:
    """#5514: a review names who answered — the captured headers reach the
    envelope on success AND on a typed failure, and the scope is reset."""

    def _runner(self, header_capture):
        agent = _RecordingAgent("integration-reviewer", '{"verdict": "APPROVE"}')
        return ConversationRunner(
            _capture_config(),
            {"integration-reviewer": agent},
            header_capture=header_capture,
        )

    def test_fold_runs_on_the_success_envelope(self):
        capture = _FakeCapture()
        resets = []
        runner = self._runner((
            lambda: (capture, "token-1"),
            lambda cap, res: (cap.folded.append(res),
                              res.update(served_model="kimi@k3.1-pro")),
            resets.append,
        ))
        result = asyncio.run(runner.run(PROMPT, conversation_id="conv"))
        assert result["served_model"] == "kimi@k3.1-pro"
        assert len(capture.folded) == 1
        assert resets == ["token-1"]

    def test_fold_runs_on_a_failed_conversation(self):
        """A truncated/failed review still names who answered."""
        capture = _FakeCapture()
        resets = []
        runner = self._runner((
            lambda: (capture, "token-2"),
            lambda cap, res: (cap.folded.append(res),
                              res.update(served_model="kimi@k3.1-pro")),
            resets.append,
        ))

        async def _boom(prompt, agents, conv_config, max_rounds):
            raise RuntimeError("hub 500")

        runner._run_round_robin = _boom
        result = asyncio.run(runner.run(PROMPT, conversation_id="conv"))
        assert result["error"] == "hub 500"
        assert result["served_model"] == "kimi@k3.1-pro"
        assert resets == ["token-2"]

    def test_no_capture_keeps_the_legacy_path(self):
        runner = self._runner(None)
        result = asyncio.run(runner.run(PROMPT, conversation_id="conv"))
        assert "served_model" not in result
        assert "error" not in result

    def test_a_failing_fold_never_breaks_the_run(self):
        """Telemetry must not take the conversation down with it."""
        def _fold(cap, res):
            raise ValueError("fold exploded")

        runner = self._runner((
            lambda: (_FakeCapture(), "t"),
            _fold,
            lambda token: None,
        ))
        result = asyncio.run(runner.run(PROMPT, conversation_id="conv"))
        assert result["response"] == '{"verdict": "APPROVE"}'
        assert "error" not in result


class TestConversationModelOverride:
    """#5514: options.model was documented and ignored. It now pins every
    agent of the run, on a COPY — the shared config and the shared agent
    instances keep their own model."""

    def _run(self, options, builder):
        config = _capture_config()
        shared = _RecordingAgent("integration-reviewer", "shared-reply")
        runner = ConversationRunner(
            config,
            {"integration-reviewer": shared},
            spec_agent_builder=builder,
        )
        result = asyncio.run(
            runner.run(PROMPT, conversation_id="conv", options=options)
        )
        return result, config, shared

    def test_unknown_model_is_a_typed_refusal(self):
        builder = MagicMock()
        result, _, _ = self._run({"model": "no-such-model"}, builder)
        assert result["error_code"] == "invalid_options_model"
        assert "no-such-model" in result["error"]
        builder.assert_not_called()

    def test_non_string_model_is_refused(self):
        for bad in (None, 5, True, "", "   "):
            result, _, _ = self._run({"model": bad}, MagicMock())
            assert result["error_code"] == "invalid_options_model", bad

    def test_pin_builds_a_copy_and_leaves_the_shared_config(self):
        seen = []

        async def _builder(agent_cfg):
            seen.append(agent_cfg)
            return _RecordingAgent("integration-reviewer", "pinned-reply")

        result, config, shared = self._run(
            {"model": "glm-5.3-nothink"}, _builder
        )
        assert result["model_override"] == "glm-5.3-nothink"
        assert result["models_used"] == ["glm-5.3-nothink"]
        assert result["response"] == "pinned-reply"
        # the shared instance never spoke: the pinned copy answered
        assert shared.seen == []
        assert len(seen) == 1
        assert seen[0].model == "glm-5.3-nothink"
        # the config the runner shares is untouched
        assert config.get_agent("integration-reviewer").model == "glm-5.3"

    def test_failed_pinned_run_names_the_pin(self):
        """A failure is diagnosed under the model that was pinned: the error
        names it, without claiming that this model answered."""
        async def _builder(agent_cfg):
            return _RecordingAgent("integration-reviewer", "unused")

        with patch.object(
            ConversationRunner, "_run_turns",
            AsyncMock(return_value={"error": "cap", "error_code": "truncated"}),
        ):
            result, _, _ = self._run({"model": "glm-5.3-nothink"}, _builder)

        assert result["error_code"] == "truncated"
        assert result["model_override"] == "glm-5.3-nothink"
        assert "models_used" not in result

    def test_no_override_keeps_the_shared_agent(self):
        builder = MagicMock()
        result, _, shared = self._run({}, builder)
        assert result["response"] == "shared-reply"
        assert "model_override" not in result
        builder.assert_not_called()

    def test_disabled_model_is_a_typed_refusal(self):
        """A model entry present but disabled is refused like an unknown id
        (NanoClaw P3-1): untyped, it surfaced as 'No agents available'."""
        config = _parse_config(
            {
                "config_version": 2,
                "models": [
                    {"id": "glm-5.3", "base_url": "http://test", "model_id": "v1"},
                    {"id": "glm-5.3-nothink", "base_url": "http://test",
                     "model_id": "v1", "enabled": False},
                ],
                "agents": [{"id": "integration-reviewer", "model": "glm-5.3"}],
                "conversations": [{
                    "id": "conv", "description": "test", "type": "group_chat",
                    "agents": ["integration-reviewer"], "max_rounds": 1,
                }],
                "default_agent": "integration-reviewer",
            }
        )
        # Set on the entry: the config field itself comes with ms#2327.
        config.get_model("glm-5.3-nothink").disabled_reason = (
            "entry retired on 2026-12-22"
        )
        builder = MagicMock()
        runner = ConversationRunner(
            config,
            {"integration-reviewer": _RecordingAgent("integration-reviewer", "ok")},
            spec_agent_builder=builder,
        )
        result = asyncio.run(runner.run(
            PROMPT, conversation_id="conv",
            options={"model": "glm-5.3-nothink"},
        ))
        assert result["error_code"] == "invalid_options_model"
        assert "disabled" in result["error"]
        assert "entry retired on 2026-12-22" in result["error"]
        assert "glm-5.3-nothink" not in result["details"][0]
        builder.assert_not_called()

    def test_unknown_agent_is_skipped_under_pinning(self):
        """Pinning applies the unpinned path's rule: an unknown agent is
        warned about and skipped, never built as a generic empty-prompt
        agent (NanoClaw P3-2)."""
        seen = []

        async def _builder(agent_cfg):
            seen.append(agent_cfg.id)
            return _RecordingAgent(agent_cfg.id, "pinned-reply")

        config = _parse_config(
            {
                "config_version": 2,
                "models": [
                    {"id": "glm-5.3", "base_url": "http://test", "model_id": "v1"},
                    {"id": "glm-5.3-nothink", "base_url": "http://test",
                     "model_id": "v1"},
                ],
                "agents": [{"id": "integration-reviewer", "model": "glm-5.3"}],
                "conversations": [{
                    "id": "conv", "description": "test", "type": "group_chat",
                    "agents": ["integration-reviewer", "ghost"], "max_rounds": 1,
                }],
                "default_agent": "integration-reviewer",
            }
        )
        runner = ConversationRunner(config, {}, spec_agent_builder=_builder)
        result = asyncio.run(runner.run(
            PROMPT, conversation_id="conv",
            options={"model": "glm-5.3-nothink"},
        ))
        assert seen == ["integration-reviewer"]
        assert "error" not in result

    def test_pin_reaches_pre_flight_and_a_refusal_short_circuits(self):
        """NanoClaw P2-1: the capacity gate judges the model that answers."""
        calls = []

        async def _pre_flight(conv_config, model_override=""):
            calls.append(model_override)
            return {"error": "capacity gate refused",
                    "error_type": "capacity_gate_red"}

        async def _builder(agent_cfg):
            return _RecordingAgent(agent_cfg.id, "never")

        runner = ConversationRunner(
            _capture_config(), {},
            spec_agent_builder=_builder,
            pre_flight=_pre_flight,
        )
        result = asyncio.run(runner.run(
            PROMPT, conversation_id="conv",
            options={"model": "glm-5.3-nothink"},
        ))
        assert calls == ["glm-5.3-nothink"]
        assert result["error_type"] == "capacity_gate_red"

    def test_no_pin_passes_an_empty_override_to_pre_flight(self):
        calls = []

        async def _pre_flight(conv_config, model_override=""):
            calls.append(model_override)
            return None

        runner = ConversationRunner(
            _capture_config(),
            {"integration-reviewer": _RecordingAgent("integration-reviewer", "ok")},
            pre_flight=_pre_flight,
        )
        asyncio.run(runner.run(PROMPT, conversation_id="conv"))
        assert calls == [""]


    def test_cap_reaches_the_recovery_call(self):
        agent = _CapSpentAgent(
            "integration-reviewer",
            "I'll fetch the PR data to synthesize the review.",
            '{"verdict": "COMMENT"}',
            rounds=2,
        )
        runner = ConversationRunner(
            _budget_config(2, max_tokens=2000), {"integration-reviewer": agent}
        )
        asyncio.run(runner.run(PROMPT, conversation_id="conv"))
        assert agent.retried
        assert [s.max_tokens for s in agent.seen] == [2000, 2000]

    def test_cap_reaches_the_recovery_call_on_the_agents_own_settings(self):
        """An agent with its own budget (#3797) recovers under the ceiling too."""
        agent = _BudgetRecordingAgent("integration-reviewer", "")  # no text: recovery
        runner = ConversationRunner(
            _budget_config(2, max_tokens=2000), {"integration-reviewer": agent}
        )
        asyncio.run(runner.run(PROMPT, conversation_id="conv"))
        assert [s.max_tokens for s in agent.seen] == [2000, 2000]
        recovery = agent.seen[1].function_choice_behavior
        assert recovery.type_ is FunctionChoiceType.NONE
        own = agent.arguments.execution_settings["glm-5.3"]
        assert own.max_tokens == 4321  # shared agent untouched

    def test_listed_conversation_reports_its_ceiling(self):
        runner = ConversationRunner(_budget_config(2, max_tokens=2000), {})
        listed = {c["id"]: c for c in runner.list_conversations()}
        assert listed["conv"]["max_tokens"] == 2000
        assert listed["conv"]["max_auto_invoke_attempts"] == 2


class _CapSpentAgent:
    """Writes `rounds` tool-call messages on the first invoke, then a short final.

    Recovery is recognised by its NONE function choice behavior: a capped first
    call carries `arguments` too, so the presence of that kwarg is not a signal.
    """

    def __init__(
        self,
        name: str,
        final: str,
        recovery_reply: str,
        rounds: int = 2,
        first_finish_reason: str | None = None,
        recovery_finish_reason: str | None = None,
        completion_tokens: int | None = None,
        recovery_completion_tokens: int | None = None,
    ):
        self.name = name
        self.kernel = MagicMock()
        self.function_choice_behavior = FunctionChoiceBehavior.Auto()  # kernel: 5
        self.final = final
        self.recovery_reply = recovery_reply
        self.rounds = rounds
        self.finish_reason = first_finish_reason
        self.recovery_finish_reason = recovery_finish_reason
        self.completion_tokens = completion_tokens
        self.recovery_completion_tokens = recovery_completion_tokens
        self.retried = False
        self.seen: list = []

    def invoke(self, messages=None, thread=None, **kwargs):
        settings = (
            next(iter(kwargs["arguments"].execution_settings.values()))
            if kwargs.get("arguments") is not None
            else None
        )
        behavior = getattr(settings, "function_choice_behavior", None)
        recovery = behavior is not None and behavior.type_ is FunctionChoiceType.NONE
        reply = self.recovery_reply if recovery else self.final
        self.seen.append(settings)
        fr = self.recovery_finish_reason if recovery else self.finish_reason
        tokens = self.completion_tokens
        if recovery and self.recovery_completion_tokens is not None:
            tokens = self.recovery_completion_tokens
        meta = (
            {"usage": {"prompt_tokens": 100, "completion_tokens": tokens}}
            if tokens is not None
            else {}
        )

        async def _gen():
            if recovery:
                self.retried = True
            else:
                for _ in range(self.rounds):
                    await thread.on_new_message(
                        ChatMessageContent(
                            role=AuthorRole.ASSISTANT,
                            content="",
                            items=[FunctionCallContent(name="GitHubPlugin-read_file")],
                        )
                    )

            class _Response:
                finish_reason = fr
                metadata = meta

                def __str__(self) -> str:
                    return reply

            yield _Response()

        return _gen()


class TestConversationBudgetSpentRecovery:
    """The spent-budget recovery reads the conversation cap, not the kernel's 5."""

    @staticmethod
    def _run(final: str, max_auto_invoke_attempts, rounds: int = 2):
        agent = _CapSpentAgent(
            "integration-reviewer", final, '{"verdict": "COMMENT"}', rounds=rounds
        )
        runner = ConversationRunner(
            _budget_config(max_auto_invoke_attempts),
            {"integration-reviewer": agent},
        )
        result = asyncio.run(runner.run(PROMPT, conversation_id="conv"))
        return result, agent

    def test_short_final_after_the_capped_budget_is_retried(self):
        result, agent = self._run(
            "I'll fetch the PR data to synthesize the review.", 2, rounds=2
        )
        assert agent.retried
        assert result["response"] == '{"verdict": "COMMENT"}'

    def test_same_rounds_within_the_kernel_budget_are_not_retried(self):
        result, agent = self._run(
            "I'll fetch the PR data to synthesize the review.", None, rounds=2
        )
        assert not agent.retried
        assert result["response"] == "I'll fetch the PR data to synthesize the review."


class TestConversationCompletionTruncated:
    """roo-extensions#5514: a completion that stops at its cap is a failed round.

    Measured on ai-01 after ms#2292: both timeouts had completions that
    stopped at glm-5.3's 16000-token cap (finish_reason=length, ~90 s each).
    Waiting them out spent the 300 s budget for no verdict; the typed error
    returns at once, carrying the usage of the completion that stopped.
    """

    @staticmethod
    def _run(
        final,
        recovery_reply,
        rounds=2,
        first_finish_reason=None,
        recovery_finish_reason=None,
        completion_tokens=None,
        max_tokens=None,
    ):
        agent = _CapSpentAgent(
            "integration-reviewer",
            final,
            recovery_reply,
            rounds=rounds,
            first_finish_reason=first_finish_reason,
            recovery_finish_reason=recovery_finish_reason,
            completion_tokens=completion_tokens,
        )
        runner = ConversationRunner(
            _budget_config(2, max_tokens=max_tokens),
            {"integration-reviewer": agent},
        )
        return asyncio.run(runner.run(PROMPT, conversation_id="conv")), agent

    def test_final_completion_at_the_cap_is_a_typed_truncated_error(self):
        result, agent = self._run(
            "",
            '{"verdict": "COMMENT"}',
            first_finish_reason="length",
            completion_tokens=8000,
            max_tokens=8000,
        )
        assert result["error_code"] == "truncated"
        assert result["truncated_agent"] == "integration-reviewer"
        assert result["usage"] == {"prompt_tokens": 100, "completion_tokens": 8000}
        assert result["max_tokens"] == 8000
        assert "finish_reason=length" in result["error"]
        assert "response" not in result
        assert not agent.retried  # the cap ended the turn: no recovery call

    def test_truncated_recovery_completion_is_typed_too(self):
        result, agent = self._run(
            "I'll fetch the PR data to synthesize the review.",
            '{"verdict": "COMMENT"}',
            recovery_finish_reason="length",
            completion_tokens=8000,
        )
        assert agent.retried
        assert result["error_code"] == "truncated"
        assert "response" not in result

    def test_a_stopped_completion_is_not_truncated(self):
        result, _ = self._run(
            "",
            '{"verdict": "COMMENT"}',
            first_finish_reason="stop",
            recovery_finish_reason="stop",
        )
        assert "error_code" not in result
        assert result["response"] == '{"verdict": "COMMENT"}'

    def test_concurrent_truncation_fails_the_conversation(self):
        agent = _CapSpentAgent(
            "integration-reviewer", "", "", rounds=0, first_finish_reason="length"
        )
        runner = ConversationRunner(
            _budget_config(2, conv_type="concurrent"),
            {"integration-reviewer": agent},
        )
        result = asyncio.run(runner.run(PROMPT, conversation_id="conv"))
        assert result["error_code"] == "truncated"
    def test_without_ceiling_or_budget_a_truncated_answer_is_kept(self):
        """NanoClaw P2-1 (ms#2311): only a bounded conversation fails fast.

        A conversation that declares neither `max_tokens` nor
        `max_auto_invoke_attempts` keeps its historical behaviour: the text of
        a completion that stopped at the model's cap is its answer.
        """
        agent = _CapSpentAgent(
            "integration-reviewer",
            "partial review text",
            '{"verdict": "COMMENT"}',
            rounds=0,
            first_finish_reason="length",
        )
        runner = ConversationRunner(
            _budget_config(), {"integration-reviewer": agent}
        )
        result = asyncio.run(runner.run(PROMPT, conversation_id="conv"))
        assert "error_code" not in result
        assert result["response"] == "partial review text"
        assert not agent.retried

    def test_without_ceiling_or_budget_a_truncated_recovery_is_kept(self):
        agent = _CapSpentAgent(
            "integration-reviewer",
            "",
            "partial recovery text",
            rounds=0,
            first_finish_reason="length",
            recovery_finish_reason="length",
        )
        runner = ConversationRunner(
            _budget_config(), {"integration-reviewer": agent}
        )
        result = asyncio.run(runner.run(PROMPT, conversation_id="conv"))
        assert agent.retried
        assert "error_code" not in result
        assert result["response"] == "partial recovery text"


class TestConversationEmptyCompletion:
    """roo-extensions#5531: output_tokens: 0 without a tool call is a typed failure.

    Hub log 21/12 22:48Z -> 22/12 20:26Z: 38 of 66 thinking-off sk-agent
    completions the hub failed over to k3.1-pro ended `end_turn` with
    output_tokens: 0 — HTTP 200, no text, no tool call. Once its recovery turn
    answers the same way, the turn fails typed — error_code
    empty_model_response, the agent that produced it, the usage of the dead
    completion — never a response "".
    """

    @staticmethod
    def _run(
        final,
        recovery_reply,
        rounds=2,
        completion_tokens=0,
        recovery_completion_tokens=None,
        conv_type="group_chat",
    ):
        agent = _CapSpentAgent(
            "integration-reviewer",
            final,
            recovery_reply,
            rounds=rounds,
            completion_tokens=completion_tokens,
            recovery_completion_tokens=recovery_completion_tokens,
        )
        runner = ConversationRunner(
            _budget_config(2, conv_type=conv_type),
            {"integration-reviewer": agent},
        )
        return asyncio.run(runner.run(PROMPT, conversation_id="conv")), agent

    def test_zero_output_first_and_recovery_is_a_typed_empty_error(self):
        result, agent = self._run("", "")
        assert agent.retried
        assert result["error_code"] == "empty_model_response"
        assert result["empty_agent"] == "integration-reviewer"
        assert result["usage"] == {"prompt_tokens": 100, "completion_tokens": 0}
        assert "completion_tokens=0" in result["error"]
        assert "after recovery" in result["error"]
        assert "response" not in result

    def test_zero_output_first_recovered_by_a_real_answer_succeeds(self):
        """The dead completion was retried, not returned: the recovery's
        text is the turn's answer."""
        result, agent = self._run(
            "", '{"verdict": "COMMENT"}', recovery_completion_tokens=42
        )
        assert agent.retried
        assert "error_code" not in result
        assert result["response"] == '{"verdict": "COMMENT"}'

    def test_zero_output_recovery_after_a_thinking_empty_is_typed(self):
        # The first completion spent 4096 tokens on thinking with no visible
        # text; the recovery turn is the measured dead one (0 tokens).
        result, agent = self._run(
            "", "", completion_tokens=4096, recovery_completion_tokens=0
        )
        assert agent.retried
        assert result["error_code"] == "empty_model_response"
        assert result["usage"] == {"prompt_tokens": 100, "completion_tokens": 0}

    def test_unmeasured_empty_text_is_not_classified(self):
        # No usage metadata: the legacy empty-text path, no typed error here —
        # the conversation-level guard (review_pr / run_conversation) is what
        # refuses the empty answer.
        result, agent = self._run("", "", completion_tokens=None)
        assert agent.retried
        assert "error_code" not in result
        assert result["response"] == ""

    def test_zero_output_reviewer_fails_the_conversation(self):
        """A dead reviewer turn fails typed instead of feeding "" to the
        synthesizer, which would then answer as a successful review."""
        reviewer = _CapSpentAgent(
            "integration-reviewer", "", "", rounds=2, completion_tokens=0
        )
        synthesizer = _CapSpentAgent(
            "review-synthesizer-t2", '{"verdict": "APPROVE"}', "", rounds=0,
            completion_tokens=12,
        )
        config = _parse_config(
            {
                "config_version": 2,
                "models": [{"id": "glm-5.3", "base_url": "http://test", "model_id": "v1"}],
                "agents": [
                    {"id": "integration-reviewer", "model": "glm-5.3"},
                    {"id": "review-synthesizer-t2", "model": "glm-5.3"},
                ],
                "conversations": [
                    {
                        "id": "conv",
                        "description": "test",
                        "type": "group_chat",
                        "agents": ["integration-reviewer", "review-synthesizer-t2"],
                        "max_rounds": 2,
                        "max_auto_invoke_attempts": 2,
                        "max_tokens": 8000,
                    }
                ],
                "default_agent": "integration-reviewer",
            }
        )
        runner = ConversationRunner(
            config,
            {
                "integration-reviewer": reviewer,
                "review-synthesizer-t2": synthesizer,
            },
        )
        result = asyncio.run(runner.run(PROMPT, conversation_id="conv"))
        assert result["error_code"] == "empty_model_response"
        assert result["empty_agent"] == "integration-reviewer"
        assert "response" not in result
        assert synthesizer.seen == [], "the synthesizer never speaks for an empty reviewer"

    def test_concurrent_zero_output_fails_the_conversation(self):
        result, agent = self._run("", "", rounds=0, conv_type="concurrent")
        assert agent.retried
        assert result["error_code"] == "empty_model_response"
        assert result["empty_agent"] == "integration-reviewer"
        assert "response" not in result


def test_zero_output_helper_excludes_tool_calls_and_unmeasured():
    """Only a MEASURED zero output with no tool call is a dead completion."""
    from types import SimpleNamespace

    from sk_conversations import _zero_output

    usage0 = {"prompt_tokens": 10, "completion_tokens": 0}
    with_call = SimpleNamespace(
        items=[FunctionCallContent(name="GitHubPlugin-read_file")],
        metadata={"usage": usage0}, name="a",
    )
    assert _zero_output(with_call, "a") is None
    empty = SimpleNamespace(items=[], metadata={"usage": usage0}, name="a")
    err = _zero_output(empty, "a")
    assert err is not None and err.agent == "a" and err.usage == usage0
    unmeasured = SimpleNamespace(items=[], metadata={}, name="a")
    assert _zero_output(unmeasured, "a") is None
    positive = SimpleNamespace(
        items=[],
        metadata={"usage": {"prompt_tokens": 10, "completion_tokens": 5}},
        name="a",
    )
    assert _zero_output(positive, "a") is None
    assert _zero_output(None, "a") is None


@pytest.mark.parametrize("wrapped", [False, True])
@pytest.mark.parametrize("text", ["a real answer", ""])
def test_zero_output_helper_keeps_a_text_answer(text, wrapped):
    """A usage of zero (or a provider that reports the prompt alone) never turns
    an answer that carries text into a dead completion."""
    from semantic_kernel.agents import AgentResponseItem, ChatHistoryAgentThread
    from semantic_kernel.contents import AuthorRole, ChatMessageContent

    from sk_conversations import _zero_output

    message = ChatMessageContent(
        role=AuthorRole.ASSISTANT, content=text, name="a",
        metadata={"usage": {"prompt_tokens": 10, "completion_tokens": None}},
    )
    response = (
        AgentResponseItem(message=message, thread=ChatHistoryAgentThread())
        if wrapped else message
    )
    assert (_zero_output(response, "a") is None) is bool(text)


def test_template_pins_the_tier2_output_ceiling():
    """#5514: pr-review-tier2 bounds its completions; no other conversation does."""
    import json

    template = json.loads(
        (Path(__file__).parent / "sk_agent_config.template.json").read_text(
            encoding="utf-8"
        )
    )
    ceilings = {
        c["id"]: c.get("max_tokens") for c in template["conversations"]
    }
    assert ceilings["pr-review-tier2"] == 8000
    assert {k: v for k, v in ceilings.items() if v is not None} == {
        "pr-review-tier2": 8000
    }
