"""Guards for #5376 — follow-ups from the #5364 verifier.

Each finding of the issue has its guard here (or in a neighbouring file when
the defect lived there):

- unbounded ``stdout_buffer`` / ``stderr_buffer`` / ``log_entries``: the
  buffers keep the last ``max_log_lines`` lines and count what they dropped;
- a hard link to the input notebook is the same file on disk, so an in-place
  run would rewrite the input through its other name — it now goes through a
  ``.partial-<job>.ipynb`` like a path-equal in-place run;
- such a partial file has a life cycle: the next run on the same notebook
  archives the abandoned ones past their TTL in ``.partials-archive/``,
  never a fresh one, never one whose job is still tracked in this process,
  and never over an archived file of the same name — including on a volume
  without hard links (roo-extensions #5410: the rename fallback reserves its
  name exclusively, a failed removal of the original is reported and adds no
  copy on later sweeps, a notebook name with glob metacharacters sweeps only
  its own partials, and a negative TTL is rejected);
- the process-tree guard runs on every OS against fake processes (the real
  descendant kill stays Windows-only in
  ``test_issue_5364_async_job_honesty.py``);
- ``log_output`` reaches papermill on the synchronous path too (it used to be
  hardcoded to ``True`` in the executor);
- the two naive/aware datetime defects of ``tests/test_robustness.py`` are
  fixed at the source (``duration_seconds``, ``cleanup_old_jobs``), and the
  consolidated cleanup accepts a naive ``ended_at`` as well.

CI selection: ``.github/workflows/ci-papermill.yml`` collects this file,
``tests/test_manage_async_job_consolidation.py``, ``tests/test_robustness.py``
and the #5364 guards.

Review ms#2176 follow-ups, (2)-(5) (ai-01, 2026-12-15):

- (2) the sweep's archived list reaches the job (``archived_partials``) and
  the ``status`` result; the ``manage_async_job`` description names
  ``.partials-archive/``;
- (3) hard-linked input A / output B: the promotion breaks the link — pinned
  in the hard-link test as the decided behaviour (A is never rewritten);
- (4) a naive LOCAL start is read as UTC by the single-naive-bound branch:
  the duration shifts by minus the local UTC offset; the docstring is
  corrected and the shift pinned as the pre-existing convention;
- (5) ``total_lines`` counts the lines retained after the bound; the real
  total is ``total_lines + log_state.dropped_lines``.
"""

import logging
import os
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock

import pytest

from papermill_mcp.services.async_job_service import (
    AsyncJobService,
    ExecutionJob,
    JobStatus,
)

NOTEBOOK_BYTES = (
    b'{"cells": [{"cell_type": "code", "execution_count": 1, "metadata": {},'
    b' "outputs": [], "source": "print(1)"}], "metadata": {}, "nbformat": 4,'
    b' "nbformat_minor": 5}'
)


def _job(job_id="job", input_path="in.ipynb", output_path="out.ipynb", **kwargs):
    return ExecutionJob(
        job_id=job_id, input_path=input_path, output_path=output_path, **kwargs
    )


# ---------------------------------------------------------------------------
# Finding 1 — the job logs are bounded
# ---------------------------------------------------------------------------


def test_log_buffers_are_bounded_and_drops_are_counted():
    service = AsyncJobService(max_log_lines=10)
    job = _job()

    for i in range(25):
        service._record_line(job, "stdout", f"line {i}")

    assert len(job.stdout_buffer) == 10
    assert job.stdout_buffer[-1].endswith("line 24")
    assert job.stdout_buffer[0].endswith("line 15")
    assert len(job.log_entries) == 10
    assert job.dropped_log_lines == 15

    # stderr has its own cap, and the merged journal stays bounded too.
    for i in range(3):
        service._record_line(job, "stderr", f"error {i}")
    assert len(job.stderr_buffer) == 3
    assert len(job.log_entries) == 10
    assert job.dropped_log_lines == 18


def test_capture_threads_keep_a_verbose_job_bounded():
    service = AsyncJobService(max_log_lines=5)
    job = _job()
    lines = iter([f"line {i}\n" for i in range(20)] + [""])
    job.process = MagicMock()
    job.process.stdout.readline.side_effect = lambda: next(lines)
    job.process.stderr.readline.return_value = ""

    service._capture_output_streams(job)
    for thread in job.capture_threads:
        thread.join(timeout=5)

    assert len(job.stdout_buffer) == 5
    assert job.stdout_buffer[-1].endswith("line 19")
    assert job.dropped_log_lines == 15


@pytest.mark.asyncio
async def test_status_exposes_the_dropped_line_count():
    service = AsyncJobService(max_log_lines=2)
    job = _job(job_id="job-bounded")
    for i in range(5):
        service._record_line(job, "stdout", f"line {i}")
    service.jobs["job-bounded"] = job

    result = await service.manage_async_job_consolidated(
        action="status", job_id="job-bounded"
    )

    assert result["log_state"]["dropped_lines"] == 3
    assert result["log_state"]["stdout_lines"] == 2


def test_a_log_cursor_keeps_paging_past_the_bound():
    """``get_job_logs(since_line)`` pages by absolute line number (review of ms#2176).

    At the bound the buffer slides by one entry per new line: a cursor that
    indexed the current list stopped delivering (10 of 40 lines, then empty
    chunks). A follower that polls before the bound catches up gets every
    line, in order, with a cursor that only moves forward.
    """
    service = AsyncJobService(max_log_lines=10)
    job = _job(job_id="job-cursor")
    service.jobs["job-cursor"] = job

    delivered, cursor = [], 0
    for step in range(8):
        for i in range(step * 5, step * 5 + 5):
            service._record_line(job, "stdout", f"line {i}")
        page = service.get_job_logs("job-cursor", since_line=cursor)
        assert page["stdout_skipped_lines"] == 0
        assert page["next_line"] >= cursor
        delivered.extend(page["stdout_chunk"])
        cursor = page["next_line"]

    assert delivered == [f"line {i}" for i in range(40)]
    assert cursor == 40


def test_a_late_log_cursor_is_told_what_the_bound_dropped():
    """A cursor older than the retained window gets the retained lines and the
    count of the lines it can no longer read; resuming at ``next_line`` then
    returns only the new lines."""
    service = AsyncJobService(max_log_lines=10)
    job = _job(job_id="job-late")
    service.jobs["job-late"] = job
    for i in range(25):
        service._record_line(job, "stdout", f"line {i}")

    page = service.get_job_logs("job-late", since_line=5)

    assert page["stdout_skipped_lines"] == 10  # lines 5..14 left the window
    assert page["stdout_chunk"] == [f"line {i}" for i in range(15, 25)]
    assert page["stderr_chunk"] == []
    assert page["stderr_skipped_lines"] == 0
    assert page["next_line"] == 25

    assert service.get_job_logs("job-late", since_line=25)["stdout_chunk"] == []
    for i in range(25, 30):
        service._record_line(job, "stdout", f"line {i}")
    resumed = service.get_job_logs("job-late", since_line=page["next_line"])
    assert resumed["stdout_chunk"] == [f"line {i}" for i in range(25, 30)]
    assert resumed["stdout_skipped_lines"] == 0
    assert resumed["next_line"] == 30


# ---------------------------------------------------------------------------
# Finding 2 — a hard link to the input is the input
# ---------------------------------------------------------------------------


def test_hard_linked_output_is_treated_as_an_in_place_run(tmp_path):
    notebook = tmp_path / "nb.ipynb"
    notebook.write_bytes(NOTEBOOK_BYTES)
    alias = tmp_path / "alias.ipynb"
    try:
        os.link(notebook, alias)
    except (OSError, NotImplementedError) as error:  # pragma: no cover
        pytest.skip(f"hard links are unavailable here: {error}")

    service = AsyncJobService()
    job = _job(
        job_id="job-hardlink",
        input_path=str(notebook),
        output_path=str(alias),
    )

    run_output = service._run_output_path(job, alias)

    assert run_output != alias
    assert ".partial-job-hardlink.ipynb" in run_output.name
    assert job.partial_output_path == str(run_output)

    # Follow-up (3), decided: the promotion breaks the hard link — B gets the
    # new notebook, A keeps the old bytes; the input is never rewritten.
    new_bytes = NOTEBOOK_BYTES + b"\n"
    Path(run_output).write_bytes(new_bytes)
    os.replace(run_output, alias)
    assert alias.read_bytes() == new_bytes
    assert notebook.read_bytes() == NOTEBOOK_BYTES
    assert not os.path.samefile(notebook, alias)


# ---------------------------------------------------------------------------
# Finding 3 — partial files have a life cycle
# ---------------------------------------------------------------------------


def test_stale_partials_are_archived_fresh_and_live_ones_kept(tmp_path):
    notebook = tmp_path / "nb.ipynb"
    notebook.write_bytes(NOTEBOOK_BYTES)
    stale = tmp_path / "nb.partial-dead0001.ipynb"
    fresh = tmp_path / "nb.partial-fresh001.ipynb"
    live = tmp_path / "nb.partial-live0001.ipynb"
    for path in (stale, fresh, live):
        path.write_bytes(NOTEBOOK_BYTES)

    old = time.time() - 25 * 3600
    os.utime(stale, (old, old))
    os.utime(live, (old, old))

    service = AsyncJobService(partial_output_ttl_hours=24)
    service.jobs["live0001"] = _job(
        job_id="live0001", input_path=str(notebook), output_path=str(notebook)
    )

    archived = service._sweep_stale_partials(notebook)

    kept = tmp_path / ".partials-archive" / stale.name
    assert archived == [str(kept)]
    assert not stale.exists()
    assert kept.read_bytes() == NOTEBOOK_BYTES
    assert fresh.exists()
    assert live.exists()


def test_foreign_partial_is_archived_with_its_bytes(tmp_path):
    """A partial owned by ANOTHER process is archived, never deleted.

    ``self.jobs`` lives in this process only: a missing ``job_id`` there does
    not prove abandonment, and the partial is the sole copy of the
    interrupted run's outputs.
    """
    notebook = tmp_path / "nb.ipynb"
    notebook.write_bytes(NOTEBOOK_BYTES)
    foreign_bytes = NOTEBOOK_BYTES + b"\n"
    foreign = tmp_path / "nb.partial-other999.ipynb"
    foreign.write_bytes(foreign_bytes)
    old = time.time() - 30 * 3600
    os.utime(foreign, (old, old))

    service = AsyncJobService(partial_output_ttl_hours=24)
    assert "other999" not in service.jobs  # this process never saw that job

    archived = service._sweep_stale_partials(notebook)

    assert not foreign.exists()
    assert archived == [str(tmp_path / ".partials-archive" / foreign.name)]
    assert Path(archived[0]).read_bytes() == foreign_bytes


def test_archiving_never_overwrites_an_archived_file(tmp_path):
    notebook = tmp_path / "nb.ipynb"
    notebook.write_bytes(NOTEBOOK_BYTES)
    archive = tmp_path / ".partials-archive"
    archive.mkdir()
    already_there = archive / "nb.partial-dead0002.ipynb"
    already_there.write_bytes(b"outputs of an earlier sweep")
    stale = tmp_path / "nb.partial-dead0002.ipynb"
    stale.write_bytes(NOTEBOOK_BYTES)
    old = time.time() - 25 * 3600
    os.utime(stale, (old, old))

    archived = AsyncJobService(partial_output_ttl_hours=24)._sweep_stale_partials(
        notebook
    )

    assert already_there.read_bytes() == b"outputs of an earlier sweep"
    moved = archive / "nb.partial-dead0002.1.ipynb"
    assert archived == [str(moved)]
    assert moved.read_bytes() == NOTEBOOK_BYTES
    assert not stale.exists()


# ---------------------------------------------------------------------------
# Finding 3, follow-ups — the archive itself (roo-extensions #5410)
# ---------------------------------------------------------------------------

STALE_BYTES = b"outputs of an interrupted run"


def _stale_partial(directory, name, content=STALE_BYTES):
    """A partial output older than the 24 h TTL, written in ``directory``."""
    path = directory / name
    path.write_bytes(content)
    old = time.time() - 25 * 3600
    os.utime(path, (old, old))
    return path


def _no_hard_links(source, target):
    raise OSError("hard links are not supported on this volume")


def test_rename_fallback_never_overwrites_an_archived_file(tmp_path, monkeypatch):
    """The rename fallback had no coverage: ``os.link`` succeeds on CI (#5410)."""
    monkeypatch.setattr(os, "link", _no_hard_links)
    notebook = tmp_path / "nb.ipynb"
    notebook.write_bytes(NOTEBOOK_BYTES)
    archive = tmp_path / ".partials-archive"
    archive.mkdir()
    already_there = archive / "nb.partial-dead0003.ipynb"
    already_there.write_bytes(b"outputs of an earlier sweep")
    stale = _stale_partial(tmp_path, "nb.partial-dead0003.ipynb")

    archived = AsyncJobService(partial_output_ttl_hours=24)._sweep_stale_partials(
        notebook
    )

    assert already_there.read_bytes() == b"outputs of an earlier sweep"
    moved = archive / "nb.partial-dead0003.1.ipynb"
    assert archived == [str(moved)]
    assert moved.read_bytes() == STALE_BYTES
    assert not stale.exists()


def test_rename_fallback_never_overwrites_a_name_taken_by_a_rival_sweep(
    tmp_path, monkeypatch
):
    """Another sweep reserves the archive name between the check and the rename.

    The rival follows the same rule, it never overwrites: it takes the name
    it wants when free, else the next numbered one. Finding the name free and
    then renaming onto it replaced the rival's copy (#5410).
    """
    archive = tmp_path / ".partials-archive"
    rival_bytes = b"outputs archived by the rival sweep"
    rival_paths = []

    def reserve_as_the_rival(name):
        for rival_name in (name, f"{Path(name).stem}.1{Path(name).suffix}"):
            try:
                descriptor = os.open(
                    archive / rival_name, os.O_CREAT | os.O_EXCL | os.O_WRONLY
                )
            except FileExistsError:
                continue
            with os.fdopen(descriptor, "wb") as handle:
                handle.write(rival_bytes)
            rival_paths.append(archive / rival_name)
            return
        raise AssertionError("the rival found no free archive name")

    real_replace = os.replace

    def replace_after_the_rival(source, target):
        reserve_as_the_rival(Path(target).name)
        return real_replace(source, target)

    monkeypatch.setattr(os, "link", _no_hard_links)
    monkeypatch.setattr(os, "replace", replace_after_the_rival)
    notebook = tmp_path / "nb.ipynb"
    notebook.write_bytes(NOTEBOOK_BYTES)
    stale = _stale_partial(tmp_path, "nb.partial-dead0004.ipynb")

    archived = AsyncJobService(partial_output_ttl_hours=24)._sweep_stale_partials(
        notebook
    )

    assert len(rival_paths) == 1
    assert rival_paths[0].read_bytes() == rival_bytes
    kept = archive / stale.name
    assert archived == [str(kept)]
    assert kept.read_bytes() == STALE_BYTES
    assert not stale.exists()


def test_failed_unlink_after_the_link_is_archived_and_adds_no_copy(
    tmp_path, monkeypatch, caplog
):
    """A sharing violation on the unlink leaves the original beside its archive.

    The sweep reports the partial as archived and warns; the next sweep
    finishes the move instead of adding a numbered copy (#5410).
    """
    notebook = tmp_path / "nb.ipynb"
    notebook.write_bytes(NOTEBOOK_BYTES)
    stale = _stale_partial(tmp_path, "nb.partial-dead0005.ipynb")
    real_unlink = Path.unlink
    denied = [True]

    def unlink_denied_once(self, *args, **kwargs):
        if self == stale and denied[0]:
            denied[0] = False
            raise PermissionError(13, "sharing violation")
        return real_unlink(self, *args, **kwargs)

    monkeypatch.setattr(Path, "unlink", unlink_denied_once)
    service = AsyncJobService(partial_output_ttl_hours=24)

    with caplog.at_level(logging.WARNING):
        archived = service._sweep_stale_partials(notebook)

    archive = tmp_path / ".partials-archive"
    kept = archive / stale.name
    assert archived == [str(kept)]
    assert kept.read_bytes() == STALE_BYTES
    assert stale.exists()
    assert "could not remove the original" in caplog.text

    assert service._sweep_stale_partials(notebook) == [str(kept)]
    assert not stale.exists()
    assert [path.name for path in archive.iterdir()] == [stale.name]


def test_a_volume_that_cannot_tell_two_files_apart_never_loses_a_partial(
    tmp_path, monkeypatch
):
    """On such a volume two distinct files report the same identity.

    ``stat()`` gives every file the same ``(st_dev, st_ino)`` and
    ``os.path.samefile`` answers True; the link count stays real. The archive
    entry that holds the name is NOT the stale partial: the sweep archives the
    partial under the next numbered name, never removes it as if it were
    already archived (review of ms#2191 by myia-web1). The premise is staged on
    ``Path.stat``, which the guard reads: patching ``os.path.samefile`` alone
    left the ``st_nlink`` bar untested (review of ms#2191 by NanoClaw).
    """
    real_stat = Path.stat

    class _SameIdentity:
        """A stat result whose file identity is the one every file has here."""

        def __init__(self, real):
            self._real = real

        def __getattr__(self, name):
            return 1 if name == "st_ino" else getattr(self._real, name)

    def same_identity_stat(self, *args, **kwargs):
        return _SameIdentity(real_stat(self, *args, **kwargs))

    monkeypatch.setattr(Path, "stat", same_identity_stat)
    monkeypatch.setattr(os.path, "samefile", lambda path_a, path_b: True)
    notebook = tmp_path / "nb.ipynb"
    notebook.write_bytes(NOTEBOOK_BYTES)
    archive = tmp_path / ".partials-archive"
    archive.mkdir()
    already_there = archive / "nb.partial-dead0007.ipynb"
    already_there.write_bytes(b"outputs of an earlier sweep")
    stale = _stale_partial(tmp_path, "nb.partial-dead0007.ipynb")

    archived = AsyncJobService(partial_output_ttl_hours=24)._sweep_stale_partials(
        notebook
    )

    moved = archive / "nb.partial-dead0007.1.ipynb"
    assert archived == [str(moved)]
    assert moved.read_bytes() == STALE_BYTES
    assert already_there.read_bytes() == b"outputs of an earlier sweep"
    assert not stale.exists()


def test_a_stem_with_glob_metacharacters_sweeps_only_its_own_partials(tmp_path):
    """``nb[1]`` read as a character class matched the partials of ``nb1`` (#5410)."""
    notebook = tmp_path / "nb[1].ipynb"
    notebook.write_bytes(NOTEBOOK_BYTES)
    own = _stale_partial(tmp_path, "nb[1].partial-own00001.ipynb")
    neighbour = _stale_partial(
        tmp_path, "nb1.partial-other002.ipynb", content=b"outputs of nb1"
    )

    archived = AsyncJobService(partial_output_ttl_hours=24)._sweep_stale_partials(
        notebook
    )

    assert archived == [str(tmp_path / ".partials-archive" / own.name)]
    assert (tmp_path / ".partials-archive" / own.name).read_bytes() == STALE_BYTES
    assert not own.exists()
    assert neighbour.exists()


def test_a_negative_partial_ttl_is_rejected():
    """A negative TTL made every untracked partial stale at once (#5410)."""
    with pytest.raises(ValueError, match="partial_output_ttl_hours"):
        AsyncJobService(partial_output_ttl_hours=-1)


def test_a_partial_removed_meanwhile_leaves_no_empty_archive_entry(
    tmp_path, monkeypatch
):
    """The exclusive reservation is an empty file: it must not outlive a failed move."""
    monkeypatch.setattr(os, "link", _no_hard_links)
    notebook = tmp_path / "nb.ipynb"
    notebook.write_bytes(NOTEBOOK_BYTES)
    _stale_partial(tmp_path, "nb.partial-dead0006.ipynb")
    real_replace = os.replace

    def replace_a_vanished_file(source, target):
        os.remove(source)  # another process removed the partial meanwhile
        return real_replace(source, target)

    monkeypatch.setattr(os, "replace", replace_a_vanished_file)

    archived = AsyncJobService(partial_output_ttl_hours=24)._sweep_stale_partials(
        notebook
    )

    assert archived == []
    assert list((tmp_path / ".partials-archive").iterdir()) == []


# ---------------------------------------------------------------------------
# Finding 4 — the tree kill is guarded on every OS
# ---------------------------------------------------------------------------


def test_terminate_job_kills_the_descendant_tree_with_fake_processes(monkeypatch):
    killed = []

    class FakeChild:
        def __init__(self, pid):
            self.pid = pid

        def is_running(self):
            return True

        def kill(self):
            killed.append(self.pid)

    class FakeNoSuchProcess(Exception):
        pass

    class FakeAccessDenied(Exception):
        pass

    fake_psutil = MagicMock()
    fake_psutil.NoSuchProcess = FakeNoSuchProcess
    fake_psutil.AccessDenied = FakeAccessDenied
    fake_psutil.Process.return_value.children.return_value = [
        FakeChild(101),
        FakeChild(102),
    ]

    import papermill_mcp.services.async_job_service as service_module

    monkeypatch.setattr(service_module, "psutil", fake_psutil)

    process = MagicMock()
    process.poll.return_value = None
    job = _job(
        job_id="job-tree",
        status=JobStatus.RUNNING,
        started_at=datetime.now(timezone.utc),
        process=process,
    )

    AsyncJobService()._terminate_job(job, JobStatus.CANCELED, "portable guard")

    process.terminate.assert_called_once()
    fake_psutil.Process.assert_called_once_with(process.pid)
    assert killed == [101, 102]
    assert job.status == JobStatus.CANCELED


# ---------------------------------------------------------------------------
# Finding 6 — the synchronous path honours log_output=False
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_sync_path_forwards_log_output_to_the_executor(tmp_path):
    from papermill_mcp.services.notebook_service_consolidated import (
        ExecuteNotebookConsolidated,
    )

    notebook = tmp_path / "nb.ipynb"
    notebook.write_bytes(NOTEBOOK_BYTES)
    execution = MagicMock(success=False, errors=["boom"])
    papermill_executor = MagicMock()
    papermill_executor.execute_notebook = AsyncMock(return_value=execution)
    service = MagicMock()
    service.resolve_path.side_effect = lambda path: str(path)
    service.papermill_executor = papermill_executor

    result = await ExecuteNotebookConsolidated(service).execute_notebook(
        input_path=str(notebook),
        output_path=str(tmp_path / "out.ipynb"),
        mode="sync",
        log_output=False,
    )

    assert result["status"] == "error"
    assert papermill_executor.execute_notebook.call_args.kwargs["log_output"] is False


def test_sync_executor_passes_log_output_to_papermill(tmp_path, monkeypatch):
    from papermill_mcp.core import papermill_executor as executor_module
    from papermill_mcp.core.papermill_executor import (
        ExecutionMetrics,
        PapermillExecutor,
    )

    notebook = tmp_path / "nb.ipynb"
    notebook.write_bytes(NOTEBOOK_BYTES)
    seen = {}

    def fake_execute_notebook(**kwargs):
        seen.update(kwargs)
        raise RuntimeError("stop after capturing the papermill kwargs")

    monkeypatch.setattr(executor_module.pm, "execute_notebook", fake_execute_notebook)

    with pytest.raises(RuntimeError):
        PapermillExecutor()._execute_papermill_sync(
            str(notebook),
            str(tmp_path / "out.ipynb"),
            {},
            "python3",
            10,
            ExecutionMetrics(),
            log_output=False,
        )

    assert seen["log_output"] is False


# ---------------------------------------------------------------------------
# Finding 6 — naive/aware datetimes
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_consolidated_cleanup_accepts_a_naive_end_time():
    service = AsyncJobService()
    job = _job(job_id="old", status=JobStatus.SUCCEEDED)
    job.ended_at = datetime.now() - timedelta(hours=30)  # naive, like legacy jobs
    service.jobs["old"] = job

    result = await service.manage_async_job_consolidated(
        action="cleanup", cleanup_older_than=1
    )

    assert result["jobs_removed"] == 1
    assert "old" not in service.jobs


# ---------------------------------------------------------------------------
# Review ms#2176 follow-ups (2)-(5) — ai-01, 2026-12-15
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_archived_partials_reach_the_job_and_the_status_result(tmp_path):
    """Follow-up (2): the sweep's archived list is kept on the job and rendered.

    It used to stop inside ``_sweep_stale_partials``: nothing reached the job
    nor the ``status`` result, and no tool description named
    ``.partials-archive/``.
    """
    notebook = tmp_path / "nb.ipynb"
    notebook.write_bytes(NOTEBOOK_BYTES)
    stale = tmp_path / "nb.partial-dead0002.ipynb"
    fresh = tmp_path / "nb.partial-fresh0002.ipynb"
    stale.write_bytes(NOTEBOOK_BYTES)
    fresh.write_bytes(NOTEBOOK_BYTES)
    old = time.time() - 25 * 3600
    os.utime(stale, (old, old))

    service = AsyncJobService(partial_output_ttl_hours=24)
    job = _job(
        job_id="run2",
        input_path=str(notebook),
        output_path=str(notebook),
    )
    service.jobs[job.job_id] = job

    run_output = service._run_output_path(job, notebook)

    kept = str(tmp_path / ".partials-archive" / stale.name)
    assert job.archived_partials == [kept]
    assert not stale.exists()
    assert fresh.exists()
    assert run_output.name == "nb.partial-run2.ipynb"

    status = await service.manage_async_job_consolidated(
        action="status", job_id="run2"
    )
    assert status["archived_partials"] == [kept]


def test_not_in_place_run_archives_nothing_and_lists_nothing(tmp_path):
    """A run whose output is not the input never sweeps the input's folder."""
    notebook = tmp_path / "nb.ipynb"
    notebook.write_bytes(NOTEBOOK_BYTES)
    stale = tmp_path / "nb.partial-dead0003.ipynb"
    stale.write_bytes(NOTEBOOK_BYTES)
    old = time.time() - 25 * 3600
    os.utime(stale, (old, old))

    service = AsyncJobService(partial_output_ttl_hours=24)
    job = _job(
        job_id="run3",
        input_path=str(notebook),
        output_path=str(tmp_path / "out.ipynb"),
    )

    run_output = service._run_output_path(job, tmp_path / "out.ipynb")

    assert run_output == tmp_path / "out.ipynb"
    assert job.archived_partials == []
    assert stale.exists()


def test_a_naive_local_start_is_read_as_utc_and_shifts_the_duration():
    """Follow-up (4): the docstring overstated 'never a negative duration'.

    A naive LOCAL start is read as UTC by the single-naive-bound branch
    (convention predating #5376): the duration is shifted by minus the local
    UTC offset. Pinned as the documented behaviour, not fixed.
    """
    offset = datetime.now().astimezone().utcoffset().total_seconds()
    job = _job(job_id="naive-local")
    job.started_at = datetime.now()  # naive local, like callers do
    job.ended_at = datetime.now(timezone.utc)

    assert abs(job.duration_seconds + offset) < 5


@pytest.mark.asyncio
async def test_logs_total_lines_counts_the_retained_lines_only():
    """Follow-up (5): ``total_lines`` predates the bound — it counts retained lines.

    The real total is ``total_lines + log_state.dropped_lines``; the key keeps
    its name for clients.
    """
    service = AsyncJobService(max_log_lines=10)
    job = _job(job_id="chatty", status=JobStatus.SUCCEEDED)
    for i in range(25):
        service._record_line(job, "stdout", f"line {i}")
    service.jobs["chatty"] = job

    result = await service.manage_async_job_consolidated(
        action="logs", job_id="chatty"
    )
    assert result["total_lines"] == 10
    assert result["returned_lines"] == 10
    assert result["log_state"]["dropped_lines"] == 15
    assert result["total_lines"] + result["log_state"]["dropped_lines"] == 25

    tail = await service.manage_async_job_consolidated(
        action="logs", job_id="chatty", log_tail=3
    )
    assert tail["total_lines"] == 10
    assert tail["returned_lines"] == 3
