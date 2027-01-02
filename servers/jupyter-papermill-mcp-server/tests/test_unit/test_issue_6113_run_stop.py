"""The ``timeout`` of a synchronous run stops it, and so does a cancelled call (#6113).

Before: ``timeout`` went to papermill as ``request_timeout``, a keyword its
engine accepts and drops -- 3 s asked, a 25 s cell, and the run answered
"success" after 28 s. A cancelled call left its kernel running, and with it one
of the two threads every later run waits for.

These tests start a real kernel: a mock of papermill accepts any keyword, which
is exactly how the limit stayed without effect.
"""

import asyncio
import json
import time
from pathlib import Path
from unittest.mock import patch

import psutil
import pytest

from papermill_mcp.core import papermill_executor as module
from papermill_mcp.core.papermill_executor import PapermillExecutor, _RunStop

#: The kernel writes its own pid here, then stays busy: the test knows the cell
#: is running, and which process must be gone afterwards.
BUSY = (
    "import os, pathlib, time\n"
    "pathlib.Path({marker!r}).write_text(str(os.getpid()))\n"
    "time.sleep({seconds})"
)


@pytest.fixture
def executor(mock_config, tmp_path):
    mock_config.papermill.output_dir = str(tmp_path / "out")
    made = PapermillExecutor(mock_config)
    yield made
    made._executor.shutdown(wait=True)


def write_notebook(path: Path, sources) -> str:
    cells = [
        {
            "cell_type": "code",
            "id": f"cell-{i}",
            "execution_count": None,
            "metadata": {},
            "outputs": [],
            "source": source,
        }
        for i, source in enumerate(sources)
    ]
    kernelspec = {"name": "python3", "display_name": "Python 3", "language": "python"}
    path.write_text(
        json.dumps(
            {
                "cells": cells,
                "metadata": {"kernelspec": kernelspec},
                "nbformat": 4,
                "nbformat_minor": 5,
            }
        ),
        encoding="utf-8",
    )
    return str(path)


async def wait_for(condition, seconds: float) -> bool:
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        if condition():
            return True
        await asyncio.sleep(0.1)
    return condition()


async def running_kernel(marker: Path) -> int:
    assert await wait_for(lambda: marker.exists() and marker.read_text(), 60)
    return int(marker.read_text())


class TestRealKernel:
    async def test_the_timeout_stops_the_run_and_its_kernel(self, executor, tmp_path):
        marker = tmp_path / "pid"
        source = write_notebook(
            tmp_path / "slow.ipynb",
            ["print('first cell')", BUSY.format(marker=str(marker), seconds=120)],
        )
        output = tmp_path / "slow.out.ipynb"

        start = time.monotonic()
        result = await executor.execute_notebook(
            source, str(output), kernel="python3", timeout=15
        )
        elapsed = time.monotonic() - start

        assert not result.success
        assert "timeout of 15 s" in result.errors[0]
        assert elapsed < 60
        pid = int(marker.read_text())
        assert await wait_for(lambda: not psutil.pid_exists(pid), 10)
        # The message promises it: what ran before the limit is not lost.
        assert "first cell" in json.dumps(json.loads(output.read_text("utf-8"))["cells"])

    async def test_a_cancelled_call_leaves_no_kernel_and_frees_its_thread(
        self, executor, tmp_path
    ):
        marker = tmp_path / "pid"
        source = write_notebook(
            tmp_path / "busy.ipynb", [BUSY.format(marker=str(marker), seconds=120)]
        )
        call = asyncio.ensure_future(
            executor.execute_notebook(
                source, str(tmp_path / "busy.out.ipynb"), kernel="python3"
            )
        )
        pid = await running_kernel(marker)

        call.cancel()
        with pytest.raises(asyncio.CancelledError):
            await call

        assert await wait_for(lambda: not psutil.pid_exists(pid), 10)
        # Both threads answer: none is still held by the cancelled run.
        both = [executor._executor.submit(time.sleep, 0.5) for _ in range(2)]
        assert await wait_for(lambda: all(f.done() for f in both), 30)

    async def test_the_processes_of_the_kernel_end_with_it(self, executor, tmp_path):
        marker = tmp_path / "child"
        source = write_notebook(
            tmp_path / "child.ipynb",
            [
                "import pathlib, subprocess, sys, time\n"
                "child = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(120)'])\n"
                f"pathlib.Path({str(marker)!r}).write_text(str(child.pid))\n"
                "time.sleep(120)"
            ],
        )
        call = asyncio.ensure_future(
            executor.execute_notebook(
                source, str(tmp_path / "child.out.ipynb"), kernel="python3"
            )
        )
        child = await running_kernel(marker)
        call.cancel()
        with pytest.raises(asyncio.CancelledError):
            await call

        def ended() -> bool:
            # An orphan nobody reaped stays listed as a zombie on Linux.
            try:
                return psutil.Process(child).status() == psutil.STATUS_ZOMBIE
            except psutil.NoSuchProcess:
                return True

        assert await wait_for(ended, 10)

    @pytest.mark.parametrize("timeout", [None, 300])
    async def test_a_run_within_its_limit_is_untouched(
        self, executor, tmp_path, timeout
    ):
        source = write_notebook(tmp_path / "ok.ipynb", ["print(40 + 2)"])
        result = await executor.execute_notebook(
            source, str(tmp_path / "ok.out.ipynb"), kernel="python3", timeout=timeout
        )
        assert result.success, result.errors
        assert "42" in result.output_content


class TestWithoutKernel:
    def test_a_stop_before_the_kernel_exists_ends_at_the_first_cell(self):
        run = _RunStop()
        assert run.before_cell(None) is None
        run.stop("the first reason")
        run.stop("a later one")
        with pytest.raises(RuntimeError, match="the first reason"):
            run.before_cell(None)

    async def test_no_timeout_means_no_limit(self, executor, tmp_path):
        """The tool says ``None = illimité``: the server's own setting stays out."""
        source = write_notebook(tmp_path / "SemanticKernel-04.ipynb", ["1"])
        with patch.object(module.threading, "Timer") as timer, patch.object(
            module.pm, "execute_notebook", return_value=None
        ) as papermill:
            await executor.execute_notebook(
                source, str(tmp_path / "o.ipynb"), kernel="python3"
            )
        papermill.assert_called_once()
        timer.assert_not_called()
