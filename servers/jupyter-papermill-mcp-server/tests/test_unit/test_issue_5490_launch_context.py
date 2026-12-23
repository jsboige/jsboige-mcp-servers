"""The job record carries the driver's launch context (#5490).

An async job on three seats expired (120 s and 600 s) with an empty log while
the direct execution worked.  The measurements the seats returned narrowed
the question without settling it: the child process was alive, its CPU time
did not move between two samples, and the interpreter started from the same
executable that imports papermill in 1.3 s from a shell.  A reading of zero
user time is a sampled reading (one tick is 15.625 ms): it does not prove on
its own which phase the child stopped in.

What the record was missing, it now carries:

- three phases written by the driver itself: ``up`` (first statement of the
  ``-c`` program, before the path filter), ``started, importing papermill``
  (after the filter), and papermill's first line -- ``log_state.driver_phase``
  reads them as ``not-up`` / ``path-filter`` / ``importing`` / ``papermill``;
- what the launch received: resolved interpreter, working folder (the
  notebook's folder by default), pid, argv with the driver code and the
  parameter values masked, stdin (closed, see
  ``test_issue_5490_child_stdin.py``), creation flags (none), the number of
  environment variables and ``PYTHONPATH`` -- never the other values;
- a CPU/threads snapshot of the child taken just before it is stopped, with
  its share of CPU over the job's duration.

The cause was the inherited stdin (``test_issue_5490_child_stdin.py``); the
record still says where the next empty job stopped.
"""

import json
import re
import subprocess
import sys
import threading
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock

import nbformat
import pytest

from papermill_mcp.services import async_job_service as service_module
from papermill_mcp.services.async_job_service import (
    DRIVER_BOOTSTRAP,
    DRIVER_PATH_FILTER,
    DRIVER_START_STAMP,
    DRIVER_UP_STAMP,
    AsyncJobService,
    ExecutionJob,
    JobStatus,
)

#: A captured line reads ``[<timestamp>] <line>``: the stamps are anchored at
#: the end, after the prefix the capture adds.
UP_LINE = re.compile(r"\[papermill-driver\] interpreter (\d+\.\d+\.\d+) up$")
START_LINE = re.compile(
    r"\[papermill-driver\] interpreter (\d+\.\d+\.\d+) "
    r"started, importing papermill$"
)


def _one_cell_notebook(notebook_dir):
    """A one-cell notebook on the default ``python3`` kernel."""
    notebook = nbformat.v4.new_notebook(
        cells=[nbformat.v4.new_code_cell("print('driver launch context')")],
        metadata={
            "kernelspec": {"name": "python3", "display_name": "Python 3", "language": "python"},
            "language_info": {"name": "python"},
        },
    )
    input_path = notebook_dir / "input.ipynb"
    nbformat.write(notebook, input_path)
    return input_path, notebook_dir / "output.ipynb"


def _wait_for_end(job, deadline_s=75):
    deadline = time.monotonic() + deadline_s
    while job.status in (JobStatus.PENDING, JobStatus.RUNNING):
        if time.monotonic() >= deadline:
            break
        time.sleep(0.1)
    for thread in job.capture_threads:
        thread.join(timeout=2)


def test_up_line_is_the_first_statement_before_the_filter():
    """The up line goes out before the filter opens any path, then the start line."""
    up = DRIVER_BOOTSTRAP.index(DRIVER_UP_STAMP)
    filter_at = DRIVER_BOOTSTRAP.index("sys.path[:limit]")
    start = DRIVER_BOOTSTRAP.index(DRIVER_START_STAMP)
    assert up == 0 or DRIVER_BOOTSTRAP.startswith(DRIVER_UP_STAMP)
    assert up < filter_at < start < DRIVER_BOOTSTRAP.index("runpy.run_module")
    # It is the first program: it imports sys itself, and stays ASCII.
    assert DRIVER_UP_STAMP.startswith("import sys; ")
    DRIVER_UP_STAMP.encode("ascii")


def test_real_driver_prints_up_then_start_line(tmp_path):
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
    lines = done.stderr.splitlines()
    assert len(lines) >= 2, done.stderr
    assert lines[0] == f"[papermill-driver] interpreter {version} up", done.stderr
    assert lines[1] == (
        f"[papermill-driver] interpreter {version} started, importing papermill"
    ), done.stderr


@pytest.mark.asyncio
async def test_async_job_records_launch_context_and_phase(tmp_path):
    """A real job: its record carries the launch and the driver reached papermill."""
    notebook_dir = tmp_path / "notebook"
    notebook_dir.mkdir()
    input_path, output_path = _one_cell_notebook(notebook_dir)
    service = AsyncJobService()
    try:
        result = service.start_notebook_async(
            str(input_path),
            str(output_path),
            parameters={"seed": "s3cret-value"},
            timeout_seconds=60,
        )
        job = service.jobs[result["job_id"]]
        _wait_for_end(job)
        assert job.status == JobStatus.SUCCEEDED, "\n".join(job.stderr_buffer)
        status = await service.manage_async_job_consolidated(
            action="status", job_id=result["job_id"]
        )
    finally:
        service.executor.shutdown(wait=True)

    launch = status["launch"]
    assert launch["interpreter"], launch
    assert Path(launch["cwd"]) == notebook_dir.resolve(), launch
    assert launch["pid"] == job.process.pid, launch
    assert launch["creationflags"] == 0
    assert launch["stdin"] == "devnull"
    assert launch["env_var_count"] > 0
    assert launch["host_python"] == sys.version.split()[0]
    # The driver code and the parameter value are masked; the option is not.
    assert "<DRIVER_BOOTSTRAP>" in launch["argv"]
    assert DRIVER_PATH_FILTER not in json.dumps(launch)
    assert "-p" in launch["argv"] and "seed" in launch["argv"]
    assert "s3cret-value" not in json.dumps(launch)
    # The three phases were seen in this job's own stderr.
    assert UP_LINE.search(job.stderr_buffer[0]), job.stderr_buffer
    assert START_LINE.search(job.stderr_buffer[1]), job.stderr_buffer
    assert status["log_state"]["driver_phase"] == "papermill"
    # A successful job still receives a snapshot when it is not stopped early.
    assert status["stop_snapshot"] is None or status["stop_snapshot"]["threads"] >= 1


def _synthetic_job(*lines, process=True):
    job = ExecutionJob(
        job_id="job-phase",
        input_path="in.ipynb",
        output_path="out.ipynb",
        status=JobStatus.TIMEOUT,
    )
    if process:
        job.process = MagicMock()
    job.stderr_buffer = list(lines)
    return job


def test_driver_phase_reads_the_marks():
    """Each pair of marks names one stop: none, filter, import, papermill."""
    service = AsyncJobService()
    try:
        assert service._driver_phase(_synthetic_job(process=False)) is None
        assert service._driver_phase(_synthetic_job()) == "not-up"
        assert (
            service._driver_phase(
                _synthetic_job("[2026-12-18T07:00:00+00:00] [papermill-driver] interpreter 3.13.2 up")
            )
            == "path-filter"
        )
        both = [
            "[2026-12-18T07:00:00+00:00] [papermill-driver] interpreter 3.13.2 up",
            "[2026-12-18T07:00:01+00:00] [papermill-driver] interpreter 3.13.2 started, importing papermill",
        ]
        assert service._driver_phase(_synthetic_job(*both)) == "importing"
        assert (
            service._driver_phase(
                _synthetic_job(*both, "[2026-12-18T07:00:05+00:00] Input Notebook: input.ipynb")
            )
            == "papermill"
        )
    finally:
        service.executor.shutdown(wait=True)


@pytest.mark.asyncio
async def test_dead_capture_after_the_up_line_is_named_by_both_readings():
    """The up line is the first one, so the capture can stop before the start line.

    #2242 names a stopped capture after its start line. Here the last mark
    read is the up line: the phase says ``path-filter``, the capture note says
    the log may be incomplete. Either reading alone would blame the filter.
    """
    manager = AsyncJobService()
    job = ExecutionJob(
        job_id="job-capture-dead-up",
        input_path="in.ipynb",
        output_path="out.ipynb",
        status=JobStatus.TIMEOUT,
        started_at=datetime.now(timezone.utc),
    )
    job.process = MagicMock()
    job.stderr_buffer.append(
        "[2026-12-18T07:00:00+00:00] [papermill-driver] interpreter 3.13.2 up"
    )
    dead_thread = threading.Thread(target=lambda: None)
    dead_thread.start()
    dead_thread.join()
    job.capture_threads.append(dead_thread)
    manager.jobs["job-capture-dead-up"] = job
    try:
        result = await manager.manage_async_job_consolidated(
            action="status", job_id="job-capture-dead-up"
        )
    finally:
        manager.executor.shutdown(wait=True)

    state = result["log_state"]
    assert state["stderr_lines"] == 1
    assert state["driver_phase"] == "path-filter"
    assert state["capture_threads_alive"] == 0
    assert state["empty_reason"] is None
    assert "capture stopped" in state["capture_note"]


@pytest.mark.asyncio
async def test_empty_log_names_the_phase_and_the_start_lines():
    """A started job with no line carries the phase ``not-up``."""
    manager = AsyncJobService()
    job = ExecutionJob(
        job_id="job-empty",
        input_path="in.ipynb",
        output_path="out.ipynb",
        status=JobStatus.TIMEOUT,
    )
    job.process = MagicMock()
    manager.jobs["job-empty"] = job
    try:
        result = await manager.manage_async_job_consolidated(
            action="status", job_id="job-empty"
        )
    finally:
        manager.executor.shutdown(wait=True)

    state = result["log_state"]
    assert state["driver_phase"] == "not-up"
    assert "start line" in state["empty_reason"]
    assert result["launch"] == {}
    assert result["stop_snapshot"] is None


def test_stop_snapshot_of_a_waiting_child_reads_waiting(tmp_path):
    """A child that sleeps uses no CPU: the snapshot says it was waiting."""
    process = subprocess.Popen(
        [sys.executable, "-c", "import time; time.sleep(20)"],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    service = AsyncJobService()
    try:
        job = ExecutionJob(
            job_id="job-waiting",
            input_path=str(tmp_path / "in.ipynb"),
            output_path=str(tmp_path / "out.ipynb"),
            status=JobStatus.RUNNING,
            started_at=datetime.now(timezone.utc) - timedelta(seconds=2),
        )
        job.process = process
        snapshot = service._process_snapshot(job)
        assert snapshot is not None
        assert snapshot["cpu_user_s"] >= 0 and snapshot["cpu_system_s"] >= 0
        assert snapshot["threads"] >= 1
        assert snapshot["cpu_user_s"] + snapshot["cpu_system_s"] < 0.25
        assert "waiting" in snapshot["reading"]
        assert snapshot["cpu_share"] < 0.125
        assert service._process_snapshot(
            ExecutionJob(job_id="job-none", input_path="a", output_path="b")
        ) is None
    finally:
        process.kill()
        process.wait()
        service.executor.shutdown(wait=True)


@pytest.mark.asyncio
async def test_timeout_job_records_stop_snapshot_and_phase(tmp_path, monkeypatch):
    """A stalled driver: TIMEOUT, empty log, snapshot and phase on the record."""
    notebook_dir = tmp_path / "notebook"
    notebook_dir.mkdir()
    input_path, output_path = _one_cell_notebook(notebook_dir)
    # The driver never prints: the child blocks before its first statement.
    monkeypatch.setattr(service_module, "DRIVER_BOOTSTRAP", "import time; time.sleep(30)")
    service = AsyncJobService()
    try:
        result = service.start_notebook_async(
            str(input_path), str(output_path), timeout_seconds=1
        )
        job = service.jobs[result["job_id"]]
        _wait_for_end(job, deadline_s=30)
        assert job.status == JobStatus.TIMEOUT
        status = await service.manage_async_job_consolidated(
            action="status", job_id=job.job_id
        )
    finally:
        service.executor.shutdown(wait=True)

    state = status["log_state"]
    assert state["stdout_lines"] == 0 and state["stderr_lines"] == 0
    assert state["driver_phase"] == "not-up"
    assert "start line" in state["empty_reason"]
    snapshot = status["stop_snapshot"]
    assert snapshot is not None, "the snapshot is taken before the child is stopped"
    assert snapshot["cpu_user_s"] + snapshot["cpu_system_s"] < 0.25
    assert "waiting" in snapshot["reading"]
    assert snapshot["threads"] >= 1
    assert status["launch"]["argv"][2] == "<DRIVER_BOOTSTRAP>"


def test_a_stop_snapshot_that_cannot_be_computed_does_not_stop_the_termination(
    monkeypatch,
):
    """The snapshot is an observation: a time that is not a number is refused
    inside the guard, and the job is terminated all the same.

    Measured before the fix (18/12): the computation sat outside the guard,
    the TypeError reached the ``except`` of ``_terminate_job``, and the job was
    neither terminated nor marked -- ``test_terminate_job_kills_the_descendant_
    tree_with_fake_processes`` (#5376) went red on it. The driver process is
    opened once for the snapshot and for the tree.
    """
    fake_psutil = MagicMock()

    class FakeNoSuchProcess(Exception):
        pass

    class FakeAccessDenied(Exception):
        pass

    fake_psutil.NoSuchProcess = FakeNoSuchProcess
    fake_psutil.AccessDenied = FakeAccessDenied
    child = fake_psutil.Process.return_value
    child.cpu_times.return_value = SimpleNamespace(user=None, system=0.0)
    child.num_threads.return_value = 1
    child.status.return_value = "running"
    monkeypatch.setattr(service_module, "psutil", fake_psutil)
    process = MagicMock()
    process.pid = 4242
    process.poll.return_value = None
    job = ExecutionJob(
        job_id="job-no-snapshot",
        input_path="in.ipynb",
        output_path="out.ipynb",
        status=JobStatus.RUNNING,
        started_at=datetime.now(timezone.utc),
    )
    job.process = process
    service = AsyncJobService()
    try:
        service._terminate_job(job, JobStatus.CANCELED, "snapshot refused")
    finally:
        service.executor.shutdown(wait=True)

    process.terminate.assert_called_once()
    fake_psutil.Process.assert_called_once_with(4242)
    child.children.assert_called_once_with(recursive=True)
    assert job.status == JobStatus.CANCELED
    assert job.error_message == "snapshot refused"
    assert job.stop_snapshot is None
