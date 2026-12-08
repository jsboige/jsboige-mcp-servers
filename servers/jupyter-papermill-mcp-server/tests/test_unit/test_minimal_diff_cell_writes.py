"""#5194 -- a single-cell edit must leave every other cell byte-identical.

`write_notebook` serializes the WHOLE notebook through `nbformat.writes`, which
runs `rwbase.split_lines`: an ``image/svg+xml`` / ``text/*`` output held as a
single string is rewritten as a list of lines. Both forms are valid nbformat
and carry the same text, so nothing is lost semantically -- but an ``update_cell``
on one cell then produces a git diff on cells nobody edited (reported by
CoursIA, 07/12 16:45Z, two SVG outputs of OTHER cells rewritten).

These tests seed the on-disk notebook with the string form, as Jupyter and
nbformat accept it, edit one cell, and compare the others byte for byte. They
are red on `8d64376c0` (pre-fix) and must be green after.
"""

import json

import pytest

from papermill_mcp.services.notebook_crud_service import NotebookCRUDService
from papermill_mcp.utils.file_utils import FileUtils


def _notebook_with_svg_string_output():
    """Three cells; cell 0 carries an SVG output stored as a SINGLE string."""
    return {
        "nbformat": 4,
        "nbformat_minor": 5,
        "metadata": {"kernelspec": {"name": "python3", "display_name": "Python 3", "language": "python"}},
        "cells": [
            {
                "cell_type": "code",
                "id": "cell-plot",
                "source": "plot()",
                "metadata": {},
                "execution_count": 3,
                "outputs": [
                    {
                        "output_type": "display_data",
                        "metadata": {},
                        "data": {
                            "image/svg+xml": "<svg xmlns=\"http://www.w3.org/2000/svg\"/>",
                            "text/plain": "<Figure size 640x480>",
                        },
                    }
                ],
            },
            {"cell_type": "markdown", "id": "cell-text", "source": "# Title\n", "metadata": {}},
            {"cell_type": "code", "id": "cell-target", "source": "x = 1\n", "metadata": {}, "execution_count": None, "outputs": []},
        ],
    }


def _seed(tmp_path, name="nb.ipynb"):
    path = tmp_path / name
    path.write_text(json.dumps(_notebook_with_svg_string_output(), indent=1) + "\n", encoding="utf-8", newline="\n")
    return path


def _source(cell):
    """`source` as text: nbformat's split_lines stores it as a list of lines."""
    source = cell["source"]
    return "".join(source) if isinstance(source, list) else source


def _svg(cell):
    return cell["outputs"][0]["data"]["image/svg+xml"]


@pytest.mark.asyncio
async def test_update_cell_leaves_untouched_svg_output_byte_identical(tmp_path):
    path = _seed(tmp_path)
    before_cells = json.loads(path.read_text(encoding="utf-8"))["cells"]
    service = NotebookCRUDService(workspace_dir=str(tmp_path))

    result = await service.update_cell("nb.ipynb", index=2, source="x = 2\n")

    assert result["success"] is True
    after_cells = json.loads(path.read_text(encoding="utf-8"))["cells"]
    assert _source(after_cells[2]) == "x = 2\n"
    assert _svg(after_cells[0]) == _svg(before_cells[0]), "an untouched cell's SVG output was re-serialized"
    assert after_cells[0] == before_cells[0], "an untouched cell was rewritten"
    assert after_cells[1] == before_cells[1], "an untouched cell was rewritten"


@pytest.mark.asyncio
async def test_add_and_remove_cell_leave_untouched_cells_byte_identical(tmp_path):
    path = _seed(tmp_path)
    before_cells = json.loads(path.read_text(encoding="utf-8"))["cells"]
    service = NotebookCRUDService(workspace_dir=str(tmp_path))

    await service.add_cell("nb.ipynb", cell_type="markdown", source="new cell\n", index=1)
    after_add = json.loads(path.read_text(encoding="utf-8"))["cells"]
    assert len(after_add) == 4
    assert _source(after_add[1]) == "new cell\n"
    assert after_add[0] == before_cells[0]
    assert after_add[2] == before_cells[1]
    assert after_add[3] == before_cells[2]

    await service.remove_cell("nb.ipynb", index=1)
    after_remove = json.loads(path.read_text(encoding="utf-8"))["cells"]
    assert after_remove == before_cells


@pytest.mark.asyncio
async def test_update_cell_by_id_keeps_the_other_cells_untouched(tmp_path):
    """The id-addressed path must share the same write, not the whole-notebook one."""
    path = _seed(tmp_path)
    before_cells = json.loads(path.read_text(encoding="utf-8"))["cells"]
    service = NotebookCRUDService(workspace_dir=str(tmp_path))

    await service.update_cell("nb.ipynb", cell_id="cell-target", source="x = 3\n")

    after_cells = json.loads(path.read_text(encoding="utf-8"))["cells"]
    assert _source(after_cells[2]) == "x = 3\n"
    assert _svg(after_cells[0]) == _svg(before_cells[0])
    assert after_cells[0] == before_cells[0]


def test_minimal_diff_write_does_not_apply_to_whole_notebook_writes(tmp_path):
    """create/write_notebook keep the canonical serializer (whole new document)."""
    path = tmp_path / "new.ipynb"
    notebook = FileUtils.create_empty_notebook()
    notebook = FileUtils.add_cell(notebook, "code", "x = 1\n")
    FileUtils.write_notebook(notebook, path)
    assert FileUtils.read_notebook(path).cells[0].source == "x = 1\n"
