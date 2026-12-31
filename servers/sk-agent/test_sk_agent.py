#!/usr/bin/env python3
"""
Unit tests for sk-agent MCP server v2.0.

Tests cover:
- Configuration loading (v1 auto-migration, v2 direct)
- Attachment classification
- Agent resolution logic
- SKAgentManager class (init, threads, list_agents)
- call_agent routing (text, image, video, document)
- Dynamic descriptions
- Image processing utilities (crop, resize)
- Video frame extraction
- Backward compatibility (v1 config, deprecated aliases)
- Context window inference
"""

import asyncio
import io
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path
from unittest.mock import MagicMock, AsyncMock, patch

import pytest

# Add parent directory to path for imports
sys.path.insert(0, str(Path(__file__).parent))

import sk_agent
from semantic_kernel.agents import ChatCompletionAgent
from sk_agent_config import (
    SKAgentConfig,
    AgentConfig,
    ModelConfig,
    McpConfig,
    MemoryConfig,
    EmbeddingsConfig,
    QdrantConfig,
    ConversationConfig,
    load_config,
    migrate_config_v1_to_v2,
    get_model_context_window,
    _parse_config,
    DEFAULT_MAX_RECURSION_DEPTH,
)
from media_processing import (
    _crop_image,
    _resize_image_if_needed,
    _extract_video_frames,
    _get_video_info,
)


# ---------------------------------------------------------------------------
# Helper: Create SKAgentConfig from v2 data
# ---------------------------------------------------------------------------


def make_v2_config(
    models: list | None = None,
    agents: list | None = None,
    mcps: list | None = None,
    **kwargs,
) -> SKAgentConfig:
    """Create an SKAgentConfig directly from v2-style data."""
    raw = {
        "config_version": 2,
        "models": models or [],
        "agents": agents or [],
        "mcps": mcps or [],
        **kwargs,
    }
    return _parse_config(raw)


def make_v1_config(**overrides) -> SKAgentConfig:
    """Create an SKAgentConfig from a v1-style dict (auto-migrated)."""
    raw = {"models": [], "mcps": [], **overrides}
    migrated = migrate_config_v1_to_v2(raw)
    return _parse_config(migrated)


# ---------------------------------------------------------------------------
# Test Fixtures
# ---------------------------------------------------------------------------


@pytest.fixture
def sample_image():
    """Create a sample PNG image for testing."""
    from PIL import Image

    img = Image.new("RGB", (100, 100), color="red")
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    buf.seek(0)
    return buf.getvalue()


@pytest.fixture
def text_config():
    """Config with a single text model -> single agent."""
    return make_v2_config(
        models=[
            {
                "id": "text-model",
                "base_url": "http://test",
                "model_id": "v1",
                "vision": False,
            }
        ],
        agents=[{"id": "text-agent", "model": "text-model"}],
        default_agent="text-agent",
    )


@pytest.fixture
def vision_config():
    """Config with text + vision models -> two agents."""
    return make_v2_config(
        models=[
            {
                "id": "text-model",
                "base_url": "http://test",
                "model_id": "v1",
                "vision": False,
                "context_window": 200000,
            },
            {
                "id": "vision-model",
                "base_url": "http://test",
                "model_id": "v1-vis",
                "vision": True,
                "context_window": 128000,
            },
        ],
        agents=[
            {"id": "text-agent", "model": "text-model", "description": "Text agent"},
            {
                "id": "vision-agent",
                "model": "vision-model",
                "description": "Vision agent",
            },
        ],
        default_agent="text-agent",
        default_vision_agent="vision-agent",
    )


@pytest.fixture
def isolated_config(tmp_path):
    """Create a temporary v1 config file and set SK_AGENT_CONFIG."""
    config_data = {
        "default_ask_model": "test-model",
        "default_vision_model": "test-vision",
        "max_recursion_depth": 2,
        "models": [
            {
                "id": "test-model",
                "enabled": True,
                "base_url": "https://api.test.com/v1",
                "api_key": "test-key",
                "model_id": "test-model-v1",
                "vision": False,
                "description": "Test text model",
            },
            {
                "id": "test-vision",
                "enabled": True,
                "base_url": "https://api.test.com/v1",
                "api_key": "test-key",
                "model_id": "test-vision-v1",
                "vision": True,
                "description": "Test vision model",
            },
        ],
        "mcps": [],
        "system_prompt": "Test prompt",
    }
    config_file = tmp_path / "test_config.json"
    config_file.write_text(json.dumps(config_data))

    old_env = os.environ.get("SK_AGENT_CONFIG")
    os.environ["SK_AGENT_CONFIG"] = str(config_file)

    yield str(config_file)

    # Cleanup
    if old_env:
        os.environ["SK_AGENT_CONFIG"] = old_env
    elif "SK_AGENT_CONFIG" in os.environ:
        del os.environ["SK_AGENT_CONFIG"]


# ---------------------------------------------------------------------------
# Configuration Tests
# ---------------------------------------------------------------------------


class TestConfigLoading:
    """Tests for config loading via the sk_agent module."""

    @pytest.mark.skip(reason="Module reload isolation issue - config cached at import")
    def test_load_config_missing_file(self, tmp_path):
        pass

    def test_load_config_valid_file(self, isolated_config):
        """Test loading a valid v1 config file (auto-migrates to v2)."""
        config = load_config(isolated_config)

        assert type(config).__name__ == "SKAgentConfig"
        assert len(config.models) == 2
        # V1 models become agents with same IDs
        assert len(config.agents) == 2

    @pytest.mark.skip(reason="Module reload isolation issue")
    def test_load_config_backward_compatibility(self, tmp_path):
        pass

    @pytest.mark.skip(reason="Module reload isolation issue")
    def test_load_config_auto_default_models(self, tmp_path):
        pass


# ---------------------------------------------------------------------------
# Attachment Classification Tests
# ---------------------------------------------------------------------------


class TestAttachmentClassification:
    """Tests for classify_attachment()."""

    def test_image_extensions(self):
        assert sk_agent.classify_attachment("photo.png") == "image"
        assert sk_agent.classify_attachment("photo.jpg") == "image"
        assert sk_agent.classify_attachment("photo.JPEG") == "image"
        assert sk_agent.classify_attachment("photo.webp") == "image"

    def test_video_extensions(self):
        assert sk_agent.classify_attachment("clip.mp4") == "video"
        assert sk_agent.classify_attachment("clip.avi") == "video"
        assert sk_agent.classify_attachment("clip.MOV") == "video"

    def test_document_extensions(self):
        assert sk_agent.classify_attachment("doc.pdf") == "document"
        assert sk_agent.classify_attachment("doc.pptx") == "document"
        assert sk_agent.classify_attachment("doc.docx") == "document"
        assert sk_agent.classify_attachment("doc.xlsx") == "document"

    def test_unknown_extension(self):
        assert sk_agent.classify_attachment("file.txt") is None
        assert sk_agent.classify_attachment("file.py") is None
        assert sk_agent.classify_attachment("") is None

    def test_url_classification(self):
        assert sk_agent.classify_attachment("https://example.com/photo.png") == "image"
        assert sk_agent.classify_attachment("https://example.com/video.mp4") == "video"
        assert (
            sk_agent.classify_attachment("https://example.com/report.pdf") == "document"
        )
        assert sk_agent.classify_attachment("https://example.com/page") is None


# ---------------------------------------------------------------------------
# Image Processing Tests (from media_processing module)
# ---------------------------------------------------------------------------


class TestImageProcessing:
    """Tests for image processing utilities."""

    def test_resize_image_small_image(self, sample_image):
        """Test that small images are not resized."""
        resized_data, media_type = _resize_image_if_needed(sample_image, "image/png")
        assert resized_data == sample_image
        assert media_type == "image/png"

    def test_resize_image_large_image(self):
        """Test that large images are resized."""
        from PIL import Image

        img = Image.new("RGB", (2000, 2000), color="blue")
        buf = io.BytesIO()
        img.save(buf, format="PNG")
        large_data = buf.getvalue()

        resized_data, media_type = _resize_image_if_needed(
            large_data,
            "image/png",
            max_bytes=100_000,
            max_pixels=500_000,
        )
        assert len(resized_data) <= 100_000

    def test_crop_image_pixels(self, sample_image):
        """Test image cropping with pixel values."""
        region = {"x": 10, "y": 10, "width": 50, "height": 50}
        cropped_data, media_type = _crop_image(sample_image, "image/png", region)

        assert len(cropped_data) > 0
        assert media_type == "image/png"

    def test_crop_image_percentages(self, sample_image):
        """Test image cropping with percentage values."""
        region = {"x": "10%", "y": "10%", "width": "50%", "height": "50%"}
        cropped_data, media_type = _crop_image(sample_image, "image/png", region)

        assert len(cropped_data) > 0
        assert media_type == "image/png"

    def test_crop_image_clamp_bounds(self, sample_image):
        """Test that crop region is clamped to image bounds."""
        region = {"x": 80, "y": 80, "width": 100, "height": 100}
        cropped_data, media_type = _crop_image(sample_image, "image/png", region)

        assert len(cropped_data) > 0


# ---------------------------------------------------------------------------
# Recursion Depth Tests
# ---------------------------------------------------------------------------


class TestRecursionDepth:
    """Tests for recursion depth protection."""

    def test_default_max_recursion_depth(self):
        """Test default recursion depth value."""
        assert DEFAULT_MAX_RECURSION_DEPTH == 2

    def test_sk_agent_depth_env_var(self, monkeypatch):
        """Test SK_AGENT_DEPTH environment variable."""
        monkeypatch.setenv("SK_AGENT_DEPTH", "3")
        import importlib
        import sk_agent_config

        importlib.reload(sk_agent_config)
        assert sk_agent_config.SK_AGENT_DEPTH == 3
        # Cleanup
        monkeypatch.delenv("SK_AGENT_DEPTH")
        importlib.reload(sk_agent_config)


# ---------------------------------------------------------------------------
# SKAgentManager Tests
# ---------------------------------------------------------------------------


class TestSKAgentManager:
    """Tests for SKAgentManager class."""

    def test_init_empty(self):
        """Test SKAgentManager with empty config."""
        config = make_v2_config()
        manager = sk_agent.SKAgentManager(config)

        assert manager.config is config
        assert manager._sk_agents == {}
        assert manager._kernels == {}
        assert manager._threads == {}

    def test_init_with_config(self, vision_config):
        """Test SKAgentManager stores config, agents not created until start()."""
        manager = sk_agent.SKAgentManager(vision_config)
        assert manager.config is vision_config
        assert len(manager._sk_agents) == 0

    def test_list_agents(self, vision_config):
        """Test list_agents method."""
        manager = sk_agent.SKAgentManager(vision_config)
        agents = manager.list_agents()

        assert len(agents) == 2
        assert agents[0]["id"] == "text-agent"
        assert agents[1]["id"] == "vision-agent"
        assert agents[0]["is_default"]
        assert not agents[0]["is_default_vision"]
        assert not agents[1]["is_default"]
        assert agents[1]["is_default_vision"]

    def test_list_agents_vision_flag(self, vision_config):
        """Test that vision flag is correctly reported."""
        manager = sk_agent.SKAgentManager(vision_config)
        agents = manager.list_agents()
        assert agents[0]["vision"] is False
        assert agents[1]["vision"] is True

    def test_list_agents_model_info(self, vision_config):
        """Test that model info is carried over."""
        manager = sk_agent.SKAgentManager(vision_config)
        agents = manager.list_agents()
        model_ids = {a["model_id"] for a in agents}
        assert "v1" in model_ids
        assert "v1-vis" in model_ids

    def test_get_or_create_thread_new(self, text_config):
        """Test creating a new thread."""
        manager = sk_agent.SKAgentManager(text_config)
        conv_id, thread = manager._get_or_create_thread(None)

        assert conv_id is not None
        assert thread is not None
        assert conv_id in manager._threads

    def test_get_or_create_thread_existing(self, text_config):
        """Test getting an existing thread."""
        manager = sk_agent.SKAgentManager(text_config)
        conv_id, thread = manager._get_or_create_thread(None)
        conv_id2, thread2 = manager._get_or_create_thread(conv_id)

        assert conv_id == conv_id2
        assert thread == thread2

    def test_end_conversation(self, text_config):
        """Test ending a conversation."""
        manager = sk_agent.SKAgentManager(text_config)
        conv_id, _ = manager._get_or_create_thread(None)
        assert conv_id in manager._threads

        result = manager.end_conversation(conv_id)
        assert result is True
        assert conv_id not in manager._threads

    def test_end_conversation_not_found(self, text_config):
        """Test ending a non-existent conversation."""
        manager = sk_agent.SKAgentManager(text_config)
        result = manager.end_conversation("non-existent")
        assert result is False


# ---------------------------------------------------------------------------
# Agent Resolution Tests
# ---------------------------------------------------------------------------


class TestAgentResolution:
    """Tests for _resolve_agent() logic."""

    @pytest.mark.asyncio
    async def test_resolve_explicit_agent_id(self, vision_config):
        """Explicit agent_id overrides all defaults."""
        manager = sk_agent.SKAgentManager(vision_config)
        manager._sk_agents = {"text-agent": MagicMock(), "vision-agent": MagicMock()}

        agent_id, agent = await manager._resolve_agent(agent_id="vision-agent")
        assert agent_id == "vision-agent"
        assert agent is not None

    @pytest.mark.asyncio
    async def test_resolve_default_agent(self, vision_config):
        """No hints -> default agent."""
        manager = sk_agent.SKAgentManager(vision_config)
        manager._sk_agents = {"text-agent": MagicMock(), "vision-agent": MagicMock()}

        agent_id, agent = await manager._resolve_agent()
        assert agent_id == "text-agent"

    @pytest.mark.asyncio
    async def test_resolve_vision_default(self, vision_config):
        """needs_vision=True -> default vision agent."""
        manager = sk_agent.SKAgentManager(vision_config)
        manager._sk_agents = {"text-agent": MagicMock(), "vision-agent": MagicMock()}

        agent_id, agent = await manager._resolve_agent(needs_vision=True)
        assert agent_id == "vision-agent"

    @pytest.mark.asyncio
    async def test_resolve_no_agents(self):
        """No agents initialized -> (None, None)."""
        config = make_v2_config()
        manager = sk_agent.SKAgentManager(config)

        agent_id, agent = await manager._resolve_agent()
        assert agent_id is None
        assert agent is None

    @pytest.mark.asyncio
    async def test_resolve_model_id_backward_compat(self, vision_config):
        """model_id maps to agent that uses that model."""
        manager = sk_agent.SKAgentManager(vision_config)
        manager._sk_agents = {"text-agent": MagicMock(), "vision-agent": MagicMock()}

        agent_id, agent = await manager._resolve_agent(model_id="vision-model")
        assert agent_id == "vision-agent"

    @pytest.mark.asyncio
    async def test_resolve_first_available(self):
        """No default configured -> first available agent."""
        config = make_v2_config(
            models=[{"id": "m1", "base_url": "http://test", "model_id": "v1"}],
            agents=[{"id": "only-agent", "model": "m1"}],
        )
        manager = sk_agent.SKAgentManager(config)
        manager._sk_agents = {"only-agent": MagicMock()}

        agent_id, agent = await manager._resolve_agent()
        assert agent_id == "only-agent"

    @pytest.mark.asyncio
    async def test_resolve_nonexistent_agent_id_falls_through(self, vision_config):
        """Nonexistent agent_id falls through to defaults."""
        manager = sk_agent.SKAgentManager(vision_config)
        manager._sk_agents = {"text-agent": MagicMock(), "vision-agent": MagicMock()}

        agent_id, agent = await manager._resolve_agent(agent_id="nonexistent")
        # Falls through: not in _sk_agents -> goes to default
        assert agent_id == "text-agent"


# ---------------------------------------------------------------------------
# call_agent Integration Tests
# ---------------------------------------------------------------------------


class TestCallAgent:
    """Tests for the unified call_agent method."""

    @pytest.mark.asyncio
    async def test_call_agent_no_agents(self):
        """No agents -> error."""
        config = make_v2_config()
        manager = sk_agent.SKAgentManager(config)

        result = await manager.call_agent("test prompt")
        assert "error" in result
        assert "No agents" in result["error"]

    @pytest.mark.asyncio
    async def test_call_agent_text_routing(self, vision_config):
        """Text-only prompt routes to default agent."""
        manager = sk_agent.SKAgentManager(vision_config)

        mock_agent = MagicMock()

        async def fake_invoke(**kwargs):
            resp = MagicMock()
            resp.__str__ = lambda self: "Hello!"
            resp.thread = MagicMock()
            yield resp

        mock_agent.invoke = fake_invoke
        manager._sk_agents = {"text-agent": mock_agent, "vision-agent": MagicMock()}

        result = await manager.call_agent("Hello")
        assert result["agent_used"] == "text-agent"
        assert result["response"] == "Hello!"

    @pytest.mark.asyncio
    async def test_call_agent_image_routing(
        self, vision_config, tmp_path, sample_image
    ):
        """Image attachment routes to vision agent."""
        manager = sk_agent.SKAgentManager(vision_config)

        mock_agent = MagicMock()

        async def fake_invoke(**kwargs):
            resp = MagicMock()
            resp.__str__ = lambda self: "I see a red image"
            resp.thread = MagicMock()
            yield resp

        mock_agent.invoke = fake_invoke
        manager._sk_agents = {"text-agent": MagicMock(), "vision-agent": mock_agent}

        from PIL import Image

        img_path = tmp_path / "test.png"
        img = Image.open(io.BytesIO(sample_image))
        img.save(img_path)

        result = await manager.call_agent("Describe this", attachment=str(img_path))
        assert result["agent_used"] == "vision-agent"
        assert "I see a red image" in result["response"]

    @pytest.mark.asyncio
    async def test_call_agent_explicit_agent_override(self, vision_config):
        """Explicit agent_id overrides auto-selection."""
        manager = sk_agent.SKAgentManager(vision_config)

        mock_vision = MagicMock()

        async def fake_invoke(**kwargs):
            resp = MagicMock()
            resp.__str__ = lambda self: "From vision"
            resp.thread = MagicMock()
            yield resp

        mock_vision.invoke = fake_invoke
        manager._sk_agents = {"text-agent": MagicMock(), "vision-agent": mock_vision}

        result = await manager.call_agent("Hello", agent_id="vision-agent")
        assert result["agent_used"] == "vision-agent"

    @pytest.mark.asyncio
    async def test_call_agent_document_auto_mode_scanned_pdf_keeps_vision_agent(
        self, vision_config, tmp_path
    ):
        """mode=auto + scanned PDF (no text layer) must keep a vision-capable agent (#3389 F1).

        Regression test: the pre-fix lift treated mode=auto like mode=text and
        resolved the default (non-vision) agent BEFORE the text-layer probe ran,
        so a scanned PDF probed to "visual" hit the vision-capability guard and
        errored out with "Agent's model does not support vision".
        """
        import fitz

        scanned = tmp_path / "scanned.pdf"
        doc = fitz.open()
        doc.new_page()  # valid page, zero text -> probe returns False -> visual
        doc.save(str(scanned))
        doc.close()

        manager = sk_agent.SKAgentManager(vision_config)

        mock_vision = MagicMock()

        async def fake_invoke(**kwargs):
            resp = MagicMock()
            resp.__str__ = lambda self: "Described the scan"
            resp.thread = MagicMock()
            yield resp

        mock_vision.invoke = fake_invoke
        manager._sk_agents = {"text-agent": MagicMock(), "vision-agent": mock_vision}

        result = await manager.call_agent(
            "Describe this",
            attachment=str(scanned),
            options={"mode": "auto"},
        )
        assert result["agent_used"] == "vision-agent"
        assert "error" not in result

    @pytest.mark.asyncio
    async def test_call_agent_document_text_mode_lifts_vision(
        self, vision_config, tmp_path
    ):
        """Explicit mode=text must still lift the vision requirement (#3389 F1).

        The text-mode lift is the historical behaviour: the caller explicitly
        wants text extraction, so the default text agent may be used.
        """
        import fitz

        textual = tmp_path / "textual.pdf"
        doc = fitz.open()
        for _ in range(2):
            page = doc.new_page()
            page.insert_text((50, 50), "Hello world " * 10)
        doc.save(str(textual))
        doc.close()

        manager = sk_agent.SKAgentManager(vision_config)

        mock_text = MagicMock()

        async def fake_invoke(**kwargs):
            resp = MagicMock()
            resp.__str__ = lambda self: "Summarized the text"
            resp.thread = MagicMock()
            yield resp

        mock_text.invoke = fake_invoke
        manager._sk_agents = {"text-agent": mock_text, "vision-agent": MagicMock()}

        result = await manager.call_agent(
            "Summarize this",
            attachment=str(textual),
            options={"mode": "text"},
        )
        assert result["agent_used"] == "text-agent"
        assert "error" not in result


# ---------------------------------------------------------------------------
# Dynamic Description Tests
# ---------------------------------------------------------------------------


class TestDynamicDescriptions:
    """Tests for build_call_agent_description and build_list_agents_description."""

    def test_call_agent_description_lists_agents(self, vision_config):
        desc = sk_agent.build_call_agent_description(vision_config)
        assert "text-agent" in desc
        assert "vision-agent" in desc
        assert "Available agents:" in desc

    def test_call_agent_description_shows_vision(self, vision_config):
        desc = sk_agent.build_call_agent_description(vision_config)
        assert "vision" in desc.lower()

    def test_call_agent_description_shows_defaults(self, vision_config):
        desc = sk_agent.build_call_agent_description(vision_config)
        assert "Default: text-agent" in desc
        assert "Default vision: vision-agent" in desc

    def test_list_agents_description_count(self, vision_config):
        desc = sk_agent.build_list_agents_description(vision_config)
        assert "2" in desc

    def test_call_agent_description_shows_tools(self):
        """Agents with MCPs show tool badges."""
        config = make_v2_config(
            models=[{"id": "m1", "base_url": "http://test", "model_id": "v1"}],
            agents=[
                {
                    "id": "researcher",
                    "model": "m1",
                    "mcps": ["searxng"],
                    "description": "Web researcher",
                }
            ],
            mcps=[{"id": "searxng", "command": "npx", "args": ["-y", "mcp-searxng"]}],
        )
        desc = sk_agent.build_call_agent_description(config)
        assert "searxng" in desc
        assert "tools:" in desc


# ---------------------------------------------------------------------------
# Model Enabled/Disabled Tests
# ---------------------------------------------------------------------------


class TestModelEnabled:
    """Tests for model enabled/disabled behavior in the agent layer."""

    def test_disabled_model_agent_not_listed(self):
        """Agents whose model is disabled are excluded from list_agents."""
        config = make_v2_config(
            models=[
                {
                    "id": "enabled-model",
                    "enabled": True,
                    "base_url": "http://test",
                    "model_id": "v1",
                },
                {
                    "id": "disabled-model",
                    "enabled": False,
                    "base_url": "http://test",
                    "model_id": "v2",
                },
            ],
            agents=[
                {"id": "enabled-agent", "model": "enabled-model"},
                {"id": "disabled-agent", "model": "disabled-model"},
            ],
        )
        manager = sk_agent.SKAgentManager(config)
        agents = manager.list_agents()

        assert len(agents) == 1
        assert agents[0]["id"] == "enabled-agent"

    def test_disabled_model_not_in_description(self):
        """Agents with disabled models don't appear in dynamic description."""
        config = make_v2_config(
            models=[
                {
                    "id": "enabled-model",
                    "enabled": True,
                    "base_url": "http://test",
                    "model_id": "v1",
                },
                {
                    "id": "disabled-model",
                    "enabled": False,
                    "base_url": "http://test",
                    "model_id": "v2",
                },
            ],
            agents=[
                {
                    "id": "active-agent",
                    "model": "enabled-model",
                    "description": "Active",
                },
                {
                    "id": "inactive-agent",
                    "model": "disabled-model",
                    "description": "Inactive",
                },
            ],
        )
        desc = sk_agent.build_call_agent_description(config)
        assert "active-agent" in desc
        assert "inactive-agent" not in desc

    def test_v1_migration_disabled_model(self):
        """V1 disabled models become agents but are filtered in list_agents."""
        config = make_v1_config(
            models=[
                {
                    "id": "enabled",
                    "enabled": True,
                    "base_url": "http://test",
                    "model_id": "v1",
                    "vision": False,
                },
                {
                    "id": "disabled",
                    "enabled": False,
                    "base_url": "http://test",
                    "model_id": "v2",
                    "vision": False,
                },
            ],
        )
        manager = sk_agent.SKAgentManager(config)
        agents = manager.list_agents()
        # Only enabled model's agent shows
        assert len(agents) == 1


# ---------------------------------------------------------------------------
# Zoom Context Tests
# ---------------------------------------------------------------------------


class TestZoomContext:
    """Tests for zoom context handling."""

    def test_zoom_context_structure(self):
        """Test zoom context JSON structure."""
        zoom_context = {
            "depth": 1,
            "stack": [{"x": 100, "y": 200, "w": 300, "h": 400}],
            "original_source": "test.png",
        }
        context_str = json.dumps(zoom_context)
        parsed = json.loads(context_str)
        assert parsed["depth"] == 1
        assert len(parsed["stack"]) == 1

    def test_progressive_zoom_depth(self):
        """Test that zoom depth increases with each zoom."""
        context_v1 = {"depth": 1, "stack": [], "original_source": "test.png"}
        context_v2 = {
            "depth": 2,
            "stack": [{"x": 0, "y": 0, "w": 100, "h": 100}],
            "original_source": "test.png",
        }
        assert context_v2["depth"] > context_v1["depth"]


# ---------------------------------------------------------------------------
# Video Analysis Tests
# ---------------------------------------------------------------------------


class TestVideoAnalysis:
    """Tests for video analysis via call_agent routing."""

    def test_extract_video_frames_function_exists(self):
        """Test that _extract_video_frames function exists."""
        from media_processing import _extract_video_frames
        import inspect

        sig = inspect.signature(_extract_video_frames)
        params = list(sig.parameters.keys())
        assert "video_path" in params
        assert "num_frames" in params

    def test_extract_video_frames_mocked(self, tmp_path):
        """Test video frame extraction with mocked ffmpeg."""
        fake_video = tmp_path / "test.mp4"
        fake_video.write_bytes(b"fake video")

        from PIL import Image

        img = Image.new("RGB", (100, 100), color="red")
        buf = io.BytesIO()
        img.save(buf, format="JPEG")
        fake_frame = buf.getvalue()

        mock_video_info = MagicMock()
        mock_video_info.duration = 10.0
        mock_video_info.width = 640
        mock_video_info.height = 480

        def mock_run(cmd, *args, **kwargs):
            result = MagicMock()
            result.returncode = 0
            result.stderr = ""
            if "ffmpeg" in cmd and "-frames:v" in cmd:
                output_path = cmd[-1]
                Path(output_path).parent.mkdir(parents=True, exist_ok=True)
                with open(output_path, "wb") as f:
                    f.write(fake_frame)
            return result

        with patch("media_processing._get_video_info", return_value=mock_video_info):
            with patch("media_processing.subprocess.run", side_effect=mock_run):
                frames = _extract_video_frames(str(fake_video), num_frames=2)

        assert len(frames) == 2

    @pytest.mark.parametrize(
        "failure",
        [
            FileNotFoundError("ffprobe"),
            subprocess.TimeoutExpired("ffprobe", 30),
        ],
        ids=["not-installed", "timeout"],
    )
    def test_an_ffprobe_that_does_not_run_gives_no_info(self, failure):
        """A seat without ffprobe loses the metadata, not the whole answer."""
        with patch("media_processing.subprocess.run", side_effect=failure):
            assert _get_video_info("clip.mp4") is None

    def test_an_unreadable_ffprobe_report_gives_no_info(self):
        report = MagicMock(returncode=0, stdout="not json")
        with patch("media_processing.subprocess.run", return_value=report):
            assert _get_video_info("clip.mp4") is None

    @pytest.mark.asyncio
    async def test_video_routing_with_vision_agent(self, tmp_path, vision_config):
        """Video file routes to vision agent."""
        manager = sk_agent.SKAgentManager(vision_config)

        mock_agent = MagicMock()

        async def fake_invoke(**kwargs):
            resp = MagicMock()
            resp.__str__ = lambda self: "Video summary"
            resp.thread = MagicMock()
            yield resp

        mock_agent.invoke = fake_invoke
        manager._sk_agents = {"text-agent": MagicMock(), "vision-agent": mock_agent}

        fake_video = tmp_path / "test.mp4"
        fake_video.write_bytes(b"fake video")

        from PIL import Image

        img = Image.new("RGB", (100, 100), color="red")
        buf = io.BytesIO()
        img.save(buf, format="JPEG")
        fake_frame = buf.getvalue()

        with patch("sk_agent._get_video_info", return_value=None):
            with patch(
                "sk_agent._extract_keyframes",
                return_value=[
                    (fake_frame, "image/jpeg"),
                    (fake_frame, "image/jpeg"),
                ],
            ):
                result = await manager.call_agent(
                    "Describe video", attachment=str(fake_video)
                )

        assert result.get("agent_used") == "vision-agent"
        assert result.get("frames_analyzed") == 2


# ---------------------------------------------------------------------------
# Context Window Tests (via sk_agent_config)
# ---------------------------------------------------------------------------


class TestContextWindow:
    """Tests for context window inference."""

    def test_explicit_context_window(self):
        """Explicit context_window in config is used."""
        config = make_v2_config(
            models=[
                {
                    "id": "test",
                    "base_url": "http://test",
                    "model_id": "v1",
                    "context_window": 100_000,
                }
            ],
            agents=[{"id": "a", "model": "test"}],
        )
        result = get_model_context_window(config, "test")
        assert result == 100_000

    def test_vision_model_default_context_window(self):
        """Vision models default to 128K."""
        config = make_v2_config(
            models=[
                {
                    "id": "test",
                    "base_url": "http://test",
                    "model_id": "v1",
                    "vision": True,
                }
            ],
            agents=[{"id": "a", "model": "test"}],
        )
        result = get_model_context_window(config, "test")
        assert result == 128_000

    def test_cloud_model_default_context_window(self):
        """Cloud models (z.ai) default to 200K."""
        config = make_v2_config(
            models=[
                {
                    "id": "test",
                    "base_url": "https://api.z.ai/v1",
                    "model_id": "v1",
                    "vision": False,
                }
            ],
            agents=[{"id": "a", "model": "test"}],
        )
        result = get_model_context_window(config, "test")
        assert result == 200_000

    def test_unknown_model_default(self):
        """Unknown model returns 32K default."""
        config = make_v2_config()
        result = get_model_context_window(config, "nonexistent")
        assert result == 32_000


# ---------------------------------------------------------------------------
# Backward Compatibility Tests (v1 -> v2)
# ---------------------------------------------------------------------------


class TestBackwardCompatibility:
    """Tests verifying v1 configs work correctly through the v2 stack."""

    def test_v1_config_creates_agents(self, isolated_config):
        """V1 config with models auto-creates agents."""
        config = load_config(isolated_config)

        assert type(config).__name__ == "SKAgentConfig"
        assert len(config.agents) == 2

    def test_v1_default_ask_becomes_default_agent(self, isolated_config):
        """V1 default_ask_model maps to default_agent."""
        config = load_config(isolated_config)

        default = config.get_default_agent()
        assert default is not None
        assert default.id == "test-model"

    def test_v1_default_vision_becomes_default_vision_agent(self, isolated_config):
        """V1 default_vision_model maps to default_vision_agent."""
        config = load_config(isolated_config)

        vision = config.get_default_vision_agent()
        assert vision is not None
        assert vision.id == "test-vision"

    def test_manager_list_agents_with_v1_config(self, isolated_config):
        """Manager works correctly with auto-migrated v1 config."""
        config = load_config(isolated_config)
        manager = sk_agent.SKAgentManager(config)

        agents = manager.list_agents()
        assert len(agents) == 2
        model_ids = {a["model_id"] for a in agents}
        assert "test-model-v1" in model_ids
        assert "test-vision-v1" in model_ids


# ---------------------------------------------------------------------------
# Conversation Tests
# ---------------------------------------------------------------------------

from sk_conversations import (
    ConversationRunner,
    PRESETS,
    DEEP_SEARCH_PRESET,
    DEEP_THINK_PRESET,
    build_run_conversation_description,
)


# ---------------------------------------------------------------------------
# Memory Setup Tests
# ---------------------------------------------------------------------------


class TestMemorySetup:
    """Tests for _setup_memory and memory integration in agent creation."""

    def _make_memory_config(self, memory_enabled=True, embeddings=True, qdrant=True):
        """Create config with memory-related settings."""
        kwargs = {}
        if embeddings:
            kwargs["embeddings"] = {
                "base_url": "https://embeddings.test/v1/embeddings",
                "api_key": "test-emb-key",
                "model_id": "test-embedding-model",
                "dimensions": 1024,
            }
        if qdrant:
            kwargs["qdrant"] = {
                "url": "https://qdrant.test",
                "port": 443,
                "api_key": "test-qdrant-key",
                "default_collection_prefix": "test-prefix",
            }

        return make_v2_config(
            models=[{"id": "m1", "base_url": "http://test", "model_id": "v1"}],
            agents=[
                {
                    "id": "mem-agent",
                    "model": "m1",
                    "system_prompt": "Base prompt.",
                    # #3408: the memory plugin is capability-gated (default-deny)
                    # like the MCP matrix — without this grant, _create_agent
                    # refuses the plugin and the integration test sees 0 calls.
                    "capabilities": ["memory"],
                    "memory": {
                        "enabled": memory_enabled,
                        "collection": "my-collection",
                    },
                }
            ],
            default_agent="mem-agent",
            **kwargs,
        )

    @pytest.mark.asyncio
    async def test_setup_memory_returns_none_without_embeddings(self):
        """_setup_memory returns None when embeddings not configured."""
        config = self._make_memory_config(embeddings=False)
        manager = sk_agent.SKAgentManager(config)
        agent_cfg = config.agents[0]
        kernel = MagicMock()

        result = await manager._setup_memory(agent_cfg, kernel)
        assert result is None

    @pytest.mark.asyncio
    async def test_setup_memory_creates_qdrant_store(self):
        """_setup_memory creates the Qdrant store when available."""
        config = self._make_memory_config()
        manager = sk_agent.SKAgentManager(config)
        agent_cfg = config.agents[0]
        kernel = MagicMock()

        with patch.object(sk_agent, "HAS_QDRANT", True), patch.object(
            sk_agent, "HAS_MEMORY", True
        ), patch("sk_agent.AgentQdrantStore") as MockQdrant, patch(
            "sk_agent.SemanticTextMemory"
        ) as MockMemory, patch(
            "sk_agent.agent_memory_plugin"
        ) as MockPlugin, patch(
            "sk_agent.OpenAITextEmbedding"
        ) as MockEmb, patch(
            "sk_agent.AsyncOpenAI"
        ):
            MockQdrant.return_value = MagicMock()
            MockMemory.return_value = MagicMock()
            MockPlugin.return_value = MagicMock()
            MockEmb.return_value = MagicMock()

            result = await manager._setup_memory(agent_cfg, kernel)

            assert result is not None
            MockQdrant.assert_called_once()
            # Verify Qdrant params
            call_kwargs = MockQdrant.call_args.kwargs
            assert call_kwargs["vector_size"] == 1024
            assert call_kwargs["url"] == "https://qdrant.test"
            assert call_kwargs["port"] == 443
            assert call_kwargs["api_key"] == "test-qdrant-key"

    @pytest.mark.asyncio
    async def test_setup_memory_falls_back_to_volatile(self):
        """_setup_memory uses VolatileMemoryStore when Qdrant unavailable."""
        config = self._make_memory_config()
        manager = sk_agent.SKAgentManager(config)
        agent_cfg = config.agents[0]
        kernel = MagicMock()

        with patch.object(sk_agent, "HAS_QDRANT", False), patch.object(
            sk_agent, "HAS_MEMORY", True
        ), patch("sk_agent.VolatileMemoryStore") as MockVolatile, patch(
            "sk_agent.SemanticTextMemory"
        ) as MockMemory, patch(
            "sk_agent.agent_memory_plugin"
        ) as MockPlugin, patch(
            "sk_agent.OpenAITextEmbedding"
        ) as MockEmb, patch(
            "sk_agent.AsyncOpenAI"
        ):
            MockVolatile.return_value = MagicMock()
            MockMemory.return_value = MagicMock()
            MockPlugin.return_value = MagicMock()
            MockEmb.return_value = MagicMock()

            result = await manager._setup_memory(agent_cfg, kernel)

            assert result is not None
            MockVolatile.assert_called_once()

    @pytest.mark.asyncio
    async def test_setup_memory_collection_naming(self):
        """Memory collection uses prefix-collection format."""
        config = self._make_memory_config()
        manager = sk_agent.SKAgentManager(config)
        agent_cfg = config.agents[0]
        kernel = MagicMock()

        with patch.object(sk_agent, "HAS_QDRANT", True), patch.object(
            sk_agent, "HAS_MEMORY", True
        ), patch("sk_agent.AgentQdrantStore") as MockQdrant, patch(
            "sk_agent.SemanticTextMemory"
        ) as MockMemory, patch(
            "sk_agent.agent_memory_plugin"
        ) as MockPlugin, patch(
            "sk_agent.OpenAITextEmbedding"
        ), patch(
            "sk_agent.AsyncOpenAI"
        ):
            MockQdrant.return_value = MagicMock()
            mock_memory = MagicMock()
            MockMemory.return_value = mock_memory
            await manager._setup_memory(agent_cfg, kernel)

            # The plugin is bound to the collection, and kept for the
            # ephemeral agents (roo-extensions#6019).
            MockPlugin.assert_called_once_with(
                mock_memory, "test-prefix-my-collection"
            )
            assert manager._memory_plugins["mem-agent"] is MockPlugin.return_value

    @pytest.mark.asyncio
    async def test_setup_memory_creates_embeddings_generator(self):
        """_setup_memory creates OpenAITextEmbedding with correct config."""
        config = self._make_memory_config()
        manager = sk_agent.SKAgentManager(config)
        agent_cfg = config.agents[0]
        kernel = MagicMock()

        with patch.object(sk_agent, "HAS_QDRANT", True), patch.object(
            sk_agent, "HAS_MEMORY", True
        ), patch("sk_agent.AgentQdrantStore"), patch(
            "sk_agent.SemanticTextMemory"
        ) as MockMemory, patch(
            "sk_agent.agent_memory_plugin"
        ), patch(
            "sk_agent.OpenAITextEmbedding"
        ) as MockEmb, patch(
            "sk_agent.AsyncOpenAI"
        ) as MockClient:
            MockEmb.return_value = MagicMock()
            MockMemory.return_value = MagicMock()

            await manager._setup_memory(agent_cfg, kernel)

            MockEmb.assert_called_once()
            assert MockEmb.call_args.kwargs["ai_model_id"] == "test-embedding-model"

    @pytest.mark.asyncio
    async def test_setup_memory_exception_returns_none(self):
        """_setup_memory returns None on exception (does not crash)."""
        config = self._make_memory_config()
        manager = sk_agent.SKAgentManager(config)
        agent_cfg = config.agents[0]
        kernel = MagicMock()

        with patch.object(sk_agent, "HAS_QDRANT", True), patch.object(
            sk_agent, "HAS_MEMORY", True
        ), patch(
            "sk_agent.AgentQdrantStore", side_effect=Exception("Connection refused")
        ):
            result = await manager._setup_memory(agent_cfg, kernel)
            assert result is None

    def test_memory_prompt_augmentation(self):
        """Agent with memory gets prompt augmented with memory hint."""
        config = self._make_memory_config(memory_enabled=True)
        agent_cfg = config.agents[0]

        # The prompt augmentation happens in _create_agent, so we verify the logic
        system_prompt = agent_cfg.system_prompt or ""
        if agent_cfg.memory.enabled:
            system_prompt += (
                "\n\nYou have access to persistent memory. "
                "Use memory-save to remember important facts and "
                "memory-recall to retrieve relevant knowledge."
            )

        assert "memory-save" in system_prompt
        assert "memory-recall" in system_prompt
        assert system_prompt.startswith("Base prompt.")

    def test_memory_prompt_not_augmented_when_disabled(self):
        """Agent without memory does not get memory hint."""
        config = self._make_memory_config(memory_enabled=False)
        agent_cfg = config.agents[0]

        system_prompt = agent_cfg.system_prompt or ""
        assert "memory-save" not in system_prompt

    def test_memory_badge_in_description(self):
        """Agent with memory shows [memory] badge in description."""
        config = self._make_memory_config(memory_enabled=True)
        desc = sk_agent.build_call_agent_description(config)
        assert "memory" in desc

    def test_no_memory_badge_when_disabled(self):
        """Agent without memory doesn't show [memory] badge."""
        config = self._make_memory_config(memory_enabled=False)
        desc = sk_agent.build_call_agent_description(config)
        # Check only the agent listing line (starts with "  - mem-agent:")
        agent_lines = [
            l for l in desc.splitlines() if l.strip().startswith("- mem-agent:")
        ]
        assert len(agent_lines) == 1
        assert "memory" not in agent_lines[0]

    @pytest.mark.asyncio
    async def test_create_agent_with_memory_integration(self):
        """Full _create_agent with memory enabled passes plugin to agent."""
        config = self._make_memory_config()
        manager = sk_agent.SKAgentManager(config)
        agent_cfg = config.agents[0]
        model_cfg = config.models[0]

        # Set up service mock
        mock_service = MagicMock()
        manager._services[model_cfg.id] = mock_service

        mock_plugin = MagicMock()

        with patch.object(sk_agent, "HAS_MEMORY", True), patch.object(
            manager, "_setup_memory", new_callable=AsyncMock, return_value=mock_plugin
        ), patch("sk_agent.ChatCompletionAgent") as MockAgent:
            MockAgent.return_value = MagicMock()
            await manager._create_agent(agent_cfg, model_cfg)

            # Verify _setup_memory was called
            manager._setup_memory.assert_called_once_with(
                agent_cfg, manager._kernels["mem-agent"]
            )

            # Verify plugin was passed to ChatCompletionAgent
            call_kwargs = MockAgent.call_args.kwargs
            assert mock_plugin in call_kwargs["plugins"]

    @pytest.mark.asyncio
    async def test_create_agent_without_memory(self):
        """_create_agent without memory: no memory plugin in plugins list."""
        config = self._make_memory_config(memory_enabled=False)
        manager = sk_agent.SKAgentManager(config)
        agent_cfg = config.agents[0]
        model_cfg = config.models[0]

        mock_service = MagicMock()
        manager._services[model_cfg.id] = mock_service

        with patch("sk_agent.ChatCompletionAgent") as MockAgent:
            MockAgent.return_value = MagicMock()
            await manager._create_agent(agent_cfg, model_cfg)

            call_kwargs = MockAgent.call_args.kwargs
            assert call_kwargs["plugins"] == []


# ---------------------------------------------------------------------------
# Conversation Execution Tests
# ---------------------------------------------------------------------------


class TestConversationExecution:
    """Tests for actual conversation execution with mocked SK agents."""

    def _make_mock_agent(self, name="test-agent", responses=None):
        """Create a mock ChatCompletionAgent."""
        agent = MagicMock(spec=ChatCompletionAgent)
        agent.name = name
        agent.kernel = MagicMock()
        return agent

    def _make_runner_with_agents(self, agent_names=None, config_conversations=None):
        """Create a ConversationRunner with mock agents."""
        agent_names = agent_names or ["agent-a", "agent-b"]
        sk_agents = {}
        for name in agent_names:
            sk_agents[name] = self._make_mock_agent(name=f"sk-agent-{name}")

        conv_data = config_conversations or []
        config = make_v2_config(
            models=[{"id": "m1", "base_url": "http://test", "model_id": "v1"}],
            agents=[{"id": name, "model": "m1"} for name in agent_names],
            conversations=conv_data,
            default_agent=agent_names[0] if agent_names else "",
        )
        return ConversationRunner(config, sk_agents), sk_agents

    def _wire_responses(self, agents):
        """Give the mock agents a working invoke(), recording what they receive.

        The round-robin runner (#1587) invokes the agents itself, so a mock
        whose invoke() returns a bare MagicMock is no longer enough.
        Returns {agent name: [user content seen per turn]}.
        """
        seen_by_agent: dict[str, list[str]] = {}
        for agent in agents.values():
            seen: list[str] = seen_by_agent.setdefault(agent.name, [])
            name = agent.name

            def _invoke(messages=None, thread=None, _seen=seen, _name=name, **kwargs):
                _seen.append(messages.content)
                reply = f"Response from {_name}"

                class _Response:
                    def __str__(self) -> str:
                        return reply

                async def _gen():
                    yield _Response()

                return _gen()

            agent.invoke = _invoke
        return seen_by_agent

    @pytest.mark.asyncio
    async def test_run_group_chat_collects_steps(self):
        """Group chat collects one step per turn and concludes on its last
        agent — the round never ends mid-cycle (#1587)."""
        runner, agents = self._make_runner_with_agents(
            agent_names=["agent-a", "agent-b"],
            config_conversations=[
                {
                    "id": "test-conv",
                    "description": "Test",
                    "type": "group_chat",
                    "agents": ["agent-a", "agent-b"],
                    "max_rounds": 4,
                }
            ],
        )
        self._wire_responses(agents)

        result = await runner.run("test prompt", conversation_id="test-conv")

        assert "error" not in result
        assert result["conversation_type"] == "group_chat"
        assert [s["agent"] for s in result["steps"]] == [
            "sk-agent-agent-a",
            "sk-agent-agent-a",
            "sk-agent-agent-a",
            "sk-agent-agent-b",
        ]
        assert result["response"] == "Response from sk-agent-agent-b"

    @pytest.mark.asyncio
    async def test_run_sequential_limits_to_agent_count(self):
        """Sequential runs each agent exactly once, whatever max_rounds says."""
        runner, agents = self._make_runner_with_agents(
            agent_names=["a", "b", "c"],
            config_conversations=[
                {
                    "id": "seq-conv",
                    "description": "Sequential test",
                    "type": "sequential",
                    "agents": ["a", "b", "c"],
                    "max_rounds": 99,  # ignored: one turn per agent
                }
            ],
        )
        self._wire_responses(agents)

        result = await runner.run("test", conversation_id="seq-conv")

        assert [s["agent"] for s in result["steps"]] == [
            "sk-agent-a",
            "sk-agent-b",
            "sk-agent-c",
        ]
        assert result["rounds"] == 3

    @pytest.mark.asyncio
    async def test_run_concurrent_parallel_execution(self):
        """Concurrent conversation runs all agents in parallel."""
        runner, agents = self._make_runner_with_agents(
            agent_names=["fast", "slow"],
            config_conversations=[
                {
                    "id": "concurrent-conv",
                    "description": "Concurrent test",
                    "type": "concurrent",
                    "agents": ["fast", "slow"],
                }
            ],
        )

        # Mock agent.invoke to return responses
        for name, mock_agent in agents.items():
            resp = MagicMock()
            resp.__str__ = lambda self, n=name: f"Response from {n}"

            async def fake_invoke(messages=None, thread=None, _name=name):
                r = MagicMock()
                r.__str__ = lambda self, _n=_name: f"Response from {_n}"
                yield r

            mock_agent.invoke = fake_invoke

        with patch("semantic_kernel.agents.ChatHistoryAgentThread") as MockThread:
            MockThread.return_value = MagicMock()
            result = await runner.run("test", conversation_id="concurrent-conv")

        assert "error" not in result
        assert result["conversation_type"] == "concurrent"
        assert result["rounds"] == 1
        assert len(result["steps"]) == 2

    @pytest.mark.asyncio
    async def test_run_with_max_rounds_override(self):
        """Options can override max_rounds — the budget is the turn count."""
        runner, agents = self._make_runner_with_agents(
            agent_names=["a", "b"],
            config_conversations=[
                {
                    "id": "gc",
                    "description": "Test",
                    "type": "group_chat",
                    "agents": ["a", "b"],
                    "max_rounds": 6,
                }
            ],
        )
        self._wire_responses(agents)

        configured = await runner.run("test", conversation_id="gc")
        overridden = await runner.run(
            "test", conversation_id="gc", options={"max_rounds": 20}
        )

        assert configured["rounds"] == 6
        assert overridden["rounds"] == 20

    @pytest.mark.asyncio
    async def test_run_magentic_tries_kernel_function_selection(self):
        """Magentic conversation tries KernelFunctionSelectionStrategy."""
        runner, agents = self._make_runner_with_agents(
            agent_names=["researcher", "synthesizer"],
            config_conversations=[
                {
                    "id": "mag-conv",
                    "description": "Magentic test",
                    "type": "magentic",
                    "agents": ["researcher", "synthesizer"],
                }
            ],
        )

        with patch("sk_conversations.AgentGroupChat") as MockChat, patch(
            "semantic_kernel.agents.strategies.KernelFunctionSelectionStrategy"
        ) as MockKFS, patch(
            "semantic_kernel.functions.KernelFunctionFromPrompt"
        ) as MockKFP:
            MockKFS.return_value = MagicMock()
            MockKFP.return_value = MagicMock()

            mock_chat_instance = MagicMock()

            async def fake_invoke():
                return
                yield

            mock_chat_instance.invoke = fake_invoke
            mock_chat_instance.add_chat_message = AsyncMock()
            MockChat.return_value = mock_chat_instance

            await runner.run("test", conversation_id="mag-conv")

            # Verify KernelFunctionSelectionStrategy was attempted
            MockKFS.assert_called_once()

    @pytest.mark.asyncio
    async def test_run_handles_agent_exception(self):
        """Conversation returns error dict when agent raises."""
        runner, agents = self._make_runner_with_agents(
            agent_names=["a"],
            config_conversations=[
                {
                    "id": "fail-conv",
                    "description": "Failing",
                    "type": "group_chat",
                    "agents": ["a"],
                }
            ],
        )

        def exploding_invoke(messages=None, thread=None, **kwargs):
            async def _gen():
                raise Exception("agent exploded mid-turn")
                yield  # unreachable: makes _gen an async generator

            return _gen()

        agents["a"].invoke = exploding_invoke

        result = await runner.run("test", conversation_id="fail-conv")

        assert "error" in result
        assert "agent exploded mid-turn" in result["error"]

    @pytest.mark.asyncio
    async def test_run_with_inline_agents(self):
        """Conversations with inline agents create agents on the fly."""
        config = make_v2_config(
            models=[{"id": "m1", "base_url": "http://test", "model_id": "v1"}],
            agents=[{"id": "base", "model": "m1"}],
            default_agent="base",
            conversations=[
                {
                    "id": "inline-conv",
                    "description": "With inline",
                    "type": "sequential",
                    "agents": ["inline-a", "inline-b"],
                    "inline_agents": [
                        {
                            "id": "inline-a",
                            "model": "m1",
                            "system_prompt": "You are A.",
                        },
                        {
                            "id": "inline-b",
                            "model": "m1",
                            "system_prompt": "You are B.",
                        },
                    ],
                }
            ],
        )

        mock_kernel = MagicMock()
        mock_base = MagicMock(spec=ChatCompletionAgent)
        mock_base.name = "sk-agent-base"
        mock_base.kernel = mock_kernel

        runner = ConversationRunner(config, {"base": mock_base})

        with patch("sk_conversations.ChatCompletionAgent") as MockAgent, patch(
            "sk_conversations.AgentGroupChat"
        ) as MockChat:
            created_agents = []

            def track_creation(**kwargs):
                agent = MagicMock(spec=ChatCompletionAgent)
                agent.name = kwargs.get("name", "unnamed")
                agent.kernel = kwargs.get("kernel")
                created_agents.append(agent)
                return agent

            MockAgent.side_effect = track_creation

            mock_chat_instance = MagicMock()

            async def fake_invoke():
                return
                yield

            mock_chat_instance.invoke = fake_invoke
            mock_chat_instance.add_chat_message = AsyncMock()
            MockChat.return_value = mock_chat_instance

            await runner.run("test", conversation_id="inline-conv")

            # Verify 2 inline agents were created
            assert len(created_agents) == 2
            assert "inline-a" in created_agents[0].name
            assert "inline-b" in created_agents[1].name
            # Both reuse the same kernel
            for agent in created_agents:
                assert agent.kernel is mock_kernel


# ---------------------------------------------------------------------------
# Dynamic Description Mutation Tests
# ---------------------------------------------------------------------------


class TestDynamicDescriptionMutation:
    """Tests for _update_tool_descriptions mutating FastMCP tool descriptions."""

    def test_fastmcp_tool_description_can_be_mutated(self):
        """Verify FastMCP Tool.description field is mutable."""
        from mcp.server.fastmcp import FastMCP

        server = FastMCP("test-mutation")

        @server.tool()
        def sample_tool(x: str) -> str:
            """Original description"""
            return x

        tool = server._tool_manager._tools.get("sample_tool")
        assert tool is not None
        assert tool.description == "Original description"

        tool.description = "Mutated description"
        assert tool.description == "Mutated description"

    def test_update_tool_descriptions_modifies_call_agent(self):
        """_update_tool_descriptions changes call_agent description based on config."""
        config = make_v2_config(
            models=[
                {
                    "id": "m1",
                    "base_url": "http://test",
                    "model_id": "v1",
                    "context_window": 100000,
                }
            ],
            agents=[{"id": "test-agent", "model": "m1", "description": "A test agent"}],
            default_agent="test-agent",
        )

        # Access the actual mcp_server from sk_agent module
        server = sk_agent.mcp_server

        # Check if call_agent is registered
        if "call_agent" in server._tool_manager._tools:
            original_desc = server._tool_manager._tools["call_agent"].description

            sk_agent._update_tool_descriptions(config)

            new_desc = server._tool_manager._tools["call_agent"].description
            assert "test-agent" in new_desc
            assert "A test agent" in new_desc
            assert "100K" in new_desc

            # Restore original to not affect other tests
            server._tool_manager._tools["call_agent"].description = original_desc

    def test_update_tool_descriptions_modifies_run_conversation(self):
        """_update_tool_descriptions changes run_conversation description."""
        config = make_v2_config(
            models=[{"id": "m1", "base_url": "http://test", "model_id": "v1"}],
            agents=[{"id": "a1", "model": "m1"}],
            conversations=[
                {
                    "id": "my-research",
                    "description": "Custom research pipeline",
                    "type": "sequential",
                    "agents": ["a1"],
                }
            ],
        )

        server = sk_agent.mcp_server

        if "run_conversation" in server._tool_manager._tools:
            original_desc = server._tool_manager._tools["run_conversation"].description

            sk_agent._update_tool_descriptions(config)

            new_desc = server._tool_manager._tools["run_conversation"].description
            assert "my-research" in new_desc
            assert "Custom research pipeline" in new_desc

            # Restore
            server._tool_manager._tools["run_conversation"].description = original_desc

    def test_update_tool_descriptions_shows_memory_badge(self):
        """Dynamic descriptions include [memory] for memory-enabled agents."""
        config = make_v2_config(
            models=[{"id": "m1", "base_url": "http://test", "model_id": "v1"}],
            agents=[
                {
                    "id": "mem-agent",
                    "model": "m1",
                    "description": "Agent with memory",
                    "memory": {"enabled": True, "collection": "test-mem"},
                }
            ],
            embeddings={
                "base_url": "https://emb.test/v1",
                "api_key": "key",
                "model_id": "emb-model",
                "dimensions": 1024,
            },
            default_agent="mem-agent",
        )

        desc = sk_agent.build_call_agent_description(config)
        assert "memory" in desc
        # Specifically in the agent line
        agent_lines = [l for l in desc.splitlines() if "mem-agent" in l]
        assert any("memory" in l for l in agent_lines)

    def test_update_tool_descriptions_handles_exception_gracefully(self):
        """_update_tool_descriptions doesn't crash on internal errors."""
        config = make_v2_config()

        # Mock mcp_server to cause error
        with patch.object(sk_agent.mcp_server, "_tool_manager", None):
            # Should not raise, just log
            sk_agent._update_tool_descriptions(config)


# ---------------------------------------------------------------------------
# Conversation Preset Tests (existing, keep unchanged)
# ---------------------------------------------------------------------------


class TestConversationPresets:
    """Tests for built-in conversation presets."""

    def test_deep_search_preset_exists(self):
        assert "deep-search" in PRESETS
        assert PRESETS["deep-search"] is DEEP_SEARCH_PRESET

    def test_deep_think_preset_exists(self):
        assert "deep-think" in PRESETS
        assert PRESETS["deep-think"] is DEEP_THINK_PRESET

    def test_deep_search_has_correct_agents(self):
        assert DEEP_SEARCH_PRESET.agents == ["researcher", "synthesizer", "critic"]
        assert DEEP_SEARCH_PRESET.type == "magentic"
        assert DEEP_SEARCH_PRESET.max_rounds == 10

    def test_deep_think_has_correct_agents(self):
        assert DEEP_THINK_PRESET.agents == [
            "optimist",
            "devils-advocate",
            "pragmatist",
            "mediator",
        ]
        assert DEEP_THINK_PRESET.type == "group_chat"
        assert DEEP_THINK_PRESET.max_rounds == 8

    def test_deep_search_inline_agents(self):
        inline_ids = [a.id for a in DEEP_SEARCH_PRESET.inline_agents]
        assert inline_ids == ["researcher", "synthesizer", "critic"]

    def test_deep_think_inline_agents(self):
        inline_ids = [a.id for a in DEEP_THINK_PRESET.inline_agents]
        assert inline_ids == ["optimist", "devils-advocate", "pragmatist", "mediator"]


class TestConversationRunner:
    """Tests for ConversationRunner class."""

    def _make_runner(self, config=None, sk_agents=None):
        if config is None:
            config = make_v2_config(
                models=[{"id": "m1", "base_url": "http://test", "model_id": "v1"}],
                agents=[{"id": "a1", "model": "m1"}],
            )
        return ConversationRunner(config, sk_agents or {})

    def test_list_conversations_returns_presets(self):
        runner = self._make_runner()
        convs = runner.list_conversations()

        ids = [c["id"] for c in convs]
        assert "deep-search" in ids
        assert "deep-think" in ids

    def test_list_conversations_marks_builtins(self):
        runner = self._make_runner()
        convs = runner.list_conversations()

        for conv in convs:
            assert conv.get("builtin") is True

    def test_list_conversations_includes_config_conversations(self):
        config = make_v2_config(
            models=[{"id": "m1", "base_url": "http://test", "model_id": "v1"}],
            agents=[{"id": "a1", "model": "m1"}],
            conversations=[
                {
                    "id": "custom-conv",
                    "description": "My custom",
                    "type": "sequential",
                    "agents": ["a1"],
                }
            ],
        )
        runner = ConversationRunner(config, {})
        convs = runner.list_conversations()

        ids = [c["id"] for c in convs]
        assert "custom-conv" in ids
        # Built-ins still present
        assert "deep-search" in ids

    def test_config_conversation_overrides_preset(self):
        """Config-defined conversation with same ID as preset takes precedence."""
        config = make_v2_config(
            models=[{"id": "m1", "base_url": "http://test", "model_id": "v1"}],
            agents=[{"id": "a1", "model": "m1"}],
            conversations=[
                {
                    "id": "deep-search",
                    "description": "My custom deep search",
                    "type": "sequential",
                    "agents": ["a1"],
                }
            ],
        )
        runner = ConversationRunner(config, {})
        convs = runner.list_conversations()

        # Only one deep-search, not duplicated
        ds = [c for c in convs if c["id"] == "deep-search"]
        assert len(ds) == 1
        assert ds[0]["description"] == "My custom deep search"
        assert ds[0].get("builtin") is not True

    def test_resolve_conversation_defaults_to_deep_search(self):
        runner = self._make_runner()
        conv = runner._resolve_conversation(None)
        assert conv is not None
        assert conv.id == "deep-search"

    def test_resolve_conversation_finds_preset(self):
        runner = self._make_runner()
        conv = runner._resolve_conversation("deep-think")
        assert conv is not None
        assert conv.id == "deep-think"

    def test_resolve_conversation_not_found(self):
        runner = self._make_runner()
        conv = runner._resolve_conversation("nonexistent")
        assert conv is None

    @pytest.mark.asyncio
    async def test_run_unknown_conversation_returns_error(self):
        runner = self._make_runner()
        result = await runner.run("test prompt", conversation_id="nonexistent")
        assert "error" in result
        assert "not found" in result["error"].lower()

    @pytest.mark.asyncio
    async def test_run_no_agents_returns_error(self):
        """Running a conversation with no resolvable agents returns error."""
        runner = self._make_runner(sk_agents={})
        result = await runner.run("test prompt", conversation_id="deep-search")
        assert "error" in result
        assert "no agents" in result["error"].lower()

    @pytest.mark.asyncio
    async def test_run_rejected_conversation_refused_by_name(self):
        """roo-extensions#5577: a conversation rejected at load is refused by name."""
        config = make_v2_config(
            models=[{"id": "m1", "base_url": "http://test", "model_id": "v1"}],
            agents=[{"id": "a1", "model": "m1"}],
            conversations=[
                {
                    "id": "broken-conv",
                    "type": "sequential",
                    "agents": ["a1"],
                    "max_auto_invoke_attempts": 0,
                }
            ],
        )
        runner = ConversationRunner(config, {})
        result = await runner.run("test prompt", conversation_id="broken-conv")
        assert result.get("config_error") is True
        assert "broken-conv" in result["error"]
        assert "max_auto_invoke_attempts" in result["error"]
        # the listing names the rejected entry too
        listed = [c for c in runner.list_conversations() if c["id"] == "broken-conv"]
        assert listed and "config_error" in listed[0]


class TestConversationDescriptionBuilder:
    """Tests for build_run_conversation_description."""

    def test_includes_presets(self):
        config = make_v2_config(
            models=[{"id": "m1", "base_url": "http://test", "model_id": "v1"}],
            agents=[{"id": "a1", "model": "m1"}],
        )
        desc = build_run_conversation_description(config)

        assert "deep-search" in desc
        assert "deep-think" in desc
        assert "built-in" in desc

    def test_includes_config_conversations(self):
        config = make_v2_config(
            models=[{"id": "m1", "base_url": "http://test", "model_id": "v1"}],
            agents=[{"id": "a1", "model": "m1"}],
            conversations=[
                {
                    "id": "my-conv",
                    "description": "Custom conversation",
                    "type": "group_chat",
                    "agents": ["a1"],
                }
            ],
        )
        desc = build_run_conversation_description(config)

        assert "my-conv" in desc
        assert "Custom conversation" in desc

    def test_no_duplicate_when_overriding_preset(self):
        config = make_v2_config(
            models=[{"id": "m1", "base_url": "http://test", "model_id": "v1"}],
            agents=[{"id": "a1", "model": "m1"}],
            conversations=[
                {
                    "id": "deep-search",
                    "description": "Overridden",
                    "type": "sequential",
                    "agents": ["a1"],
                }
            ],
        )
        desc = build_run_conversation_description(config)

        # Only one conversation listing line for deep-search (not duplicated)
        conv_lines = [
            line
            for line in desc.splitlines()
            if line.strip().startswith("- deep-search:")
        ]
        assert len(conv_lines) == 1
        assert "Overridden" in conv_lines[0]


class TestConversationInlineAgents:
    """Tests for inline agent resolution in conversations."""

    def test_inline_agent_creation_reuses_kernel(self):
        """Inline agents should reuse existing agent kernels."""
        runner = ConversationRunner.__new__(ConversationRunner)
        config = make_v2_config(
            models=[{"id": "m1", "base_url": "http://test", "model_id": "v1"}],
            agents=[{"id": "a1", "model": "m1"}],
        )
        runner.config = config

        # Create a mock SK agent with a mock kernel
        mock_kernel = MagicMock()
        mock_agent = MagicMock()
        mock_agent.kernel = mock_kernel
        runner.sk_agents = {"a1": mock_agent}

        inline_cfg = AgentConfig(
            id="inline-test",
            description="Test inline",
            model="m1",
            system_prompt="You are a test agent.",
        )

        with patch("sk_conversations.ChatCompletionAgent") as MockAgent:
            MockAgent.return_value = MagicMock()
            result = runner._create_inline_agent(inline_cfg)

            assert result is not None
            MockAgent.assert_called_once()
            call_kwargs = MockAgent.call_args
            assert call_kwargs.kwargs["kernel"] is mock_kernel
            assert "inline-test" in call_kwargs.kwargs["name"]

    def test_inline_agent_uses_default_model_when_empty(self):
        """Inline agent with empty model uses default agent's model."""
        config = make_v2_config(
            models=[{"id": "m1", "base_url": "http://test", "model_id": "v1"}],
            agents=[{"id": "a1", "model": "m1"}],
            default_agent="a1",
        )

        runner = ConversationRunner.__new__(ConversationRunner)
        runner.config = config

        mock_kernel = MagicMock()
        mock_agent = MagicMock()
        mock_agent.kernel = mock_kernel
        runner.sk_agents = {"a1": mock_agent}

        inline_cfg = AgentConfig(
            id="no-model-agent",
            description="Test",
            model="",  # Empty model
            system_prompt="Test",
        )

        with patch("sk_conversations.ChatCompletionAgent") as MockAgent:
            MockAgent.return_value = MagicMock()
            result = runner._create_inline_agent(inline_cfg)
            assert result is not None


# ---------------------------------------------------------------------------
# Shared Agent Resolution Priority Tests
# ---------------------------------------------------------------------------


class TestSharedAgentResolutionPriority:
    """Tests that top-level (shared) agents take priority over inline agents.

    When a conversation references agent IDs that exist both as top-level
    config agents AND as inline_agents, the top-level agents must be used.
    This ensures conversation agents promoted to shared top-level are actually
    picked up by the ConversationRunner.
    """

    def test_top_level_agent_preferred_over_inline(self):
        """Top-level SK agent is used when both top-level and inline exist with same ID."""
        config = make_v2_config(
            models=[{"id": "m1", "base_url": "http://test", "model_id": "v1"}],
            agents=[
                {
                    "id": "researcher",
                    "model": "m1",
                    "system_prompt": "TOP LEVEL researcher",
                }
            ],
            default_agent="researcher",
        )

        # Create a mock SK agent for the top-level "researcher"
        mock_top_level_agent = MagicMock(spec=ChatCompletionAgent)
        mock_top_level_agent.name = "sk-researcher"
        mock_top_level_agent.kernel = MagicMock()

        runner = ConversationRunner.__new__(ConversationRunner)
        runner._agent_factory = None
        runner._spec_agent_builder = None
        runner.config = config
        runner.sk_agents = {"researcher": mock_top_level_agent}

        # Create conversation config with inline agent that has same ID
        conv = ConversationConfig(
            id="test-conv",
            description="Test",
            type="sequential",
            agents=["researcher"],
            max_rounds=1,
            inline_agents=[
                AgentConfig(
                    id="researcher",
                    description="Inline researcher (should NOT be used)",
                    model="m1",
                    system_prompt="INLINE researcher",
                ),
            ],
        )

        resolved = asyncio.run(runner._resolve_conversation_agents(conv))
        assert len(resolved) == 1
        # Must be the top-level mock, not a newly created inline agent
        assert resolved[0] is mock_top_level_agent

    def test_inline_agent_used_when_no_top_level(self):
        """Inline agent is used as fallback when no top-level agent exists."""
        config = make_v2_config(
            models=[{"id": "m1", "base_url": "http://test", "model_id": "v1"}],
            agents=[{"id": "other-agent", "model": "m1"}],
            default_agent="other-agent",
        )

        mock_other = MagicMock(spec=ChatCompletionAgent)
        mock_other.kernel = MagicMock()

        runner = ConversationRunner.__new__(ConversationRunner)
        runner._agent_factory = None
        runner._spec_agent_builder = None
        runner.config = config
        runner.sk_agents = {"other-agent": mock_other}

        conv = ConversationConfig(
            id="test-conv",
            description="Test",
            type="sequential",
            agents=["inline-only"],
            max_rounds=1,
            inline_agents=[
                AgentConfig(
                    id="inline-only",
                    description="Only exists inline",
                    model="m1",
                    system_prompt="I am inline only",
                ),
            ],
        )

        with patch("sk_conversations.ChatCompletionAgent") as MockAgent:
            mock_created = MagicMock()
            MockAgent.return_value = mock_created
            resolved = asyncio.run(runner._resolve_conversation_agents(conv))
            assert len(resolved) == 1
            # Must be the newly created inline agent
            assert resolved[0] is mock_created

    def test_mixed_resolution_top_level_and_inline(self):
        """Conversation with mix of top-level and inline-only agents resolves both."""
        config = make_v2_config(
            models=[{"id": "m1", "base_url": "http://test", "model_id": "v1"}],
            agents=[{"id": "shared-agent", "model": "m1"}],
            default_agent="shared-agent",
        )

        mock_shared = MagicMock(spec=ChatCompletionAgent)
        mock_shared.name = "sk-shared-agent"
        mock_shared.kernel = MagicMock()

        runner = ConversationRunner.__new__(ConversationRunner)
        runner._agent_factory = None
        runner._spec_agent_builder = None
        runner.config = config
        runner.sk_agents = {"shared-agent": mock_shared}

        conv = ConversationConfig(
            id="mixed-conv",
            description="Mixed resolution test",
            type="sequential",
            agents=["shared-agent", "inline-specialist"],
            max_rounds=2,
            inline_agents=[
                AgentConfig(
                    id="inline-specialist",
                    description="Inline only",
                    model="m1",
                    system_prompt="Specialist",
                ),
            ],
        )

        with patch("sk_conversations.ChatCompletionAgent") as MockAgent:
            mock_inline = MagicMock()
            MockAgent.return_value = mock_inline
            resolved = asyncio.run(runner._resolve_conversation_agents(conv))
            assert len(resolved) == 2
            assert resolved[0] is mock_shared  # top-level
            assert resolved[1] is mock_inline  # inline fallback

    def test_unresolvable_agent_skipped_with_warning(self):
        """Agent ID that exists neither top-level nor inline is skipped."""
        config = make_v2_config(
            models=[{"id": "m1", "base_url": "http://test", "model_id": "v1"}],
            agents=[{"id": "a1", "model": "m1"}],
        )

        runner = ConversationRunner.__new__(ConversationRunner)
        runner._agent_factory = None
        runner._spec_agent_builder = None
        runner.config = config
        runner.sk_agents = {"a1": MagicMock(spec=ChatCompletionAgent)}

        conv = ConversationConfig(
            id="test",
            description="Test",
            type="sequential",
            agents=["nonexistent-agent"],
            max_rounds=1,
        )

        resolved = asyncio.run(runner._resolve_conversation_agents(conv))
        assert len(resolved) == 0  # skipped, not crashed


# roo-extensions#5514
class TestConversationBootstrapOnlyOnLegacyInlinePath:
    """The default agent is seeded only when an inline agent borrows a kernel.

    A preset whose inline agents pin a model (pr-review-tier2's synthesizer)
    is built by the spec builder with its own kernel; bootstrapping the
    default agent first made the conversation pay for its MCPs (analyst's
    searxng/playwright/markitdown: 104 s measured on ai-01).
    """

    @staticmethod
    def _config():
        return make_v2_config(
            models=[{"id": "m1", "base_url": "http://test", "model_id": "v1"}],
            agents=[
                {"id": "reviewer", "model": "m1"},
                {"id": "analyst", "model": "m1"},
            ],
            default_agent="analyst",
        )

    def test_model_pinned_inline_agent_does_not_bootstrap_default(self):
        runner = ConversationRunner.__new__(ConversationRunner)
        runner.config = self._config()
        runner.sk_agents = {}
        factory_calls: list[str] = []
        built: list[str] = []

        async def recording_factory(agent_id):
            factory_calls.append(agent_id)
            if agent_id == "reviewer":
                return MagicMock(spec=ChatCompletionAgent)
            return None

        async def fake_builder(inline_cfg):
            built.append(inline_cfg.id)
            return MagicMock(spec=ChatCompletionAgent)

        runner._agent_factory = recording_factory
        runner._spec_agent_builder = fake_builder
        conv = ConversationConfig(
            id="pr-review-tier2",
            description="tier 2",
            type="group_chat",
            agents=["reviewer", "synth"],
            max_rounds=3,
            inline_agents=[
                AgentConfig(
                    id="synth",
                    description="synthesizer",
                    model="m1",
                    system_prompt="synthesize",
                )
            ],
        )

        resolved = asyncio.run(runner._resolve_conversation_agents(conv))
        assert len(resolved) == 2
        assert factory_calls == ["reviewer", "synth"]
        assert "analyst" not in factory_calls
        assert built == ["synth"]

    def test_unpinned_inline_agent_still_bootstraps_default(
        self, monkeypatch
    ):
        runner = ConversationRunner.__new__(ConversationRunner)
        runner.config = self._config()
        runner.sk_agents = {}
        factory_calls: list[str] = []
        legacy_calls: list[str] = []

        async def recording_factory(agent_id):
            factory_calls.append(agent_id)
            return None

        def fake_create_inline(inline_cfg):
            legacy_calls.append(inline_cfg.id)
            return MagicMock(spec=ChatCompletionAgent)

        runner._agent_factory = recording_factory
        runner._spec_agent_builder = None
        monkeypatch.setattr(runner, "_create_inline_agent", fake_create_inline)
        conv = ConversationConfig(
            id="deep-think",
            description="preset",
            type="group_chat",
            agents=["optimist"],
            max_rounds=3,
            inline_agents=[
                AgentConfig(
                    id="optimist",
                    description="preset inline",
                    model="",
                    system_prompt="be optimistic",
                )
            ],
        )

        resolved = asyncio.run(runner._resolve_conversation_agents(conv))
        assert len(resolved) == 1
        assert factory_calls == ["optimist", "analyst"]
        assert legacy_calls == ["optimist"]


class TestSharedConversationAgentConfig:
    """Tests that shared conversation agents in config/presets are well-formed."""

    def test_deep_search_agents_have_non_empty_models_in_template(self):
        """Template config agents for deep-search should have explicit models."""
        # Load the template config
        template_path = Path(__file__).parent / "sk_agent_config.template.json"
        if not template_path.exists():
            pytest.skip("Template config not found")

        with open(template_path) as f:
            raw = json.load(f)

        agent_ids_needed = {"researcher", "synthesizer", "critic"}
        agents_by_id = {a["id"]: a for a in raw.get("agents", [])}

        for agent_id in agent_ids_needed:
            assert (
                agent_id in agents_by_id
            ), f"Shared agent '{agent_id}' missing from template"
            agent = agents_by_id[agent_id]
            assert agent.get("model"), f"Agent '{agent_id}' has empty/missing model"

    def test_deep_think_agents_have_non_empty_models_in_template(self):
        """Template config agents for deep-think should have explicit models."""
        template_path = Path(__file__).parent / "sk_agent_config.template.json"
        if not template_path.exists():
            pytest.skip("Template config not found")

        with open(template_path) as f:
            raw = json.load(f)

        agent_ids_needed = {"optimist", "devils-advocate", "pragmatist", "mediator"}
        agents_by_id = {a["id"]: a for a in raw.get("agents", [])}

        for agent_id in agent_ids_needed:
            assert (
                agent_id in agents_by_id
            ), f"Shared agent '{agent_id}' missing from template"
            agent = agents_by_id[agent_id]
            assert agent.get("model"), f"Agent '{agent_id}' has empty/missing model"

    def test_all_shared_agents_have_unique_prompts(self):
        """Each shared agent must have a distinct system_prompt (no copy-paste)."""
        template_path = Path(__file__).parent / "sk_agent_config.template.json"
        if not template_path.exists():
            pytest.skip("Template config not found")

        with open(template_path) as f:
            raw = json.load(f)

        prompts = {}
        for agent in raw.get("agents", []):
            prompt = agent.get("system_prompt", "")
            if prompt:
                assert (
                    prompt not in prompts.values()
                ), f"Agent '{agent['id']}' has duplicate system_prompt with another agent"
                prompts[agent["id"]] = prompt

    @pytest.mark.asyncio
    async def test_conversation_agents_individually_callable(self):
        """Shared conversation agents can be resolved individually via call_agent."""
        config = make_v2_config(
            models=[
                {"id": "strong", "base_url": "http://test", "model_id": "v1"},
                {"id": "fast", "base_url": "http://test", "model_id": "v2"},
            ],
            agents=[
                {
                    "id": "researcher",
                    "model": "strong",
                    "description": "Research agent",
                },
                {"id": "critic", "model": "fast", "description": "Critic agent"},
            ],
            default_agent="researcher",
        )

        manager = sk_agent.SKAgentManager.__new__(sk_agent.SKAgentManager)
        manager.config = config
        manager._threads = {}

        # Populate _sk_agents with mocks (simulating post-start() state)
        mock_researcher = MagicMock(spec=ChatCompletionAgent)
        mock_critic = MagicMock(spec=ChatCompletionAgent)
        manager._sk_agents = {
            "researcher": mock_researcher,
            "critic": mock_critic,
        }

        # Verify each conversation agent resolves individually
        agent_id, sk_agent_obj = await manager._resolve_agent(agent_id="researcher")
        assert agent_id == "researcher"
        assert sk_agent_obj is mock_researcher

        agent_id, sk_agent_obj = await manager._resolve_agent(agent_id="critic")
        assert agent_id == "critic"
        assert sk_agent_obj is mock_critic

    def test_config_conversations_reference_shared_agents(self):
        """Config conversations (no inline_agents) resolve via shared top-level agents."""
        config = make_v2_config(
            models=[{"id": "m1", "base_url": "http://test", "model_id": "v1"}],
            agents=[
                {"id": "researcher", "model": "m1"},
                {"id": "synthesizer", "model": "m1"},
                {"id": "critic", "model": "m1"},
            ],
            conversations=[
                {
                    "id": "deep-search",
                    "description": "Test deep search",
                    "type": "magentic",
                    "agents": ["researcher", "synthesizer", "critic"],
                    "max_rounds": 5,
                }
            ],
        )

        # Create mock SK agents for all three
        mock_agents = {}
        for aid in ["researcher", "synthesizer", "critic"]:
            mock = MagicMock(spec=ChatCompletionAgent)
            mock.name = f"sk-{aid}"
            mock.kernel = MagicMock()
            mock_agents[aid] = mock

        runner = ConversationRunner(config, mock_agents)

        # Resolve the config-defined conversation (no inline_agents)
        conv = runner._resolve_conversation("deep-search")
        assert conv is not None
        assert conv.id == "deep-search"

        # _resolve_conversation_agents went async in #1207 (spec builder path)
        resolved = asyncio.run(runner._resolve_conversation_agents(conv))
        assert len(resolved) == 3
        assert resolved[0] is mock_agents["researcher"]
        assert resolved[1] is mock_agents["synthesizer"]
        assert resolved[2] is mock_agents["critic"]

    def test_preset_inline_agents_all_have_system_prompts(self):
        """Built-in preset inline agents all have non-empty system_prompts."""
        for preset_id, preset in PRESETS.items():
            for inline in preset.inline_agents:
                assert (
                    inline.system_prompt
                ), f"Preset '{preset_id}' inline agent '{inline.id}' has empty system_prompt"
                assert (
                    len(inline.system_prompt) > 50
                ), f"Preset '{preset_id}' inline agent '{inline.id}' has suspiciously short prompt"

    def test_model_diversity_in_template_agents(self):
        """Template agents use at least 2 different models (not all on same model)."""
        template_path = Path(__file__).parent / "sk_agent_config.template.json"
        if not template_path.exists():
            pytest.skip("Template config not found")

        with open(template_path) as f:
            raw = json.load(f)

        models_used = set()
        for agent in raw.get("agents", []):
            model = agent.get("model", "")
            if model:
                models_used.add(model)

        assert (
            len(models_used) >= 2
        ), f"Expected at least 2 different models across agents, got: {models_used}"


class TestComplementaryLocalProfiles2002:
    """#2002: the same local model ships as a thinking / non-thinking pair.

    The non-thinking entry must DECLARE enable_thinking=false via the #3797
    extra_body passthrough: call_agent injects the flag from ``thinking:
    false``, but run_conversation agents only receive what the model entry
    declares — without the key, a conversation preset on the no-thinking
    profile would think anyway.
    """

    # #1748-G casting: summarizer-local now runs on frognano-4b, measured as the
    # fastest local profile on concise_summary (2.5 s median vs 29.8 s) with no
    # oracle deviation. The #2002 property is unchanged — a cheap-task lane must
    # not think — so the pin map names the profile AND the test verifies the
    # pinned model DECLARES enable_thinking=false, which is a stronger check
    # than the historical literal name (a future remap onto a thinking model
    # would fail here even if the literal pin were updated).
    CHEAP_TASK_AGENT_PINS = {
        "summarizer-local": "frognano-4b",
        # #3401 étape 5: the local medium is named by role alias
        "classifier-local": "local-fast",
        "formatter-local": "local-fast",
    }

    def _load_template(self) -> dict:
        template_path = Path(__file__).parent / "sk_agent_config.template.json"
        if not template_path.exists():
            pytest.skip("Template config not found")
        with open(template_path) as f:
            return json.load(f)

    def _get_model(self, raw: dict, model_id: str) -> dict:
        models = {m["id"]: m for m in raw.get("models", [])}
        assert model_id in models, f"Model '{model_id}' missing from template"
        return models[model_id]

    def test_no_thinking_model_declares_enable_thinking_false(self):
        raw = self._load_template()
        # The direct swift entry (fallback target) and the hub role alias the
        # no-thinking presets run on (#3401 étape 5) both declare the flag.
        for model_id in ("swift-1.5-27b-no-thinking", "local-fast"):
            m = self._get_model(raw, model_id)
            assert m["thinking"] is False, model_id
            assert m.get("extra_body", {}).get("chat_template_kwargs", {}).get(
                "enable_thinking"
            ) is False, (
                f"#2002: the conversation path only applies declared extra_body — "
                f"enable_thinking=false must be declared on {model_id}"
            )

    def test_no_thinking_model_declares_reasoning_effort_low(self):
        """ms#2327 review: the served chat template reads reasoning_effort,
        not enable_thinking (REPORTED BY ai-01, 22/12: low cuts the direct
        route's output by ~60%; enable_thinking shows no clear effect).
        Declared on the DIRECT fallback only — through the hub relay neither
        switch has an effect (claudish drops the field), so adding it to the
        hub alias would be dead config that reads as a working no-thinking arm.
        """
        raw = self._load_template()
        ctk = self._get_model(raw, "swift-1.5-27b-no-thinking").get(
            "extra_body", {}
        ).get("chat_template_kwargs", {})
        assert ctk.get("reasoning_effort") == "low"
        assert ctk.get("enable_thinking") is False, (
            "kept beside it: the 'both' row is what works on the direct route"
        )
        assert self._get_model(raw, "local-fast").get("extra_body", {}).get(
            "chat_template_kwargs", {}
        ).get("reasoning_effort") is None, (
            "the relay drops the field: declaring it there would be dead config"
        )

    def test_thinking_pair_on_same_local_model(self):
        raw = self._load_template()
        thinking = self._get_model(raw, "swift-1.5-27b")
        no_thinking = self._get_model(raw, "swift-1.5-27b-no-thinking")
        assert thinking["thinking"] is True
        assert no_thinking["thinking"] is False
        # Complementary profiles on the SAME local model (same hardware, same
        # served model_id) — two entries, one vLLM deployment.
        assert thinking["base_url"] == no_thinking["base_url"]
        assert thinking["model_id"] == no_thinking["model_id"]

    def test_role_alias_pair_is_the_two_arms_of_the_local_medium(self):
        """#3401 point 1: the hub role aliases ship the same thinking /
        no-thinking pair shape as the direct entries they front — without
        vision: the relay refuses images on the local route."""
        raw = self._load_template()
        thinking = self._get_model(raw, "local-coding")
        no_thinking = self._get_model(raw, "local-fast")
        assert thinking["thinking"] is True and no_thinking["thinking"] is False
        assert thinking["base_url"] == no_thinking["base_url"] == "${HUB_BASE_URL}"
        assert thinking["model_id"] == "local-coding"
        assert no_thinking["model_id"] == "local-fast"
        # Measured from web2 22/12: HTTP 400 "This step accepts at most 0
        # image(s) per prompt" on local-coding. _validate_vision only reads
        # this flag, so vision=true here would fail on every image.
        assert thinking["vision"] is False and no_thinking["vision"] is False

    def test_vision_role_alias_states_the_gap_not_a_servable_route(self):
        """#3401 point 1 + ms#2327 option b: the vision arm of the local
        medium is a role alias, DISABLED while no local route accepts images.

        Since 21/12 02:30Z the direct medium engine is text-only (REPORTED BY
        ai-01, 22/12), so `enabled: true` + `vision: true` here was a false
        premise: the call passed the vision gate and got an HTTP 400 on every
        image. The entry now carries the reason; the four vision presets keep
        citing the role, never the engine, so re-enabling is local to it.
        """
        raw = self._load_template()
        vision = self._get_model(raw, "local-vision")
        assert vision["enabled"] is False
        assert vision["vision"] is False and vision["thinking"] is True
        assert "text-only" in vision.get("disabled_reason", "")
        assert vision["base_url"] != "${HUB_BASE_URL}"
        assert "medium.text-generation-webui" in vision["base_url"]
        assert vision["model_id"] == "swift-1.5-27b", "the engine lives in ONE leaf"
        # The default vision path cites the role, never the engine.
        assert raw.get("default_vision_agent") == "vision-analyst"
        agents_by_id = {a["id"]: a for a in raw.get("agents", [])}
        for agent_id in ("vision-analyst", "vision-local", "vision-local-owui", "owui-vision"):
            assert agents_by_id[agent_id]["model"] == "local-vision", agent_id

    def test_cheap_task_agents_pinned_to_no_thinking_model(self):
        raw = self._load_template()
        agents_by_id = {a["id"]: a for a in raw.get("agents", [])}
        prompts = set()
        for agent_id, expected_model in self.CHEAP_TASK_AGENT_PINS.items():
            assert agent_id in agents_by_id, (
                f"#2002: cheap-task agent '{agent_id}' missing from template"
            )
            agent = agents_by_id[agent_id]
            assert agent.get("model") == expected_model, (
                f"Agent '{agent_id}' must run on its pinned non-thinking "
                f"profile '{expected_model}'"
            )
            pinned = self._get_model(raw, expected_model)
            assert pinned["thinking"] is False, (
                f"#2002: pinned model '{expected_model}' for '{agent_id}' "
                f"must declare thinking=false"
            )
            assert pinned.get("extra_body", {}).get("chat_template_kwargs", {}).get(
                "enable_thinking"
            ) is False, (
                f"#2002: pinned model '{expected_model}' for '{agent_id}' must "
                f"declare enable_thinking=false (the conversation path only "
                f"applies declared extra_body)"
            )
            assert agent.get("mcps", []) == [], (
                f"Agent '{agent_id}' is a cheap-task lane: no tools expected"
            )
            assert not agent.get("memory", {}).get("enabled", False), (
                f"Agent '{agent_id}' is a cheap-task lane: memory off expected"
            )
            prompt = agent.get("system_prompt", "")
            assert len(prompt) > 50, (
                f"Agent '{agent_id}' has a suspiciously short prompt"
            )
            assert prompt not in prompts, (
                f"Agent '{agent_id}' reuses another agent's system_prompt"
            )
            prompts.add(prompt)


# ---------------------------------------------------------------------------
# Run Tests
# ---------------------------------------------------------------------------

if __name__ == "__main__":
    pytest.main([__file__, "-v"])
