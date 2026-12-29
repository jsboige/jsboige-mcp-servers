"""roo-extensions#5467 -- a write refused on a read-only notebook leaves no temp file.

Found by the read-only review of ms#2233 (``set_kernelspec``), then reproduced
on the three writers the server already had (measured on 089165bb, Windows 11).
``write_notebook``, ``normalize_newlines`` and ``normalize_papermill_paths``
end with the same atomic swap: sibling temp file (``tempfile.mkstemp``),
``os.chmod(tmp_name, mode)``, ``os.replace(tmp_name, path)`` and, on failure,
``os.unlink(tmp_name)`` whose error is swallowed.

On a read-only notebook ``os.replace`` fails (``PermissionError``, WinError 5).
The notebook stays intact, but the temp file has already received the
read-only mode, and on Windows such a file is not unlinked: it stays beside
the notebook with the whole new content -- one call more, one file more.
``set_kernelspec`` got the fix in ms#2233; these three writers were out of
that scope (#5462).

On 9f7ac88b this file gives 6 failed (Windows); green after the change.
"""

import json
import os

import pytest

from papermill_mcp.utils.file_utils import FileUtils

NAME = "analysis.ipynb"
WINDOWS_INPUT = "C:\\work\\project\\notebooks\\analysis.ipynb"
POSIX_OUTPUT = "/srv/project/analysis.ipynb"

# Every writer that ends with the atomic swap, by its name on ``FileUtils``.
WRITERS = ["write_notebook", "normalize_newlines", "normalize_papermill_paths"]


def _notebook():
    """A notebook as a dict, carrying Papermill paths for the third writer to reduce."""
    return {
        "nbformat": 4,
        "nbformat_minor": 5,
        "metadata": {
            "kernelspec": {"name": "python3", "display_name": "Python 3", "language": "python"},
            "papermill": {"input_path": WINDOWS_INPUT, "output_path": POSIX_OUTPUT},
        },
        "cells": [
            {
                "cell_type": "markdown",
                "id": "54670001",
                "metadata": {},
                "source": "# Titre\n\nDu texte.\n",
            }
        ],
    }


def _write(tmp_path):
    """The notebook on disk, as the bytes of the file.

    With CRLF line endings: ``normalize_newlines`` rewrites only a file that
    holds a CR byte.
    """
    path = tmp_path / NAME
    text = json.dumps(_notebook(), indent=1, sort_keys=True, separators=(",", ": ")) + "\n"
    data = text.replace("\n", "\r\n").encode("utf-8")
    path.write_bytes(data)
    return path, data


def _rewrite(writer, path):
    """``writer`` rewrites ``path``: with this file, each one reaches the atomic swap."""
    if writer == "write_notebook":
        return FileUtils.write_notebook(FileUtils.read_notebook(path), path)
    return getattr(FileUtils, writer)(path)


class TestRefusedWrite:
    @pytest.mark.parametrize("writer", WRITERS)
    def test_a_failed_write_leaves_the_file_and_the_directory_as_they_were(
        self, tmp_path, monkeypatch, writer
    ):
        path, data = _write(tmp_path)
        # Read-only: the temp file receives that mode too, and on Windows a
        # read-only file cannot be unlinked -- the cleanup must undo that first.
        path.chmod(0o444)
        removed = []
        real_unlink = os.unlink

        def refuse(*args, **kwargs):
            raise OSError("disk full")

        def spy_unlink(target, *args, **kwargs):
            removed.append(bool(os.stat(target).st_mode & 0o200))
            real_unlink(target, *args, **kwargs)

        monkeypatch.setattr(os, "replace", refuse)
        monkeypatch.setattr(os, "unlink", spy_unlink)

        try:
            with pytest.raises(OSError, match="disk full"):
                _rewrite(writer, path)
            mode_after = path.stat().st_mode & 0o777
        finally:
            path.chmod(0o666)

        assert removed == [True]
        assert path.read_bytes() == data
        assert mode_after == 0o444
        assert [entry.name for entry in tmp_path.iterdir()] == [NAME]

    @pytest.mark.skipif(os.name != "nt", reason="on POSIX os.replace swaps a read-only file")
    @pytest.mark.parametrize("writer", WRITERS)
    def test_a_read_only_notebook_is_refused_and_leaves_no_temp_file(self, tmp_path, writer):
        path, data = _write(tmp_path)
        path.chmod(0o444)

        try:
            with pytest.raises(PermissionError):
                _rewrite(writer, path)
            mode_after = path.stat().st_mode & 0o777
        finally:
            path.chmod(0o666)

        assert path.read_bytes() == data
        assert mode_after == 0o444
        assert [entry.name for entry in tmp_path.iterdir()] == [NAME]
