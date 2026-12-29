"""roo-extensions#5437 -- an MCP operation that normalizes a notebook's line endings.

Measured on 8f936af38 (jupyter-papermill-mcp-server): a three-cell notebook
written with CRLF holds 43 CR bytes. ``update_cell`` with the same source
leaves the file untouched; ``update_cell`` with a new source leaves 36 CR
bytes -- the untouched cells are copied byte for byte (#5194) and the edited
cell comes back in LF. The notebook is left with mixed line endings, and no
operation of the server brings it back to LF. EPITA (#3727, item 74) has eight
tracked notebooks in that state and may edit them through this MCP only.

``normalize_notebook_newlines`` rewrites the line endings and nothing else.
These tests freeze the contract, and the content guards added because
``FileUtils.normalize_newlines`` has none.

On 8f936af38 this file gives 13 failed, 1 passed (the layout witness needs no
new code); green after the change.
"""

import inspect
import json

import nbformat
import pytest

from papermill_mcp.services.notebook_crud_service import NotebookCRUDService
from papermill_mcp.utils.file_utils import FileUtils

SVG = [
    "<svg xmlns='http://www.w3.org/2000/svg'>\n",
    "<path d='M0 0 L1 1'/>\n",
    "</svg>\n",
]

NOTEBOOK = {
    "nbformat": 4,
    "nbformat_minor": 5,
    "metadata": {
        "kernelspec": {"name": "python3", "display_name": "Python 3", "language": "python"}
    },
    "cells": [
        {
            "cell_type": "markdown",
            "id": "54370001",
            "metadata": {},
            "source": "## Titre\n\nDu texte.\n",
        },
        {
            "cell_type": "code",
            "id": "54370002",
            "metadata": {},
            "execution_count": 1,
            "source": "print('a')\n",
            "outputs": [
                {
                    "output_type": "execute_result",
                    "execution_count": 1,
                    "metadata": {},
                    "data": {"image/svg+xml": SVG, "text/plain": ["<Figure>"]},
                }
            ],
        },
        {
            "cell_type": "code",
            "id": "54370003",
            "metadata": {},
            "execution_count": None,
            "source": "x = 1\n",
            "outputs": [],
        },
    ],
}


def _text():
    """The notebook with a four-space indent, lines separated by ``\\n`` here."""
    return json.dumps(NOTEBOOK, indent=4, ensure_ascii=False) + "\n"


def _lines():
    return _text().split("\n")


def _lf_bytes():
    return "\n".join(_lines()).encode("utf-8")


def _write(path, eol):
    """Seed ``path`` with the notebook whose lines end with ``eol``."""
    data = eol.join(_lines()).encode("utf-8")
    path.write_bytes(data)
    return data


def _write_mixed(path):
    """Seed ``path`` with CRLF on every other line and LF on the rest."""
    # The last element is empty (the text ends with a newline): it gets no
    # terminator, so the file ends with exactly one.
    lines = _lines()[:-1]
    data = "".join(
        line + ("\r\n" if i % 2 else "\n") for i, line in enumerate(lines)
    ).encode("utf-8")
    path.write_bytes(data)
    return data


def test_the_seeded_layout_is_not_the_one_write_notebook_produces():
    """The seed uses a four-space indent; ``write_notebook`` re-serializes
    through nbformat (indent=1). A rewrite that went through write_notebook
    would change the bytes beyond the CRs, which the rewrite test refuses."""
    assert nbformat.writes(nbformat.from_dict(NOTEBOOK)) != _text()


class TestRewrite:
    @pytest.mark.asyncio
    async def test_crlf_notebook_is_rewritten_in_lf_and_nothing_else(self, tmp_path):
        path = tmp_path / "nb.ipynb"
        crlf = _write(path, "\r\n")
        service = NotebookCRUDService(workspace_dir=str(tmp_path))

        result = await service.normalize_newlines("nb.ipynb")

        assert set(result) == {"path", "rewritten", "cr_before", "cr_after", "success"}
        assert result["rewritten"] is True
        assert result["cr_before"] == crlf.count(b"\r")
        assert result["cr_after"] == 0
        assert result["success"] is True
        assert path.read_bytes() == _lf_bytes()
        assert json.loads(path.read_bytes()) == NOTEBOOK

    @pytest.mark.asyncio
    async def test_lone_cr_and_mixed_endings_are_normalized(self, tmp_path):
        service = NotebookCRUDService(workspace_dir=str(tmp_path))
        for name, seed in (
            ("lone.ipynb", lambda p: _write(p, "\r")),
            ("mixed.ipynb", _write_mixed),
        ):
            path = tmp_path / name
            seeded = seed(path)
            assert seeded.count(b"\r") > 0

            result = await service.normalize_newlines(name)

            assert result["rewritten"] is True, name
            assert result["cr_before"] == seeded.count(b"\r"), name
            assert result["cr_after"] == 0, name
            assert path.read_bytes() == _lf_bytes(), name

    @pytest.mark.asyncio
    async def test_the_epita_path_stays_crlf_after_update_cell_until_normalized(
        self, tmp_path
    ):
        """The measured path: editing a CRLF notebook leaves its untouched cells
        in CRLF. The normalization then yields the edited file minus its CRs."""
        path = tmp_path / "nb.ipynb"
        _write(path, "\r\n")
        service = NotebookCRUDService(workspace_dir=str(tmp_path))

        await service.update_cell("nb.ipynb", 2, "x = 2\n")
        edited = path.read_bytes()
        assert edited.count(b"\r") > 0
        assert edited.count(b"\n") > edited.count(b"\r")

        result = await service.normalize_newlines("nb.ipynb")

        assert result["rewritten"] is True
        assert result["cr_before"] == edited.count(b"\r")
        assert result["cr_after"] == 0
        assert path.read_bytes() == edited.replace(b"\r\n", b"\n").replace(b"\r", b"\n")
        assert FileUtils.read_notebook(path).cells[2].source == "x = 2\n"

    @pytest.mark.asyncio
    async def test_the_suffix_check_is_case_insensitive(self, tmp_path):
        path = tmp_path / "NB.IPYNB"
        _write(path, "\r\n")

        result = await NotebookCRUDService(
            workspace_dir=str(tmp_path)
        ).normalize_newlines("NB.IPYNB")

        assert result["rewritten"] is True
        assert path.read_bytes().count(b"\r") == 0


class TestNothingToRewrite:
    @pytest.mark.asyncio
    async def test_an_lf_notebook_is_not_touched(self, tmp_path):
        path = tmp_path / "nb.ipynb"
        before = _write(path, "\n")
        mtime = path.stat().st_mtime_ns
        service = NotebookCRUDService(workspace_dir=str(tmp_path))

        result = await service.normalize_newlines("nb.ipynb")

        assert result["rewritten"] is False
        assert result["cr_before"] == 0
        assert result["cr_after"] == 0
        assert result["success"] is True
        assert path.read_bytes() == before
        assert path.stat().st_mtime_ns == mtime

        again = await service.normalize_newlines("nb.ipynb")
        assert again["rewritten"] is False
        assert again["cr_before"] == 0


class TestRefusals:
    @pytest.mark.asyncio
    @pytest.mark.parametrize("name", ["plot.png", "nb.txt"])
    async def test_a_path_that_is_not_an_ipynb_file_is_refused_and_left_intact(
        self, tmp_path, name
    ):
        """``FileUtils.normalize_newlines`` has no content guard: a PNG starts
        with a CR byte and would come back corrupted. The suffix is checked
        first, so even a readable notebook stored under another name is left
        alone."""
        path = tmp_path / name
        if name.endswith(".png"):
            before = b"\x89PNG\r\n\x1a\n" + bytes(range(256))
        else:
            # A readable notebook, stored under another name.
            before = "\r\n".join(_lines()).encode("utf-8")
        path.write_bytes(before)
        service = NotebookCRUDService(workspace_dir=str(tmp_path))

        with pytest.raises(ValueError, match="normalize_notebook_newlines"):
            await service.normalize_newlines(name)

        assert path.read_bytes() == before

    @pytest.mark.asyncio
    @pytest.mark.parametrize("eol, crs", [("\r\n", 3), ("\n", 0)])
    async def test_an_ipynb_file_that_does_not_parse_is_refused_and_left_intact(
        self, tmp_path, eol, crs
    ):
        """The content guard runs whatever the line endings: a file with no CR
        is not excused from being a notebook."""
        path = tmp_path / "truncated.ipynb"
        before = eol.join(['{', ' "nbformat": 4,', ' "cells": [', ""]).encode("utf-8")
        assert before.count(b"\r") == crs
        path.write_bytes(before)
        service = NotebookCRUDService(workspace_dir=str(tmp_path))

        # The refusal is the content guard's own verdict (the wording is
        # nbformat's), not a failure met further down.
        with pytest.raises(ValueError) as guard:
            FileUtils.read_notebook(path)
        with pytest.raises(ValueError) as refused:
            await service.normalize_newlines("truncated.ipynb")
        assert str(refused.value) == str(guard.value)

        assert path.read_bytes() == before

    @pytest.mark.asyncio
    async def test_a_raw_cr_inside_a_json_string_is_refused_and_left_intact(
        self, tmp_path
    ):
        """The fact the content guard rests on: in a document that parses as a
        notebook, no CR sits inside a string. Read as text, this one is a
        newline inside a string, which is not valid JSON."""
        path = tmp_path / "raw-cr-in-string.ipynb"
        before = (
            b'{\r\n "cells": [],\r\n "metadata": {},\r\n "nbformat": 4,\r\n'
            b' "nbformat_minor": 5,\r\n "x": "a\rb"\r\n}'
        )
        path.write_bytes(before)
        service = NotebookCRUDService(workspace_dir=str(tmp_path))

        with pytest.raises(ValueError) as guard:
            FileUtils.read_notebook(path)
        with pytest.raises(ValueError) as refused:
            await service.normalize_newlines("raw-cr-in-string.ipynb")
        assert str(refused.value) == str(guard.value)

        assert path.read_bytes() == before

    @pytest.mark.asyncio
    async def test_a_missing_notebook_raises_file_not_found(self, tmp_path):
        service = NotebookCRUDService(workspace_dir=str(tmp_path))

        with pytest.raises(FileNotFoundError):
            await service.normalize_newlines("absent.ipynb")


class TestLock:
    @pytest.mark.asyncio
    async def test_the_rewrite_runs_under_the_notebook_lock(self, tmp_path, monkeypatch):
        """One writer at a time on a notebook (#4716)."""
        path = tmp_path / "nb.ipynb"
        _write(path, "\r\n")
        service = NotebookCRUDService(workspace_dir=str(tmp_path))
        seen = {}
        real = FileUtils.normalize_newlines

        def spy(p):
            seen["locked"] = service._lock_for(path).locked()
            return real(p)

        monkeypatch.setattr(FileUtils, "normalize_newlines", staticmethod(spy))

        result = await service.normalize_newlines("nb.ipynb")

        assert result["rewritten"] is True
        assert seen == {"locked": True}


class TestTool:
    @pytest.mark.asyncio
    async def test_registered_tool_exposes_the_operation_end_to_end(
        self, tmp_path, monkeypatch
    ):
        from mcp.server.fastmcp import FastMCP

        import papermill_mcp.tools.notebook_tools as notebook_tools
        from papermill_mcp.config import MCPConfig
        from papermill_mcp.tools.notebook_tools import (
            initialize_notebook_tools,
            register_notebook_tools,
        )

        # The #4481 transport guard runs the service coroutine on a loop it owns
        # in a worker thread; other test modules patch nest_asyncio process-wide.
        # The guard has its own tests, so this one runs on a plain passthrough.
        async def _passthrough(op, op_name, timeout=None):
            result = op()
            return await result if inspect.isawaitable(result) else result

        monkeypatch.setattr(notebook_tools, "_bounded_file_op", _passthrough)

        path = tmp_path / "nb.ipynb"
        crlf = _write(path, "\r\n")
        png = b"\x89PNG\r\n\x1a\n"
        (tmp_path / "plot.png").write_bytes(png)

        initialize_notebook_tools(MCPConfig())
        app = FastMCP("test_normalize_notebook_newlines")
        register_notebook_tools(app)
        tool = app._tool_manager.get_tool("normalize_notebook_newlines")

        assert tool is not None
        assert set(tool.parameters["properties"]) == {"path"}

        done = await tool.run({"path": str(path)}, None, None)
        assert done["success"] is True
        assert done["rewritten"] is True
        assert done["cr_before"] == crlf.count(b"\r")
        assert done["cr_after"] == 0
        assert path.read_bytes() == _lf_bytes()

        absent = await tool.run({"path": str(tmp_path / "absent.ipynb")}, None, None)
        assert absent["success"] is False
        assert absent["error_type"] == "FileNotFoundError"

        refused = await tool.run({"path": str(tmp_path / "plot.png")}, None, None)
        assert refused["success"] is False
        assert refused["error_type"] == "ValueError"
        assert (tmp_path / "plot.png").read_bytes() == png
