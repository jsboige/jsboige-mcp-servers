"""The papermill driver says it started before it imports papermill (#5490).

Reported on two seats: an async job expired at 120 s and not one line had
reached the capture buffers, while the direct execution (inside the server
process) worked.  On a quiet seat the first papermill line comes about 4 s
after the start -- importing papermill loads close to 2 800 modules -- and
the kernel only starts after that.  An empty log at expiry therefore means
the driver did not get through its imports, or that the interpreter ran no
Python at all; ``empty_reason`` could not tell the two apart.

The driver now writes one ASCII line to stderr before the import.  It
separates the cases in the job's own logs:

- no start line: the interpreter itself did not get that far;
- a start line and nothing after it: the import did not finish, or the
  capture stopped (``capture_threads_alive`` / ``capture_note``).

The cause on the failing seats is not settled here; it is measured there.
"""

import re
import subprocess
import threading
import time
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import MagicMock

import nbformat
import pytest

from papermill_mcp.services.async_job_service import (
    DRIVER_BOOTSTRAP,
    DRIVER_START_STAMP,
    AsyncJobService,
    ExecutionJob,
    JobStatus,
)

#: A captured line reads ``[<timestamp>] <line>``: the stamp is anchored at
#: the end, after the prefix the capture adds.
START_LINE = re.compile(
    r"\[papermill-driver\] interpreter (\d+\.\d+\.\d+) "
    r"started, importing papermill$"
)


def _one_cell_notebook(notebook_dir):
    """A one-cell notebook on the default ``python3`` kernel."""
    notebook = nbformat.v4.new_notebook(
        cells=[nbformat.v4.new_code_cell("print('driver start line')")],
        metadata={
            "kernelspec": {"name": "python3", "display_name": "Python 3", "language": "python"},
            "language_info": {"name": "python"},
        },
    )
    input_path = notebook_dir / "input.ipynb"
    nbformat.write(notebook, input_path)
    return input_path, notebook_dir / "output.ipynb"


def _wait_for_end(job):
    deadline = time.monotonic() + 75
    while job.status in (JobStatus.PENDING, JobStatus.RUNNING):
        if time.monotonic() >= deadline:
            break
        time.sleep(0.1)
    for thread in job.capture_threads:
        thread.join(timeout=2)


def test_start_line_is_written_before_the_import():
    """The order is the point: the line goes out, then papermill is loaded."""
    stamp = DRIVER_BOOTSTRAP.index(DRIVER_START_STAMP)
    assert stamp < DRIVER_BOOTSTRAP.index("runpy.run_module")
    assert stamp >= DRIVER_BOOTSTRAP.index("sys.path[:limit]")
    # ASCII only: the line never fails on a console encoding.
    DRIVER_START_STAMP.encode("ascii")


def test_real_driver_prints_the_start_line_first(tmp_path):
    """The real bootstrap, run by the interpreter the service launches."""
    service = AsyncJobService()
    try:
        interpreter = service._resolve_interpreter()
        env = service._build_complete_environment()
    finally:
        service.executor.shutdown(wait=True)
    version = subprocess.run(
        [interpreter, "-c", "import sys; print(sys.version.split()[0])"],
        capture_output=True,
        text=True,
        check=True,
    ).stdout.strip()

    done = subprocess.run(
        [interpreter, "-c", DRIVER_BOOTSTRAP, "--version"],
        cwd=str(tmp_path),
        env=env,
        capture_output=True,
        text=True,
        timeout=120,
    )

    assert done.returncode == 0, done.stderr
    assert re.search(r"\d+\.\d+\.\d+", done.stdout), done.stdout
    lines = done.stderr.splitlines()
    # The stacked launch-context change (#5490) puts the "up" line before the
    # filter; the start line is now the second one.
    assert len(lines) >= 2, done.stderr
    assert lines[0] == f"[papermill-driver] interpreter {version} up", done.stderr
    assert START_LINE.search(lines[1]), done.stderr
    assert lines[1] == (
        f"[papermill-driver] interpreter {version} started, importing papermill"
    )


def test_async_job_logs_the_start_line_then_papermill(tmp_path):
    """A real job: the start line is captured first, papermill's lines follow."""
    notebook_dir = tmp_path / "notebook"
    notebook_dir.mkdir()
    input_path, output_path = _one_cell_notebook(notebook_dir)
    service = AsyncJobService()
    try:
        result = service.start_notebook_async(
            str(input_path), str(output_path), timeout_seconds=60
        )
        job = service.jobs[result["job_id"]]
        _wait_for_end(job)
        assert job.status == JobStatus.SUCCEEDED, "\n".join(job.stderr_buffer)
        # The stacked launch-context change (#5490): "up" line first, then the
        # start line, then papermill's own lines.
        assert job.stderr_buffer[0].endswith(" up"), job.stderr_buffer
        assert START_LINE.search(job.stderr_buffer[1]), job.stderr_buffer
        assert any("Input Notebook" in line for line in job.stderr_buffer[2:])
    finally:
        service.executor.shutdown(wait=True)


@pytest.mark.asyncio
async def test_empty_log_names_the_start_line_that_did_not_arrive():
    """A job that expired without a line says the driver's own line is missing."""
    manager = AsyncJobService()
    job = ExecutionJob(
        job_id="job-empty",
        input_path="in.ipynb",
        output_path="out.ipynb",
        status=JobStatus.TIMEOUT,
    )
    job.process = MagicMock()  # Popen returned
    job.log_output = True
    manager.jobs["job-empty"] = job

    result = await manager.manage_async_job_consolidated(
        action="status", job_id="job-empty"
    )

    state = result["log_state"]
    assert state["process_started"] is True
    assert state["stdout_lines"] == 0 and state["stderr_lines"] == 0
    assert "no line captured" in state["empty_reason"]
    assert "start line" in state["empty_reason"]


@pytest.mark.asyncio
async def test_start_line_alone_is_not_an_empty_log():
    """Imports still running: one line captured, nothing reported as empty."""
    manager = AsyncJobService()
    job = ExecutionJob(
        job_id="job-importing",
        input_path="in.ipynb",
        output_path="out.ipynb",
        status=JobStatus.RUNNING,
        started_at=datetime.now(timezone.utc),
    )
    job.process = MagicMock()
    job.stderr_buffer.append(
        "[2026-12-17T20:27:24.000000+00:00] [papermill-driver] interpreter "
        "3.11.9 started, importing papermill"
    )
    release = threading.Event()
    alive_thread = threading.Thread(target=release.wait)
    alive_thread.start()
    job.capture_threads.append(alive_thread)
    manager.jobs["job-importing"] = job

    try:
        result = await manager.manage_async_job_consolidated(
            action="status", job_id="job-importing"
        )
    finally:
        release.set()
        alive_thread.join(timeout=2)

    state = result["log_state"]
    assert state["stderr_lines"] == 1
    assert state["capture_threads_alive"] == 1
    assert state["empty_reason"] is None
    assert state["capture_note"] is None


@pytest.mark.asyncio
async def test_a_dead_capture_after_the_start_line_is_named():
    """One captured line and no live capture thread: say the capture stopped."""
    manager = AsyncJobService()
    job = ExecutionJob(
        job_id="job-capture-dead",
        input_path="in.ipynb",
        output_path="out.ipynb",
        status=JobStatus.RUNNING,
        started_at=datetime.now(timezone.utc),
    )
    job.process = MagicMock()
    job.stderr_buffer.append(
        "[2026-12-17T20:27:24.000000+00:00] [papermill-driver] interpreter "
        "3.11.9 started, importing papermill"
    )
    dead_thread = threading.Thread(target=lambda: None)
    dead_thread.start()
    dead_thread.join()
    job.capture_threads.append(dead_thread)
    manager.jobs["job-capture-dead"] = job

    result = await manager.manage_async_job_consolidated(
        action="status", job_id="job-capture-dead"
    )

    state = result["log_state"]
    assert state["stderr_lines"] == 1
    assert state["capture_threads_alive"] == 0
    assert state["empty_reason"] is None
    assert "capture stopped" in state["capture_note"]
