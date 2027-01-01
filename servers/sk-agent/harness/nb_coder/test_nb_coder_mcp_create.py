#!/usr/bin/env python3
"""The sequential creation path through MCP (ms#2261).

The creation modes were refused with `--write-mode mcp`: the harness assembles
the whole notebook in one write, and the MCP cell tools would have raced on an
empty skeleton. A seat whose rule allows notebook edition ONLY through the
jupyter-papermill MCP could therefore not create a notebook at all.

The path that answers it: the MCP SERVER creates the notebook (skeleton, then
one cell per call, each with a stable id), and the model's content goes into
those cells, addressed by id. ONE writer, one awaited call at a time -- the
race is gone by construction.

These tests pin the two directions of that path:
  * the harness side -- the call sequence, the ids, the refusal when the server
    does not answer, and the PARITY with the json path (the same source, the
    same cells, the same ids, the same metadata);
  * the server side (its own tree) -- `add_cell` carries the id it is given.

No engine, no model, no GitHub: the papermill service is the real one when the
tree is next to this file, and the harness is exercised through its own
functions.
"""

import asyncio
import importlib.util
import json
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

HERE = Path(__file__).resolve().parent
_spec = importlib.util.spec_from_file_location(
    "nb_coder_driver", HERE / "nb_coder_driver.py")
D = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(D)

# The papermill server lives next to the harness in this tree (the driver spawns
# it from there): the parity test uses the REAL service, not a mock of it.
PM_TREE = (HERE / "../../../jupyter-papermill-mcp-server").resolve()
if str(PM_TREE) not in sys.path:
    sys.path.insert(0, str(PM_TREE))
try:                                    # the parity test needs it; the rest does not
    from papermill_mcp.services.notebook_crud_service import NotebookCRUDService
except Exception:                       # pragma: no cover - the tree without the server
    NotebookCRUDService = None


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


def _answer(payload: dict):
    """What the MCP client hands back: the tool's JSON, as text."""
    return SimpleNamespace(content=[SimpleNamespace(text=json.dumps(payload))])


class FakePm:
    """A papermill MCP session. With a `service`, the calls are carried out for
    real by the papermill service; without one, they only answer success."""

    def __init__(self, service=None, fail_on: str | None = None):
        self.calls: list[dict] = []
        self.service = service
        self.fail_on = fail_on

    async def call_tool(self, tool, payload, read_timeout_seconds=None):
        self.calls.append({"tool": tool, "payload": dict(payload)})
        if self.fail_on == tool:
            return _answer({"error": "the server did not answer", "success": False})
        if self.service is None:
            return _answer({"success": True, "tool": tool})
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
        return _answer(res)


def _tools(pm) -> list[str]:
    return [c["tool"] for c in pm.calls]


# ------------------------------------------------------------------ the plan
def test_the_plan_is_the_one_the_json_path_writes():
    """Both paths read the SAME plan: the cells a creation writes and the ones it
    refuses (an invalid type, an empty source) are decided once."""
    payload = {"cells": [
        {"cell_type": "markdown", "source": "# Titre"},
        {"cell_type": "code", "source": "   "},          # empty -> refused
        {"cell_type": "quote", "source": "bad"},          # invalid type -> refused
        {"cell_type": "code", "source": "x = 1"},
    ]}
    plan, rep = D.create_cells_plan(payload, None)
    assert [c["id"] for c in plan] == ["cell-000", "cell-003"]   # the refusals leave gaps
    assert rep["empty_sources"] == [1] and len(rep["errors"]) == 1
    assert rep["cells_written"] == 2 and rep["types"] == ["markdown", "code"]


def test_the_plan_imposes_the_source_type():
    """A declared type that differs from the source cell's is imposed on the cell
    (ms#2203): the plan carries the imposed type, so both paths impose it."""
    plan, rep = D.create_cells_plan(
        {"cells": [{"cell_type": "markdown", "source": "x = 1"}]}, ["code"])
    assert plan[0]["cell_type"] == "code"
    assert rep["type_coerced"] == [[0, "markdown", "code"]]


# ------------------------------------------------------------------ the calls
def test_the_creation_is_a_sequenced_list_of_calls(tmp_path):
    plan, _ = D.create_cells_plan(PAYLOAD, SRC_TYPES)
    pm = FakePm()
    out = asyncio.run(D.create_via_mcp(pm, tmp_path / "nb.ipynb", META, plan))
    assert out.get("error") is None
    assert out["cells_written"] == 4
    assert _tools(pm) == (["create_notebook", "set_notebook_kernelspec",
                            "set_notebook_metadata"]
                           + ["add_cell"] * 4 + ["update_cell"] * 4)
    # the skeleton first: every cell is created EMPTY, with the id the harness chose
    adds = [c["payload"] for c in pm.calls if c["tool"] == "add_cell"]
    assert [a["cell_id"] for a in adds] == ["cell-000", "cell-001", "cell-002", "cell-003"]
    assert [a["source"] for a in adds] == [""] * 4
    assert [a["index"] for a in adds] == [0, 1, 2, 3]
    # then the content, addressed by id
    ups = [c["payload"] for c in pm.calls if c["tool"] == "update_cell"]
    assert [u["cell_id"] for u in ups] == ["cell-000", "cell-001", "cell-002", "cell-003"]
    assert "".join(ups[1]["source"]) == "print('hello')"


def test_the_kernel_of_the_skeleton_is_the_twin_s(tmp_path):
    plan, _ = D.create_cells_plan(PAYLOAD, SRC_TYPES)
    pm = FakePm()
    asyncio.run(D.create_via_mcp(pm, tmp_path / "nb.ipynb", META, plan))
    first = pm.calls[0]
    assert first["tool"] == "create_notebook" and first["payload"]["kernel"] == "python3"


def test_a_server_that_does_not_answer_leaves_nothing_behind(tmp_path):
    """The refusal is loud and the half-built notebook is gone: a notebook that looks
    built would be read as one."""
    plan, _ = D.create_cells_plan(PAYLOAD, SRC_TYPES)
    nb = tmp_path / "nb.ipynb"
    pm = FakePm(fail_on="add_cell")
    out = asyncio.run(D.create_via_mcp(pm, nb, META, plan))
    assert out["error"].startswith("add_cell:")
    assert out["cells_written"] == 0
    assert not nb.exists()


def test_a_server_that_does_not_answer_the_creation_leaves_nothing_behind(tmp_path):
    plan, _ = D.create_cells_plan(PAYLOAD, SRC_TYPES)
    nb = tmp_path / "nb.ipynb"
    pm = FakePm(fail_on="create_notebook")
    out = asyncio.run(D.create_via_mcp(pm, nb, META, plan))
    assert out["error"].startswith("create_notebook:")
    assert not nb.exists()


def test_a_spec_grain_may_ask_for_the_mcp_write_mode(monkeypatch, tmp_path):
    """--from-spec + --write-mode mcp is accepted too (the same path: the MCP server
    creates the notebook)."""
    seen = {}

    async def fake_run(args, rec):
        seen["write_mode"] = args.write_mode
        seen["from_spec"] = args.from_spec
        return rec

    monkeypatch.setattr(D, "run", fake_run)
    monkeypatch.setattr(sys, "argv", ["nb_coder_driver.py",
                                      "--issue", "1", "--notebook", "A/B.ipynb",
                                      "--from-spec", "--meta-from", "A/M.ipynb",
                                      "--repo", "D:/nope", "--out-dir", str(tmp_path),
                                      "--write-mode", "mcp", "--max-stage", "0"])
    D.main()
    assert seen["write_mode"] == "mcp" and seen["from_spec"]


# ------------------------------------------------------------------ the parity
@pytest.mark.skipif(NotebookCRUDService is None,
                    reason="the papermill server tree is not next to the harness")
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
    pm = FakePm(service=service)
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


@pytest.mark.skipif(NotebookCRUDService is None,
                    reason="the papermill server tree is not next to the harness")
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
    out = asyncio.run(D.create_via_mcp(FakePm(service=service), mcp_nb, meta, plan))
    assert out.get("error") is None, out.get("error")

    a = json.loads(json_nb.read_text(encoding="utf-8"))
    b = json.loads(mcp_nb.read_text(encoding="utf-8"))
    assert a["metadata"] == b["metadata"]
    assert "language_info" not in b["metadata"]
    assert b["metadata"]["kernelspec"]["name"] == ".net-csharp"
