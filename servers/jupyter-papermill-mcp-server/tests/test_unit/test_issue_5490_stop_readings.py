"""What a stopped job says about where it stopped (#5490).

Four async jobs on two seats expired with an empty or two-line log.  Two had
never run the first statement of the driver (``not-up``: one process, 0 s of
CPU, 120 s and 600 s); two had stopped inside ``import papermill``
(``importing``: about 2 s of CPU over 10 to 15 minutes).  Started by hand
from a shell on the same seats, the same interpreter was up in 0.1 s and
imported papermill in 6 to 8 s.  The readings the record already carried
named the phase; none could say what was running, or whether the seat could
still start a process in the job's own context.

The record now carries three more readings:

- the import beat: the driver names the import statement being run, for how
  long, and the code running now -- one line while an import lasts;
- the whole process tree at the stop: under a Windows venv the driver pid is
  a launcher, and the interpreter that works is its child;
- two timed witnesses started in the job's folder and environment once the
  tree is stopped: a shell that exits, and the job's interpreter running
  ``pass``.

The cause on the failing seats is not settled here.  These are measurements:
the next empty job says where to look.
"""

import json
import os
import subprocess
import sys
import threading
import time
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from typing import Any, Dict
from unittest.mock import MagicMock, patch

import nbformat
import pytest

from papermill_mcp.services import async_job_service as service_module
from papermill_mcp.services.async_job_service import (
    DRIVER_BOOTSTRAP,
    DRIVER_IMPORT_HEARTBEAT,
    DRIVER_START_STAMP,
    DRIVER_UP_STAMP,
    AsyncJobService,
    ExecutionJob,
    JobStatus,
)

BEAT = "[papermill-driver] still importing: "

#: The beat as the service ships it looks every 5 s and repeats every 15 s.
#: The tests below run the same text with a faster clock, so that a slow
#: import of a few seconds is seen. The repeat interval keeps a margin from
#: a multiple of the tick: a comparison exactly on the tick would be a coin.
FAST_BEAT = DRIVER_IMPORT_HEARTBEAT.replace("time.sleep(5)", "time.sleep(1)").replace(
    "< 15:", "< 2.5:"
)


def _program(after_the_beat):
    """The driver's three first parts, then what the test wants to run."""
    return DRIVER_UP_STAMP + DRIVER_START_STAMP + FAST_BEAT + after_the_beat


def _wait_for_end(job, deadline_s=75):
    deadline = time.monotonic() + deadline_s
    while job.status in (JobStatus.PENDING, JobStatus.RUNNING):
        if time.monotonic() >= deadline:
            break
        time.sleep(0.1)
    for thread in job.capture_threads:
        thread.join(timeout=2)


def _one_cell_notebook(notebook_dir):
    notebook = nbformat.v4.new_notebook(
        cells=[nbformat.v4.new_code_cell("print('stop readings')")],
        metadata={
            "kernelspec": {"name": "python3", "display_name": "Python 3", "language": "python"},
            "language_info": {"name": "python"},
        },
    )
    input_path = notebook_dir / "input.ipynb"
    nbformat.write(notebook, input_path)
    return input_path, notebook_dir / "output.ipynb"


def _synthetic_job(*lines):
    job = ExecutionJob(
        job_id="job-beat",
        input_path="in.ipynb",
        output_path="out.ipynb",
        status=JobStatus.TIMEOUT,
    )
    job.stderr_buffer = list(lines)
    return job


# --------------------------------------------------------------------------- import beat


def test_the_beat_sits_between_the_start_line_and_papermill():
    """The order is the point -- and the whole bootstrap is one program.

    Measured before the test (20/12): the beat was glued to ``import runpy``
    without its closing separator, and the driver died on a ``SyntaxError``
    before its first line -- the very symptom this change is about.
    """
    beat = DRIVER_BOOTSTRAP.index(DRIVER_IMPORT_HEARTBEAT)
    assert DRIVER_BOOTSTRAP.index(DRIVER_START_STAMP) < beat
    assert beat + len(DRIVER_IMPORT_HEARTBEAT) < DRIVER_BOOTSTRAP.index("runpy.run_module")
    compile(DRIVER_BOOTSTRAP, "<bootstrap>", "exec")
    DRIVER_BOOTSTRAP.encode("ascii")
    # The shipped clock: a look every 5 s, a repeat every 15 s.
    assert "time.sleep(5)" in DRIVER_IMPORT_HEARTBEAT
    assert "< 15:" in DRIVER_IMPORT_HEARTBEAT


def test_the_beat_names_the_import_in_progress(tmp_path):
    """An import that lasts: one line per tick names it and the code running."""
    (tmp_path / "slowmod.py").write_text("import time\ntime.sleep(2.2)\n", encoding="utf-8")
    env = dict(os.environ, PYTHONPATH=str(tmp_path))
    done = subprocess.run(
        [sys.executable, "-c", _program("import slowmod")],
        cwd=str(tmp_path),
        env=env,
        capture_output=True,
        text=True,
        timeout=60,
    )
    assert done.returncode == 0, done.stderr
    beats = [line for line in done.stderr.splitlines() if BEAT in line]
    # One line on the first tick; the same import and the same line of code
    # until the repeat interval is due -- the import ends first.
    assert len(beats) == 1, done.stderr
    match = service_module._IMPORT_BEAT_RE.search(beats[0])
    assert match is not None, beats[0]
    assert match.group("module") == "slowmod"
    # The line ends with the last 48 characters of the code's path: the
    # tail of the temporary folder comes before the file's name.
    assert match.group("where").endswith("slowmod.py:2 <module>"), beats[0]
    # First tick a second in; the import began right after the start line.
    # A tick may come late on a loaded machine: the bounds allow one second.
    entered_s, after_s = int(match.group("entered")), int(match.group("after"))
    assert 1 <= entered_s <= 2, beats[0]
    assert 0 <= after_s - entered_s <= 1, beats[0]
    # The driver's own lines still come first, in their order.
    assert done.stderr.splitlines()[:2] == [
        f"[papermill-driver] interpreter {sys.version.split()[0]} up",
        f"[papermill-driver] interpreter {sys.version.split()[0]} started, importing papermill",
    ], done.stderr


def test_no_beat_outside_an_import(tmp_path):
    """The driver waiting without an import statement in progress stays silent.

    The papermill run itself is that case: a beat on every tick would put a
    line every five seconds in the log of every notebook.
    """
    done = subprocess.run(
        [sys.executable, "-c", _program("import time; time.sleep(2.5)")],
        cwd=str(tmp_path),
        capture_output=True,
        text=True,
        timeout=60,
    )
    assert done.returncode == 0, done.stderr
    assert BEAT not in done.stderr, done.stderr


def test_a_beat_repeats_while_the_same_import_holds(tmp_path):
    """The same import, the same line of code: a line again at the repeat interval."""
    (tmp_path / "slowmod.py").write_text("import time\ntime.sleep(5.6)\n", encoding="utf-8")
    env = dict(os.environ, PYTHONPATH=str(tmp_path))
    done = subprocess.run(
        [sys.executable, "-c", _program("import slowmod")],
        cwd=str(tmp_path),
        env=env,
        capture_output=True,
        text=True,
        timeout=60,
    )
    beats = [line for line in done.stderr.splitlines() if BEAT in line]
    # The first line at the first tick that saw the import; the next once
    # 2.5 s have passed since a line -- the same import and the same code,
    # so the tick in between stays silent. A late tick only stretches the
    # gap: the numbers are read, not compared to a fixed clock.
    assert len(beats) >= 2, done.stderr
    numbers = [
        int(service_module._IMPORT_BEAT_RE.search(line).group("entered")) for line in beats
    ]
    assert numbers == sorted(numbers) and numbers[-1] - numbers[0] >= 2, (numbers, done.stderr)
    assert all("slowmod entered" in line and "slowmod.py:2 <module>" in line for line in beats), (
        done.stderr
    )


def _beat_definitions():
    """The driver's beat definitions, run without installing them.

    Only the part before the installation line is executed: ``__import__`` of
    the test process stays the real one, and no thread is started.
    """
    source = service_module._DRIVER_HEARTBEAT_CODE.split("builtins.__import__ =")[0]
    namespace: Dict[str, Any] = {}
    exec(compile(source, "<beat>", "exec"), namespace)
    return namespace


class _StopLoop(Exception):
    """Raised by the scripted clock: the beat loop ends here."""


def test_the_beat_thread_survives_an_import_that_ends_between_two_ticks():
    """An empty stack at a tick writes nothing and does not end the thread.

    The main thread pops the stack when an import ends -- at any moment of
    the beat thread's tick. A look at the stack that reads its last entry
    after a separate emptiness check raises ``IndexError`` there, and the
    thread dies without a word: no beat would ever come again.
    """
    namespace = _beat_definitions()
    written: list = []
    clock = SimpleNamespace(now=1000.0, tick=0)
    namespace["_beat"]["t0"] = clock.now  # definitions read the real clock

    def sleep(_seconds):
        clock.tick += 1
        clock.now += 5
        # Tick 1: an import began a second ago -- and ends while the tick
        # runs. Tick 2: the stack is empty before the tick reads it. Tick 3:
        # another import. Tick 4: the loop is stopped from inside the clock.
        if clock.tick == 4:
            raise _StopLoop
        stack = namespace["_beat"]["stack"]
        stack[:] = {1: [("slowmod", clock.now - 1.0)], 3: [("other", clock.now - 2.0)]}.get(
            clock.tick, []
        )

    def monotonic():
        # The main thread pops its last entry after the beat thread has
        # looked at the stack of the first tick.
        if clock.tick == 1:
            namespace["_beat"]["stack"][:] = []
        return clock.now

    namespace["time"] = SimpleNamespace(sleep=sleep, monotonic=monotonic)
    namespace["sys"] = SimpleNamespace(
        _current_frames=sys._current_frames,
        stderr=SimpleNamespace(write=written.append, flush=lambda: None),
    )

    with pytest.raises(_StopLoop):
        namespace["_beat_thread"]()

    assert len(written) == 2, written
    assert "still importing: slowmod entered 1 s ago, 5 s after the start line; now " in written[0]
    assert "still importing: other entered 2 s ago, 15 s after the start line; now " in written[1]


def test_the_record_reads_the_last_beat():
    """``log_state.driver_import`` carries the last beat; nothing without one."""
    service = AsyncJobService()
    try:
        assert service._last_import_beat(_synthetic_job("Input Notebook: a.ipynb")) is None
        stamped = [
            "[2026-12-20T10:00:00.000000+00:00] [papermill-driver] interpreter 3.13.2 up",
            "[2026-12-20T10:00:00.100000+00:00] [papermill-driver] still importing: "
            "papermill.cli entered 5 s ago, 5 s after the start line; now api.py:41 <module>",
            "[2026-12-20T10:00:05.100000+00:00] [papermill-driver] still importing: "
            "papermill.cli entered 10 s ago, 10 s after the start line; now api.py:58 <module>",
        ]
        read = service._last_import_beat(_synthetic_job(*stamped))
        assert read == {
            "lines": 2,
            "module": "papermill.cli",
            "entered_s": 10,
            "after_start_s": 10,
            "now": "api.py:58 <module>",
        }
        unreadable = service._last_import_beat(
            _synthetic_job("[t] [papermill-driver] still importing: " + "x" * 200)
        )
        assert unreadable == {"lines": 1, "readable": False}
    finally:
        service.executor.shutdown(wait=True)


@pytest.mark.asyncio
async def test_status_carries_the_last_beat():
    service = AsyncJobService()
    # A beat can only follow the start stamp: the phase needs both lines.
    job = _synthetic_job(
        "[2026-12-20T10:00:00.100000+00:00] [papermill-driver] interpreter 3.13.2 started, "
        "importing papermill",
        "[2026-12-20T10:05:00.100000+00:00] [papermill-driver] still importing: "
        "papermill.engines entered 300 s ago, 310 s after the start line; now iorw.py:12 <module>",
    )
    job.process = MagicMock()  # Popen returned
    service.jobs[job.job_id] = job
    try:
        status = await service.manage_async_job_consolidated(
            action="status", job_id=job.job_id
        )
    finally:
        service.executor.shutdown(wait=True)
    assert status["log_state"]["driver_phase"] == "importing"
    assert status["log_state"]["driver_import"]["module"] == "papermill.engines"
    assert status["log_state"]["driver_import"]["entered_s"] == 300


# --------------------------------------------------------------------------- process tree


def _burning_tree():
    """A driver that only waits, with a child that burns CPU: the launcher shape."""
    parent_code = (
        "import subprocess, sys, time;"
        "subprocess.Popen([sys.executable, '-c',"
        "'end = __import__(\"time\").monotonic() + 20\\n"
        "while __import__(\"time\").monotonic() < end: pass']);"
        "time.sleep(20)"
    )
    return subprocess.Popen(
        [sys.executable, "-c", parent_code],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )


def _bare_interpreter():
    """The interpreter that runs the code, not the launcher in front of it.

    Under a Windows venv ``sys.executable`` is a launcher and the interpreter
    that runs is its child ``sys._base_executable`` (measured 23/12 on
    myia-po-2024: a driver started with ``sys.executable`` has that child in
    its tree).  Started with the base interpreter the driver has none.
    """
    return getattr(sys, "_base_executable", None) or sys.executable


def test_a_launcher_driver_is_read_with_its_tree():
    """The driver pid waits and its child works: the reading follows the tree.

    Measured on a seat (20/12): under a venv ``python.exe`` is a launcher --
    3 threads, 0.047 s of CPU -- and its child ``python.exe`` is the
    interpreter that runs.  Read alone, the launcher says "the process was
    waiting".
    """
    process = _burning_tree()
    service = AsyncJobService()
    try:
        job = ExecutionJob(
            job_id="job-launcher",
            input_path="in.ipynb",
            output_path="out.ipynb",
            status=JobStatus.RUNNING,
            started_at=datetime.now(timezone.utc) - timedelta(seconds=5),
        )
        job.process = process
        deadline = time.monotonic() + 10
        while True:
            snapshot = service._process_snapshot(job)
            worked = sum(
                entry["cpu_user_s"] + entry["cpu_system_s"]
                for entry in (snapshot or {}).get("tree") or []
            )
            if worked >= 0.5 or time.monotonic() >= deadline:
                break
            time.sleep(0.2)
        assert snapshot is not None
        driver_s = snapshot["cpu_user_s"] + snapshot["cpu_system_s"]
        assert driver_s < 0.25, "the launcher itself waits"
        tree = snapshot["tree"]
        # On a seat whose ``sys.executable`` is itself a launcher, the
        # interpreter that spawns the burner is in the tree too.
        assert len(tree) >= 1, snapshot
        assert max(entry["cpu_user_s"] + entry["cpu_system_s"] for entry in tree) >= 0.5
        assert process.pid not in {entry["pid"] for entry in tree}
        burner = max(tree, key=lambda entry: entry["cpu_user_s"] + entry["cpu_system_s"])
        assert burner["threads"] >= 1 and burner["name"]
        assert snapshot["tree_cpu_s"] >= 0.5
        assert snapshot["tree_cpu_share"] >= snapshot["cpu_share"]
        assert "the tree did run code" in snapshot["reading"]
        assert "waiting" not in snapshot["reading"]
        assert f"{len(tree) + 1} processes" in snapshot["reading"]
    finally:
        service.executor.shutdown(wait=True)
        _kill_tree(process)


def test_a_driver_alone_keeps_its_reading():
    """No descendant: the reading is the one of the driver alone, unchanged."""
    process = subprocess.Popen(
        [_bare_interpreter(), "-c", "import time; time.sleep(20)"],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    service = AsyncJobService()
    try:
        job = ExecutionJob(
            job_id="job-alone",
            input_path="in.ipynb",
            output_path="out.ipynb",
            status=JobStatus.RUNNING,
            started_at=datetime.now(timezone.utc) - timedelta(seconds=1),
        )
        job.process = process
        snapshot = service._process_snapshot(job)
    finally:
        service.executor.shutdown(wait=True)
        process.kill()
        process.wait()
    assert snapshot["tree"] == []
    assert "tree_cpu_s" not in snapshot
    assert snapshot["reading"].endswith("the process was waiting, not running Python code")


def test_a_descendant_that_cannot_be_read_is_counted_not_hidden(monkeypatch):
    """An access-denied descendant is said missing from the totals (#5490).

    The tree sum then covers the processes that could be read only; the
    reading says how many were not read instead of letting the total pass
    for the whole tree.
    """
    fake_psutil = MagicMock()

    class FakeNoSuchProcess(Exception):
        pass

    class FakeAccessDenied(Exception):
        pass

    fake_psutil.NoSuchProcess = FakeNoSuchProcess
    fake_psutil.AccessDenied = FakeAccessDenied

    def fake_times(user, system):
        return SimpleNamespace(user=user, system=system)

    driver = MagicMock()
    driver.cpu_times.return_value = fake_times(0.01, 0.01)
    driver.num_threads.return_value = 1
    driver.status.return_value = "running"

    waiting = MagicMock()
    waiting.pid = 501
    waiting.ppid.return_value = 4242
    waiting.name.return_value = "python.exe"
    waiting.cpu_times.return_value = fake_times(0.0, 0.0)
    waiting.num_threads.return_value = 1
    waiting.status.return_value = "stopped"

    hidden = MagicMock()
    hidden.pid = 502
    hidden.cpu_times.side_effect = FakeAccessDenied()

    driver.children.return_value = [waiting, hidden]
    fake_psutil.Process.return_value = driver
    monkeypatch.setattr(service_module, "psutil", fake_psutil)
    process = MagicMock()
    process.pid = 4242
    job = ExecutionJob(
        job_id="job-hidden",
        input_path="in.ipynb",
        output_path="out.ipynb",
        status=JobStatus.RUNNING,
        started_at=datetime.now(timezone.utc) - timedelta(seconds=10),
    )
    job.process = process
    service = AsyncJobService()
    try:
        snapshot = service._process_snapshot(job)
    finally:
        service.executor.shutdown(wait=True)
    assert [entry["pid"] for entry in snapshot["tree"]] == [501]
    assert snapshot["tree_not_read"] == 1
    assert "2 processes read, 1 not read" in snapshot["reading"]
    assert "the tree was waiting, not running code" in snapshot["reading"]


def _kill_tree(process):
    import psutil

    try:
        parent = psutil.Process(process.pid)
        for child in parent.children(recursive=True):
            child.kill()
        parent.kill()
    except psutil.Error:
        pass
    process.wait()


# --------------------------------------------------------------------------- witnesses


def test_witnesses_run_in_the_job_folder_and_environment(tmp_path):
    """Both end at once on a healthy seat; the record says so in so many words."""
    service = AsyncJobService()
    job = ExecutionJob(job_id="job-ctx", input_path="in.ipynb", output_path="out.ipynb")
    job.launch = {"interpreter": sys.executable, "cwd": str(tmp_path)}
    job.launch_env = dict(os.environ)
    try:
        witnesses = service._stop_witnesses(job)
    finally:
        service.executor.shutdown(wait=True)

    assert witnesses is not None
    if os.name == "nt":
        assert witnesses["shell"]["returncode"] == 0 and "timed_out" not in witnesses["shell"]
        assert witnesses["shell"]["elapsed_s"] < service_module.WITNESS_TIMEOUT_S
    assert witnesses["interpreter"] == {
        "returncode": 0,
        "elapsed_s": witnesses["interpreter"]["elapsed_s"],
    }
    assert witnesses["interpreter"]["elapsed_s"] < service_module.WITNESS_TIMEOUT_S
    assert witnesses["reading"].startswith(
        "measured after the stop, in the job's folder and environment: "
    )
    assert "did not end within" not in witnesses["reading"]


def test_an_interpreter_that_does_not_start_is_named(tmp_path, monkeypatch):
    """The shell ends, the job's interpreter does not run ``pass``: it is said.

    The witness reproduces the ``not-up`` stop on purpose: a ``sitecustomize``
    on ``PYTHONPATH`` blocks the interpreter before its first statement, as
    a slow ``site`` step does on a seat.
    """
    (tmp_path / "sitecustomize.py").write_text("import time\ntime.sleep(60)\n", encoding="utf-8")
    monkeypatch.setattr(service_module, "WITNESS_TIMEOUT_S", 1)
    service = AsyncJobService()
    job = ExecutionJob(job_id="job-slow-start", input_path="in.ipynb", output_path="out.ipynb")
    job.launch = {"interpreter": sys.executable, "cwd": str(tmp_path)}
    job.launch_env = dict(
        os.environ, PYTHONPATH=str(tmp_path) + os.pathsep + os.environ.get("PYTHONPATH", "")
    )
    try:
        witnesses = service._stop_witnesses(job)
    finally:
        service.executor.shutdown(wait=True)

    assert witnesses["interpreter"]["timed_out"] is True
    assert witnesses["interpreter"]["elapsed_s"] >= 1
    if os.name == "nt":
        assert "timed_out" not in witnesses["shell"]
    assert "the job's interpreter running pass did not end within 1 s" in witnesses["reading"]
    assert "look at the interpreter's own start, before papermill" in witnesses["reading"]


def test_a_timed_out_witness_is_killed_with_its_children(tmp_path, monkeypatch):
    """The witness that does not start is stopped as a tree, like a job (#5364).

    On a Windows venv ``python.exe`` is a launcher and the interpreter that
    works is its child: ``kill()`` on the launcher leaves the child alive.
    Here the witness's interpreter launches a child of its own and sleeps on
    the site step; once the bound is passed, the child must be gone too.
    """
    psutil = service_module.psutil
    if psutil is None:
        pytest.skip("psutil is not installed")
    (tmp_path / "sitecustomize.py").write_text(
        "import os, subprocess, sys, time\n"
        "here = os.path.dirname(os.path.abspath(__file__))\n"
        "env = dict(os.environ)\n"
        "env.pop('PYTHONPATH', None)  # the child must not run this file again\n"
        "child = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(120)'], env=env)\n"
        "with open(os.path.join(here, 'child.pid'), 'w') as handle:\n"
        "    handle.write(str(child.pid))\n"
        "time.sleep(120)\n",
        encoding="utf-8",
    )
    monkeypatch.setattr(service_module, "WITNESS_TIMEOUT_S", 3)
    service = AsyncJobService()
    job = ExecutionJob(job_id="job-children", input_path="in.ipynb", output_path="out.ipynb")
    job.launch = {"interpreter": sys.executable, "cwd": str(tmp_path)}
    job.launch_env = dict(
        os.environ, PYTHONPATH=str(tmp_path) + os.pathsep + os.environ.get("PYTHONPATH", "")
    )
    try:
        witnesses = service._stop_witnesses(job)
        pid_file = tmp_path / "child.pid"
        assert pid_file.is_file(), "the witness never reached its site step within the bound"
        child_pid = int(pid_file.read_text(encoding="utf-8"))
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline and psutil.pid_exists(child_pid):
            time.sleep(0.1)
        survived = psutil.pid_exists(child_pid)
    finally:
        # A stop that leaves the child alive must not leave it here either.
        if "child_pid" in locals() and psutil.pid_exists(child_pid):
            psutil.Process(child_pid).kill()
        service.executor.shutdown(wait=True)

    assert witnesses["interpreter"]["timed_out"] is True
    assert "killed with its children" in witnesses["reading"]
    assert not survived, "the witness's child outlived the stop"


@pytest.mark.asyncio
async def test_a_cancel_during_the_timeout_stop_is_refused(tmp_path, monkeypatch):
    """One stop, one status: a cancel that arrives during the stop is told so.

    The timeout thread runs the witnesses before it publishes ``TIMEOUT`` --
    up to ten seconds on a seat that cannot start a process. A cancel
    arriving meanwhile saw ``RUNNING``, found the driver dead, answered
    "cancelled" -- and was overwritten by ``TIMEOUT``.
    """
    notebook_dir = tmp_path / "notebook"
    notebook_dir.mkdir()
    input_path, output_path = _one_cell_notebook(notebook_dir)
    monkeypatch.setattr(service_module, "DRIVER_BOOTSTRAP", "import time; time.sleep(30)")
    service = AsyncJobService()
    entered = threading.Event()
    release = threading.Event()
    original = service._record_stop_witnesses

    def slow_witnesses(job):
        entered.set()
        release.wait(timeout=15)
        original(job)

    monkeypatch.setattr(service, "_record_stop_witnesses", slow_witnesses)
    try:
        result = service.start_notebook_async(
            str(input_path), str(output_path), timeout_seconds=1
        )
        job = service.jobs[result["job_id"]]
        assert entered.wait(timeout=20), "the timeout stop never reached the witnesses"
        # The stop is in progress: status still RUNNING, the driver already dead.
        assert job.status == JobStatus.RUNNING and job.terminating is True
        with pytest.raises(ValueError, match="a stop is already in progress"):
            await service.manage_async_job_consolidated(action="cancel", job_id=job.job_id)
        refused = service.cancel_job(job.job_id)
        assert refused["success"] is False
        assert "already being stopped" in refused["error"]
        release.set()
        _wait_for_end(job, deadline_s=30)
    finally:
        release.set()
        service.executor.shutdown(wait=True)

    assert job.status == JobStatus.TIMEOUT
    assert "witnesses" in job.stop_snapshot


def test_a_witness_that_cannot_be_launched_is_said_not_launched(tmp_path):
    service = AsyncJobService()
    job = ExecutionJob(job_id="job-no-exe", input_path="in.ipynb", output_path="out.ipynb")
    missing = str(tmp_path / "no-such-python.exe")
    job.launch = {"interpreter": missing, "cwd": str(tmp_path)}
    job.launch_env = dict(os.environ)
    try:
        witnesses = service._stop_witnesses(job)
    finally:
        service.executor.shutdown(wait=True)
    assert witnesses["interpreter"] == {"error": "FileNotFoundError"}
    assert "not launched (FileNotFoundError)" in witnesses["reading"]


def test_a_stand_in_process_leaves_an_error_not_a_witness(tmp_path):
    """``Popen`` replaced by a test: the witness call lands on the stand-in.

    The job launch goes through ``subprocess.Popen``; so do the witnesses.
    A stand-in process does not time like a real one -- the record says the
    witness was not launched and stays serializable, and a stand-in that
    raises on the witness argv never breaks the stop.
    """
    service = AsyncJobService()
    job = ExecutionJob(job_id="job-fake", input_path="in.ipynb", output_path="out.ipynb")
    job.launch = {"interpreter": sys.executable, "cwd": str(tmp_path)}
    job.launch_env = dict(os.environ)
    try:
        stand_in = MagicMock()  # wait() returns; returncode stays a stand-in value
        with patch("subprocess.Popen", return_value=stand_in):
            witnesses = service._stop_witnesses(job)
        assert witnesses["interpreter"] == {"error": "NotAProcess"}
        assert "not launched (NotAProcess)" in witnesses["reading"]
        json.dumps(witnesses)

        def rejecting(*args, **kwargs):
            raise IndexError("the stand-in reads the job's argv only")

        with patch("subprocess.Popen", side_effect=rejecting):
            witnesses = service._stop_witnesses(job)
        assert witnesses["interpreter"] == {"error": "IndexError"}
        assert "not launched (IndexError)" in witnesses["reading"]
    finally:
        service.executor.shutdown(wait=True)


def test_no_launch_context_no_witnesses():
    """A job built by hand, or older than the launch record: nothing is run."""
    service = AsyncJobService()
    try:
        bare = ExecutionJob(job_id="job-bare", input_path="a", output_path="b")
        assert service._stop_witnesses(bare) is None
        half = ExecutionJob(job_id="job-half", input_path="a", output_path="b")
        half.launch = {"interpreter": sys.executable, "cwd": os.getcwd()}
        assert service._stop_witnesses(half) is None
    finally:
        service.executor.shutdown(wait=True)


def test_a_stopped_job_carries_its_witnesses_a_finished_one_has_none():
    """The witnesses come with the stop, and only with a process that was stopped."""
    service = AsyncJobService()
    stopped = subprocess.Popen(
        [sys.executable, "-c", "import time; time.sleep(30)"],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    finished = subprocess.Popen(
        [sys.executable, "-c", "pass"],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    finished.wait()
    try:
        job = ExecutionJob(
            job_id="job-stopped",
            input_path="in.ipynb",
            output_path="out.ipynb",
            status=JobStatus.RUNNING,
            started_at=datetime.now(timezone.utc),
        )
        job.process = stopped
        job.launch = {"interpreter": sys.executable, "cwd": os.getcwd()}
        job.launch_env = dict(os.environ)
        service._terminate_job(job, JobStatus.CANCELED, "witness wiring")
        assert job.status == JobStatus.CANCELED
        assert "witnesses" in job.stop_snapshot
        assert job.stop_snapshot["witnesses"]["interpreter"]["returncode"] == 0

        done = ExecutionJob(
            job_id="job-finished",
            input_path="in.ipynb",
            output_path="out.ipynb",
            status=JobStatus.RUNNING,
            started_at=datetime.now(timezone.utc),
        )
        done.process = finished
        done.launch = {"interpreter": sys.executable, "cwd": os.getcwd()}
        done.launch_env = dict(os.environ)
        service._terminate_job(done, JobStatus.CANCELED, "too late")
        assert done.status == JobStatus.CANCELED
        assert done.stop_snapshot is None or "witnesses" not in done.stop_snapshot
    finally:
        service.executor.shutdown(wait=True)
        if stopped.poll() is None:
            stopped.kill()
        stopped.wait()


@pytest.mark.asyncio
async def test_a_timed_out_job_reads_tree_witnesses_and_no_key(tmp_path, monkeypatch):
    """A real job that expires: its record carries the witnesses, never the environment."""
    notebook_dir = tmp_path / "notebook"
    notebook_dir.mkdir()
    input_path, output_path = _one_cell_notebook(notebook_dir)
    monkeypatch.setattr(service_module, "DRIVER_BOOTSTRAP", "import time; time.sleep(30)")
    service = AsyncJobService()
    try:
        result = service.start_notebook_async(
            str(input_path),
            str(output_path),
            timeout_seconds=1,
            env_overrides={"PAPERMILL_TEST_KEY": "s3cret-env-value"},
        )
        job = service.jobs[result["job_id"]]
        _wait_for_end(job, deadline_s=30)
        assert job.status == JobStatus.TIMEOUT
        status = await service.manage_async_job_consolidated(
            action="status", job_id=job.job_id, include_logs=True
        )
    finally:
        service.executor.shutdown(wait=True)

    snapshot = status["stop_snapshot"]
    assert snapshot is not None
    assert isinstance(snapshot["tree"], list)  # read: this driver's tree
    assert snapshot["witnesses"]["interpreter"]["returncode"] == 0
    assert snapshot["witnesses"]["reading"].startswith("measured after the stop")
    assert status["log_state"]["driver_phase"] == "not-up"
    assert status["log_state"]["driver_import"] is None
    # The environment is used, never shown.
    assert "s3cret-env-value" not in json.dumps(status)
    assert "launch_env" not in json.dumps(status)
    assert "s3cret-env-value" not in repr(job)
