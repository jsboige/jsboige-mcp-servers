"""#5433 -- reduce the Papermill paths to file names, touching no other byte.

Reported by myia-po-2025:CoursIA (global, 15/12 11:14Z): a notebook re-executed
by Papermill keeps the absolute paths of the machine that ran it in
``metadata.papermill.input_path`` / ``output_path``. The CoursIA rule allows
reducing them to the file name, but every notebook edition has to go through
this MCP -- and the only writes it offered re-serialized the whole file
(``write_notebook``) or a cell (``update_cell``).

``normalize_papermill_paths`` splices the file: each of the two JSON string
literals is replaced in place, and every other byte -- cells, outputs (base64
included), cell ids, line endings -- is written back as it was read. The
notebooks below are deliberately NOT in the form ``nbformat.writes`` produces,
so a re-serialization could not pass the byte comparison.
"""

import inspect
import json

import nbformat
import pytest

from papermill_mcp.config import MCPConfig
from papermill_mcp.services.notebook_service import NotebookService
from papermill_mcp.utils.file_utils import FileUtils

# A 1x1 transparent PNG, as a notebook stores it (base64 text).
PNG_1X1_B64 = (
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kg"
    "AAAABJRU5ErkJggg=="
)

# Neutral paths: a Windows one (the file escapes each backslash) and a POSIX one.
WINDOWS_INPUT = "C:\\work\\project\\notebooks\\analysis.ipynb"
POSIX_OUTPUT = "/srv/project/analysis.ipynb"
NON_ASCII_OUTPUT = "/srv/projet/analysé-✓.ipynb"
NAME = "analysis.ipynb"


def _notebook(input_path, output_path):
    """A notebook as a dict: outputs (base64 included), cell ids, Papermill metadata."""
    return {
        "nbformat": 4,
        "nbformat_minor": 5,
        "metadata": {
            "kernelspec": {
                "name": "python3",
                "display_name": "Python 3",
                "language": "python",
            },
            "language_info": {"name": "python"},
            "papermill": {
                "input_path": input_path,
                "output_path": output_path,
                "start_time": "2026-12-15T09:59:47.623456+00:00",
                "end_time": "2026-12-15T10:00:00.123456+00:00",
                "duration": 12.5,
                "exception": False,
            },
        },
        "cells": [
            {
                "cell_type": "code",
                "execution_count": 1,
                "id": "a1b2c3d4",
                "metadata": {
                    "tags": ["run"],
                    "papermill": {"status": "completed", "duration": 0.5},
                },
                "outputs": [{"output_type": "stream", "name": "stdout", "text": ["hello\n"]}],
                "source": ["print('hello')"],
            },
            {
                "cell_type": "code",
                "execution_count": 2,
                "id": "e5f6a7b8",
                "metadata": {},
                "outputs": [
                    {
                        "output_type": "display_data",
                        "data": {"image/png": PNG_1X1_B64, "text/plain": ["<Figure>"]},
                        "metadata": {},
                    }
                ],
                "source": ["plot()"],
            },
            {
                "cell_type": "markdown",
                "id": "c9d0e1f2",
                "metadata": {"collapsed": False},
                "source": ["# Titre\n", "Deuxième ligne — accentué\n"],
            },
        ],
    }


def _text(notebook, crlf=False):
    """The file text: 2-space indent, insertion order, ASCII escapes, a final newline."""
    text = json.dumps(notebook, indent=2, ensure_ascii=True) + "\n"
    return text.replace("\n", "\r\n") if crlf else text


def _write(tmp_path, notebook, crlf=False, name=NAME):
    path = tmp_path / name
    text = _text(notebook, crlf=crlf)
    path.write_bytes(text.encode("utf-8"))
    return path, text


def _reduced(text, replacements):
    """The same text, line endings as given, each old literal swapped for the new name."""
    for old, new in replacements:
        text = text.replace(json.dumps(old), json.dumps(new, ensure_ascii=False))
    return text.encode("utf-8")


@pytest.fixture
def service():
    return NotebookService(MCPConfig())


class TestTargetedRewrite:
    @pytest.mark.asyncio
    async def test_only_the_two_path_literals_change(self, service, tmp_path):
        path, text = _write(tmp_path, _notebook(WINDOWS_INPUT, POSIX_OUTPUT))
        before = path.read_bytes()
        # The fixture is not in the form nbformat writes: a re-serialization
        # could not pass the byte comparison below.
        assert nbformat.writes(nbformat.reads(text, as_version=4), version=4) != text

        result = await service.normalize_papermill_paths(str(path))

        after = path.read_bytes()
        assert result["path"] == str(path)
        assert result["success"] is True
        assert result["changed"] is True
        assert result["normalized"] == {"input_path": NAME, "output_path": NAME}
        assert result["skipped"] == {}

        # Each old literal is in the file once, so the swap is unambiguous.
        assert before.count(json.dumps(WINDOWS_INPUT).encode("utf-8")) == 1
        assert before.count(json.dumps(POSIX_OUTPUT).encode("utf-8")) == 1
        swapped = _reduced(text, [(WINDOWS_INPUT, NAME), (POSIX_OUTPUT, NAME)])
        assert swapped != before
        assert after == swapped

        model_before = json.loads(before)
        model_after = json.loads(after)
        assert model_after["cells"] == model_before["cells"]
        assert model_after["cells"][1]["outputs"][0]["data"]["image/png"] == PNG_1X1_B64
        assert [c["id"] for c in model_after["cells"]] == ["a1b2c3d4", "e5f6a7b8", "c9d0e1f2"]
        for key in ("input_path", "output_path"):
            model_before["metadata"]["papermill"][key] = NAME
        assert model_after == model_before
        nbformat.validate(nbformat.reads(after.decode("utf-8"), as_version=4))

    @pytest.mark.asyncio
    async def test_crlf_line_endings_are_kept(self, service, tmp_path):
        path, text = _write(tmp_path, _notebook(WINDOWS_INPUT, POSIX_OUTPUT), crlf=True)
        before = path.read_bytes()
        assert before.count(b"\r\n") == text.count("\r\n") > 20

        result = await service.normalize_papermill_paths(str(path))

        after = path.read_bytes()
        assert result["changed"] is True
        assert after == _reduced(text, [(WINDOWS_INPUT, NAME), (POSIX_OUTPUT, NAME)])
        assert after.count(b"\r\n") == before.count(b"\r\n")
        assert after.count(b"\n") == before.count(b"\n")
        assert after.count(b"\r") == after.count(b"\n")  # no lone CR appeared

    @pytest.mark.asyncio
    async def test_file_name_with_accents_is_written_as_utf8(self, service, tmp_path):
        path, text = _write(tmp_path, _notebook(WINDOWS_INPUT, NON_ASCII_OUTPUT))

        result = await service.normalize_papermill_paths(str(path))

        after = path.read_bytes()
        assert result["normalized"] == {
            "input_path": NAME,
            "output_path": "analysé-✓.ipynb",
        }
        # The new literal is UTF-8 (as nbformat writes); the accented source
        # line keeps the \u00e9 escape the file uses elsewhere.
        assert after == _reduced(
            text,
            [
                (WINDOWS_INPUT, NAME),
                (NON_ASCII_OUTPUT, "analysé-✓.ipynb"),
            ],
        )
        assert b'"output_path": "analys\xc3\xa9-\xe2\x9c\x93.ipynb"' in after
        assert b"Deuxi\\u00e8me ligne \\u2014 accentu\\u00e9\\n" in after

    @pytest.mark.asyncio
    async def test_second_call_writes_nothing(self, service, tmp_path):
        path, _ = _write(tmp_path, _notebook(WINDOWS_INPUT, POSIX_OUTPUT))
        first = await service.normalize_papermill_paths(str(path))
        after_first = path.read_bytes()
        stat_first = path.stat()

        second = await service.normalize_papermill_paths(str(path))

        assert first["changed"] is True
        assert second["changed"] is False
        assert second["normalized"] == {}
        assert second["skipped"] == {
            "input_path": "already a file name",
            "output_path": "already a file name",
        }
        assert path.read_bytes() == after_first
        stat_second = path.stat()
        assert stat_second.st_ino == stat_first.st_ino
        assert stat_second.st_mtime_ns == stat_first.st_mtime_ns


class TestNothingToRewrite:
    @pytest.mark.asyncio
    async def test_already_file_names(self, service, tmp_path):
        path, text = _write(tmp_path, _notebook(NAME, NAME))
        stat_before = path.stat()

        result = await service.normalize_papermill_paths(str(path))

        assert result == {
            "path": str(path),
            "success": True,
            "changed": False,
            "normalized": {},
            "skipped": {
                "input_path": "already a file name",
                "output_path": "already a file name",
            },
            "reason": "no path to reduce",
        }
        assert path.read_bytes() == text.encode("utf-8")
        stat_after = path.stat()
        assert stat_after.st_ino == stat_before.st_ino
        assert stat_after.st_mtime_ns == stat_before.st_mtime_ns

    @pytest.mark.asyncio
    async def test_no_papermill_block(self, service, tmp_path):
        notebook = _notebook(WINDOWS_INPUT, POSIX_OUTPUT)
        del notebook["metadata"]["papermill"]
        path, text = _write(tmp_path, notebook)
        stat_before = path.stat()

        result = await service.normalize_papermill_paths(str(path))

        assert result == {
            "path": str(path),
            "success": True,
            "changed": False,
            "normalized": {},
            "skipped": {},
            "reason": "no metadata.papermill block",
        }
        assert path.read_bytes() == text.encode("utf-8")
        assert path.stat().st_ino == stat_before.st_ino

    @pytest.mark.parametrize(
        "value, reason",
        [
            (None, "not a string"),
            (17, "not a string"),
            ("", "empty"),
            ("/srv/project/", "reduces to an empty name"),
            (NAME, "already a file name"),
        ],
    )
    @pytest.mark.asyncio
    async def test_one_key_reduced_the_other_reported(self, service, tmp_path, value, reason):
        path, text = _write(tmp_path, _notebook(WINDOWS_INPUT, value))

        result = await service.normalize_papermill_paths(str(path))

        assert result["changed"] is True
        assert result["normalized"] == {"input_path": NAME}
        assert result["skipped"] == {"output_path": reason}
        assert path.read_bytes() == _reduced(text, [(WINDOWS_INPUT, NAME)])

    @pytest.mark.asyncio
    async def test_absent_key_is_reported(self, service, tmp_path):
        notebook = _notebook(WINDOWS_INPUT, POSIX_OUTPUT)
        del notebook["metadata"]["papermill"]["output_path"]
        path, text = _write(tmp_path, notebook)

        result = await service.normalize_papermill_paths(str(path))

        assert result["normalized"] == {"input_path": NAME}
        assert result["skipped"] == {"output_path": "absent"}
        assert path.read_bytes() == _reduced(text, [(WINDOWS_INPUT, NAME)])


class TestRefusals:
    @pytest.mark.asyncio
    async def test_missing_file_raises(self, service, tmp_path):
        with pytest.raises(FileNotFoundError):
            await service.normalize_papermill_paths(str(tmp_path / "absent.ipynb"))

    @pytest.mark.parametrize(
        "payload",
        [
            b'{"metadata": {}, "cells": [}',  # not JSON
            "\ufeff{\"cells\": [], \"metadata\": {}}".encode("utf-8"),  # BOM
            b"\xff\xfe\x00z",  # not UTF-8
            b"[1, 2]",  # not an object
            # A duplicate key where the splice would land: JSON keeps the last
            # one, the earlier literal would stay as an absolute path.
            b'{"cells": [], "metadata": {"papermill": {}, '
            b'"papermill": {"input_path": "/a/b.ipynb"}}, '
            b'"nbformat": 4, "nbformat_minor": 5}',
        ],
    )
    def test_file_is_refused_and_left_as_it_was(self, tmp_path, payload):
        path = tmp_path / "odd.ipynb"
        path.write_bytes(payload)

        with pytest.raises(ValueError):
            FileUtils.normalize_papermill_paths(path)

        assert path.read_bytes() == payload
        assert [entry.name for entry in tmp_path.iterdir()] == ["odd.ipynb"]

    @pytest.mark.parametrize(
        "payload, reason",
        [
            (b'{"cells": [], "nbformat": 4, "nbformat_minor": 5}', "no metadata.papermill block"),
            (
                b'{"cells": [], "metadata": 3, "nbformat": 4, "nbformat_minor": 5}',
                "no metadata.papermill block",
            ),
            (
                b'{"cells": [], "metadata": {"papermill": []}, "nbformat": 4, "nbformat_minor": 5}',
                "no metadata.papermill block",
            ),
        ],
    )
    def test_block_that_is_not_an_object_is_not_rewritten(self, tmp_path, payload, reason):
        path = tmp_path / "odd.ipynb"
        path.write_bytes(payload)

        result = FileUtils.normalize_papermill_paths(path)

        assert result["changed"] is False
        assert result["normalized"] == {}
        assert result["skipped"] == {}
        assert result["reason"] == reason
        assert path.read_bytes() == payload


async def _passthrough(op, op_name, timeout=None):
    result = op()
    return await result if inspect.isawaitable(result) else result


def _tool_app(monkeypatch):
    from mcp.server.fastmcp import FastMCP

    import papermill_mcp.tools.notebook_tools as notebook_tools
    from papermill_mcp.tools.notebook_tools import (
        initialize_notebook_tools,
        register_notebook_tools,
    )

    # The #4481 transport guard runs the service coroutine on a loop it owns in
    # a worker thread; it has its own tests. This one exercises the tool
    # contract on a plain passthrough (as test_update_cell_addressing_and_echo
    # does).
    monkeypatch.setattr(notebook_tools, "_bounded_file_op", _passthrough)
    initialize_notebook_tools(MCPConfig())
    app = FastMCP("test_normalize_papermill_paths")
    register_notebook_tools(app)
    return app


class TestTool:
    @pytest.mark.asyncio
    async def test_tool_is_registered_and_runs_the_operation(self, tmp_path, monkeypatch):
        path, text = _write(tmp_path, _notebook(WINDOWS_INPUT, POSIX_OUTPUT))
        app = _tool_app(monkeypatch)

        names = [tool.name for tool in await app.list_tools()]

        assert "normalize_papermill_paths" in names
        tool = app._tool_manager.get_tool("normalize_papermill_paths")
        assert set(tool.parameters["properties"]) == {"path"}
        assert "path" in tool.parameters.get("required", [])
        result = await tool.run({"path": str(path)}, None, None)
        assert result["success"] is True
        assert result["changed"] is True
        assert result["normalized"] == {"input_path": NAME, "output_path": NAME}
        assert path.read_bytes() == _reduced(
            text, [(WINDOWS_INPUT, NAME), (POSIX_OUTPUT, NAME)]
        )

    @pytest.mark.asyncio
    async def test_tool_reports_a_missing_file(self, tmp_path, monkeypatch):
        app = _tool_app(monkeypatch)
        tool = app._tool_manager.get_tool("normalize_papermill_paths")
        missing = str(tmp_path / "absent.ipynb")

        result = await tool.run({"path": missing}, None, None)

        assert result["success"] is False
        assert result["error_type"] == "FileNotFoundError"
        assert result["path"] == missing
        assert result["error"]


class TestWriteLock:
    """#4716 pinned on normalize_papermill_paths (ms#2217 follow-up).

    The rewrite must run under the notebook's per-path write lock. No other
    test fails if the ``with self._lock_for(resolved_path)`` line disappears:
    this spy runs inside FileUtils.normalize_papermill_paths and reads the
    service's own lock for that file -- held during the rewrite, free again
    once the call returns.
    """

    @pytest.mark.asyncio
    async def test_the_rewrite_runs_under_the_per_path_write_lock(
        self, service, tmp_path, monkeypatch
    ):
        path, _ = _write(tmp_path, _notebook(WINDOWS_INPUT, POSIX_OUTPUT))
        crud = service.crud_service
        lock = crud._lock_for(str(path))
        real = FileUtils.normalize_papermill_paths
        held_during_rewrite = []

        def spy(p):
            held_during_rewrite.append(lock.locked())
            return real(p)

        monkeypatch.setattr(FileUtils, "normalize_papermill_paths", staticmethod(spy))

        result = await service.normalize_papermill_paths(str(path))

        assert result["changed"] is True
        assert held_during_rewrite == [True], (
            "the rewrite ran outside the notebook's per-path lock (#4716)"
        )
        assert not lock.locked(), "the per-path lock must be released after the rewrite"
