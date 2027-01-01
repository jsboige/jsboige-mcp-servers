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

These tests pin the harness side of that path -- the call sequence, the ids, the
refusals (a server that does not answer, an answer that is not the positive one):
  * the call sequence, the ids, the refusals when the server does not answer;
  * the trace that keeps the tool and the cell, not the whole source;
  * the PARITY with the json path -- in the papermill job, where the service can
    be imported (servers/jupyter-papermill-mcp-server/tests/test_unit/
    test_nb_coder_mcp_parity.py);
  * the server side (its own tree) -- `add_cell` carries the id it is given, and
    refuses one the notebook already carries.

No engine, no model, no GitHub: the harness is exercised through its own
functions.
"""

import asyncio
import importlib.util
import json
import sys
from pathlib import Path
from types import SimpleNamespace

HERE = Path(__file__).resolve().parent
_spec = importlib.util.spec_from_file_location(
    "nb_coder_driver", HERE / "nb_coder_driver.py")
D = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(D)

# The PARITY tests live in the papermill job now
# (servers/jupyter-papermill-mcp-server/tests/test_unit/test_nb_coder_mcp_parity.py):
# in the job of the harness the papermill service cannot be imported, and the two
# tests that prove the two paths build the SAME notebook were SKIPPED there.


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


def _answer_raw(text: str):
    """What the MCP client hands back when the answer is NOT JSON: the framework's own
    rendering of an error (`Unknown tool: ...`). `pm_call` wraps it as {"raw": text}."""
    return SimpleNamespace(content=[SimpleNamespace(text=text)])


class FakePm:
    """A papermill MCP session. With a `service`, the calls are carried out for
    real by the papermill service; without one, they only answer success."""

    def __init__(self, service=None, fail_on: str | None = None,
                 fail_raw_on: str | None = None):
        self.calls: list[dict] = []
        self.service = service
        self.fail_on = fail_on
        self.fail_raw_on = fail_raw_on

    async def call_tool(self, tool, payload, read_timeout_seconds=None):
        self.calls.append({"tool": tool, "payload": dict(payload)})
        if self.fail_raw_on == tool:
            return _answer_raw(f"Unknown tool: {tool}")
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


def test_an_answer_that_is_not_json_is_not_a_success(tmp_path):
    """The framework's own error rendering is NOT a success: it answers a missing tool
    with a text that is not JSON, and `pm_call` wraps it as {"raw": ...} -- no "error"
    key, no "success" key. Read as a success, the creation went on and left two EMPTY
    cells on disk (measured on the real server, review of ms#2608, 01/01)."""
    plan, _ = D.create_cells_plan(PAYLOAD, SRC_TYPES)
    nb = tmp_path / "nb.ipynb"
    pm = FakePm(fail_raw_on="update_cell")
    out = asyncio.run(D.create_via_mcp(pm, nb, META, plan))
    assert out["error"].startswith("update_cell:")
    assert out["cells_written"] == 0
    assert not nb.exists()


def test_the_trace_keeps_the_tool_and_the_cell_not_the_whole_source(tmp_path):
    """The creation report goes into the run record: the payload of each call would
    carry every source a second time (the model wrote it once). The tool and the cell
    it addressed are enough."""
    plan, _ = D.create_cells_plan(PAYLOAD, SRC_TYPES)
    pm = FakePm()
    out = asyncio.run(D.create_via_mcp(pm, tmp_path / "nb.ipynb", META, plan))
    assert out["calls"][0] == {"tool": "create_notebook", "cell_id": None}
    ups = [c for c in out["calls"] if c["tool"] == "update_cell"]
    assert [c["cell_id"] for c in ups] == ["cell-000", "cell-001", "cell-002", "cell-003"]
    assert all("payload" not in c for c in out["calls"])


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
# The two parity tests live in the papermill job now
# (servers/jupyter-papermill-mcp-server/tests/test_unit/test_nb_coder_mcp_parity.py):
# the papermill service cannot be imported in the job of the harness, so they were
# SKIPPED there -- the one test that proves the two paths build the SAME notebook
# never ran. They would be skipped again here: the harness job must not depend on the
# papermill tree.

