"""#5928 -- a document given as an http(s) URL must be fetched and read.

A PDF or DOCX passed by URL used to fail: the document handler only knew local
paths. Exercises the URL path: the document is streamed to a temporary file
(removed on exit, success or failure), then extracted in auto mode. A textual
PDF served over localhost is read as text; a corrupt PDF reports the real
PyMuPDF error instead of "requires PyMuPDF".
"""

import functools
import os
import sys
import tempfile
import threading
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

import pytest

sys.path.insert(0, str(Path(__file__).parent))

import sk_agent
from document_processing import extract_document_pages
from sk_agent import SKAgentManager
from sk_agent_config import SKAgentConfig


class _FakeInvokeResponse:
    """Duck-type of what the invoke loop yields: str() + .thread."""

    def __init__(self, text: str):
        self._text = text
        self.thread = object()

    def __str__(self) -> str:
        return self._text


class _FakeAgent:
    """ChatCompletionAgent stand-in -- invoke() returns an async generator."""

    def __init__(self, responses):
        self._responses = list(responses)

    def invoke(self, messages=None, thread=None, on_intermediate_message=None, **kwargs):
        responses = self._responses

        async def _gen():
            for r in responses:
                yield r

        return _gen()


class _QuietHandler(SimpleHTTPRequestHandler):
    def log_message(self, format, *args):  # noqa: A002 -- stdlib signature
        pass


@pytest.fixture
def served_dir(tmp_path):
    """Serve `tmp_path / 'www'` over localhost; yield (dir, base_url)."""
    root = tmp_path / "www"
    root.mkdir()
    handler = functools.partial(_QuietHandler, directory=str(root))
    server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    port = server.server_address[1]
    try:
        yield root, f"http://127.0.0.1:{port}"
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


def _textual_pdf(path: Path, marker: str = "Hello from the HTTP document") -> None:
    import fitz

    doc = fitz.open()
    for _ in range(2):
        page = doc.new_page()
        page.insert_text((50, 50), f"{marker} " * 4)
    doc.save(str(path))
    doc.close()


@pytest.fixture
def temp_under(tmp_path):
    """Redirect sk_agent's temp dirs under tmp_path so leftovers are observable."""
    real_mkdtemp = tempfile.mkdtemp

    def _mkdtemp(prefix=""):
        return real_mkdtemp(prefix=prefix, dir=str(tmp_path))

    with patch.object(sk_agent.tempfile, "mkdtemp", side_effect=_mkdtemp):
        yield tmp_path


def _skdoc_leftovers(directory: Path) -> list[str]:
    return [p.name for p in directory.iterdir() if p.name.startswith("skdoc_")]


class TestUrlDocumentAttachment:
    @pytest.mark.asyncio
    async def test_local_source_downloads_pdf_and_cleans_up(
        self, served_dir, temp_under
    ):
        root, base = served_dir
        _textual_pdf(root / "sample.pdf")

        async with sk_agent._local_document_source(f"{base}/sample.pdf") as local:
            assert os.path.isfile(local)
            assert local.endswith(".pdf")
            pages = extract_document_pages(local, mode="auto", max_pages=2)

        assert len(pages) == 2
        assert all(p.has_text for p in pages)
        assert "Hello from the HTTP document" in pages[0].text_content
        assert not os.path.exists(local)
        assert not os.path.exists(os.path.dirname(local))
        assert _skdoc_leftovers(temp_under) == []

    @pytest.mark.asyncio
    async def test_local_source_passes_local_path_through(self, tmp_path):
        local_file = tmp_path / "local.pdf"
        local_file.write_bytes(b"%PDF-1.4 fake")

        async with sk_agent._local_document_source(str(local_file)) as yielded:
            assert yielded == str(local_file)
            assert local_file.exists()

    @pytest.mark.asyncio
    async def test_handle_document_reads_textual_pdf_from_url(
        self, served_dir, temp_under
    ):
        root, base = served_dir
        _textual_pdf(root / "sample.pdf")
        manager = SKAgentManager(SKAgentConfig())
        agent = _FakeAgent([_FakeInvokeResponse("read it")])

        result = await manager._handle_document(
            "ghost",
            agent,
            f"{base}/sample.pdf",
            "summarize",
            None,
            include_steps=False,
            options={},
        )

        assert "error" not in result, result
        assert result["response"] == "read it"
        assert result["pages_analyzed"] == 2
        assert _skdoc_leftovers(temp_under) == []

    @pytest.mark.asyncio
    async def test_corrupt_pdf_from_url_reports_real_error_and_cleans_up(
        self, served_dir, temp_under
    ):
        root, base = served_dir
        (root / "broken.pdf").write_bytes(b"this is not a pdf at all")
        seen = {}
        message = None

        # The extraction error is caught inside the context body, as
        # _handle_document does: on Windows an in-flight exception keeps
        # PyMuPDF's leaked handle alive until the handler ends.
        async with sk_agent._local_document_source(f"{base}/broken.pdf") as local:
            seen["path"] = local
            try:
                with patch.dict(sys.modules, {"pdf2image": None}):
                    extract_document_pages(local, mode="auto", max_pages=1)
            except RuntimeError as exc:
                message = str(exc)

        assert message is not None
        assert "PyMuPDF failed" in message
        assert "requires PyMuPDF" not in message
        assert not os.path.exists(seen["path"])
        assert not os.path.exists(os.path.dirname(seen["path"]))
        assert _skdoc_leftovers(temp_under) == []

    @pytest.mark.asyncio
    async def test_handle_document_url_failure_returns_error_and_cleans_up(
        self, served_dir, temp_under
    ):
        root, base = served_dir
        (root / "broken.pdf").write_bytes(b"this is not a pdf at all")
        manager = SKAgentManager(SKAgentConfig())
        agent = _FakeAgent([])

        with patch.dict(sys.modules, {"pdf2image": None}):
            result = await manager._handle_document(
                "ghost",
                agent,
                f"{base}/broken.pdf",
                "summarize",
                None,
                include_steps=False,
                options={},
            )

        assert "error" in result
        assert "PyMuPDF failed" in result["error"]
        assert "requires PyMuPDF" not in result["error"]
        assert _skdoc_leftovers(temp_under) == []

    @pytest.mark.asyncio
    async def test_handle_document_http_error_returns_error_dict(
        self, served_dir, temp_under
    ):
        _root, base = served_dir
        manager = SKAgentManager(SKAgentConfig())
        agent = _FakeAgent([])

        result = await manager._handle_document(
            "ghost",
            agent,
            f"{base}/missing.pdf",
            "summarize",
            None,
            include_steps=False,
            options={},
        )

        assert "error" in result
        assert "404" in result["error"]
        assert _skdoc_leftovers(temp_under) == []

    @pytest.mark.asyncio
    async def test_download_failure_cleans_up_temp(self, served_dir, temp_under):
        _root, base = served_dir

        with pytest.raises(Exception) as exc:
            async with sk_agent._local_document_source(f"{base}/missing.pdf"):
                pass

        assert "404" in str(exc.value)
        assert _skdoc_leftovers(temp_under) == []
