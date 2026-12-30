"""#1587 follow-up bench: the empty-output guard on the direct handler layer.

The #1182 fix added the guard to every agent-facing handler, but its tests
covered error *propagation* (review_pr path), not the handlers themselves.
ai-01 review of #1182: the handler guards live in a mocked layer with no
coverage — "_handle_text vide est le banc de suivi recommande en premier".

Fault injection: a fake ChatCompletionAgent whose invoke() yields nothing
(or whitespace-only) must surface the explicit error dict — never a silent
success with response="".
"""

import asyncio

import pytest

import sk_agent
from sk_agent import SKAgentManager
from sk_agent_config import SKAgentConfig

EMPTY_ERROR = "empty model response — agent.invoke produced no output"


class _FakeInvokeResponse:
    """Duck-type of what the invoke loop yields: str() + .thread."""

    def __init__(self, text: str):
        self._text = text
        self.thread = object()

    def __str__(self) -> str:
        return self._text


class _FakeAgent:
    """ChatCompletionAgent stand-in — invoke() returns an async generator."""

    def __init__(self, responses):
        self._responses = list(responses)
        self.invoke_calls: list[dict] = []

    def invoke(self, messages=None, thread=None, on_intermediate_message=None, **kwargs):
        self.invoke_calls.append(kwargs)
        responses = self._responses

        async def _gen():
            for r in responses:
                yield r

        return _gen()


def _run(coro):
    return asyncio.run(coro)


def _manager() -> SKAgentManager:
    """Manager with an empty config: handlers must work without any model."""
    return SKAgentManager(SKAgentConfig())


class TestHandleTextEmptyGuard:
    """_handle_text: the invoke loop producing no output is an error (#1587)."""

    def test_invoke_yields_nothing_returns_error(self):
        manager = _manager()
        agent = _FakeAgent([])  # the injected fault: model loop produced zero output
        result = _run(
            manager._handle_text("ghost", agent, "hello", None, include_steps=False)
        )
        assert result["error"] == EMPTY_ERROR
        assert result["agent_used"] == "ghost"
        assert result["conversation_id"], "error must still identify the thread"
        assert "response" not in result, "must not be a silent success"

    def test_invoke_yields_whitespace_returns_error(self):
        manager = _manager()
        agent = _FakeAgent([_FakeInvokeResponse("   \n\t  ")])
        result = _run(
            manager._handle_text("ghost", agent, "hello", None, include_steps=False)
        )
        assert result["error"] == EMPTY_ERROR
        assert "response" not in result

    def test_real_response_still_succeeds(self):
        """Positive control: a non-empty answer keeps the success contract."""
        manager = _manager()
        agent = _FakeAgent([_FakeInvokeResponse("real answer")])
        result = _run(
            manager._handle_text("ghost", agent, "hello", None, include_steps=False)
        )
        assert "error" not in result
        assert result["response"] == "real answer"
        assert result["conversation_id"]


class TestHandleImageEmptyGuard:
    """_handle_image: same guard, reached after attachment resolution."""

    @pytest.fixture(autouse=True)
    def _fake_attachment(self, monkeypatch):
        async def _fake_resolve(source: str):
            return ("Zm9v", "image/png")

        monkeypatch.setattr(sk_agent, "resolve_attachment", _fake_resolve)

    def test_invoke_yields_nothing_returns_error(self):
        manager = _manager()
        agent = _FakeAgent([])
        result = _run(
            manager._handle_image(
                "ghost", agent, "data:image/png;base64,Zm9v", "what is this",
                None, include_steps=False,
            )
        )
        assert result["error"] == EMPTY_ERROR
        assert "response" not in result

    def test_invoke_yields_whitespace_returns_error(self):
        manager = _manager()
        agent = _FakeAgent([_FakeInvokeResponse("  ")])
        result = _run(
            manager._handle_image(
                "ghost", agent, "data:image/png;base64,Zm9v", "what is this",
                None, include_steps=False,
            )
        )
        assert result["error"] == EMPTY_ERROR

    def test_real_response_still_succeeds(self):
        manager = _manager()
        agent = _FakeAgent([_FakeInvokeResponse("a cat")])
        result = _run(
            manager._handle_image(
                "ghost", agent, "data:image/png;base64,Zm9v", "what is this",
                None, include_steps=False,
            )
        )
        assert "error" not in result
        assert result["response"] == "a cat"


# --- roo-extensions#5335 -----------------------------------------------------
# The typed empty error, on the REAL SK auto-invoke loop: a scripted model, a
# real ChatCompletionAgent, a real kernel carrying the turn filter. The
# measured tier-1 mechanism is reproduced: a tool call while SK still sends
# the tools, an EMPTY answer once SK reset them for its final call.

from semantic_kernel import Kernel  # noqa: E402
from semantic_kernel.agents import ChatCompletionAgent  # noqa: E402
from semantic_kernel.connectors.ai.chat_completion_client_base import (  # noqa: E402
    ChatCompletionClientBase,
)
from semantic_kernel.connectors.ai.function_choice_behavior import (  # noqa: E402
    DEFAULT_MAX_AUTO_INVOKE_ATTEMPTS,
    FunctionChoiceBehavior,
)
from semantic_kernel.contents import (  # noqa: E402
    AuthorRole,
    ChatMessageContent,
    FunctionCallContent,
)
from semantic_kernel.functions import kernel_function  # noqa: E402

import sk_agent_turns  # noqa: E402


class _ScriptedCompletion(ChatCompletionClientBase):
    """Scripted model on the real SK loop. Every completion reports usage.

    ``answer_on_first_call``: a verdict on the first request, no tool call.
    Otherwise: a tool call while SK sends the tools, an empty answer once
    SK reset them (its final call without tools) — that one costs 9 tokens.
    """

    SUPPORTS_FUNCTION_CALLING = True
    answer_on_first_call: bool = False
    calls_with_tools: int = 0
    calls_without_tools: int = 0
    tools_reset: bool = False

    def _reset_function_choice_settings(self, settings) -> None:
        # SK calls exactly this hook for its final call without tools, once
        # the auto-invoke maximum has been reached (base class: no-op).
        self.tools_reset = True

    def __init__(self, answer_on_first_call: bool = False):
        super().__init__(
            ai_model_id="fake-model", answer_on_first_call=answer_on_first_call
        )

    async def _inner_get_chat_message_contents(self, chat_history, settings):
        if self.answer_on_first_call:
            return [ChatMessageContent(
                role=AuthorRole.ASSISTANT,
                content='{"verdict": "COMMENT"}',
                metadata={"usage": {"prompt_tokens": 100, "completion_tokens": 20}},
            )]
        if not self.tools_reset:
            self.calls_with_tools += 1
            return [ChatMessageContent(
                role=AuthorRole.ASSISTANT,
                items=[FunctionCallContent(
                    id=f"c{self.calls_with_tools}", name="tick", arguments="{}",
                )],
                metadata={"usage": {"prompt_tokens": 100, "completion_tokens": 7}},
            )]
        self.calls_without_tools += 1
        return [ChatMessageContent(
            role=AuthorRole.ASSISTANT,
            content="",
            metadata={"usage": {"prompt_tokens": 100, "completion_tokens": 9}},
        )]

    async def _inner_get_streaming_chat_message_contents(self, chat_history, settings):
        raise NotImplementedError("streaming is not used by sk-agent")


def _real_loop_agent(service):
    """Real ChatCompletionAgent: real kernel, turn filter, one tool."""
    kernel = Kernel()
    sk_agent_turns.install_turn_filter(kernel)
    kernel.add_service(service)

    class _Tick:
        @kernel_function(description="tick")
        async def tick(self) -> str:
            return "tool-result"

    kernel.add_plugin(_Tick(), plugin_name="probe")
    return ChatCompletionAgent(
        kernel=kernel,
        name="sk-agent-fake",
        instructions="test",
        function_choice_behavior=FunctionChoiceBehavior.Auto(),
    )


def _run_text(service):
    return _run(_manager()._handle_text(
        "fast-reviewer",
        _real_loop_agent(service),
        "review the provided diff",
        None,
        include_steps=False,
    ))


class TestTypedEmptyErrorAutoInvoke:
    def test_the_bound_is_the_sk_default_that_was_measured(self):
        assert sk_agent.AUTO_INVOKE_MAX_ATTEMPTS == DEFAULT_MAX_AUTO_INVOKE_ATTEMPTS == 5

    def test_first_call_answer_is_a_verdict_with_zero_tool_round(self):
        result = _run_text(_ScriptedCompletion(answer_on_first_call=True))
        assert "error" not in result
        assert "error_code" not in result
        assert result["response"] == '{"verdict": "COMMENT"}'
        assert result["round_index"] == 0

    def test_exhausted_rounds_then_empty_final_call_is_typed(self):
        service = _ScriptedCompletion()
        result = _run_text(service)
        limit = DEFAULT_MAX_AUTO_INVOKE_ATTEMPTS
        # The mechanism, on the real loop: `limit` requests with tools, then
        # exactly one without.
        assert service.calls_with_tools == limit
        assert service.calls_without_tools == 1
        assert result["error_code"] == "auto_invoke_exhausted"
        assert result["tool_rounds"] == limit
        assert result["auto_invoke_limit"] == limit
        assert result["round_index"] == limit
        assert "empty model response" in result["error"]
        assert str(limit) in result["error"]
        assert result["status"] == sk_agent.STATUS_ERROR
        assert "response" not in result
        # usage: every completion counted, the empty final one included.
        assert result["usage"] == {
            "prompt_tokens": 100 * (limit + 1),
            "completion_tokens": 7 * limit + 9,
            "prompt_tokens_max": 100,
        }

    def test_empty_first_answer_stays_the_plain_error(self):
        """Zero round, zero output: not an exhaustion — typed as such."""
        result = _run(_manager()._handle_text(
            "ghost", _FakeAgent([]), "hello", None, include_steps=False
        ))
        assert result["error"] == EMPTY_ERROR
        assert result["error_code"] == "empty_model_response"
        assert "tool_rounds" not in result
