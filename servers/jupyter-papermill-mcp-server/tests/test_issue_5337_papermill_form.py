"""Tests for roo-extensions#5337 (R2) -- form of execute_notebook.

R2 of the friction issue asks for three form-only changes, no business change:

* document in-place execution (input_path == output_path) in the tool;
* normalise metadata.papermill.input_path / output_path to portable file
  names server-side (relative_paths=True by default);
* signal the case where the two paths differ (a separate file was written).
"""

import inspect
import json
from pathlib import Path
from unittest.mock import AsyncMock, Mock, patch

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

    def test_strict_raises_on_unreadable_file(self, tmp_path):
        """strict=True (async caller): a read failure is not swallowed."""
        with pytest.raises(OSError):
            normalize_papermill_metadata_paths(
                str(tmp_path / "missing.ipynb"), strict=True
            )

    def test_write_failure_returns_false_by_default_and_raises_when_strict(self, tmp_path):
        """The write is the harmful case; since #5503 it happens in the
        byte-preserving writer (FileUtils.normalize_papermill_paths), at the
        final atomic swap. Best effort returns False (sync callers keep
        their pre-existing contract); strict=True lets the async caller see
        the failure and refuse the atomic replace. The target survives the
        failure byte for byte, and no temp sibling is left behind."""
        path = _write_run_notebook(
            tmp_path / "run.ipynb", r"C:\dev\wt\demo.ipynb", r"C:\dev\wt\demo.ipynb"
        )
        before = path.read_bytes()
        with patch(
            "papermill_mcp.utils.file_utils.os.replace",
            side_effect=OSError("disk full"),
        ):
            assert normalize_papermill_metadata_paths(str(path)) is False
        assert path.read_bytes() == before
        assert [entry.name for entry in tmp_path.iterdir()] == ["run.ipynb"]
        with patch(
            "papermill_mcp.utils.file_utils.os.replace",
            side_effect=OSError("disk full"),
        ):
            with pytest.raises(OSError, match="disk full"):
                normalize_papermill_metadata_paths(str(path), strict=True)
        assert path.read_bytes() == before


class TestBytePreservingWriter:
    """#5503 (issue point 2, witness): the rewrite changes only the two path
    literals, no other byte -- the helper writes through
    FileUtils.normalize_papermill_paths (splice) instead of nbformat.write
    (re-serialisation). The fixture is deliberately NOT in the form
    nbformat.writes produces, so a re-serialisation could not pass the byte
    comparison."""

    PNG_1X1_B64 = (
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kg"
        "AAAABJRU5ErkJggg=="
    )

    @staticmethod
    def _fixture_text(input_path: str, output_path: str) -> str:
        nb = {
            "cells": [
                {
                    "cell_type": "code",
                    "execution_count": 1,
                    "id": "a1b2c3d4",
                    "metadata": {"papermill": {"duration": 0.5}},
                    "outputs": [
                        {
                            "output_type": "display_data",
                            "data": {"image/png": TestBytePreservingWriter.PNG_1X1_B64},
                            "metadata": {},
                        }
                    ],
                    "source": ["print('caf\\u00e9')"],
                }
            ],
            "metadata": {
                "language_info": {"name": "python"},
                "papermill": {
                    "input_path": input_path,
                    "output_path": output_path,
                    "duration": 12.5,
                    "exception": False,
                },
            },
            "nbformat": 4,
            "nbformat_minor": 5,
        }
        return (json.dumps(nb, indent=2, ensure_ascii=True) + "\n").replace("\n", "\r\n")

    def test_only_the_two_path_literals_change(self, tmp_path):
        input_path = r"C:\dev\wt\in.ipynb"
        output_path = "/srv/wt/out.ipynb"
        text = self._fixture_text(input_path, output_path)
        path = tmp_path / "run.ipynb"
        path.write_bytes(text.encode("utf-8"))
        before = path.read_bytes()

        assert normalize_papermill_metadata_paths(str(path)) is True

        after = path.read_bytes()
        expected = text.replace(
            json.dumps(input_path), json.dumps("in.ipynb")
        ).replace(json.dumps(output_path), json.dumps("out.ipynb"))
        assert after == expected.encode("utf-8")
        assert after.count(b"\r\n") == before.count(b"\r\n")
        assert after.count(b"\r") == after.count(b"\n")  # no lone CR appeared
        model = json.loads(after)
        assert model["metadata"]["papermill"]["input_path"] == "in.ipynb"
        assert model["metadata"]["papermill"]["output_path"] == "out.ipynb"
        assert model["cells"][0]["outputs"][0]["data"]["image/png"] == self.PNG_1X1_B64
        nbformat.validate(nbformat.reads(after.decode("utf-8"), as_version=4))
        # The fixture is not in nbformat's write form: a re-serialisation
        # could not have produced these bytes.
        assert nbformat.writes(nbformat.reads(text, as_version=4), version=4) != text


    @pytest.mark.parametrize(
        "final_output_name",
        [r"D:\elsewhere\final.ipynb", "/srv/elsewhere/final.ipynb"],
    )
    def test_final_output_name_is_reduced_to_a_file_name(
        self, tmp_path, final_output_name
    ):
        """#5503 (review P3-2): ``final_output_name`` is a FILE name. A value
        that still carries a directory is reduced by the rule applied to the
        stored paths, not stamped into ``output_path`` as given."""
        text = self._fixture_text(
            r"C:\dev\wt\in.ipynb", r"C:\dev\wt\run.partial-7.ipynb"
        )
        path = tmp_path / "run.partial-7.ipynb"
        path.write_bytes(text.encode("utf-8"))

        assert (
            normalize_papermill_metadata_paths(
                str(path), final_output_name=final_output_name
            )
            is True
        )

        model = json.loads(path.read_bytes())
        assert model["metadata"]["papermill"]["input_path"] == "in.ipynb"
        assert model["metadata"]["papermill"]["output_path"] == "final.ipynb"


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


class TestAsyncNormalisesThePartialBeforeReplace:
    """#5337 posé sur #5364 (ms#2172) : papermill écrit dans un fichier
    partiel quand input == output. La normalisation des métadonnées doit donc
    viser CE fichier, avant ``os.replace`` — après, la cible garderait les
    chemins absolus du siège."""

    def test_normalises_before_the_atomic_replace(self, tmp_path):
        from papermill_mcp.services import async_job_service as ajs

        notebook = tmp_path / "nb.ipynb"
        notebook.write_bytes(
            b'{"cells": [], "metadata": {}, "nbformat": 4, "nbformat_minor": 5}'
        )
        job = ajs.ExecutionJob(
            job_id="job-order",
            input_path=str(notebook),
            output_path=str(notebook),
            timeout_seconds=5,
        )
        calls = []

        def fake_normalize(path, final_output_name=None, **kwargs):
            calls.append(Path(path))
            assert Path(path).exists()
            from papermill_mcp.utils.papermill_meta import (
                normalize_papermill_metadata_paths as real_normalize,
            )

            real_normalize(path, final_output_name=final_output_name, **kwargs)
        def fake_success(cmd, **kwargs):
            out_arg = Path(cmd[4])
            out_path = out_arg if out_arg.is_absolute() else Path(kwargs["cwd"]) / out_arg
            _write_run_notebook(out_path, str(notebook.resolve()), str(out_path.resolve()))
            proc = Mock()
            proc.pid = 424242
            proc.poll.return_value = 0
            proc.wait.return_value = 0
            proc.stdout.readline.return_value = ""
            proc.stderr.readline.return_value = ""
            return proc

        with patch.object(
            ajs, "normalize_papermill_metadata_paths", side_effect=fake_normalize
        ), patch("subprocess.Popen", side_effect=fake_success):
            ajs.AsyncJobService()._execute_job(job, None, None)

        assert job.status == ajs.JobStatus.SUCCEEDED
        # La cible de la normalisation est le partiel, pas job.output_path.
        assert len(calls) == 1
        assert calls[0] != Path(job.output_path)
        assert ".partial-" in calls[0].name
        # VRAI remplacement : si la normalisation avait lieu après, la cible
        # porterait les chemins absolus du siège et le partiel aurait disparu.
        assert not calls[0].exists()
        meta = json.loads(notebook.read_text(encoding="utf-8"))["metadata"]["papermill"]
        assert meta["input_path"] == "nb.ipynb"
        assert meta["output_path"] == "nb.ipynb"

    def test_relative_paths_false_does_not_touch_the_partial(self, tmp_path):
        from papermill_mcp.services import async_job_service as ajs

        notebook = tmp_path / "nb.ipynb"
        notebook.write_bytes(
            b'{"cells": [], "metadata": {}, "nbformat": 4, "nbformat_minor": 5}'
        )
        job = ajs.ExecutionJob(
            job_id="job-absolute",
            input_path=str(notebook),
            output_path=str(notebook),
            timeout_seconds=5,
            relative_paths=False,
        )

        def fake_success(cmd, **kwargs):
            out_arg = Path(cmd[4])
            out_path = out_arg if out_arg.is_absolute() else Path(kwargs["cwd"]) / out_arg
            out_path.write_text(
                '{"cells": [], "metadata": {}, "nbformat": 4, "nbformat_minor": 5}',
                encoding="utf-8",
            )
            proc = Mock()
            proc.pid = 424243
            proc.poll.return_value = 0
            proc.wait.return_value = 0
            proc.stdout.readline.return_value = ""
            proc.stderr.readline.return_value = ""
            return proc

        with patch.object(
            ajs, "normalize_papermill_metadata_paths"
        ) as normalize_mock, patch("subprocess.Popen", side_effect=fake_success):
            ajs.AsyncJobService()._execute_job(job, None, None)

        assert job.status == ajs.JobStatus.SUCCEEDED
        normalize_mock.assert_not_called()
        assert job.partial_output_path is None


    def test_a_failed_normalisation_keeps_the_partial_and_never_replaces(self, tmp_path):
        """Sans cette garde, un échec de normalisation absorbait le partiel
        dans la cible avant que l'exception ne soit levée : le job restait
        FAILED avec partial_output_path pointant un fichier disparu."""
        from papermill_mcp.services import async_job_service as ajs

        original = b'{"cells": [], "metadata": {}, "nbformat": 4, "nbformat_minor": 5}'
        notebook = tmp_path / "nb.ipynb"
        notebook.write_bytes(original)
        job = ajs.ExecutionJob(
            job_id="job-normalize-fails",
            input_path=str(notebook),
            output_path=str(notebook),
            timeout_seconds=5,
        )

        def fake_success(cmd, **kwargs):
            out_arg = Path(cmd[4])
            out_path = out_arg if out_arg.is_absolute() else Path(kwargs["cwd"]) / out_arg
            out_path.write_bytes(original)
            proc = Mock()
            proc.pid = 424244
            proc.poll.return_value = 0
            proc.wait.return_value = 0
            proc.stdout.readline.return_value = ""
            proc.stderr.readline.return_value = ""
            return proc

        with patch.object(
            ajs, "normalize_papermill_metadata_paths", side_effect=OSError("disk full")
        ), patch.object(
            ajs.AsyncJobService, "_replace_with_retry", autospec=True
        ) as replace_mock, patch("subprocess.Popen", side_effect=fake_success):
            ajs.AsyncJobService()._execute_job(job, None, None)

        assert job.status == ajs.JobStatus.FAILED
        assert "metadata path normalisation failed" in job.error_message
        replace_mock.assert_not_called()
        assert notebook.read_bytes() == original  # l'entrée est intacte
        assert job.partial_output_path is not None
        assert Path(job.partial_output_path).exists()

    def test_a_real_write_failure_keeps_the_partial_and_never_replaces(self, tmp_path):
        """Revue 6341891821 : l'échec est injecté DANS le helper, au site
        d'écriture réel (#5503 : le swap final du writer byte-preserving
        lève), pas en patchant le helper lui-même. Sans strict=True il
        avalait l'échec, rendait False, et la cible était remplacée par un
        partiel non normalisé -- la perte que la PR veut empêcher."""
        from papermill_mcp.services import async_job_service as ajs

        original = b'{"cells": [], "metadata": {}, "nbformat": 4, "nbformat_minor": 5}'
        notebook = tmp_path / "nb.ipynb"
        notebook.write_bytes(original)
        job = ajs.ExecutionJob(
            job_id="job-write-fails",
            input_path=str(notebook),
            output_path=str(notebook),
            timeout_seconds=5,
        )
        # Le partiel écrit par papermill porte les chemins absolus : c'est ce
        # qui fait entrer le helper dans l'écriture (changed=True).
        partial_body = json.dumps({
            "cells": [],
            "metadata": {
                "papermill": {
                    "input_path": str(notebook.resolve()),
                    "output_path": str(tmp_path.resolve()),
                }
            },
            "nbformat": 4,
            "nbformat_minor": 5,
        }).encode("utf-8")

        def fake_success(cmd, **kwargs):
            out_arg = Path(cmd[4])
            out_path = out_arg if out_arg.is_absolute() else Path(kwargs["cwd"]) / out_arg
            out_path.write_bytes(partial_body)
            proc = Mock()
            proc.pid = 424245
            proc.poll.return_value = 0
            proc.wait.return_value = 0
            proc.stdout.readline.return_value = ""
            proc.stderr.readline.return_value = ""
            return proc

        with patch(
            "papermill_mcp.utils.file_utils.os.replace",
            side_effect=OSError("disk full"),
        ), patch.object(
            ajs.AsyncJobService, "_replace_with_retry", autospec=True
        ) as replace_mock, patch("subprocess.Popen", side_effect=fake_success):
            ajs.AsyncJobService()._execute_job(job, None, None)

        assert job.status == ajs.JobStatus.FAILED
        assert "metadata path normalisation failed" in job.error_message
        replace_mock.assert_not_called()
        assert notebook.read_bytes() == original  # la cible n'a pas bougé
        assert job.partial_output_path is not None
        assert Path(job.partial_output_path).exists()


class TestToolDescription:
    def test_tool_description_contains_markers(self):
        source = inspect.getsource(execution_tools.register_execution_tools)
        assert "EN PLACE" in source
        assert "relative_paths" in source
        assert "in_place" in source
