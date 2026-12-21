"""Guards for #5364 — async Papermill job honesty.

The reported failure: an async job reached its 1200 s timeout with empty
logs, a fictitious progress, and the input notebook doubling as the output
(input == output, no atomic replace).  These tests pin the minimal fix:

- empty logs come with an explanation (capture state), honest about a job
  whose process never started; a started job says its buffers saw no line,
  and does not blame carriage-return updates — measured false: with
  ``text=True`` they arrive as line breaks and bar lines are captured (#5376);
- progress is ``None`` (unknown) unless papermill's *own* progress bar is in
  the logs, instead of the former invented 50 %/100 %; a bar the notebook
  printed is never counted as a measurement;
- a queued job (process not started) is reported ``queued``, unmeasured;
- stdout and stderr are merged in arrival order, and ``log_tail`` keeps the
  chronological end;
- an in-place run (input == output) executes to a distinct partial file and
  only replaces the target after success, so an interruption never touches
  the input notebook;
- ``log_output`` reaches the papermill command line (--log-output), which is
  what relays notebook cell output into the captured logs;
- the single ``os.replace`` that publishes an in-place result is retried
  briefly when Windows denies it because the target is held open;
- on Windows, terminating a job also terminates its descendant tree
  (``terminate()`` alone is ``TerminateProcess`` on the parent only).
"""

import os
import subprocess
import sys
import threading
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


def _papermill_bar(percent, executed, total, rate="1.85s/cell"):
    """One captured line of papermill's *own* tqdm bar, as tqdm renders it.

    papermill creates its bar with ``unit="cell", desc="Executing"``
    (papermill/engines.py); tqdm then formats
    ``Executing:  NN%|bar| n/N [elapsed<remaining,  x.xxcell/s]``
    (tqdm/std.py, format_meter).  A bar the notebook printed lacks this
    signature and must not count as a measurement.
    """
    return (
        f"[2026-12-13T18:00:00+00:00] Executing: {percent:3d}%|####      "
        f"| {executed}/{total} [00:12<00:20,  {rate}]"
    )


def _fake_papermill_success(cmd, **kwargs):
    """A papermill process that writes its output and exits 0."""
    out_arg = Path(cmd[4])
    out_path = out_arg if out_arg.is_absolute() else Path(kwargs["cwd"]) / out_arg
    out_path.write_text(
        '{"cells": [], "metadata": {}, "nbformat": 4, "nbformat_minor": 5}',
        encoding="utf-8",
    )
    proc = MagicMock()
    proc.pid = 987654323
    proc.poll.return_value = 0
    proc.wait.return_value = 0
    proc.stdout.readline.return_value = ""
    proc.stderr.readline.return_value = ""
    return proc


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
    job = _running_job()
    job.process = MagicMock()  # the papermill process did start
    job.log_output = False  # the --log-output advice applies to this job
    manager.jobs["job-running"] = job

    result = await manager.manage_async_job_consolidated(
        action="status", job_id="job-running"
    )

    state = result["log_state"]
    assert state["stdout_lines"] == 0
    assert state["stderr_lines"] == 0
    assert state["process_started"] is True
    # A started job says what is measured: no line reached the buffers.
    # It no longer blames carriage returns (#5376: they are captured).
    assert "log_output" in state["empty_reason"]
    assert "no line captured" in state["empty_reason"]
    assert "readline()" not in state["empty_reason"]


@pytest.mark.asyncio
async def test_empty_reason_does_not_advise_log_output_when_it_is_already_on():
    """A job already started with log_output=True gets no such advice (#5364)."""
    manager = AsyncJobService()
    job = _running_job()
    job.process = MagicMock()
    job.log_output = True
    manager.jobs["job-running"] = job

    result = await manager.manage_async_job_consolidated(
        action="status", job_id="job-running"
    )

    reason = result["log_state"]["empty_reason"]
    assert "no line captured" in reason
    assert "readline()" not in reason
    assert "--log-output" not in reason
    assert "log_output=True" not in reason


@pytest.mark.asyncio
@pytest.mark.parametrize("log_output", [True, False])
async def test_empty_reason_is_honest_when_the_process_never_started(log_output):
    """The interpreter is missing or the job was cancelled while queued.

    ``process_started`` is False, so the reason must say nothing ever ran —
    not blame carriage-return progress updates or advise --log-output.
    """
    manager = AsyncJobService()
    job = ExecutionJob(
        job_id="job-never-started",
        input_path="in.ipynb",
        output_path="out.ipynb",
        status=JobStatus.FAILED,
        log_output=log_output,
        error_message="[WinError 2] The system cannot find the file specified",
    )
    manager.jobs["job-never-started"] = job

    result = await manager.manage_async_job_consolidated(
        action="status", job_id="job-never-started"
    )

    state = result["log_state"]
    assert state["process_started"] is False
    assert "never started" in state["empty_reason"]
    assert "--log-output" not in state["empty_reason"]
    assert "readline()" not in state["empty_reason"]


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
    job.process = MagicMock()
    job.stderr_buffer = [_papermill_bar(37, 37, 100, rate="3.1cell/s")]
    manager.jobs["job-running"] = job

    result = await manager.manage_async_job_consolidated(
        action="status", job_id="job-running"
    )

    progress = result["progress"]
    assert progress["known"] is True
    assert progress["percent"] == 37.0
    assert progress["cells_executed"] == 37
    assert progress["cells_total"] == 100


@pytest.mark.asyncio
async def test_progress_ignores_the_notebooks_own_progress_bar():
    """A bar the notebook printed is not a measurement (#5364).

    ``--log-output`` is on by default: a cell loop writing tqdm updates to
    stderr reaches the captured buffer.  Before, the last ``NN%|`` line won
    and the caller was told 28 % of a 40-iteration loop was the notebook
    progress (a 1/40 cell count reported as ``known: true``).
    """
    manager = AsyncJobService()
    job = _running_job()
    job.process = MagicMock()
    job.stderr_buffer = [
        "[2026-12-13T18:00:01+00:00] cell 1 begin",
        "[2026-12-13T18:00:02+00:00]  28%|##############      "
        "| 28/40 [00:02<00:03, 12.3it/s]",
        "[2026-12-13T18:00:03+00:00]  40%|####################"
        "| 40/40 [00:03<00:00, 12.3it/s]",
    ]
    manager.jobs["job-running"] = job

    result = await manager.manage_async_job_consolidated(
        action="status", job_id="job-running"
    )

    assert result["progress"] == {
        "cells_total": None,
        "cells_executed": None,
        "percent": None,
        "known": False,
    }


@pytest.mark.asyncio
async def test_progress_ignores_notebook_text_that_looks_like_a_bar():
    """A markdown/printed line carrying ``95%|`` is not papermill's bar."""
    manager = AsyncJobService()
    job = _running_job()
    job.process = MagicMock()
    job.stdout_buffer = [
        "[2026-12-13T18:00:01+00:00] | model | bert-base | 95%| fine-tuning |",
        "[2026-12-13T18:00:02+00:00] CPU: 87% busy",
    ]
    manager.jobs["job-running"] = job

    result = await manager.manage_async_job_consolidated(
        action="status", job_id="job-running"
    )

    assert result["progress"]["known"] is False
    assert result["progress"]["percent"] is None


@pytest.mark.asyncio
async def test_progress_prefers_stderr_over_stdout():
    """The docstring says stderr first; the code used to read stdout first."""
    manager = AsyncJobService()
    job = _running_job()
    job.process = MagicMock()
    job.stdout_buffer = [_papermill_bar(10, 10, 100)]
    job.stderr_buffer = [_papermill_bar(37, 37, 100)]
    manager.jobs["job-running"] = job

    result = await manager.manage_async_job_consolidated(
        action="status", job_id="job-running"
    )

    progress = result["progress"]
    assert progress["percent"] == 37.0
    assert progress["cells_executed"] == 37
    assert progress["cells_total"] == 100


@pytest.mark.asyncio
async def test_progress_takes_the_last_state_of_a_carriage_return_line():
    """A line joined by ``\\r`` updates must yield its last state, not its first."""
    manager = AsyncJobService()
    job = _running_job()
    job.process = MagicMock()
    job.stderr_buffer = [
        "[2026-12-13T18:00:00+00:00] Executing:   0%|          "
        "| 0/100 [00:00<?, ?cell/s]\rExecuting:  42%|####      "
        "| 42/100 [00:12<00:20,  3.1cell/s]"
    ]
    manager.jobs["job-running"] = job

    result = await manager.manage_async_job_consolidated(
        action="status", job_id="job-running"
    )

    progress = result["progress"]
    assert progress["percent"] == 42.0
    assert progress["cells_executed"] == 42
    assert progress["cells_total"] == 100


@pytest.mark.asyncio
async def test_a_queued_job_is_not_reported_as_running_or_measured():
    """A job whose process has not started has no measurement (#5364)."""
    manager = AsyncJobService()
    manager.jobs["job-queued"] = ExecutionJob(
        job_id="job-queued",
        input_path="in.ipynb",
        output_path="out.ipynb",
        status=JobStatus.PENDING,
    )

    result = await manager.manage_async_job_consolidated(
        action="status", job_id="job-queued"
    )

    assert result["status"] == "queued"
    assert result["progress"] == {
        "cells_total": None,
        "cells_executed": None,
        "percent": None,
        "known": False,
    }
    state = result["log_state"]
    assert state["process_started"] is False
    assert "queued" in state["empty_reason"]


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
    # The job's command is the first Popen call: the stop witnesses of
    # #5490 go through the same patched Popen after the stop, and the
    # stand-in above does not know their argv.
    assert Path(mock_popen.call_args_list[0][0][0][4]) != Path(notebook.name)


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
# A completed in-place run survives a briefly held target
# ---------------------------------------------------------------------------


def test_in_place_replace_is_retried_when_windows_denies_it(temp_dir):
    """A sync client holding the target for a few ms must not fail the run.

    Windows denies ``os.replace`` while another process holds the target
    open (PermissionError: WinError 5/32).  The replace is retried with a
    short bounded backoff, still under the job lock; the input is never
    touched.
    """
    manager = AsyncJobService()
    notebook = temp_dir / "nb.ipynb"
    notebook.write_bytes(NOTEBOOK_BYTES)
    real_replace = os.replace
    attempts = []

    def flaky_replace(src, dst):
        attempts.append(dst)
        if len(attempts) < 3:
            raise PermissionError(13, "Permission denied", str(dst))
        return real_replace(src, dst)

    job = ExecutionJob(
        job_id="job-retry",
        input_path=str(notebook),
        output_path=str(notebook),
        timeout_seconds=5,
    )

    with patch(
        "papermill_mcp.services.async_job_service.os.replace",
        side_effect=flaky_replace,
    ), patch(
        "papermill_mcp.services.async_job_service._REPLACE_RETRY_DELAYS",
        (0, 0, 0, 0),
    ), patch(
        "subprocess.Popen", side_effect=_fake_papermill_success
    ):
        manager._execute_job(job, None, None)

    assert job.status == JobStatus.SUCCEEDED
    assert len(attempts) == 3  # two denials, then the third attempt lands
    assert notebook.read_text(encoding="utf-8") == (
        '{"cells": [], "metadata": {}, "nbformat": 4, "nbformat_minor": 5}'
    )
    assert job.partial_output_path is None


def test_replace_failure_after_the_bounded_retries_stays_failed_with_the_partial(
    temp_dir,
):
    """If the target stays denied, the honest reporting stays (failed + partial)."""
    manager = AsyncJobService()
    notebook = temp_dir / "nb.ipynb"
    notebook.write_bytes(NOTEBOOK_BYTES)
    attempts = []

    def always_denied(src, dst):
        attempts.append(dst)
        raise PermissionError(13, "Permission denied", str(dst))

    job = ExecutionJob(
        job_id="job-denied",
        input_path=str(notebook),
        output_path=str(notebook),
        timeout_seconds=5,
    )

    with patch(
        "papermill_mcp.services.async_job_service.os.replace",
        side_effect=always_denied,
    ), patch(
        "papermill_mcp.services.async_job_service._REPLACE_RETRY_DELAYS", (0, 0)
    ), patch(
        "subprocess.Popen", side_effect=_fake_papermill_success
    ):
        manager._execute_job(job, None, None)

    assert job.status == JobStatus.FAILED
    assert "Permission denied" in job.error_message
    assert len(attempts) == 3  # one attempt plus the two bounded retries
    assert notebook.read_bytes() == NOTEBOOK_BYTES  # the input is untouched
    assert job.partial_output_path is not None
    assert Path(job.partial_output_path).exists()


@pytest.mark.skipif(
    sys.platform != "win32",
    reason="Windows file-sharing semantics: an open handle blocks os.replace",
)
def test_in_place_success_when_the_target_is_briefly_held_open(temp_dir):
    """The reported real case: the target is held open at completion."""
    manager = AsyncJobService()
    notebook = temp_dir / "nb.ipynb"
    notebook.write_bytes(NOTEBOOK_BYTES)

    holding = threading.Event()
    release = threading.Event()

    def hold_target():
        with open(notebook, "rb") as handle:
            handle.read(1)
            holding.set()
            release.wait(10)

    holder = threading.Thread(target=hold_target, daemon=True)
    holder.start()
    assert holding.wait(10)
    timer = threading.Timer(0.4, release.set)
    timer.start()
    try:
        job = ExecutionJob(
            job_id="job-held",
            input_path=str(notebook),
            output_path=str(notebook),
            timeout_seconds=5,
        )
        with patch("subprocess.Popen", side_effect=_fake_papermill_success):
            manager._execute_job(job, None, None)
    finally:
        release.set()
        timer.cancel()
        holder.join(10)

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
        # Liveness by pid after the kill: nothing of the tree is left alive
        # (ParentProcessId was asserted once, above, before the kill).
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