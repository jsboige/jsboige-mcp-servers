"""Guards for #5364 — async Papermill job honesty.

The reported failure: an async job reached its 1200 s timeout with empty
logs, a fictitious progress, and the input notebook doubling as the output
(input == output, no atomic replace).  These tests pin the minimal fix:

- empty logs come with an explanation (capture state, and *why* nothing is
  readable: papermill's --progress-bar writes carriage-return updates that
  ``readline()`` never surfaces);
- progress is ``None`` (unknown) unless the logs carry evidence, instead of
  the former invented 50 %/100 %;
- stdout and stderr are merged in arrival order, and ``log_tail`` keeps the
  chronological end;
- an in-place run (input == output) executes to a distinct partial file and
  only replaces the target after success, so an interruption never touches
  the input notebook;
- ``log_output`` reaches the papermill command line (--log-output), which is
  what relays notebook cell output into the captured logs;
- on Windows, terminating a job also terminates its descendant tree
  (``terminate()`` alone is ``TerminateProcess`` on the parent only).
"""

import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import MagicMock, patch

import pytest

from papermill_mcp.services.async_job_service import (
    AsyncJobService,
    ExecutionJob,
    JobStatus,
)

NOTEBOOK_BYTES = (
    b'{"cells": [{"cell_type": "code", "execution_count": 1, "metadata": {},'
    b' "outputs": [{"name": "stdout", "output_type": "stream", "text": "old"}],'
    b' "source": "print(1)"}], "metadata": {}, "nbformat": 4, "nbformat_minor": 5}'
)

# Le garde d'arbre doit lancer un VRAI processus. Un module voisin hors
# sélection CI (tests/test_robustness.py::test_high_concurrency_stress) entre
# et sort de `patch("subprocess.Popen")` depuis plusieurs threads — le défaut
# #4481 W2 — et peut laisser un MagicMock dans subprocess.Popen pour le reste
# de la session. On capture donc le vrai Popen à l'import (collecte, avant
# tout test).
_REAL_POPEN = subprocess.Popen


def _running_job(job_id="job-running", **kwargs):
    return ExecutionJob(
        job_id=job_id,
        input_path="in.ipynb",
        output_path="out.ipynb",
        status=JobStatus.RUNNING,
        started_at=datetime.now(timezone.utc),
        **kwargs,
    )


def _fake_papermill_writing_output_then_timeout(cmd, **kwargs):
    """Emulate what papermill does at ``notebook_start``: it saves the output
    notebook right away (``papermill/execute.py``), through ``open(..., 'w')``
    — not an atomic replace.  With input == output, that write lands on the
    input notebook whenever the command targets the final path."""
    out_arg = Path(cmd[4])
    out_path = out_arg if out_arg.is_absolute() else Path(kwargs["cwd"]) / out_arg
    out_path.write_text(
        '{"cells": [], "metadata": {}, "nbformat": 4, "nbformat_minor": 5}',
        encoding="utf-8",
    )
    proc = MagicMock()
    proc.pid = 987654321
    proc.poll.return_value = None
    proc.wait.side_effect = [
        subprocess.TimeoutExpired(cmd="papermill", timeout=5),
        0,
    ]
    proc.stdout.readline.return_value = ""
    proc.stderr.readline.return_value = ""
    return proc


# ---------------------------------------------------------------------------
# Empty logs are explained
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_status_explains_empty_logs():
    manager = AsyncJobService()
    manager.jobs["job-running"] = _running_job()

    result = await manager.manage_async_job_consolidated(
        action="status", job_id="job-running"
    )

    state = result["log_state"]
    assert state["stdout_lines"] == 0
    assert state["stderr_lines"] == 0
    assert state["process_started"] is False
    # The explanation names the actual trap: --progress-bar + readline().
    assert "log_output" in state["empty_reason"]
    assert "readline()" in state["empty_reason"]


# ---------------------------------------------------------------------------
# Progress is honest
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_progress_unknown_while_running_without_evidence():
    manager = AsyncJobService()
    manager.jobs["job-running"] = _running_job()

    result = await manager.manage_async_job_consolidated(
        action="status", job_id="job-running"
    )

    progress = result["progress"]
    assert progress["known"] is False
    assert progress["percent"] is None
    assert progress["cells_executed"] is None
    assert progress["cells_total"] is None


@pytest.mark.asyncio
async def test_progress_unknown_after_failure():
    manager = AsyncJobService()
    job = ExecutionJob(
        job_id="job-failed",
        input_path="in.ipynb",
        output_path="out.ipynb",
        status=JobStatus.FAILED,
        started_at=datetime.now(timezone.utc),
        ended_at=datetime.now(timezone.utc),
        return_code=1,
    )
    manager.jobs["job-failed"] = job

    result = await manager.manage_async_job_consolidated(
        action="status", job_id="job-failed"
    )

    # A failed job never executed the whole notebook: 100 % was invented.
    assert result["progress"]["known"] is False
    assert result["progress"]["percent"] is None


@pytest.mark.asyncio
async def test_progress_parsed_from_papermill_progress_bar():
    manager = AsyncJobService()
    job = _running_job()
    job.stderr_buffer = [
        "[2026-12-13T18:00:00]  37%|████      | 37/100 [00:12<00:20, 3.1cell/s]"
    ]
    manager.jobs["job-running"] = job

    result = await manager.manage_async_job_consolidated(
        action="status", job_id="job-running"
    )

    progress = result["progress"]
    assert progress["known"] is True
    assert progress["percent"] == 37.0
    assert progress["cells_executed"] == 37
    assert progress["cells_total"] == 100


# ---------------------------------------------------------------------------
# Chronological merge and tail
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_logs_are_merged_in_arrival_order():
    manager = AsyncJobService()
    job = _running_job()
    # Buffers stay per-stream for the paginated legacy API; log_entries is the
    # single arrival-ordered record the consolidated API must serve.
    job.stdout_buffer = ["[t1] out-1", "[t3] out-2"]
    job.stderr_buffer = ["[t2] err-1"]
    job.log_entries = [
        ("stderr", "[t2] err-1"),
        ("stdout", "[t1] out-1"),
        ("stdout", "[t3] out-2"),
    ]
    manager.jobs["job-running"] = job

    result = await manager.manage_async_job_consolidated(
        action="logs", job_id="job-running"
    )

    assert result["logs"] == ["[t2] err-1", "[t1] out-1", "[t3] out-2"]


@pytest.mark.asyncio
async def test_log_tail_returns_the_chronological_end():
    manager = AsyncJobService()
    job = _running_job()
    job.stdout_buffer = ["[t1] out-1", "[t3] out-2"]
    job.stderr_buffer = ["[t2] err-1"]
    job.log_entries = [
        ("stderr", "[t2] err-1"),
        ("stdout", "[t1] out-1"),
        ("stdout", "[t3] out-2"),
    ]
    manager.jobs["job-running"] = job

    result = await manager.manage_async_job_consolidated(
        action="logs", job_id="job-running", log_tail=2
    )

    assert result["logs"] == ["[t1] out-1", "[t3] out-2"]
    assert result["total_lines"] == 3
    assert result["returned_lines"] == 2


# ---------------------------------------------------------------------------
# input == output: the input must survive an interruption
# ---------------------------------------------------------------------------


def test_input_notebook_preserved_when_in_place_job_times_out(temp_dir):
    manager = AsyncJobService()
    notebook = temp_dir / "nb.ipynb"
    notebook.write_bytes(NOTEBOOK_BYTES)

    job = ExecutionJob(
        job_id="job-inplace",
        input_path=str(notebook),
        output_path=str(notebook),  # input == output, as reported
        timeout_seconds=5,
    )

    with patch(
        "subprocess.Popen", side_effect=_fake_papermill_writing_output_then_timeout
    ) as mock_popen:
        manager._execute_job(job, None, None)

    assert job.status == JobStatus.TIMEOUT
    # The input notebook is byte-for-byte what it was before the run.
    assert notebook.read_bytes() == NOTEBOOK_BYTES
    # The interrupted run targeted a distinct partial file, kept aside for
    # diagnosis (explicit partial-result policy) and never the final target.
    assert job.partial_output_path is not None
    assert Path(job.partial_output_path) != notebook
    assert Path(job.partial_output_path).exists()
    assert Path(mock_popen.call_args[0][0][4]) != Path(notebook.name)


def test_in_place_success_still_replaces_the_target(temp_dir):
    manager = AsyncJobService()
    notebook = temp_dir / "nb.ipynb"
    notebook.write_bytes(NOTEBOOK_BYTES)

    def fake_success(cmd, **kwargs):
        out_arg = Path(cmd[4])
        out_path = out_arg if out_arg.is_absolute() else Path(kwargs["cwd"]) / out_arg
        out_path.write_text(
            '{"cells": [], "metadata": {}, "nbformat": 4, "nbformat_minor": 5}',
            encoding="utf-8",
        )
        proc = MagicMock()
        proc.pid = 987654322
        proc.poll.return_value = 0
        proc.wait.return_value = 0
        proc.stdout.readline.return_value = ""
        proc.stderr.readline.return_value = ""
        return proc

    job = ExecutionJob(
        job_id="job-inplace-ok",
        input_path=str(notebook),
        output_path=str(notebook),
        timeout_seconds=5,
    )

    with patch("subprocess.Popen", side_effect=fake_success):
        manager._execute_job(job, None, None)

    assert job.status == JobStatus.SUCCEEDED
    assert notebook.read_text(encoding="utf-8") == (
        '{"cells": [], "metadata": {}, "nbformat": 4, "nbformat_minor": 5}'
    )
    assert job.partial_output_path is None


# ---------------------------------------------------------------------------
# log_output reaches the papermill command line
# ---------------------------------------------------------------------------


def test_execute_job_passes_log_output_flag(isolated_execution_manager, temp_dir):
    manager, mock_process, mock_popen = isolated_execution_manager
    mock_process.wait.return_value = 0
    Path(temp_dir / "out.ipynb").touch()

    job = ExecutionJob(
        job_id="job-log-output",
        input_path=str(temp_dir / "in.ipynb"),
        output_path=str(temp_dir / "out.ipynb"),
        timeout_seconds=10,
        log_output=True,
    )
    manager._execute_job(job, None, None)

    cmd = mock_popen.call_args[0][0]
    assert "--log-output" in cmd


def test_execute_job_omits_log_output_flag_when_disabled(
    isolated_execution_manager, temp_dir
):
    manager, mock_process, mock_popen = isolated_execution_manager
    mock_process.wait.return_value = 0
    Path(temp_dir / "out.ipynb").touch()

    job = ExecutionJob(
        job_id="job-no-log-output",
        input_path=str(temp_dir / "in.ipynb"),
        output_path=str(temp_dir / "out.ipynb"),
        timeout_seconds=10,
        log_output=False,
    )
    manager._execute_job(job, None, None)

    assert "--log-output" not in mock_popen.call_args[0][0]


@pytest.mark.asyncio
async def test_consolidated_execute_forwards_log_output_to_the_async_job(
    tmp_path, monkeypatch
):
    """execute_notebook(mode="async") porte log_output jusqu'au job (#5364).

    Avant : l'option était acceptée par l'API consolidée mais n'atteignait
    que le chemin synchrone ; le job async tournait avec le défaut papermill
    (aucune sortie de cellule relayée).
    """
    from papermill_mcp.services import notebook_service_consolidated as consolidated

    notebook = tmp_path / "nb.ipynb"
    notebook.write_bytes(NOTEBOOK_BYTES)
    service = MagicMock()
    service.resolve_path.side_effect = lambda p: str(p)
    start_async = MagicMock(
        return_value={"success": True, "job_id": "job-fwd", "timeout_seconds": 120}
    )
    job_service = MagicMock()
    job_service.start_notebook_async = start_async
    monkeypatch.setattr(
        consolidated, "get_async_job_service", lambda: job_service
    )

    result = await consolidated.ExecuteNotebookConsolidated(service).execute_notebook(
        input_path=str(notebook),
        output_path=str(tmp_path / "out.ipynb"),
        mode="async",
        log_output=False,
    )

    assert result["status"] == "submitted"
    assert start_async.call_args.kwargs["log_output"] is False


# ---------------------------------------------------------------------------
# Windows: the descendant tree dies with the job
# ---------------------------------------------------------------------------


@pytest.mark.skipif(
    sys.platform != "win32",
    reason="real Windows process-tree guard (#5364 acceptance criterion)",
)
def test_terminate_job_kills_the_descendant_tree():
    psutil = pytest.importorskip("psutil")

    def alive(pid):
        try:
            return psutil.Process(pid).is_running()
        except psutil.NoSuchProcess:
            return False

    # On a venv seat sys.executable is a redirector: the real interpreter is
    # itself a child, so the tree is redirector -> interpreter -> sleeper.
    parent_code = (
        "import subprocess, sys, time;"
        "child = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(120)']);"
        "print(child.pid, flush=True);"
        "time.sleep(120)"
    )
    process = _REAL_POPEN(
        [sys.executable, "-c", parent_code],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    tree_pids = []
    try:
        child_pid = int(process.stdout.readline().strip())
        tree_pids = [p.pid for p in psutil.Process(process.pid).children(recursive=True)]
        assert child_pid in tree_pids
        # ParentProcessId, measured before the kill: the sleeper's parent is
        # the job process or one of its descendants.
        assert psutil.Process(child_pid).ppid() in [process.pid] + tree_pids
        assert alive(child_pid)

        job = ExecutionJob(
            job_id="job-tree",
            input_path="in.ipynb",
            output_path="out.ipynb",
            status=JobStatus.RUNNING,
            started_at=datetime.now(timezone.utc),
            process=process,
        )
        AsyncJobService()._terminate_job(job, JobStatus.CANCELED, "tree guard")

        whole_tree = [process.pid] + tree_pids
        deadline = time.time() + 10
        while time.time() < deadline and any(alive(pid) for pid in whole_tree):
            time.sleep(0.1)

        assert job.status == JobStatus.CANCELED
        assert process.poll() is not None
        # ParentProcessId, measured after the kill: nothing of the tree is left.
        assert not alive(child_pid)
        assert not any(alive(pid) for pid in tree_pids)
    finally:
        # Never leave sleepers on the seat when the guard is red.
        for pid in reversed(tree_pids):
            try:
                if alive(pid):
                    psutil.Process(pid).kill()
            except Exception:
                pass
        if process.poll() is None:
            process.kill()