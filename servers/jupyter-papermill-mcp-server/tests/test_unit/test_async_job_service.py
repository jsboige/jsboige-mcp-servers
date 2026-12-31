import pytest
import asyncio
import sys
import time
import subprocess
from unittest.mock import MagicMock, patch, ANY, mock_open
from datetime import datetime, timedelta, timezone
from pathlib import Path

from papermill_mcp.services.async_job_service import (
    AsyncJobService,
    JobStatus,
    ExecutionJob,
)


class TestAsyncJobService:
    def test_init(self):
        service = AsyncJobService(max_concurrent_jobs=10)
        assert service.max_concurrent_jobs == 10
        assert service.jobs == {}

    def test_generate_job_id(self):
        service = AsyncJobService()
        job_id1 = service._generate_job_id()
        job_id2 = service._generate_job_id()
        assert len(job_id1) == 8
        assert job_id1 != job_id2

    def test_start_notebook_async_success(self, isolated_execution_manager, temp_dir):
        manager, mock_process, mock_popen = isolated_execution_manager

        input_path = temp_dir / "test_notebook.ipynb"
        input_path.touch()

        # Mock process methods to keep it running initially but succeed if waited on
        mock_process.poll.return_value = None  # Process running initially
        mock_process.wait.return_value = 0  # Success if waited on

        # IMPORTANT: create the output file so that the check inside _execute_job passes
        # The logic checks: if return_code == 0 and Path(job.output_path).exists():
        timestamp = datetime.now().strftime("%Y%m%d_%H%M%S")
        expected_output_path = (
            input_path.parent / f"{input_path.stem}_executed_{timestamp}.ipynb"
        )
        # We need to monkeypatch the timestamp or predict the path.
        # Easier: patch datetime or just check what the job has.
        # But here we are calling start_notebook_async, which creates the job.
        # So we can't create the file before the job determines the path.
        # Let's provide an explicit output path.
        output_path = temp_dir / "output.ipynb"
        output_path.touch()

        result = manager.start_notebook_async(
            input_path=str(input_path),
            output_path=str(output_path),
            parameters={"param": "value"},
            wait_seconds=0.1,  # Small wait to ensure thread starts
        )

        assert result["success"] is True
        assert result["job_id"] in manager.jobs
        job = manager.jobs[result["job_id"]]
        assert job.input_path == str(input_path.resolve())
        # The status could be RUNNING or SUCCEEDED depending on speed
        assert job.status in [JobStatus.PENDING, JobStatus.RUNNING, JobStatus.SUCCEEDED]
        assert job.parameters == {"param": "value"}

    def test_start_notebook_async_max_concurrent(self, temp_dir):
        # Create service with 1 concurrent job
        manager = AsyncJobService(max_concurrent_jobs=1)

        input_path = temp_dir / "test_notebook.ipynb"
        input_path.touch()

        # Fake a running job
        with manager.lock:
            manager.jobs["fake_job"] = ExecutionJob(
                job_id="fake_job",
                input_path=str(input_path),
                output_path="out.ipynb",
                status=JobStatus.RUNNING,
            )

        result = manager.start_notebook_async(str(input_path))

        assert result["success"] is False
        assert "Too many concurrent jobs" in result["error"]

    def test_execute_job_success(self, isolated_execution_manager, temp_dir):
        manager, mock_process, mock_popen = isolated_execution_manager

        # Setup mock process for success
        mock_process.poll.return_value = None
        mock_process.wait.return_value = 0

        job = ExecutionJob(
            job_id="test_job",
            input_path=str(temp_dir / "in.ipynb"),
            output_path=str(temp_dir / "out.ipynb"),
            timeout_seconds=10,
        )

        # Create a minimal valid notebook to simulate success: strict metadata
        # normalisation reads it (#5337), an empty file is not a notebook.
        Path(job.output_path).write_text(
            '{"cells": [], "metadata": {}, "nbformat": 4, "nbformat_minor": 5}',
            encoding="utf-8",
        )

        manager._execute_job(job, None, None)

        assert job.status == JobStatus.SUCCEEDED
        assert job.return_code == 0
        assert job.ended_at is not None

    def test_execute_job_failure(self, isolated_execution_manager, temp_dir):
        manager, mock_process, mock_popen = isolated_execution_manager

        # Setup mock process for failure
        mock_process.wait.return_value = 1

        job = ExecutionJob(
            job_id="test_job",
            input_path=str(temp_dir / "in.ipynb"),
            output_path=str(temp_dir / "out.ipynb"),
            timeout_seconds=10,
        )

        manager._execute_job(job, None, None)

        assert job.status == JobStatus.FAILED
        assert job.return_code == 1

    def test_execute_job_passes_kernel_flag(self, isolated_execution_manager, temp_dir):
        """#5261 : le kernel demandé atteint la commande papermill (--kernel)."""
        manager, mock_process, mock_popen = isolated_execution_manager
        mock_process.wait.return_value = 0

        job = ExecutionJob(
            job_id="test_job",
            input_path=str(temp_dir / "in.ipynb"),
            output_path=str(temp_dir / "out.ipynb"),
            timeout_seconds=10,
            kernel_name="rust-wsl-sc21",
        )
        Path(job.output_path).touch()

        manager._execute_job(job, None, None)

        cmd = mock_popen.call_args[0][0]
        assert "--kernel" in cmd
        assert cmd[cmd.index("--kernel") + 1] == "rust-wsl-sc21"

    def test_execute_job_omits_kernel_flag_by_default(
        self, isolated_execution_manager, temp_dir
    ):
        """Sans kernel demandé, la commande reste celle d'avant (#5261)."""
        manager, mock_process, mock_popen = isolated_execution_manager
        mock_process.wait.return_value = 0

        job = ExecutionJob(
            job_id="test_job",
            input_path=str(temp_dir / "in.ipynb"),
            output_path=str(temp_dir / "out.ipynb"),
            timeout_seconds=10,
        )
        Path(job.output_path).touch()

        manager._execute_job(job, None, None)

        assert "--kernel" not in mock_popen.call_args[0][0]

    def test_start_notebook_async_keeps_kernel_name(
        self, isolated_execution_manager, temp_dir
    ):
        """#5261 : start_notebook_async porte le kernel demandé sur le job."""
        manager, mock_process, mock_popen = isolated_execution_manager
        mock_process.wait.return_value = 0

        input_path = temp_dir / "in.ipynb"
        input_path.touch()
        output_path = temp_dir / "out.ipynb"
        output_path.touch()

        result = manager.start_notebook_async(
            input_path=str(input_path),
            output_path=str(output_path),
            kernel_name="rust-wsl-sc21",
            wait_seconds=0.1,
        )

        assert result["success"] is True
        assert manager.jobs[result["job_id"]].kernel_name == "rust-wsl-sc21"

    def test_execute_job_timeout(self, isolated_execution_manager, temp_dir):
        manager, mock_process, mock_popen = isolated_execution_manager

        # Setup mock process for timeout
        # First wait raises TimeoutExpired (in _execute_job)
        # Second wait returns 0 (in _terminate_job after terminate/kill)
        mock_process.wait.side_effect = [
            subprocess.TimeoutExpired(cmd="cmd", timeout=10),
            0,
        ]

        job = ExecutionJob(
            job_id="test_job",
            input_path=str(temp_dir / "in.ipynb"),
            output_path=str(temp_dir / "out.ipynb"),
            timeout_seconds=10,
        )

        manager._execute_job(job, None, None)

        assert job.status == JobStatus.TIMEOUT
        assert "timed out" in str(job.error_message)

    def test_get_execution_status(self):
        manager = AsyncJobService()
        job = ExecutionJob(
            job_id="test_job",
            input_path="in.ipynb",
            output_path="out.ipynb",
            status=JobStatus.RUNNING,
            started_at=datetime.now(timezone.utc),
        )
        manager.jobs["test_job"] = job

        status = manager.get_execution_status("test_job")
        assert status["success"] is True
        assert status["status"] == "RUNNING"
        assert status["duration_seconds"] is not None

        status_not_found = manager.get_execution_status("invalid")
        assert status_not_found["success"] is False

    def test_get_job_logs(self):
        manager = AsyncJobService()
        job = ExecutionJob(
            job_id="test_job",
            input_path="in.ipynb",
            output_path="out.ipynb",
            stdout_buffer=["line1", "line2", "line3"],
        )
        manager.jobs["test_job"] = job

        # Test full logs
        logs = manager.get_job_logs("test_job")
        assert logs["success"] is True
        assert len(logs["stdout_chunk"]) == 3

        # Test pagination
        logs_paged = manager.get_job_logs("test_job", since_line=1)
        assert len(logs_paged["stdout_chunk"]) == 2
        assert logs_paged["stdout_chunk"][0] == "line2"

    def test_cancel_job(self, isolated_execution_manager):
        manager, mock_process, mock_popen = isolated_execution_manager

        job = ExecutionJob(
            job_id="test_job",
            input_path="in.ipynb",
            output_path="out.ipynb",
            status=JobStatus.RUNNING,
            process=mock_process,
        )
        manager.jobs["test_job"] = job

        result = manager.cancel_job("test_job")

        assert result["success"] is True
        assert result["canceled"] is True
        assert job.status == JobStatus.CANCELED
        mock_process.terminate.assert_called()

    def test_cleanup_old_jobs(self):
        manager = AsyncJobService()

        # Use timezone aware datetimes as the service does
        now = datetime.now(timezone.utc)

        # Old job (25 hours ago)
        old_time = now - timedelta(hours=25)
        job_old = ExecutionJob(
            job_id="old",
            input_path="in",
            output_path="out",
            status=JobStatus.SUCCEEDED,
            ended_at=old_time,
        )

        # Recent job (1 hour ago)
        recent_time = now - timedelta(hours=1)
        job_recent = ExecutionJob(
            job_id="recent",
            input_path="in",
            output_path="out",
            status=JobStatus.SUCCEEDED,
            ended_at=recent_time,
        )

        # Running job
        job_running = ExecutionJob(
            job_id="running",
            input_path="in",
            output_path="out",
            status=JobStatus.RUNNING,
            started_at=recent_time,
        )

        manager.jobs["old"] = job_old
        manager.jobs["recent"] = job_recent
        manager.jobs["running"] = job_running

        # Note: If cleanup_old_jobs uses naive datetime.now(), this test might fail
        # or error due to tz-aware vs naive comparison.
        # We might need to patch datetime in async_job_service if it's bugged,
        # or if the service expects us to match its (potentially incorrect) datetime usage.
        # Assuming we might need to fix the service, let's see if it fails first.

        try:
            result = manager.cleanup_old_jobs(max_age_hours=24)
            assert result["success"] is True
            assert result["cleaned_jobs"] == 1
            assert "old" not in manager.jobs
            assert "recent" in manager.jobs
            assert "running" in manager.jobs
        except TypeError:
            pytest.fail("Timezone comparison error in cleanup_old_jobs")

    @pytest.mark.asyncio
    async def test_manage_async_job_consolidated(self):
        manager = AsyncJobService()
        job = ExecutionJob(
            job_id="test_job",
            input_path="in.ipynb",
            output_path="out.ipynb",
            status=JobStatus.RUNNING,
            started_at=datetime.now(timezone.utc),
        )
        manager.jobs["test_job"] = job

        # Test status
        status = await manager.manage_async_job_consolidated(
            action="status", job_id="test_job"
        )
        assert status["action"] == "status"
        assert status["status"] == "running"

        # Test list
        jobs_list = await manager.manage_async_job_consolidated(action="list")
        assert jobs_list["action"] == "list"
        assert len(jobs_list["jobs"]) == 1

        # Test error missing job_id
        with pytest.raises(ValueError):
            await manager.manage_async_job_consolidated(action="status")

    def test_calculate_optimal_timeout(self, temp_dir):
        manager = AsyncJobService()

        # Simple file
        simple = temp_dir / "simple.ipynb"
        simple.touch()
        assert manager._calculate_optimal_timeout(simple) == 120

        # Complex file (by name)
        complex_name = temp_dir / "04_semantickernel_building.ipynb"
        complex_name.touch()
        assert manager._calculate_optimal_timeout(complex_name) >= 1200

        # Widget file (by name, inside semantickernel context)
        widget_name = temp_dir / "05_semantickernel_widget_test.ipynb"
        widget_name.touch()
        # Mock file read to return empty/simple content to isolate name check
        with patch("builtins.open", mock_open(read_data="{}")):
            assert manager._calculate_optimal_timeout(widget_name) >= 600

    def test_calculate_optimal_timeout_content(self, temp_dir):
        manager = AsyncJobService()
        path = temp_dir / "test.ipynb"
        path.touch()

        # .NET content
        with patch("builtins.open", mock_open(read_data="nuget package microsoft.ml")):
            assert manager._calculate_optimal_timeout(path) >= 300

        # ML content
        with patch("builtins.open", mock_open(read_data="import tensorflow as tf")):
            assert manager._calculate_optimal_timeout(path) >= 180

    def test_resolve_interpreter_default(self, monkeypatch):
        """Sans override, l'interpréteur est celui du serveur (sys.executable)."""
        monkeypatch.delenv("MCP_JUPYTER_PYTHON", raising=False)
        manager = AsyncJobService()
        assert Path(manager._resolve_interpreter()) == Path(sys.executable).resolve()

    def test_resolve_interpreter_override(self, monkeypatch, tmp_path):
        """MCP_JUPYTER_PYTHON existant EST honoré — valeur distincte du fallback.

        Le fichier pointé n'est PAS sys.executable : si la branche override était
        supprimée de _resolve_interpreter(), ce test rougit (review ai-01 ms#1716).
        """
        fake = tmp_path / "python.exe"
        fake.touch()
        monkeypatch.setenv("MCP_JUPYTER_PYTHON", str(fake))
        manager = AsyncJobService()
        resolved = Path(manager._resolve_interpreter())
        assert resolved == fake.resolve()
        assert resolved != Path(sys.executable).resolve()

    def test_resolve_interpreter_override_dead_path(self, monkeypatch):
        """Un override inexistant retombe sur sys.executable (jamais WinError 2)."""
        monkeypatch.setenv("MCP_JUPYTER_PYTHON", "C:/definitely/not/here/python.exe")
        manager = AsyncJobService()
        assert Path(manager._resolve_interpreter()) == Path(sys.executable).resolve()

    def test_build_complete_environment(self, monkeypatch):
        # L'override du siège ne doit pas polluer les assertions (elles supposent
        # le fallback sys.executable) — review ai-01 ms#1716.
        monkeypatch.delenv("MCP_JUPYTER_PYTHON", raising=False)
        monkeypatch.delenv("JUPYTER_DATA_DIR", raising=False)
        monkeypatch.delenv("JUPYTER_CONFIG_DIR", raising=False)
        manager = AsyncJobService()
        env = manager._build_complete_environment()
        # Membership failures otherwise render the entire mapping in pytest's
        # assertion explanation. --showlocals can still display env itself.
        env_names = set(env)

        assert "CONDA_DEFAULT_ENV" in env_names
        assert env["DOTNET_NOLOGO"] == "1"
        assert "PYTHONPATH" in env_names
        assert "ROO_WORKSPACE_DIR" in env_names
        assert "PATH" in env_names
        # Fix async (rapport po-2028 2026-11-09) : toutes les variables Python/
        # conda dérivent de l'interpréteur résolu — plus aucun chemin utilisateur
        # hardcodé, PYTHONPATH dérivé de l'arbre source (plus de littéral D:/dev)
        resolved = Path(sys.executable).resolve()
        assert env["CONDA_PREFIX"] == resolved.parent.as_posix()
        assert env["CONDA_PYTHON_EXE"] == resolved.as_posix()
        assert env["CONDA_DEFAULT_ENV"] == resolved.parent.name
        # #1939 : JUPYTER_DATA_DIR n'est plus épinglé. Dans jupyter_core cette
        # variable *remplace* le répertoire utilisateur au lieu de s'y ajouter :
        # l'enfant async ne voyait plus que le kernel de l'env (21 → 1 mesurés).
        assert "JUPYTER_DATA_DIR" not in env_names
        assert "JUPYTER_CONFIG_DIR" not in env_names
        # Littéral mort d'origine, forme exacte : la source pré-#1716 posait
        # "CONDA_PREFIX": "C:/Users/jsboi/.conda/envs/mcp-jupyter-py310". Une
        # garde par sous-chaîne ("C:/Users/jsboi" not in ...) faux-positivait
        # sur tout interpréteur per-user du même user (roo-extensions #5532,
        # mesuré sur myia-po-2024 : install
        # C:/Users/jsboi/AppData/Local/Programs/Python, garde rouge alors que
        # la valeur dérive correctement de l'interpréteur résolu — l'égalité
        # ci-dessus est l'invariant indépendant du siège). Le nom d'org
        # "jsboige" contient aussi "jsboi" en sous-chaîne (CI run 42724807735).
        assert env["CONDA_PREFIX"] != "C:/Users/jsboi/.conda/envs/mcp-jupyter-py310"
        assert "Users/jsboi" not in env["PYTHONPATH"]
        assert ".conda/envs" not in env["PYTHONPATH"]
        assert env["PYTHONPATH"].endswith("jupyter-papermill-mcp-server")
        assert env["PATH"].startswith(resolved.parent.as_posix())

    def test_build_complete_environment_does_not_invent_dotnet_paths(self, monkeypatch):
        keys = ("DOTNET_ROOT", "DOTNET_HOST_PATH", "NUGET_PACKAGES",
                "MSBuildExtensionsPath", "MSBuildSDKsPath", "MSBuildToolsPath",
                "MSBuildUserExtensionsPath")
        for key in keys:
            monkeypatch.delenv(key, raising=False)
        env = AsyncJobService()._build_complete_environment()
        normalized = {key.upper(): value for key, value in env.items()}
        for key in keys:
            assert normalized.get(key.upper()) is None, f"Unexpected .NET path {key}"

    def test_generated_dotnet_directories_exist_if_present(self, monkeypatch):
        keys = ("DOTNET_ROOT", "NUGET_PACKAGES", "MSBuildExtensionsPath",
                "MSBuildSDKsPath", "MSBuildToolsPath", "MSBuildUserExtensionsPath")
        for key in keys:
            monkeypatch.delenv(key, raising=False)
        env = AsyncJobService()._build_complete_environment()
        normalized = {key.upper(): value for key, value in env.items()}
        for key in keys:
            value = normalized.get(key.upper())
            assert value is None or Path(value).is_dir(), f"Invalid generated path: {key}"

    def test_build_complete_environment_inherits_dotnet_paths(self, monkeypatch, tmp_path):
        keys = ("DOTNET_ROOT", "DOTNET_HOST_PATH", "NUGET_PACKAGES",
                "MSBuildExtensionsPath", "MSBuildSDKsPath", "MSBuildToolsPath",
                "MSBuildUserExtensionsPath")
        for key in keys:
            monkeypatch.setenv(key, str(tmp_path))
        env = AsyncJobService()._build_complete_environment()
        normalized = {key.upper(): value for key, value in env.items()}
        for key in keys:
            assert normalized.get(key.upper()) == str(tmp_path)

    def test_build_complete_environment_inherits_jupyter_dirs(self, monkeypatch):
        """Un JUPYTER_DATA_DIR hérité traverse tel quel (#1939).

        C'est ce qui rend à l'enfant async les kernelspecs de l'utilisateur :
        la valeur du serveur n'est plus remplacée par le préfixe de l'env.
        """
        monkeypatch.delenv("MCP_JUPYTER_PYTHON", raising=False)
        monkeypatch.setenv("JUPYTER_DATA_DIR", "D:/shared/jupyter-data")
        monkeypatch.setenv("JUPYTER_CONFIG_DIR", "D:/shared/jupyter-config")
        env = AsyncJobService()._build_complete_environment()
        assert env["JUPYTER_DATA_DIR"] == "D:/shared/jupyter-data"
        assert env["JUPYTER_CONFIG_DIR"] == "D:/shared/jupyter-config"

    def test_count_running_jobs(self):
        manager = AsyncJobService()

        # Add mixed jobs
        manager.jobs["1"] = ExecutionJob("1", "in", "out", status=JobStatus.RUNNING)
        manager.jobs["2"] = ExecutionJob("2", "in", "out", status=JobStatus.PENDING)
        manager.jobs["3"] = ExecutionJob("3", "in", "out", status=JobStatus.SUCCEEDED)
        manager.jobs["4"] = ExecutionJob("4", "in", "out", status=JobStatus.FAILED)

        assert manager._count_running_jobs() == 2

    def test_calculate_progress(self):
        manager = AsyncJobService()

        job_pending = ExecutionJob("1", "in", "out", status=JobStatus.PENDING)
        prog = manager._calculate_progress(job_pending)
        # PENDING has no process yet: queued, not "0 % done" (#5364).
        assert prog["percent"] is None
        assert prog["known"] is False

        job_running = ExecutionJob("2", "in", "out", status=JobStatus.RUNNING)
        prog = manager._calculate_progress(job_running)
        assert prog["percent"] is None  # #5364 : inconnu, plus 50 % inventé
        assert prog["known"] is False

        job_done = ExecutionJob("3", "in", "out", status=JobStatus.SUCCEEDED)
        prog = manager._calculate_progress(job_done)
        assert prog["percent"] == 100.0

    def test_get_progress_hint(self):
        manager = AsyncJobService()
        job = ExecutionJob("1", "in", "out")

        # No logs
        assert manager._get_progress_hint(job) is None

        # Logs with progress
        job.stdout_buffer = ["[time] Executing cell 50%"]
        assert "Executing cell" in manager._get_progress_hint(job)

        # Logs without explicit progress
        job.stdout_buffer = ["[time] Just log"]
        hint = manager._get_progress_hint(job)
        assert "Just log" in hint
