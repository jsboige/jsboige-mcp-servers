"""roo-extensions#6118 -- edit or restore a cell too large to be sent as an argument.

A lane lost the end of a C# cell of 141,103 characters: ``update_cell`` took the
new text only as an argument, and the agent cut it at its own output limit. The
text can now come from a file, or as one passage to replace.
"""

import json

import nbformat
import pytest

from papermill_mcp.services.notebook_crud_service import NotebookCRUDService

LARGE = "".join(f"var ligne{i} = {i}; // é\n" for i in range(6000))
CELLS = [
    {"cell_type": "markdown", "source": "# Titre", "id": "aaaa0001", "metadata": {}},
    {
        "cell_type": "code",
        "source": LARGE,
        "id": "aaaa0002",
        "metadata": {},
        "execution_count": 1,
        "outputs": [{"output_type": "stream", "name": "stdout", "text": "ok\n"}],
    },
    {
        "cell_type": "code",
        "source": "1 + 1",
        "id": "aaaa0003",
        "metadata": {},
        "execution_count": 2,
        "outputs": [{"output_type": "stream", "name": "stdout", "text": "2\n"}],
    },
]


@pytest.fixture
def notebook(tmp_path):
    path = tmp_path / "nb.ipynb"
    path.write_text(
        json.dumps(
            {"nbformat": 4, "nbformat_minor": 5, "metadata": {}, "cells": CELLS},
            ensure_ascii=False,
            indent=1,
        ),
        encoding="utf-8",
        newline="\n",
    )
    return path


@pytest.fixture
def service(tmp_path):
    return NotebookCRUDService(workspace_dir=str(tmp_path))


def _sources(path):
    return [cell.source for cell in nbformat.read(path, as_version=4).cells]


@pytest.mark.asyncio
async def test_a_cell_is_restored_from_a_file_and_the_others_are_unchanged(
    tmp_path, notebook, service
):
    assert len(LARGE) > 141_103
    await service.update_cell("nb.ipynb", cell_id="aaaa0002", source=LARGE[:60_000])
    (tmp_path / "whole.cs").write_text(LARGE, encoding="utf-8", newline="\n")

    result = await service.update_cell(
        "nb.ipynb", cell_id="aaaa0002", source_file="whole.cs"
    )

    assert (result["previous_length"], result["new_length"]) == (60_000, len(LARGE))
    cells = nbformat.read(notebook, as_version=4).cells
    assert [c.source for c in cells] == ["# Titre", LARGE, "1 + 1"]
    assert [c.get("outputs") for c in cells[1:]] == [c["outputs"] for c in CELLS[1:]]


@pytest.mark.asyncio
@pytest.mark.parametrize("raw", [b"\xef\xbb\xbfa = 1\r\nb = 2\r\n", b"a = 1\nb = 2\n"])
async def test_a_windows_file_gives_the_same_text(tmp_path, notebook, service, raw):
    path = tmp_path / "cell.txt"
    path.write_bytes(raw)

    await service.update_cell("nb.ipynb", 2, source_file=str(path))

    assert _sources(notebook)[2] == "a = 1\nb = 2\n"


@pytest.mark.asyncio
async def test_one_passage_of_a_large_cell_is_replaced(notebook, service):
    result = await service.update_cell(
        "nb.ipynb", cell_id="aaaa0002", old_text="ligne4321 = 4321;", new_text="ligne4321 = 7;"
    )

    assert _sources(notebook)[1] == LARGE.replace("ligne4321 = 4321;", "ligne4321 = 7;")
    assert result["new_length"] == len(LARGE) - 3


@pytest.mark.asyncio
async def test_an_empty_new_text_removes_the_passage(notebook, service):
    await service.update_cell("nb.ipynb", 2, old_text=" + 1", new_text="")

    assert _sources(notebook)[2] == "1"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "arguments, message",
    [
        ({"old_text": "absent", "new_text": "x"}, "found 0 time"),
        ({"old_text": "1", "new_text": "x"}, "found 2 time"),
        ({"old_text": "", "new_text": "x"}, "found 0 time"),
        ({"old_text": "1 + 1"}, "given together"),
        ({"new_text": "x"}, "given together"),
        ({"source": "x", "source_file": "nb.ipynb"}, "one new text, got 2"),
        ({"source": "x", "old_text": "1 + 1", "new_text": "2"}, "one new text, got 2"),
        ({}, "requires 'source', 'source_file'"),
    ],
)
@pytest.mark.parametrize("dry_run", [False, True])
async def test_an_unclear_request_is_refused_and_writes_nothing(
    notebook, service, arguments, message, dry_run
):
    before = notebook.read_bytes()

    if dry_run and not arguments:
        assert (await service.update_cell("nb.ipynb", 2, dry_run=True))["new_length"] is None
    else:
        with pytest.raises(ValueError, match=message):
            await service.update_cell("nb.ipynb", 2, dry_run=dry_run, **arguments)

    assert notebook.read_bytes() == before


@pytest.mark.asyncio
async def test_a_missing_or_undecodable_file_writes_nothing(tmp_path, notebook, service):
    before = notebook.read_bytes()
    (tmp_path / "latin1.txt").write_bytes("é".encode("latin-1"))

    with pytest.raises(FileNotFoundError):
        await service.update_cell("nb.ipynb", 2, source_file="absent.txt")
    with pytest.raises(UnicodeDecodeError):
        await service.update_cell("nb.ipynb", 2, source_file="latin1.txt")

    assert notebook.read_bytes() == before


@pytest.mark.asyncio
async def test_a_dry_run_gives_the_length_of_the_file_and_writes_nothing(
    tmp_path, notebook, service
):
    before = notebook.read_bytes()
    (tmp_path / "whole.cs").write_text(LARGE, encoding="utf-8", newline="\n")

    result = await service.update_cell(
        "nb.ipynb", 2, source_file="whole.cs", dry_run=True
    )

    assert (result["previous_length"], result["new_length"]) == (5, len(LARGE))
    assert result["new_sha256"] is None
    assert notebook.read_bytes() == before


@pytest.mark.asyncio
async def test_the_registered_tool_passes_the_three_arguments(tmp_path, notebook):
    from mcp.server.fastmcp import FastMCP

    from papermill_mcp.config import MCPConfig
    from papermill_mcp.tools.notebook_tools import (
        initialize_notebook_tools,
        register_notebook_tools,
    )

    initialize_notebook_tools(MCPConfig())
    app = FastMCP("test_large_cell")
    register_notebook_tools(app)
    tool = app._tool_manager.get_tool("update_cell")
    text = tmp_path / "text.txt"
    text.write_text("x = 1\n", encoding="utf-8")

    from_file = await tool.run(
        {"path": str(notebook), "index": 2, "source_file": str(text)}, None, None
    )
    replaced = await tool.run(
        {"path": str(notebook), "index": 2, "old_text": "1", "new_text": "2"}, None, None
    )

    assert (from_file["success"], replaced["success"]) == (True, True)
    assert _sources(notebook)[2] == "x = 2\n"
