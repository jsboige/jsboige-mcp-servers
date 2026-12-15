"""The papermill driver must not import from the notebook's folder (#5432).

With ``python -m``, the current directory comes first on ``sys.path``: an
``inspect.py`` next to the notebook replaced the standard-library module
inside the papermill process itself, and the job failed before any cell.
The folder stays off the driver's ``sys.path`` while the kernel keeps its
working directory (the notebook reads relative files and imports local
modules).
"""

import os
import subprocess
import sys
import sysconfig
import time
from pathlib import Path

import nbformat
import pytest

from papermill_mcp.services.async_job_service import AsyncJobService, JobStatus

SHADOW = 'raise RuntimeError("shadow module imported")\n'


def _trap_notebook(notebook_dir, shadow):
    """Notebook in a dedicated folder holding a stdlib homonym ``shadow``."""
    (notebook_dir / f"{shadow}.py").write_text(SHADOW, encoding="utf-8")
    (notebook_dir / "local_helper.py").write_text(
        "marker = 'local import works'\n", encoding="utf-8"
    )
    (notebook_dir / "relative.txt").write_text(
        "kernel cwd works", encoding="utf-8"
    )
    notebook = nbformat.v4.new_notebook(
        cells=[
            nbformat.v4.new_code_cell("import local_helper\nprint(local_helper.marker)"),
            nbformat.v4.new_code_cell(
                "from pathlib import Path\nprint(Path('relative.txt').read_text())"
            ),
        ],
        metadata={
            "kernelspec": {
                "name": "python3",
                "display_name": "Python 3",
                "language": "python",
            },
            "language_info": {"name": "python"},
        },
    )
    input_path = notebook_dir / "input.ipynb"
    nbformat.write(notebook, input_path)
    return input_path, notebook_dir / "output.ipynb"


@pytest.mark.parametrize("shadow", ["inspect", "json"])
def test_async_driver_ignores_notebook_stdlib_homonyms(tmp_path, shadow):
    """Real async run: the cells execute although the folder shadows the stdlib."""
    notebook_dir = tmp_path / "notebook"
    notebook_dir.mkdir()
    input_path, output_path = _trap_notebook(notebook_dir, shadow)
    service = AsyncJobService()
    try:
        result = service.start_notebook_async(
            str(input_path), str(output_path), timeout_seconds=60
        )
        job = service.jobs[result["job_id"]]
        deadline = time.monotonic() + 75
        while job.status in (JobStatus.PENDING, JobStatus.RUNNING) and (
            time.monotonic() < deadline
        ):
            time.sleep(0.1)
        for thread in job.capture_threads:
            thread.join(timeout=2)
        assert job.status == JobStatus.SUCCEEDED, "\n".join(job.stderr_buffer)
        executed = nbformat.read(output_path, as_version=4)
        assert [cell.execution_count is not None for cell in executed.cells] == [
            True,
            True,
        ]
        assert "local import works" in executed.cells[0].outputs[0].text
        assert "kernel cwd works" in executed.cells[1].outputs[0].text
    finally:
        service.executor.shutdown(wait=True)


def _run_probe(code, cwd, pythonpath=None):
    """Run ``code`` with the real interpreter, ``cwd`` as working directory."""
    env = dict(os.environ)
    if pythonpath is not None:
        env["PYTHONPATH"] = str(pythonpath)
    return subprocess.run(
        [sys.executable, "-c", code],
        cwd=cwd,
        env=env,
        capture_output=True,
        text=True,
    )


def _filter_then(tail):
    """The driver's path filter, followed by ``tail``."""
    from papermill_mcp.services.async_job_service import DRIVER_PATH_FILTER

    return DRIVER_PATH_FILTER.strip().rstrip(";") + "; " + tail


WHERE_INSPECT = "import inspect; print(inspect.__file__)"


def test_async_driver_path_filter_drops_folder_arriving_through_pythonpath(
    tmp_path,
):
    """``PYTHONPATH`` is the other road to the folder (issue point 2)."""
    trap = tmp_path / "trap"
    trap.mkdir()
    (trap / "inspect.py").write_text(SHADOW, encoding="utf-8")
    stdlib_inspect = Path(sysconfig.get_path("stdlib"), "inspect.py").resolve()

    # Without the filter the homonym wins when the folder comes through
    # PYTHONPATH only.
    unfiltered = _run_probe(WHERE_INSPECT, cwd=tmp_path, pythonpath=trap)
    assert unfiltered.returncode != 0
    assert "shadow module imported" in unfiltered.stderr

    # Service layout: the folder is the working directory and PYTHONPATH
    # carries it too.
    filtered = _run_probe(_filter_then(WHERE_INSPECT), cwd=trap, pythonpath=trap)
    assert filtered.returncode == 0, filtered.stderr
    assert Path(filtered.stdout.strip()).resolve() == stdlib_inspect


def _installation_folder(which):
    """A folder that belongs to the installation and sits on ``sys.path``."""
    import papermill

    if which == "site-packages":
        return Path(papermill.__file__).resolve().parent.parent
    # Windows lists the interpreter's extension modules before its library.
    return Path(sysconfig.get_path("platstdlib")).parent / "DLLs"


@pytest.mark.parametrize("which", ["site-packages", "extension-dir"])
def test_async_driver_path_filter_keeps_papermill_importable_from_its_own_folder(which):
    """A notebook stored in a folder of the installation itself: the
    working-directory entry goes, the installation entries stay."""
    import papermill

    folder = _installation_folder(which)
    if not folder.is_dir():
        pytest.skip(f"this interpreter has no {which} folder")
    run = _run_probe(
        _filter_then("import papermill, unicodedata; print(papermill.__file__)"),
        cwd=folder,
    )
    assert run.returncode == 0, run.stderr
    assert Path(run.stdout.strip()).resolve() == Path(papermill.__file__).resolve()
