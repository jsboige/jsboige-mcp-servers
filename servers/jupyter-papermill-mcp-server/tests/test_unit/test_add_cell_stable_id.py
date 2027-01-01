"""`add_cell` may carry a stable cell id (ms#2261 — the sequential creation path).

The harness builds a notebook through the MCP server: the skeleton first, then one
`add_cell` per cell, each with an id it chose. A cell addressed later (a builder's
write, an operator's repair) must find THAT cell, not the one that happens to sit
at the same index. Without a writable id the only address is the position, and a
cell inserted before it moves the target.

The nbformat 4.5+ rules are the server's own: an id outside them is REFUSED, never
repaired -- a rewritten id would break the addressing the caller already published.
"""

import json
from pathlib import Path

import pytest

from papermill_mcp.services.notebook_crud_service import NotebookCRUDService


@pytest.fixture
def crud_service(temp_dir):
    temp_dir.mkdir(parents=True, exist_ok=True)
    return NotebookCRUDService(workspace_dir=str(temp_dir))


def _cells(path: Path) -> list:
    return json.loads(path.read_text(encoding="utf-8"))["cells"]


@pytest.mark.asyncio
async def test_add_cell_carries_the_given_id(crud_service, temp_dir):
    await crud_service.create_notebook("stable.ipynb", kernel="python3")
    result = await crud_service.add_cell("stable.ipynb", cell_type="code",
                                         source="print('hello')", index=0,
                                         cell_id="cell-000")
    assert result["success"] is True
    cells = _cells(temp_dir / "stable.ipynb")
    assert len(cells) == 1
    assert cells[0]["id"] == "cell-000"


@pytest.mark.asyncio
async def test_the_ids_are_kept_in_order(crud_service, temp_dir):
    await crud_service.create_notebook("ordered.ipynb", kernel="python3")
    for k in range(3):
        await crud_service.add_cell("ordered.ipynb", cell_type="code",
                                     source=f"x = {k}", index=k, cell_id=f"cell-{k:03d}")
    cells = _cells(temp_dir / "ordered.ipynb")
    assert [c["id"] for c in cells] == ["cell-000", "cell-001", "cell-002"]
    assert ["".join(c["source"]) for c in cells] == ["x = 0", "x = 1", "x = 2"]


@pytest.mark.asyncio
async def test_without_an_id_the_cell_still_carries_one(crud_service, temp_dir):
    await crud_service.create_notebook("random.ipynb", kernel="python3")
    await crud_service.add_cell("random.ipynb", cell_type="code", source="x = 1")
    cells = _cells(temp_dir / "random.ipynb")
    assert cells[0]["id"]                      # nbformat draws one


@pytest.mark.asyncio
@pytest.mark.parametrize("bad", ["", "cell 000", "cell/000", "é", "x" * 65])
async def test_an_id_outside_the_nbformat_rules_is_refused(crud_service, temp_dir, bad):
    await crud_service.create_notebook("refused.ipynb", kernel="python3")
    with pytest.raises(ValueError):
        await crud_service.add_cell("refused.ipynb", cell_type="code", source="x = 1",
                                     cell_id=bad)
    assert _cells(temp_dir / "refused.ipynb") == []      # nothing half-added stays


@pytest.mark.asyncio
async def test_an_id_the_notebook_already_carries_is_refused(crud_service, temp_dir):
    """The same id twice is REFUSED, never repaired: nbformat rewrites the duplicate
    when it writes the file, and the caller would then address a cell that is not the
    one it created (review of ms#2608, 01/01 -- two `add_cell` with `cell-000` left
    `['cell-000', '72f96fad']` on disk)."""
    await crud_service.create_notebook("twice.ipynb", kernel="python3")
    await crud_service.add_cell("twice.ipynb", cell_type="code", source="x = 1",
                                 index=0, cell_id="cell-000")
    with pytest.raises(ValueError):
        await crud_service.add_cell("twice.ipynb", cell_type="code", source="y = 2",
                                     index=1, cell_id="cell-000")
    cells = _cells(temp_dir / "twice.ipynb")
    assert [c["id"] for c in cells] == ["cell-000"]        # nothing added, nothing repaired
    assert "".join(cells[0]["source"]) == "x = 1"
