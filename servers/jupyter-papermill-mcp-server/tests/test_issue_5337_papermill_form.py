"""Tests for roo-extensions#5337 (R2) -- form of execute_notebook.

R2 of the friction issue asks for three form-only changes, no business change:

* document in-place execution (input_path == output_path) in the tool;
* normalise metadata.papermill.input_path / output_path to portable file
  names server-side (relative_paths=True by default);
* signal the case where the two paths differ (a separate file was written).
"""

import json
from pathlib import Path
from unittest.mock import AsyncMock, Mock

import nbformat
import pytest

from papermill_mcp.config import MCPConfig
from papermill_mcp.core.papermill_executor import (
    ExecutionMetrics,
    ExecutionResult,
    PapermillExecutor,
)
from papermill_mcp.services.notebook_service import NotebookService
from papermill_mcp.services.notebook_service_consolidated import (
    ExecuteNotebookConsolidated,
)
from papermill_mcp.tools import execution_tools
from papermill_mcp.utils.papermill_meta import normalize_papermill_metadata_paths


def _write_run_notebook(path: Path, input_path: str, output_path: str) -> Path:
    nb = nbformat.v4.new_notebook()
    nb.metadata["papermill"] = {
        "input_path": input_path,
        "output_path": output_path,
        "duration": 1.25,
        "start_time": "2026-12-12T10:00:00",
        "end_time": "2026-12-12T10:00:01",
    }
    nbformat.write(nb, str(path))
    return path


def _read_papermill_meta(path: Path) -> dict:
    return json.loads(Path(path).read_text(encoding="utf-8"))["metadata"]["papermill"]


def _minimal_nb(path: Path) -> Path:
    nb = nbformat.v4.new_notebook()
    nbformat.write(nb, str(path))
    return path


class TestNormalizeMetadataPaths:
    def test_absolute_paths_become_basenames(self, tmp_path):
        path = _write_run_notebook(
            tmp_path / "run.ipynb",
            r"C:\dev\wt\notebooks\demo.ipynb",
            "/home/lane/worktrees/demo-output.ipynb",
        )
        assert normalize_papermill_metadata_paths(str(path)) is True
        meta = _read_papermill_meta(path)
        assert meta["input_path"] == "demo.ipynb"
        assert meta["output_path"] == "demo-output.ipynb"
        # the rest of the block is Papermill's, untouched
        assert meta["duration"] == 1.25
        assert meta["start_time"] == "2026-12-12T10:00:00"

    def test_disabled_keeps_absolute_paths(self, tmp_path):
        path = _write_run_notebook(
            tmp_path / "run.ipynb",
            r"C:\dev\wt\demo.ipynb",
            r"C:\dev\wt\demo.ipynb",
        )
        assert normalize_papermill_metadata_paths(str(path), relative_paths=False) is False
        assert _read_papermill_meta(path)["input_path"] == r"C:\dev\wt\demo.ipynb"

    def test_already_basenames_is_noop(self, tmp_path):
        path = _write_run_notebook(tmp_path / "run.ipynb", "demo.ipynb", "demo.ipynb")
        before = path.read_bytes()
        assert normalize_papermill_metadata_paths(str(path)) is False
        assert path.read_bytes() == before

    def test_notebook_without_papermill_block_is_noop(self, tmp_path):
        path = _minimal_nb(tmp_path / "plain.ipynb")
        before = path.read_bytes()
        assert normalize_papermill_metadata_paths(str(path)) is False
        assert path.read_bytes() == before

    def test_unreadable_file_returns_false(self, tmp_path):
        assert normalize_papermill_metadata_paths(str(tmp_path / "missing.ipynb")) is False


class TestExecutorNormalisesAfterRun:
    @pytest.fixture
    def executor(self, tmp_path):
        config = Mock(spec=MCPConfig)
        config.papermill = Mock()
        config.papermill.output_dir = str(tmp_path / "out")
        config.papermill.timeout = 120
        config.papermill.kernel_name = "python3"
        return PapermillExecutor(config)

    @staticmethod
    def _fake_papermill(recorded):
        def fake_execute(**kwargs):
            recorded.update(kwargs)
            _write_run_notebook(
                Path(kwargs["output_path"]),
                str(Path(kwargs["input_path"]).resolve()),
                str(Path(kwargs["output_path"]).resolve()),
            )
            return nbformat.read(str(kwargs["output_path"]), as_version=4)

        return fake_execute

    @pytest.mark.asyncio
    async def test_default_rewrites_absolute_paths(self, executor, tmp_path, monkeypatch):
        recorded = {}
        monkeypatch.setattr(
            "papermill_mcp.core.papermill_executor.pm.execute_notebook",
            self._fake_papermill(recorded),
        )
        input_path = _minimal_nb(tmp_path / "in.ipynb")
        output_path = tmp_path / "out.ipynb"
        result = await executor.execute_notebook(
            input_path=str(input_path),
            output_path=str(output_path),
            kernel="python3",
        )
        assert result.success is True
        meta = _read_papermill_meta(output_path)
        assert meta["input_path"] == "in.ipynb"
        assert meta["output_path"] == "out.ipynb"

    @pytest.mark.asyncio
    async def test_relative_paths_false_keeps_absolute(self, executor, tmp_path, monkeypatch):
        recorded = {}
        monkeypatch.setattr(
            "papermill_mcp.core.papermill_executor.pm.execute_notebook",
            self._fake_papermill(recorded),
        )
        input_path = _minimal_nb(tmp_path / "in.ipynb")
        output_path = tmp_path / "out.ipynb"
        result = await executor.execute_notebook(
            input_path=str(input_path),
            output_path=str(output_path),
            kernel="python3",
            relative_paths=False,
        )
        assert result.success is True
        meta = _read_papermill_meta(output_path)
        assert Path(meta["input_path"]).is_absolute()
        assert Path(meta["output_path"]).is_absolute()


class TestResponseSignalsOutputMode:
    @pytest.fixture
    def service(self, tmp_path):
        service = Mock(spec=NotebookService)
        service.resolve_path = lambda p: str(p)
        out = _minimal_nb(tmp_path / "out.ipynb")
        result = ExecutionResult(
            success=True,
            input_path=str(tmp_path / "in.ipynb"),
            output_path=str(out),
            metrics=ExecutionMetrics(),
        )
        service.papermill_executor = Mock()
        service.papermill_executor.execute_notebook = AsyncMock(return_value=result)
        _minimal_nb(tmp_path / "in.ipynb")
        return service

    @pytest.mark.asyncio
    async def test_same_path_reports_in_place(self, service, tmp_path):
        consolidated = ExecuteNotebookConsolidated(service)
        same = str(tmp_path / "in.ipynb")
        result = await consolidated.execute_notebook(
            input_path=same, output_path=same, report_mode="minimal"
        )
        assert result["status"] == "success"
        assert result["in_place"] is True
        assert result.get("warnings") in (None, [])

    @pytest.mark.asyncio
    async def test_different_path_warns_with_written_file(self, service, tmp_path):
        consolidated = ExecuteNotebookConsolidated(service)
        out = str(tmp_path / "out.ipynb")
        result = await consolidated.execute_notebook(
            input_path=str(tmp_path / "in.ipynb"),
            output_path=out,
            report_mode="minimal",
        )
        assert result["status"] == "success"
        assert result["in_place"] is False
        assert any(out in w and "output_path differs" in w for w in result["warnings"])

    @pytest.mark.asyncio
    async def test_relative_paths_is_forwarded_to_executor(self, service, tmp_path):
        consolidated = ExecuteNotebookConsolidated(service)
        same = str(tmp_path / "in.ipynb")
        await consolidated.execute_notebook(
            input_path=same,
            output_path=same,
            report_mode="minimal",
            relative_paths=False,
        )
        _, kwargs = service.papermill_executor.execute_notebook.await_args
        assert kwargs["relative_paths"] is False


class TestToolDescription:
    def test_documents_in_place_and_relative_paths(self):
        import inspect

        source = inspect.getsource(execution_tools.register_execution_tools)
        assert "EN PLACE" in source
        assert "relative_paths" in source
        assert "in_place" in source
