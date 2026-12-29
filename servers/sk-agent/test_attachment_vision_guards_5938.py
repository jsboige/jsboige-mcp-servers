"""#5938 — attachments when the served model is text-only.

Three paths answered badly once the local model was served in text only
(since 21/12, lane vllm):

- an IMAGE went to the engine, which refused it with a raw 400
  ("At most 0 image(s) may be provided in one prompt"); the document path
  had a guard, the image path had none;
- a textual PDF was routed to the (disabled) vision agent BEFORE the
  document was looked at, so a synced seat refused it with
  ``model_disabled`` although the text sufficed;
- a URL whose path carries no known extension was refused on the extension
  alone ("Unsupported attachment extension '.03762'"), while the server's
  Content-Type said what it was.

These tests pin the three contracts:

- an image on a model configured without vision is refused TYPED, before
  any engine call, carrying the model's ``disabled_reason`` when declared;
- in auto mode the DOCUMENT decides its agent: a textual PDF is read by
  the text agent, a scanned one is refused with the vision agent's reason;
- an URL without a known extension is typed by its Content-Type — a PDF is
  read, an HTML page is refused.
"""

import functools
import sys
import threading
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).parent))

import sk_agent
from sk_agent_config import AgentConfig, ModelConfig, SKAgentConfig

_REASON = (
    "No local vision while the medium engine is text-only: the direct "
    "medium route refuses images (HTTP 400)."
)


# ---------------------------------------------------------------------------
# Doubles
# ---------------------------------------------------------------------------


class _FakeInvokeResponse:
    """Duck-type of what the invoke loop yields: str() + .thread."""

    def __init__(self, text: str):
        self._text = text
        self.thread = object()

    def __str__(self) -> str:
        return self._text


class _FakeAgent:
    """ChatCompletionAgent stand-in — counts the invocations."""

    def __init__(self, responses=("ok",)):
        self._responses = list(responses)
        self.calls = 0

    def invoke(self, messages=None, thread=None, on_intermediate_message=None, **kwargs):
        self.calls += 1
        responses = self._responses

        async def _gen():
            for r in responses:
                yield r

        return _gen()


def _text_only_config() -> SKAgentConfig:
    """A synced seat: a text model and a DISABLED vision model."""
    return SKAgentConfig(
        default_agent="analyst",
        default_vision_agent="vision-analyst",
        models=[
            ModelConfig(id="text-model", base_url="http://localhost:1/v1"),
            ModelConfig(
                id="local-vision",
                enabled=False,
                vision=False,
                disabled_reason=_REASON,
            ),
        ],
        agents=[
            AgentConfig(id="analyst", model="text-model"),
            AgentConfig(id="vision-analyst", model="local-vision"),
        ],
    )


def _manager(config: SKAgentConfig, agent_id: str = "analyst"):
    """A manager whose default agent is a double (no kernel, no engine)."""
    mgr = sk_agent.SKAgentManager(config)
    fake = _FakeAgent([_FakeInvokeResponse("answered")])
    mgr._sk_agents = {agent_id: fake}
    return mgr, fake


# ---------------------------------------------------------------------------
# Fixtures / builders
# ---------------------------------------------------------------------------


def _png_bytes() -> bytes:
    import io

    from PIL import Image

    img = Image.new("RGB", (10, 10), color="red")
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


def _textual_pdf_bytes(marker: str = "Hello from the document") -> bytes:
    import fitz

    doc = fitz.open()
    for _ in range(2):
        page = doc.new_page()
        page.insert_text((50, 50), f"{marker} " * 4)
    data = doc.tobytes()
    doc.close()
    return data


def _scanned_pdf_bytes() -> bytes:
    """A valid PDF whose pages carry no text layer (a scan)."""
    import fitz

    doc = fitz.open()
    doc.new_page()  # valid page, zero text -> the probe says "visual"
    data = doc.tobytes()
    doc.close()
    return data


class _TypedHandler(SimpleHTTPRequestHandler):
    """Serves every file with a FORCED Content-Type (#5938)."""

    forced_type = "application/pdf"

    def guess_type(self, path):
        return self.forced_type

    def log_message(self, format, *args):  # noqa: A002 -- stdlib signature
        pass


@pytest.fixture
def serve(tmp_path):
    """Factory: serve files over localhost with a forced Content-Type."""
    servers = []

    def _serve(content_type: str, files: dict) -> str:
        root = tmp_path / f"www{len(servers)}"
        root.mkdir()
        for name, content in files.items():
            target = root / name
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(content)

        class _Handler(_TypedHandler):
            forced_type = content_type

        server = ThreadingHTTPServer(
            ("127.0.0.1", 0), functools.partial(_Handler, directory=str(root))
        )
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        servers.append((server, thread))
        return f"http://127.0.0.1:{server.server_address[1]}"

    try:
        yield _serve
    finally:
        for server, thread in servers:
            server.shutdown()
            server.server_close()
            thread.join(timeout=5)


# ---------------------------------------------------------------------------
# 1. An image on a model without vision is refused BEFORE the engine
# ---------------------------------------------------------------------------


class TestImageVisionGuard:
    @pytest.mark.asyncio
    async def test_image_on_a_text_only_model_is_refused_typed(self, tmp_path):
        config = SKAgentConfig(
            default_agent="analyst",
            models=[ModelConfig(id="text-model", base_url="http://localhost:1/v1")],
            agents=[AgentConfig(id="analyst", model="text-model")],
        )
        mgr, fake = _manager(config)

        image = tmp_path / "shot.png"
        image.write_bytes(_png_bytes())

        result = await mgr.call_agent("what is in this image?", attachment=str(image))

        assert result["error"] == "model_no_vision"
        assert result["model_id"] == "text-model"
        assert result["agent_id"] == "analyst"
        assert "vision" in result["reason"]
        assert result["status"] == sk_agent.STATUS_ERROR
        assert fake.calls == 0, "the engine must not be called"

    @pytest.mark.asyncio
    async def test_the_refusal_carries_the_declared_reason(self, tmp_path):
        """A model that declares WHY it is off says so in the refusal."""
        config = SKAgentConfig(
            default_agent="analyst",
            models=[
                ModelConfig(
                    id="text-model",
                    base_url="http://localhost:1/v1",
                    disabled_reason=_REASON,
                )
            ],
            agents=[AgentConfig(id="analyst", model="text-model")],
        )
        mgr, fake = _manager(config)

        image = tmp_path / "shot.png"
        image.write_bytes(_png_bytes())

        result = await mgr.call_agent("what is in this image?", attachment=str(image))

        assert result["error"] == "model_no_vision"
        assert result["reason"].endswith(_REASON)
        assert fake.calls == 0

    @pytest.mark.asyncio
    async def test_a_video_is_refused_the_same_way(self, tmp_path):
        """A video sends images to the engine — same guard."""
        config = SKAgentConfig(
            default_agent="analyst",
            models=[ModelConfig(id="text-model", base_url="http://localhost:1/v1")],
            agents=[AgentConfig(id="analyst", model="text-model")],
        )
        mgr, fake = _manager(config)

        clip = tmp_path / "clip.mp4"
        clip.write_bytes(b"not really a video")

        result = await mgr.call_agent("what is in this clip?", attachment=str(clip))

        assert result["error"] == "model_no_vision"
        assert result["model_id"] == "text-model"
        assert fake.calls == 0


# ---------------------------------------------------------------------------
# 2. In auto mode the DOCUMENT decides its agent
# ---------------------------------------------------------------------------


class TestDocumentAutoRouting:
    @pytest.mark.asyncio
    async def test_textual_pdf_is_read_by_the_text_agent(self, tmp_path):
        """The text sufficed: the disabled vision agent must not be asked."""
        mgr, fake = _manager(_text_only_config())

        paper = tmp_path / "paper.pdf"
        paper.write_bytes(_textual_pdf_bytes())

        result = await mgr.call_agent(
            "summarize", attachment=str(paper), options={"mode": "auto"}
        )

        assert "error" not in result, result
        assert result["agent_used"] == "analyst"
        assert result["model_used"] == "text-model"
        assert result["pages_analyzed"] == 2
        assert fake.calls == 1
        # The disabled vision agent was never even created.
        assert "vision-analyst" not in mgr._sk_agents

    @pytest.mark.asyncio
    async def test_scanned_pdf_is_refused_with_the_vision_agents_reason(self, tmp_path):
        """A scanned PDF must not reach an agent without vision (#3389)."""
        mgr, fake = _manager(_text_only_config())

        scan = tmp_path / "scan.pdf"
        scan.write_bytes(_scanned_pdf_bytes())

        result = await mgr.call_agent(
            "summarize", attachment=str(scan), options={"mode": "auto"}
        )

        assert result["error"] == "model_disabled"
        assert result["agent_id"] == "vision-analyst"
        assert result["model_id"] == "local-vision"
        assert result["reason"] == _REASON
        assert "agent_used" not in result, "no agent may answer under another name"
        assert fake.calls == 0

    @pytest.mark.asyncio
    async def test_mode_text_still_reads_the_document(self, tmp_path):
        """mode=text is explicit: the vision requirement stays lifted."""
        mgr, fake = _manager(_text_only_config())

        paper = tmp_path / "paper.pdf"
        paper.write_bytes(_textual_pdf_bytes())

        result = await mgr.call_agent(
            "summarize", attachment=str(paper), options={"mode": "text"}
        )

        assert "error" not in result, result
        assert result["agent_used"] == "analyst"
        assert fake.calls == 1

    @pytest.mark.asyncio
    async def test_an_explicit_agent_answers_the_document(self, tmp_path):
        """The caller named the agent: the routing is not re-decided."""
        mgr, fake = _manager(_text_only_config())

        paper = tmp_path / "paper.pdf"
        paper.write_bytes(_textual_pdf_bytes())

        result = await mgr.call_agent(
            "summarize",
            attachment=str(paper),
            agent_id="analyst",
            options={"mode": "auto"},
        )

        assert "error" not in result, result
        assert result["agent_used"] == "analyst"
        assert fake.calls == 1


# ---------------------------------------------------------------------------
# 3. An URL without a known extension is typed by its Content-Type
# ---------------------------------------------------------------------------


class TestUrlContentType:
    @pytest.mark.asyncio
    async def test_pdf_without_extension_is_read(self, serve):
        """arxiv's /pdf/1706.03762 ends in ".03762" — not an extension."""
        base = serve(
            "application/pdf",
            {"paper/1706.03762": _textual_pdf_bytes("Hello from the HTTP document")},
        )
        mgr, fake = _manager(_text_only_config())

        result = await mgr.call_agent(
            "summarize", attachment=f"{base}/paper/1706.03762"
        )

        assert "error" not in result, result
        assert result["agent_used"] == "analyst"
        assert result["pages_analyzed"] == 2
        assert fake.calls == 1

    @pytest.mark.asyncio
    async def test_html_without_extension_is_refused(self, serve):
        base = serve("text/html", {"page/1706.03762": b"<html><body>hi</body></html>"})
        mgr, fake = _manager(_text_only_config())

        result = await mgr.call_agent(
            "summarize", attachment=f"{base}/page/1706.03762"
        )

        assert "error" in result, result
        assert "text/html" in result["error"]
        assert fake.calls == 0

    def test_validate_attachment_defers_an_unknown_url_extension(self):
        """The gate no longer refuses on the extension alone (#5938)."""
        ok, message = sk_agent.validate_attachment(
            "https://arxiv.org/pdf/1706.03762"
        )
        assert ok, message

    def test_validate_attachment_still_refuses_an_unknown_local_extension(
        self, tmp_path
    ):
        odd = tmp_path / "notes.txt"
        odd.write_text("hello")
        ok, message = sk_agent.validate_attachment(str(odd))
        assert not ok
        assert "Unsupported attachment extension" in message

    @pytest.mark.asyncio
    async def test_a_known_url_extension_is_not_probed(self, serve):
        """A URL that already names its type keeps the extension routing."""
        base = serve("application/pdf", {"paper.pdf": _textual_pdf_bytes()})
        mgr, fake = _manager(_text_only_config())

        result = await mgr.call_agent("summarize", attachment=f"{base}/paper.pdf")

        assert "error" not in result, result
        assert result["agent_used"] == "analyst"
        assert fake.calls == 1
