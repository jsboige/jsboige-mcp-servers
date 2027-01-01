"""write_notebook reads an empty metadata ("" or null) as an empty object.

Some callers reach the tool through a layer that turns `{}` into `""`. A cell
then arrived with `metadata: ""` and every write failed with "'' is not of type
'object'", a message whose path names the notebook metadata, not the cell's.
"""

import asyncio
import json

import pytest

from papermill_mcp.services.notebook_crud_service import NotebookCRUDService


def _write(tmp_path, content):
    service = NotebookCRUDService(str(tmp_path))
    asyncio.run(service.write_notebook("nb.ipynb", content))
    return json.loads((tmp_path / "nb.ipynb").read_text(encoding="utf-8"))


@pytest.mark.parametrize("empty", ["", None, {}])
@pytest.mark.parametrize("cell_type", ["markdown", "code", "raw"])
def test_empty_cell_metadata_is_written_as_an_object(tmp_path, cell_type, empty):
    cell = {"cell_type": cell_type, "metadata": empty, "source": "probe"}
    written = _write(tmp_path, {"cells": [cell], "metadata": {}})
    assert written["cells"][0]["metadata"] == {}


@pytest.mark.parametrize("empty", ["", None, {}])
def test_empty_notebook_metadata_is_written_as_an_object(tmp_path, empty):
    written = _write(tmp_path, {"cells": [], "metadata": empty})
    assert written["metadata"] == {}


@pytest.mark.parametrize("empty", ["", None, {}])
def test_empty_output_metadata_is_written_as_an_object(tmp_path, empty):
    output = {
        "output_type": "display_data",
        "data": {"text/plain": "x"},
        "metadata": empty,
    }
    cell = {"cell_type": "code", "source": "x", "outputs": [output]}
    written = _write(tmp_path, {"cells": [cell]})
    assert written["cells"][0]["outputs"][0]["metadata"] == {}


def test_a_stream_output_gains_no_metadata(tmp_path):
    output = {"output_type": "stream", "name": "stdout", "text": "x"}
    cell = {"cell_type": "code", "source": "x", "outputs": [output]}
    written = _write(tmp_path, {"cells": [cell]})
    assert "metadata" not in written["cells"][0]["outputs"][0]


def test_a_real_metadata_is_kept(tmp_path):
    cell = {"cell_type": "code", "source": "x", "metadata": {"tags": ["parameters"]}}
    written = _write(
        tmp_path, {"cells": [cell], "metadata": {"coursia": {"id": "probe"}}}
    )
    assert written["cells"][0]["metadata"] == {"tags": ["parameters"]}
    assert written["metadata"]["coursia"] == {"id": "probe"}


def test_a_non_object_metadata_is_still_refused(tmp_path):
    cell = {"cell_type": "markdown", "metadata": "tags", "source": "x"}
    with pytest.raises(Exception, match="is not of type 'object'"):
        _write(tmp_path, {"cells": [cell]})
    assert not (tmp_path / "nb.ipynb").exists()
