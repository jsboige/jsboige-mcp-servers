"""#5194 -- a single-cell edit must leave every other cell byte-identical.

`write_notebook` used to serialize the WHOLE notebook through `nbformat.writes`,
which runs `rwbase.split_lines`: an ``image/svg+xml`` / ``text/*`` output held
as a single string is rewritten as a list of lines, and nbformat's canonical
layout (``indent=1``, ``sort_keys=True``) is imposed on the whole file. Both
forms are valid nbformat and carry the same text, so nothing is lost
semantically -- but an ``update_cell`` on one cell then produces a git diff on
cells nobody edited (reported by CoursIA, 07/12 16:45Z, two SVG outputs of
OTHER cells rewritten).

The write now rebuilds the document from the file's own bytes: the raw JSON
span of every untouched cell is copied verbatim and only the edited cell is
re-serialized by nbformat.

These tests therefore compare BYTES, not parsed objects: they locate the raw
span of a cell in the file text and assert it comes back unchanged. They seed
the on-disk notebook with the string form, as Jupyter and nbformat accept it,
edit one cell, and compare the others byte for byte. They are red on
`8d64376c0` (pre-fix) and must be green after.
"""

import json
import logging
import re

import pytest

from papermill_mcp.services.notebook_crud_service import NotebookCRUDService
from papermill_mcp.utils.file_utils import FileUtils

# A notebook in a style nbformat never writes: 4-space indentation, keys in
# the order they were typed (nbformat sorts them), the SVG output held as a
# single string. The bytes of the cells an edit does not touch must survive it.
NON_CANONICAL_NOTEBOOK = r"""{
    "nbformat": 4,
    "nbformat_minor": 5,
    "metadata": {
        "kernelspec": {
            "name": "python3",
            "display_name": "Python 3",
            "language": "python"
        }
    },
    "cells": [
        {
            "id": "cell-plot",
            "cell_type": "code",
            "source": "plot()",
            "metadata": {},
            "execution_count": 3,
            "outputs": [
                {
                    "output_type": "display_data",
                    "metadata": {},
                    "data": {
                        "image/svg+xml": "<svg xmlns=\"http://www.w3.org/2000/svg\"/>"
                    }
                }
            ]
        },
        {
            "id": "cell-target",
            "cell_type": "code",
            "source": "x = 1",
            "metadata": {},
            "execution_count": null,
            "outputs": []
        }
    ]
}
"""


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


def _seed_non_canonical(tmp_path, name="nb.ipynb"):
    path = tmp_path / name
    path.write_text(NON_CANONICAL_NOTEBOOK, encoding="utf-8", newline="\n")
    return path


def _source(cell):
    """`source` as text: nbformat's split_lines stores it as a list of lines."""
    source = cell["source"]
    return "".join(source) if isinstance(source, list) else source


def _svg(cell):
    return cell["outputs"][0]["data"]["image/svg+xml"]


def _cell_span(text, cell_id):
    """The raw JSON span of the cell carrying `cell_id`, as the file spells it.

    The span is located in the file TEXT, so the two files can be compared byte
    for byte -- a parsed object would already have lost the layout that the
    comparison is about.
    """
    # The cell's own "id" member, never the first occurrence of its value: a
    # cell whose SOURCE quotes the id would be located first otherwise.
    member = re.search(r'"id"\s*:\s*"' + re.escape(cell_id) + r'"', text)
    assert member is not None, f"no cell carries the id {cell_id}"
    start = text.rindex("{", 0, member.start())
    depth = 0
    for position in range(start, len(text)):
        if text[position] == "{":
            depth += 1
        elif text[position] == "}":
            depth -= 1
            if depth == 0:
                return start, position + 1
    raise AssertionError(f"unbalanced cell {cell_id}")


def _raw_cell(text, cell_id):
    start, end = _cell_span(text, cell_id)
    return text[start:end]


def _first_cell_span(text):
    """The raw JSON span of the first cell, located without relying on an id."""
    start = text.index("[", text.index('"cells"')) + 1
    while text[start].isspace():
        start += 1
    _, end = json.JSONDecoder().raw_decode(text, start)
    return start, end


def _without_cell(text, cell_id):
    """The file text with that cell's span removed."""
    start, end = _cell_span(text, cell_id)
    return text[:start] + text[end:]


@pytest.mark.asyncio
async def test_update_cell_leaves_untouched_svg_output_byte_identical(tmp_path):
    path = _seed(tmp_path)
    before_text = path.read_text(encoding="utf-8")
    before_cells = json.loads(before_text)["cells"]
    service = NotebookCRUDService(workspace_dir=str(tmp_path))

    result = await service.update_cell("nb.ipynb", index=2, source="x = 2\n")

    assert result["success"] is True
    after_text = path.read_text(encoding="utf-8")
    after_cells = json.loads(after_text)["cells"]
    assert _source(after_cells[2]) == "x = 2\n"
    assert _svg(after_cells[0]) == _svg(before_cells[0]), "an untouched cell's SVG output was re-serialized"
    assert after_cells[0] == before_cells[0], "an untouched cell was rewritten"
    assert after_cells[1] == before_cells[1], "an untouched cell was rewritten"
    # BYTES, not objects: the untouched cells come back exactly as the file
    # spelled them.
    assert _raw_cell(after_text, "cell-plot") == _raw_cell(before_text, "cell-plot")
    assert _raw_cell(after_text, "cell-text") == _raw_cell(before_text, "cell-text")
    # And nothing else in the document moved either.
    assert _without_cell(after_text, "cell-target") == _without_cell(before_text, "cell-target")


@pytest.mark.asyncio
async def test_update_cell_keeps_the_bytes_of_a_non_canonical_notebook(tmp_path):
    """The promise holds whatever layout the file was written in (#5194).

    nbformat's canonical serializer would re-indent the whole document and
    reorder every key: the untouched cells would come back different BYTES,
    even though they hold the same values.
    """
    path = _seed_non_canonical(tmp_path)
    before_text = path.read_text(encoding="utf-8")
    service = NotebookCRUDService(workspace_dir=str(tmp_path))

    await service.update_cell("nb.ipynb", cell_id="cell-target", source="x = 2\n")

    after_text = path.read_text(encoding="utf-8")
    assert _source(json.loads(after_text)["cells"][1]) == "x = 2\n"
    # The untouched cell keeps its own spelling: key order, indentation, and
    # the SVG output still held as a single string.
    assert _raw_cell(after_text, "cell-plot") == _raw_cell(before_text, "cell-plot")
    assert '"image/svg+xml": "<svg xmlns=\\"http://www.w3.org/2000/svg\\"/>"' in after_text
    # The document around the cells (metadata, version, layout) is untouched.
    assert _without_cell(after_text, "cell-target") == _without_cell(before_text, "cell-target")


@pytest.mark.asyncio
async def test_add_and_remove_cell_leave_untouched_cells_byte_identical(tmp_path):
    path = _seed(tmp_path)
    before_text = path.read_text(encoding="utf-8")
    before_cells = json.loads(before_text)["cells"]
    service = NotebookCRUDService(workspace_dir=str(tmp_path))

    await service.add_cell("nb.ipynb", cell_type="markdown", source="new cell\n", index=1)
    after_add_text = path.read_text(encoding="utf-8")
    after_add = json.loads(after_add_text)["cells"]
    assert len(after_add) == 4
    assert _source(after_add[1]) == "new cell\n"
    assert after_add[0] == before_cells[0]
    assert after_add[2] == before_cells[1]
    assert after_add[3] == before_cells[2]
    for cell_id in ("cell-plot", "cell-text", "cell-target"):
        assert _raw_cell(after_add_text, cell_id) == _raw_cell(before_text, cell_id)

    await service.remove_cell("nb.ipynb", index=1)
    after_remove_text = path.read_text(encoding="utf-8")
    after_remove = json.loads(after_remove_text)["cells"]
    assert after_remove == before_cells
    for cell_id in ("cell-plot", "cell-text", "cell-target"):
        assert _raw_cell(after_remove_text, cell_id) == _raw_cell(before_text, cell_id)


@pytest.mark.asyncio
async def test_update_cell_by_id_keeps_the_other_cells_untouched(tmp_path):
    """The id-addressed path must share the same write, not the whole-notebook one."""
    path = _seed(tmp_path)
    before_text = path.read_text(encoding="utf-8")
    before_cells = json.loads(before_text)["cells"]
    service = NotebookCRUDService(workspace_dir=str(tmp_path))

    await service.update_cell("nb.ipynb", cell_id="cell-target", source="x = 3\n")

    after_text = path.read_text(encoding="utf-8")
    after_cells = json.loads(after_text)["cells"]
    assert _source(after_cells[2]) == "x = 3\n"
    assert _svg(after_cells[0]) == _svg(before_cells[0])
    assert after_cells[0] == before_cells[0]
    assert _raw_cell(after_text, "cell-plot") == _raw_cell(before_text, "cell-plot")
    assert _raw_cell(after_text, "cell-text") == _raw_cell(before_text, "cell-text")


@pytest.mark.asyncio
@pytest.mark.parametrize("minor", [4, 5])
async def test_update_cell_keeps_the_bytes_of_a_notebook_without_cell_ids(tmp_path, minor):
    """The promise holds for a notebook whose cells carry no ``id``.

    A cell id only exists from nbformat 4.5, and nbformat gives one to any
    cell of a 4.5 document that lacks it -- a different one every time the
    document goes through it. A 4.4 notebook, and a 4.5 one written without
    ids, must align with themselves all the same; otherwise the splice
    re-serializes every cell and #5194 is back, without a word.
    """
    path = tmp_path / "nb.ipynb"
    without_ids = re.sub(r'^\s*"id": "[^"]+",\n', "", NON_CANONICAL_NOTEBOOK, flags=re.M)
    assert without_ids.count('"id"') == 0, "the fixture still carries an id"
    path.write_text(
        without_ids.replace('"nbformat_minor": 5', f'"nbformat_minor": {minor}'),
        encoding="utf-8",
        newline="\n",
    )
    before_text = path.read_text(encoding="utf-8")
    service = NotebookCRUDService(workspace_dir=str(tmp_path))

    result = await service.update_cell("nb.ipynb", index=1, source="x = 2\n")

    assert result["success"] is True
    after_text = path.read_text(encoding="utf-8")
    after_cells = json.loads(after_text)["cells"]
    assert len(after_cells) == 2
    assert _source(after_cells[1]) == "x = 2\n"
    # The untouched cell keeps its own bytes: key order, 4-space indentation,
    # and the SVG output still held as a single string.
    start, end = _first_cell_span(after_text)
    before_start, before_end = _first_cell_span(before_text)
    assert after_text[start:end] == before_text[before_start:before_end]
    assert '"image/svg+xml": "<svg xmlns=\\"http://www.w3.org/2000/svg\\"/>' in after_text
    assert json.loads(after_text)["nbformat_minor"] == minor


def test_alignment_key_of_a_cell_without_id_is_stable():
    """The key must not depend on an id nbformat invents on the fly."""
    cell = {
        "cell_type": "code",
        "source": "x = 1\n",
        "metadata": {},
        "execution_count": None,
        "outputs": [],
    }

    key = FileUtils._canonical_key(cell)

    assert key == FileUtils._canonical_key(cell)
    assert "id" not in json.loads(key), "the key carries an id the cell never had"


def test_alignment_key_still_tells_two_same_content_cells_apart_by_id():
    """Dropping INVENTED ids must not drop the real ones: two cells with the
    same content and different ids are two cells."""
    cell = {
        "cell_type": "code",
        "source": "",
        "metadata": {},
        "execution_count": None,
        "outputs": [],
    }

    assert FileUtils._canonical_key({"id": "cell-a", **cell}) != FileUtils._canonical_key(
        {"id": "cell-b", **cell}
    )


def test_cell_span_locates_the_id_member_not_a_quoted_copy():
    """The helper reads the cell's "id" member, not any occurrence of its value."""
    text = '{"cells": [{"id": "cell-a", "source": "see \\"cell-b\\" below"}, {"id": "cell-b", "source": "x"}]}'

    start, end = _cell_span(text, "cell-b")

    assert text[start:end] == '{"id": "cell-b", "source": "x"}'


def test_a_declined_splice_says_so_in_the_log(tmp_path, caplog):
    """The canonical write is a correct outcome; a silent one is not."""
    path = tmp_path / "nb.ipynb"
    path.write_text('{"nbformat": 4, "nbformat_minor": 5, "metadata": {}}', encoding="utf-8")
    notebook = FileUtils.add_cell(FileUtils.create_empty_notebook(), "code", "x = 1\n")

    with caplog.at_level(logging.INFO, logger="papermill_mcp.utils.file_utils"):
        FileUtils.write_notebook(notebook, path, keep_cells_from=path)

    assert FileUtils.read_notebook(path).cells[0].source == "x = 1\n"
    assert [record.getMessage() for record in caplog.records if "keep_cells_from" in record.getMessage()]


def test_minimal_diff_write_does_not_apply_to_whole_notebook_writes(tmp_path):
    """create/write_notebook keep the canonical serializer (whole new document)."""
    path = tmp_path / "new.ipynb"
    notebook = FileUtils.create_empty_notebook()
    notebook = FileUtils.add_cell(notebook, "code", "x = 1\n")
    FileUtils.write_notebook(notebook, path)
    assert FileUtils.read_notebook(path).cells[0].source == "x = 1\n"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "fragments",
    [
        list("print(1)\nprint(2)\n"),
        ["print(1)", "\n", "print(2)", "\n"],
    ],
    ids=["one character per fragment", "line break on its own"],
)
async def test_a_source_cut_elsewhere_than_at_line_breaks_is_left_alone(tmp_path, fragments):
    """CoursIA notebooks hold such cells (Texte-21 and Texte-23, for two).

    Both spellings are valid and read back as the same source, but the
    alignment compared the file's list to the lines nbformat writes: the cell
    never matched itself, and editing its neighbour rewrote it.
    """
    spelled = json.dumps(fragments, ensure_ascii=False)
    path = tmp_path / "nb.ipynb"
    path.write_text(
        '{\n "cells": [\n'
        '  {"cell_type": "code", "execution_count": 1, "id": "cell-plot", "metadata": {},'
        f' "outputs": [{{"name": "stdout", "output_type": "stream", "text": {spelled}}}],'
        f' "source": {spelled}}},\n'
        '  {"cell_type": "markdown", "id": "cell-target", "metadata": {}, "source": ["a"]}\n'
        ' ],\n "metadata": {},\n "nbformat": 4,\n "nbformat_minor": 5\n}\n',
        encoding="utf-8",
        newline="\n",
    )
    before_text = path.read_text(encoding="utf-8")
    service = NotebookCRUDService(workspace_dir=str(tmp_path))

    await service.update_cell("nb.ipynb", cell_id="cell-target", source="b")

    after_text = path.read_text(encoding="utf-8")
    assert _source(json.loads(after_text)["cells"][1]) == "b"
    assert _raw_cell(after_text, "cell-plot") == _raw_cell(before_text, "cell-plot")
