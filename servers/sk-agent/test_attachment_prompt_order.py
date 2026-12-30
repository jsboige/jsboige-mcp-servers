"""Attachments come before the question, so the provider's prompt cache serves them.

Every provider keys its prompt cache on the exact prefix of the request. With the
question first, two questions on the same document differ from the first characters
and the document is paid in full each time.
"""

import sys
from os.path import commonprefix
from pathlib import Path
from unittest.mock import patch

import pytest

sys.path.insert(0, str(Path(__file__).parent))

import sk_agent
from document_processing import PageContent
from sk_agent import SKAgentManager
from sk_agent_config import SKAgentConfig


class _Response:
    def __init__(self):
        self.thread = object()

    def __str__(self) -> str:
        return "ok"


class _RecordingAgent:
    """ChatCompletionAgent stand-in that keeps the user message it was sent."""

    def __init__(self):
        self.message = None

    def invoke(self, messages=None, thread=None, on_intermediate_message=None, **kwargs):
        self.message = messages

        async def _gen():
            yield _Response()

        return _gen()

    def parts(self) -> list[str]:
        return [
            getattr(item, "text", None) or str(getattr(item, "data_uri", ""))
            for item in self.message.items
        ]


async def _ask_document(tmp_path, question):
    source = tmp_path / "doc.txt"
    source.write_text("x", encoding="utf-8")
    pages = [
        PageContent(page_number=1, text_content="first page " * 50),
        PageContent(page_number=2, text_content="second page " * 50),
    ]
    agent = _RecordingAgent()
    with patch.object(sk_agent, "extract_document_pages", return_value=pages):
        result = await SKAgentManager(SKAgentConfig())._handle_document(
            "ghost", agent, str(source), question, None, include_steps=False, options={}
        )
    assert "error" not in result, result
    return agent.parts()


async def _ask_video(tmp_path, question):
    source = tmp_path / "clip.mp4"
    source.write_bytes(b"x")
    frames = [(b"frame-one" * 20, "image/png"), (b"frame-two" * 20, "image/png")]
    agent = _RecordingAgent()
    with (
        patch.object(sk_agent, "_get_video_info", return_value=None),
        patch.object(sk_agent, "_extract_keyframes", return_value=frames),
    ):
        result = await SKAgentManager(SKAgentConfig())._handle_video(
            "ghost", agent, str(source), question, None, include_steps=False
        )
    assert "error" not in result, result
    return agent.parts()


@pytest.mark.asyncio
@pytest.mark.parametrize("ask", [_ask_document, _ask_video], ids=["document", "video"])
async def test_two_questions_share_everything_up_to_the_question(tmp_path, ask):
    first = await ask(tmp_path, "What is the total?")
    second = await ask(tmp_path, "Who signed it?")

    assert first[-1].strip() == "What is the total?"
    assert second[-1].strip() == "Who signed it?"
    assert first[:-1] == second[:-1]
    attachment = "".join(first[:-1])
    assert commonprefix(["".join(first), "".join(second)]).startswith(attachment)
    assert "What is the total?" not in attachment
