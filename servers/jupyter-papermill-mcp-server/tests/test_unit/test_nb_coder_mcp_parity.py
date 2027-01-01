"""The two-way test of the MCP creation path, in the papermill job (ms#2261).

The creation has two paths: the json one (the harness writes the whole notebook in
one read-modify-write) and the MCP one (the MCP server creates the notebook cell by
cell, then the model's content goes into those cells, addressed by id). The test
that proves they build the SAME notebook lived in the job of the harness, where the
papermill service cannot be imported: it was SKIPPED there, and the one test that
carries the guarantee never ran.

It lives HERE: this job installs the papermill server, and the harness driver loads
in this environment (the `mcp` client is one of the server's own dependencies).

No engine, no model, no GitHub: the papermill service is the real one, and the
harness is exercised through its own functions.
"""

import asyncio
import importlib.util
import json
from pathlib import Path
from types import SimpleNamespace

from papermill_mcp.services.notebook_crud_service import NotebookCRUDService

# The harness lives beside this server in this repository: the driver is loaded from
# its own tree, the way the driver itself is loaded by the harness job.
DRIVER = (Path(__file__).resolve().parents[3]
          / "sk-agent" / "harness" / "nb_coder" / "nb_coder_driver.py")
_spec = importlib.util.spec_from_file_location("nb_coder_driver", DRIVER)
D = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(D)


META = {
    "kernelspec": {"display_name": "Python 3", "language": "python", "name": "python3"},
    "language_info": {"name": "python", "version": "3.12.1"},
}

PAYLOAD = {"cells": [
    {"cell_type": "markdown", "source": "# Titre"},
    {"cell_type": "code", "source": "print('hello')"},
    {"cell_type": "markdown", "source": "## Suite"},
    {"cell_type": "code", "source": "assert 1 + 1 == 2"},
]}
SRC_TYPES = ["markdown", "code", "markdown", "code"]


class FakePm:
    """A papermill MCP session whose calls are carried out for real by the papermill
    service: the parity is between the two paths of the harness, not between the
    harness and a mock of the server."""

    def __init__(self, service):
        self.service = service
        self.calls: list[dict] = []

    async def call_tool(self, tool, payload, read_timeout_seconds=None):
        self.calls.append({"tool": tool, "payload": dict(payload)})
        p = payload
        if tool == "create_notebook":
            res = await self.service.create_notebook(p["path"],
                                                     kernel=p.get("kernel", "python3"))
        elif tool == "set_notebook_kernelspec":
            res = await self.service.set_kernelspec(p["path"], p["name"],
                                                     display_name=p.get("display_name"),
                                                     language=p.get("language"))
        elif tool == "set_notebook_metadata":
            res = await self.service.set_notebook_metadata(p["path"], p.get("set") or {})
        elif tool == "set_notebook_coursia_id":
            res = await self.service.set_coursia_id(p["path"], p["id"])
        elif tool == "add_cell":
            res = await self.service.add_cell(p["path"], p["cell_type"], p.get("source", ""),
                                              p.get("metadata"), p.get("index"),
                                              p.get("cell_id"))
        elif tool == "update_cell":
            res = await self.service.update_cell(p["path"], index=p.get("index"),
                                                 source=p.get("source"),
                                                 metadata=p.get("metadata"),
                                                 cell_id=p.get("cell_id"))
        else:
            raise AssertionError(f"unexpected tool {tool}")
        return SimpleNamespace(content=[SimpleNamespace(text=json.dumps(res))])


def test_the_two_paths_build_the_same_notebook(tmp_path):
    """THE two-way test: the same payload, the same source types, the same metadata
    -- the json path (one read-modify-write) and the MCP path (the server creates the
    notebook cell by cell) end on the same notebook: the same cells, the same ids,
    the same sources, the same metadata."""
    json_nb = tmp_path / "json.ipynb"
    json_nb.write_text(json.dumps({"cells": [], "metadata": META, "nbformat": 4,
                                   "nbformat_minor": 5}, ensure_ascii=False),
                       encoding="utf-8")
    D.apply_create(json_nb, PAYLOAD, SRC_TYPES)

    plan, _ = D.create_cells_plan(PAYLOAD, SRC_TYPES)
    mcp_nb = tmp_path / "mcp.ipynb"
    service = NotebookCRUDService(workspace_dir=str(tmp_path))
    pm = FakePm(service)
    out = asyncio.run(D.create_via_mcp(pm, mcp_nb, META, plan))
    assert out.get("error") is None, out.get("error")

    a = json.loads(json_nb.read_text(encoding="utf-8"))
    b = json.loads(mcp_nb.read_text(encoding="utf-8"))

    def shape(nb):
        return [(c["cell_type"], c["id"], "".join(c["source"])) for c in nb["cells"]]

    assert shape(a) == shape(b)
    assert shape(b) == [("markdown", "cell-000", "# Titre"),
                        ("code", "cell-001", "print('hello')"),
                        ("markdown", "cell-002", "## Suite"),
                        ("code", "cell-003", "assert 1 + 1 == 2")]
    assert a["metadata"] == b["metadata"]
    for cell_a, cell_b in zip(a["cells"], b["cells"]):
        if cell_a["cell_type"] == "code":
            assert cell_b["execution_count"] is None and cell_b["outputs"] == []


def test_the_two_paths_agree_on_a_twin_without_language_info(tmp_path):
    """The Rust case: the twin carries a kernelspec and NO language_info, while the
    MCP server writes a language_info of its own for a python kernel. The member the
    twin does not carry is REMOVED, so the two paths end on the same metadata."""
    meta = {"kernelspec": {"display_name": ".NET (C#)", "language": "C#",
                           "name": ".net-csharp"}}
    json_nb = tmp_path / "json.ipynb"
    json_nb.write_text(json.dumps({"cells": [], "metadata": meta, "nbformat": 4,
                                   "nbformat_minor": 5}, ensure_ascii=False),
                       encoding="utf-8")
    D.apply_create(json_nb, PAYLOAD, SRC_TYPES)

    plan, _ = D.create_cells_plan(PAYLOAD, SRC_TYPES)
    mcp_nb = tmp_path / "mcp.ipynb"
    service = NotebookCRUDService(workspace_dir=str(tmp_path))
    out = asyncio.run(D.create_via_mcp(FakePm(service), mcp_nb, meta, plan))
    assert out.get("error") is None, out.get("error")

    a = json.loads(json_nb.read_text(encoding="utf-8"))
    b = json.loads(mcp_nb.read_text(encoding="utf-8"))
    assert a["metadata"] == b["metadata"]
    assert "language_info" not in b["metadata"]
    assert b["metadata"]["kernelspec"]["name"] == ".net-csharp"
