"""#5434 -- ``read_cells(mode="list")`` reports ``has_outputs`` from the FILE.

Reported by myia-po-2025:CoursIA (global, 15/12 11:15Z): on a notebook whose 17
code cells all carry outputs, the list mode answered ``has_outputs: false`` for
every one of them, while ``inspect_notebook(mode="outputs")`` counted 17/17.

The cause is in the reader, not in the flag's expression: the list mode loads
the notebook through ``FileUtils.read_notebook_light`` (#2108), which EMPTIES
the ``outputs`` list of every code cell before the notebook is rebuilt, and the
flag was computed as ``bool(cell.outputs)`` on that stripped view -- False for
every code cell of every notebook.

Each test compares the flag to the cells' real content, on a notebook WITH
outputs (stream, display_data with base64, error, execute_result) and on one
WITHOUT.
"""

import base64

import nbformat
import pytest
from nbformat.v3 import (
    new_code_cell as new_code_cell_v3,
    new_notebook as new_notebook_v3,
    new_output as new_output_v3,
    new_worksheet,
)
from nbformat.v4 import (
    new_code_cell,
    new_markdown_cell,
    new_notebook,
    new_output,
    new_raw_cell,
)

from papermill_mcp.config import MCPConfig
from papermill_mcp.services.notebook_service import NotebookService
from papermill_mcp.utils.file_utils import FileUtils

# A 1x1 transparent PNG, as a notebook stores it (base64 text).
PNG_1X1 = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kg"
    "AAAABJRU5ErkJggg=="
)
assert PNG_1X1[:4] == b"\x89PNG"

# Cell indexes of the notebook with outputs, by what the file holds.
STREAM_CELL, DISPLAY_CELL, ERROR_CELL, SILENT_CELL, RESULT_CELL = 1, 2, 3, 4, 6
CELLS_WITH_OUTPUTS = {STREAM_CELL, DISPLAY_CELL, ERROR_CELL, RESULT_CELL}


def _notebook_with_outputs():
    notebook = new_notebook()
    notebook.cells = [
        new_markdown_cell("# Title"),
        new_code_cell("print('hello')", execution_count=1),
        new_code_cell("plot()", execution_count=2),
        new_code_cell("1 / 0", execution_count=3),
        new_code_cell("x = 1"),
        new_raw_cell("raw"),
        new_code_cell("x + 1", execution_count=4),
    ]
    notebook.cells[STREAM_CELL].outputs = [
        new_output("stream", name="stdout", text="hello\n")
    ]
    notebook.cells[DISPLAY_CELL].outputs = [
        new_output(
            "display_data",
            data={"image/png": base64.b64encode(PNG_1X1).decode("ascii"), "text/plain": "<Figure>"},
            metadata={},
        )
    ]
    notebook.cells[ERROR_CELL].outputs = [
        new_output(
            "error",
            ename="ZeroDivisionError",
            evalue="division by zero",
            traceback=["Traceback (most recent call last)", "ZeroDivisionError: division by zero"],
        )
    ]
    notebook.cells[RESULT_CELL].outputs = [
        new_output("execute_result", data={"text/plain": ["2"]}, metadata={}, execution_count=4)
    ]
    return notebook


@pytest.fixture
def service():
    return NotebookService(MCPConfig())


@pytest.fixture
def notebook_with_outputs(tmp_path):
    path = tmp_path / "with_outputs.ipynb"
    nbformat.write(_notebook_with_outputs(), str(path))
    return path


@pytest.fixture
def notebook_without_outputs(tmp_path):
    path = tmp_path / "without_outputs.ipynb"
    notebook = new_notebook()
    notebook.cells = [
        new_markdown_cell("# Title"),
        new_code_cell("x = 1"),
        new_code_cell("print(x)"),
        new_raw_cell("raw"),
    ]
    nbformat.write(notebook, str(path))
    return path


@pytest.fixture
def legacy_notebook_v3(tmp_path):
    """A nbformat 3 file: its cells live under ``worksheets``, not ``cells``."""
    notebook = new_notebook_v3()
    worksheet = new_worksheet()
    with_output = new_code_cell_v3(input="print(1)")
    with_output.outputs = [new_output_v3("stream", output_text="1\n", stream="stdout")]
    worksheet.cells = [with_output, new_code_cell_v3(input="x = 2")]
    notebook.worksheets = [worksheet]
    path = tmp_path / "legacy.ipynb"
    path.write_text(nbformat.writes(notebook), encoding="utf-8")
    return path


class TestListModeHasOutputs:
    @pytest.mark.asyncio
    async def test_list_reports_has_outputs_from_the_file(self, service, notebook_with_outputs):
        """One flag per code cell, equal to what the file holds for that cell."""
        result = await service.read_cells(notebook_with_outputs, mode="list")

        assert result["success"] is True
        assert result["mode"] == "list"
        cells = {cell["index"]: cell for cell in result["cells"]}
        order = (STREAM_CELL, DISPLAY_CELL, ERROR_CELL, SILENT_CELL, RESULT_CELL)
        assert [cells[i]["has_outputs"] for i in order] == [True, True, True, False, True]

    @pytest.mark.asyncio
    async def test_list_stays_light_and_skips_non_code_cells(self, service, notebook_with_outputs):
        """The fix must not reintroduce what #2108 removed: no payload travels."""
        result = await service.read_cells(notebook_with_outputs, mode="list")

        for cell in result["cells"]:
            assert "outputs" not in cell
            if cell["cell_type"] != "code":
                assert "has_outputs" not in cell
            else:
                assert isinstance(cell["has_outputs"], bool)

    @pytest.mark.asyncio
    async def test_list_agrees_with_inspect_notebook_outputs(self, service, notebook_with_outputs):
        """The two tools that contradicted each other on the same file now agree."""
        listed = await service.read_cells(notebook_with_outputs, mode="list")
        inspected = await service.inspect_notebook(notebook_with_outputs, mode="outputs")

        analysis = inspected["output_analysis"]
        flagged = {cell["index"] for cell in listed["cells"] if cell.get("has_outputs")}
        with_outputs = {
            cell["index"] for cell in analysis["cells"] if cell["output_count"] > 0
        }
        assert flagged == with_outputs == CELLS_WITH_OUTPUTS
        assert len(flagged) == analysis["cells_with_outputs"]

    @pytest.mark.asyncio
    async def test_list_on_a_notebook_without_outputs(self, service, notebook_without_outputs):
        """No output in the file: the flag is False, and is still present."""
        result = await service.read_cells(notebook_without_outputs, mode="list")

        code_cells = [cell for cell in result["cells"] if cell["cell_type"] == "code"]
        assert len(code_cells) == 2
        assert [cell["has_outputs"] for cell in code_cells] == [False, False]

    @pytest.mark.asyncio
    async def test_other_modes_still_carry_the_outputs(self, service, notebook_with_outputs):
        """The light read serves the list mode only; the other modes are unchanged."""
        single = await service.read_cells(notebook_with_outputs, mode="single", index=ERROR_CELL)
        assert [o["output_type"] for o in single["cell"]["outputs"]] == ["error"]

        everything = await service.read_cells(notebook_with_outputs, mode="all")
        assert [o["output_type"] for o in everything["cells"][DISPLAY_CELL]["outputs"]] == [
            "display_data"
        ]
        assert "outputs" not in everything["cells"][SILENT_CELL]

    @pytest.mark.asyncio
    async def test_notebook_upgraded_from_an_older_major_version(self, service, legacy_notebook_v3):
        """A v3 file has no top-level ``cells``: nothing is stripped there, the
        flags are empty, and the flag still reads true for the cell with an output."""
        result = await service.read_cells(legacy_notebook_v3, mode="list")

        assert [cell["cell_type"] for cell in result["cells"]] == ["code", "code"]
        assert [cell["has_outputs"] for cell in result["cells"]] == [True, False]


class TestLightReader:
    def test_strips_the_outputs_and_reports_the_file_flags(self, notebook_with_outputs):
        """The flags describe the FILE; the notebook it returns keeps its outputs stripped."""
        light, flags = FileUtils.read_notebook_light_with_output_flags(notebook_with_outputs)

        assert flags == [False, True, True, True, False, False, True]
        code_cells = [cell for cell in light.cells if cell.cell_type == "code"]
        assert len(code_cells) == 5
        assert [cell["outputs"] for cell in code_cells] == [[], [], [], [], []]

    def test_no_flags_when_nothing_was_stripped(self, legacy_notebook_v3):
        """No top-level ``cells`` to walk: no flag, and the outputs stay in view."""
        light, flags = FileUtils.read_notebook_light_with_output_flags(legacy_notebook_v3)

        assert flags == []
        assert len(light.cells) == 2
        assert light.cells[0]["outputs"] and not light.cells[1]["outputs"]

    def test_single_value_reader_keeps_its_contract(self, notebook_with_outputs):
        """#2108: read_notebook_light still returns a notebook and nothing else."""
        light = FileUtils.read_notebook_light(notebook_with_outputs)

        assert isinstance(light, dict)
        assert all(not cell["outputs"] for cell in light.cells if cell.cell_type == "code")

    def test_missing_file_is_still_reported(self, tmp_path):
        with pytest.raises(FileNotFoundError):
            FileUtils.read_notebook_light_with_output_flags(tmp_path / "absent.ipynb")
