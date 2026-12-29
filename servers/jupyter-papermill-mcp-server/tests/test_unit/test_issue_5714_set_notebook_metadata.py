"""roo-extensions#5714 -- set dotted metadata members, touching no other byte.

Three demands of myia-po-2028:CoursIA on 23/12 (metadata.cost,
metadata.papermill.output_path, metadata.execution_signature), and no way to
answer them: ``NotebookEdit`` is denied by the harness, and the only setters
this MCP exposes are ``set_notebook_kernelspec`` (roo-extensions#5462) and
``set_notebook_coursia_id`` (roo-extensions#5528), one field per tool.

``set_notebook_metadata`` generalises the splice of those two: each key is a
dotted path under ``metadata``, the value replaces the member (``None``
removes it), and every other byte -- cells, outputs (base64 included), cell
ids, the other metadata, line endings -- is written back as it was read. A
``dry_run`` reports what a real call would write, and writes nothing.
"""

import inspect
import json
import os

import pytest

from papermill_mcp.config import MCPConfig
from papermill_mcp.services.notebook_service import NotebookService
from papermill_mcp.utils.file_utils import FileUtils

NAME = "analysis.ipynb"
# A 1x1 transparent PNG, as a notebook stores it (base64 text).
PNG_1X1_B64 = (
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kg"
    "AAAABJRU5ErkJggg=="
)


def _notebook():
    """A notebook with base64 outputs, cell ids and the three target members."""
    return {
        "nbformat": 4,
        "nbformat_minor": 5,
        "metadata": {
            "kernelspec": {"display_name": "Python 3", "language": "python", "name": "python3"},
            "language_info": {"name": "python"},
            "coursia": {"id": "nb-0123456789"},
            "papermill": {"input_path": "in.ipynb", "output_path": "out.ipynb"},
            "cost": {"tokens": 10},
        },
        "cells": [
            {
                "cell_type": "code",
                "execution_count": 1,
                "id": "a1b2c3d4",
                "metadata": {"cost": {"tokens": 99}},
                "outputs": [
                    {
                        "output_type": "display_data",
                        "data": {"image/png": PNG_1X1_B64},
                        "metadata": {},
                    }
                ],
                "source": ["plot()"],
            }
        ],
    }


def _text(notebook, crlf=False):
    text = json.dumps(notebook, indent=2) + "\n"
    return text.replace("\n", "\r\n") if crlf else text


def _write(tmp_path, notebook=None, crlf=False):
    path = tmp_path / NAME
    text = _text(_notebook() if notebook is None else notebook, crlf=crlf)
    path.write_bytes(text.encode("utf-8"))
    return path, text


def _write_raw(tmp_path, raw):
    path = tmp_path / NAME
    path.write_bytes(raw.encode("utf-8"))
    return path


@pytest.fixture
def service():
    return NotebookService(MCPConfig())


class TestSplice:
    @pytest.mark.parametrize("crlf", [False, True])
    @pytest.mark.asyncio
    async def test_the_three_asked_fields_and_nothing_else(self, service, tmp_path, crlf):
        """Done-when 1: the three members are set, every other byte identical."""
        path, text = _write(tmp_path, crlf=crlf)
        ask = {
            "cost": {"tokens": 1234},
            "papermill.output_path": "D:/out/analysis.ipynb",
            "execution_signature": "abc123",
        }

        result = await service.set_notebook_metadata(str(path), set=ask)

        after = path.read_bytes()
        assert result == {
            "path": str(path),
            "success": True,
            "changed": True,
            "would_change": True,
            "created": ["execution_signature"],
            "dry_run": False,
            "before": {
                "cost": {"tokens": 10},
                "papermill.output_path": "out.ipynb",
                "execution_signature": None,
            },
            "after": ask,
        }
        # The old literals were in the file once each: swapping just those, and
        # inserting the new member as the first line of metadata, is the exact
        # expected text -- the cost member of the CELL, the base64 output, the
        # cell ids and the line endings are untouched, and the replaced cost
        # object keeps its three lines.
        nl = "\r\n" if crlf else "\n"
        expected = text.replace('"tokens": 10', '"tokens": 1234')
        expected = expected.replace('"out.ipynb"', '"D:/out/analysis.ipynb"')
        expected = expected.replace(
            f'"metadata": {{{nl}',
            f'"metadata": {{{nl}    "execution_signature": "abc123",{nl}',
            1,
        )
        assert expected != text and after == expected.encode("utf-8")
        assert json.loads(after)["cells"][0]["metadata"]["cost"] == {"tokens": 99}
        assert json.loads(after)["metadata"]["coursia"] == {"id": "nb-0123456789"}
        assert PNG_1X1_B64 in after.decode("utf-8")

    @pytest.mark.asyncio
    async def test_null_removes_the_member(self, service, tmp_path):
        """Done-when 3: null removes the member, and nothing else moves."""
        path, text = _write(tmp_path)

        result = await service.set_notebook_metadata(str(path), set={"cost": None})

        after = path.read_bytes().decode("utf-8")
        assert (result["changed"], result["would_change"]) == (True, True)
        assert result["before"] == {"cost": {"tokens": 10}}
        assert result["after"] == {"cost": None}
        assert result["created"] == []
        assert "cost" not in json.loads(after)["metadata"]
        assert "cost" in json.loads(after)["cells"][0]["metadata"]
        # "cost" is the LAST member of metadata: its line and the comma that
        # followed the previous member are gone, and the brace keeps its indent.
        assert after == text.replace(',\n    "cost": {\n      "tokens": 10\n    }', "")

    @pytest.mark.parametrize("key", ["a", "b", "c"])
    @pytest.mark.asyncio
    async def test_removing_a_member_leaves_its_neighbours_byte_for_byte(
        self, service, tmp_path, key
    ):
        """First, middle or last: the file is the canonical text without it."""
        notebook = _notebook()
        notebook["metadata"].update({"a": 1, "b": 2, "c": 3})
        path, _ = _write(tmp_path, notebook)

        await service.set_notebook_metadata(str(path), set={key: None})

        del notebook["metadata"][key]
        assert path.read_bytes() == _text(notebook).encode("utf-8")

    @pytest.mark.parametrize(
        "key,expected",
        [
            ("a", '{"cells": [], "metadata": {"b": 2, "c": 3}}'),
            ("b", '{"cells": [], "metadata": {"a": 1, "c": 3}}'),
            ("c", '{"cells": [], "metadata": {"a": 1, "b": 2}}'),
        ],
    )
    def test_removing_a_member_from_a_one_line_object(self, tmp_path, key, expected):
        path = _write_raw(tmp_path, '{"cells": [], "metadata": {"a": 1, "b": 2, "c": 3}}')

        FileUtils.set_notebook_metadata(path, set={key: None})

        assert path.read_bytes() == expected.encode("utf-8")

    @pytest.mark.asyncio
    async def test_removing_the_only_member_leaves_the_empty_object(
        self, service, tmp_path
    ):
        """The emptied object becomes ``{}``, the form nbformat writes."""
        notebook = _notebook()
        notebook["metadata"]["papermill"] = {"a": 1}
        path, text = _write(tmp_path, notebook)

        result = await service.set_notebook_metadata(str(path), set={"papermill.a": None})

        after = path.read_bytes().decode("utf-8")
        assert json.loads(after)["metadata"]["papermill"] == {}
        assert after == text.replace('{\n      "a": 1\n    }', "{}")
        assert result["created"] == []

    def test_a_replaced_object_keeps_the_layout_of_the_old_one(self, tmp_path):
        """Several lines stay several lines; one line stays one line."""
        several = _write_raw(
            tmp_path,
            '{\n  "cells": [],\n  "metadata": {\n    "cost": {\n      "tokens": 10\n    }\n  }\n}\n',
        )
        FileUtils.set_notebook_metadata(several, set={"cost": {"tokens": 11}})
        assert several.read_bytes() == (
            '{\n  "cells": [],\n  "metadata": {\n    "cost": {\n      "tokens": 11\n    }\n  }\n}\n'
        ).encode("utf-8")

        one = _write_raw(
            tmp_path, '{"cells": [], "metadata": {"cost": {"tokens": 10}}}'
        )
        FileUtils.set_notebook_metadata(one, set={"cost": {"tokens": 11}})
        assert one.read_bytes() == b'{"cells": [], "metadata": {"cost": {"tokens": 11}}}'

    @pytest.mark.asyncio
    async def test_dry_run_writes_nothing(self, service, tmp_path):
        """Done-when 3: a dry run announces before/after and leaves the file alone."""
        path, text = _write(tmp_path)

        result = await service.set_notebook_metadata(
            str(path),
            set={"cost": 5, "new.key": 1, "papermill.output_path": None},
            dry_run=True,
        )

        assert (result["changed"], result["would_change"], result["dry_run"]) == (
            False,
            True,
            True,
        )
        assert result["created"] == ["new.key"]
        assert result["before"] == {
            "cost": {"tokens": 10},
            "new.key": None,
            "papermill.output_path": "out.ipynb",
        }
        assert result["after"] == {"cost": 5, "new.key": 1, "papermill.output_path": None}
        assert path.read_bytes() == text.encode("utf-8")
        assert [p.name for p in tmp_path.iterdir()] == [NAME]

    @pytest.mark.asyncio
    async def test_an_identity_call_writes_nothing(self, service, tmp_path):
        path, text = _write(tmp_path)
        before_stat = path.stat()

        result = await service.set_notebook_metadata(
            str(path), set={"cost": {"tokens": 10}, "papermill.output_path": "out.ipynb"}
        )

        assert (result["changed"], result["would_change"]) == (False, False)
        assert result["reason"] == "already these metadata"
        assert result["created"] == []
        assert path.read_bytes() == text.encode("utf-8")
        assert path.stat().st_mtime_ns == before_stat.st_mtime_ns

    @pytest.mark.asyncio
    async def test_absent_parents_are_created_and_a_second_key_joins_them(
        self, service, tmp_path
    ):
        path, _ = _write(tmp_path)

        first = await service.set_notebook_metadata(str(path), set={"x.y": 1})
        result = await service.set_notebook_metadata(
            str(path), set={"x.z": {"deep": [1, 2]}}
        )

        assert json.loads(path.read_bytes())["metadata"]["x"] == {
            "y": 1,
            "z": {"deep": [1, 2]},
        }
        assert (first["created"], result["created"]) == (["x.y"], ["x.z"])
        assert result["before"] == {"x.z": None}
        # The same call again is a no-op, and before is the stored member.
        again = await service.set_notebook_metadata(
            str(path), set={"x.z": {"deep": [1, 2]}}
        )
        assert (again["changed"], again["would_change"]) == (False, False)
        assert again["before"] == {"x.z": {"deep": [1, 2]}}

    @pytest.mark.asyncio
    async def test_removing_under_an_absent_parent_is_a_no_op(self, service, tmp_path):
        path, text = _write(tmp_path)

        result = await service.set_notebook_metadata(str(path), set={"ghost.deep": None})

        assert result["reason"] == "already these metadata"
        assert result["created"] == []
        assert path.read_bytes() == text.encode("utf-8")

    @pytest.mark.asyncio
    async def test_a_removal_under_an_absent_parent_does_not_cancel_the_other_keys(
        self, service, tmp_path
    ):
        """A no-op removal creates no parent, so the other keys are written."""
        path, _ = _write(tmp_path)

        result = await service.set_notebook_metadata(
            str(path), set={"ghost.deep": None, "cost": 1}
        )

        after = json.loads(path.read_bytes())["metadata"]
        assert (result["changed"], result["would_change"]) == (True, True)
        assert after["cost"] == 1
        assert "ghost" not in after
        assert result["before"] == {"ghost.deep": None, "cost": {"tokens": 10}}
        assert result["created"] == []

    @pytest.mark.parametrize("stored,value", [(True, 1), (1, True), (1, 1.0), (1.0, 1)])
    @pytest.mark.asyncio
    async def test_json_equality_not_pythons(self, service, tmp_path, stored, value):
        """``true`` is not ``1``: the member is written even when ``==`` agrees."""
        notebook = _notebook()
        notebook["metadata"]["flag"] = stored
        path, _ = _write(tmp_path, notebook)

        result = await service.set_notebook_metadata(str(path), set={"flag": value})

        assert (result["changed"], result["would_change"]) == (True, True)
        assert result["before"] == {"flag": stored}
        assert json.loads(path.read_bytes())["metadata"]["flag"] == value

    @pytest.mark.asyncio
    async def test_before_is_what_the_file_held_when_two_keys_overlap(
        self, service, tmp_path
    ):
        """``a.b`` then ``a``: the object the first key wrote is not the "before" of ``a``."""
        path, _ = _write(tmp_path)

        result = await service.set_notebook_metadata(str(path), set={"a.b": 1, "a": "flat"})

        assert result["before"] == {"a.b": None, "a": None}
        assert json.loads(path.read_bytes())["metadata"]["a"] == "flat"

    @pytest.mark.parametrize("dry_run", [False, True])
    @pytest.mark.asyncio
    async def test_the_call_never_writes_into_the_set_of_the_caller(
        self, service, tmp_path, dry_run
    ):
        """A parent then its child: the caller's object is left as it was."""
        path, text = _write(tmp_path)
        asked = {
            "papermill": {"output_path": "new.ipynb"},
            "papermill.output_path": "other.ipynb",
        }

        result = await service.set_notebook_metadata(str(path), set=asked, dry_run=dry_run)

        assert asked == {
            "papermill": {"output_path": "new.ipynb"},
            "papermill.output_path": "other.ipynb",
        }
        # Each key is reported as it was asked, not as a later key left its object
        assert result["after"] == asked
        assert result["after"]["papermill"] is not asked["papermill"]
        metadata = json.loads(path.read_bytes())["metadata"]
        if dry_run:
            assert path.read_bytes() == text.encode("utf-8")
            assert metadata["papermill"] == {"input_path": "in.ipynb", "output_path": "out.ipynb"}
        else:
            # In the file, the first key replaced the whole object, the second
            # set its member -- key after key, as asked
            assert metadata["papermill"] == {"output_path": "other.ipynb"}

    @pytest.mark.asyncio
    async def test_an_object_given_to_two_keys_is_written_to_both(self, service, tmp_path):
        """``x``, ``y`` then ``x.a``: ``y`` keeps the object it was given."""
        path, _ = _write(tmp_path)
        shared = {"a": 1}

        result = await service.set_notebook_metadata(
            str(path), set={"x": shared, "y": shared, "x.a": 2}
        )

        metadata = json.loads(path.read_bytes())["metadata"]
        assert metadata["x"] == {"a": 2}
        assert metadata["y"] == {"a": 1}
        assert shared == {"a": 1}
        assert result["after"] == {"x": {"a": 1}, "y": {"a": 1}, "x.a": 2}
        assert result["created"] == ["x", "y"]

    @pytest.mark.asyncio
    async def test_an_empty_metadata_object_receives_the_member(self, service, tmp_path):
        notebook = _notebook()
        notebook["metadata"] = {}
        path, _ = _write(tmp_path, notebook, crlf=True)

        result = await service.set_notebook_metadata(str(path), set={"cost": 1})

        after = path.read_bytes().decode("utf-8")
        assert json.loads(after)["metadata"] == {"cost": 1}
        assert after.count("\n") == after.count("\r\n")  # CRLF kept everywhere
        assert result["created"] == ["cost"]


class TestRefusals:
    """Done-when 2: the refusals are tested, and nothing is written."""

    @pytest.mark.parametrize(
        "key",
        [
            "kernelspec",
            "coursia.id",
            "kernelspec.name",  # inside a block its tool owns
            "coursia.id.next",  # inside it too
            "coursia",  # the object holding it: writing it writes the id
        ],
    )
    @pytest.mark.asyncio
    async def test_the_two_setter_owned_members_are_refused_by_name(
        self, service, tmp_path, key
    ):
        path, text = _write(tmp_path)

        with pytest.raises(ValueError) as exc:
            await service.set_notebook_metadata(str(path), set={key: "x"})

        message = str(exc.value)
        assert "set_notebook_kernelspec" in message
        assert "set_notebook_coursia_id" in message
        assert path.read_bytes() == text.encode("utf-8")
        assert [p.name for p in tmp_path.iterdir()] == [NAME]

    @pytest.mark.asyncio
    async def test_a_call_without_a_key_is_refused(self, service, tmp_path):
        path, text = _write(tmp_path)

        with pytest.raises(ValueError, match="No metadata key to set"):
            await service.set_notebook_metadata(str(path), set={})

        assert path.read_bytes() == text.encode("utf-8")

    @pytest.mark.parametrize("ask", [[], "cost=1", None])
    @pytest.mark.asyncio
    async def test_a_set_that_is_not_an_object_is_refused(self, service, tmp_path, ask):
        path, text = _write(tmp_path)

        with pytest.raises(ValueError, match="No metadata key to set"):
            await service.set_notebook_metadata(str(path), set=ask)

        assert path.read_bytes() == text.encode("utf-8")

    @pytest.mark.parametrize("key", ["", "a..b", ".a", "a."])
    @pytest.mark.asyncio
    async def test_a_key_that_is_not_a_dotted_path_is_refused(
        self, service, tmp_path, key
    ):
        path, text = _write(tmp_path)

        with pytest.raises(ValueError, match="Not a dotted path"):
            await service.set_notebook_metadata(str(path), set={key: 1})

        assert path.read_bytes() == text.encode("utf-8")

    @pytest.mark.parametrize(
        "metadata,key",
        [
            ({"papermill": 3}, "papermill.output_path"),
            ({"papermill": None}, "papermill.output_path"),  # a null parent
            ({"cost": "a string"}, "cost.tokens"),
            ({"papermill": [1]}, "papermill.output_path"),
            ({"papermill": {"output_path": "x"}}, "papermill.output_path.deep"),
        ],
    )
    @pytest.mark.asyncio
    async def test_a_parent_that_is_not_an_object_is_refused(self, tmp_path, metadata, key):
        notebook = _notebook()
        notebook["metadata"].update(metadata)
        path, text = _write(tmp_path, notebook)

        with pytest.raises(ValueError, match="is not an object"):
            FileUtils.set_notebook_metadata(path, set={key: "x"})

        assert path.read_bytes() == text.encode("utf-8")
        assert [p.name for p in tmp_path.iterdir()] == [NAME]

    def test_a_duplicate_key_in_the_file_is_refused(self, tmp_path):
        raw = (
            '{\n  "nbformat": 4,\n  "nbformat_minor": 5,\n'
            '  "metadata": {\n    "a": 1,\n    "a": 2\n  },\n  "cells": []\n}\n'
        )
        path = _write_raw(tmp_path, raw)

        with pytest.raises(ValueError, match="a key appears twice"):
            FileUtils.set_notebook_metadata(path, set={"a": 3})

        assert path.read_bytes() == raw.encode("utf-8")

    @pytest.mark.parametrize("value", ["object", "lone surrogate", "not a number"])
    def test_a_value_that_cannot_be_written_is_refused_even_on_a_dry_run(
        self, tmp_path, value
    ):
        path, text = _write(tmp_path)
        bad = {"object": object(), "lone surrogate": "\ud800", "not a number": float("nan")}

        with pytest.raises(ValueError, match="not JSON-serializable"):
            FileUtils.set_notebook_metadata(path, set={"cost": bad[value]}, dry_run=True)

        assert path.read_bytes() == text.encode("utf-8")

    @pytest.mark.asyncio
    async def test_a_notebook_without_metadata_is_refused(self, service, tmp_path):
        notebook = _notebook()
        del notebook["metadata"]
        path, text = _write(tmp_path, notebook)

        with pytest.raises(ValueError, match="no metadata object"):
            await service.set_notebook_metadata(str(path), set={"cost": 1})

        assert path.read_bytes() == text.encode("utf-8")

    def test_a_write_failure_leaves_the_file_as_it_was(self, tmp_path, monkeypatch):
        path, text = _write(tmp_path)

        def refuse(*args, **kwargs):
            raise OSError("disk full")

        monkeypatch.setattr(os, "replace", refuse)

        with pytest.raises(OSError, match="disk full"):
            FileUtils.set_notebook_metadata(path, set={"cost": 1})

        assert path.read_bytes() == text.encode("utf-8")
        assert [p.name for p in tmp_path.iterdir()] == [NAME]


async def _passthrough(op, op_name, timeout=None):
    result = op()
    return await result if inspect.isawaitable(result) else result


class TestTool:
    @pytest.fixture
    def app(self, monkeypatch):
        from mcp.server.fastmcp import FastMCP

        import papermill_mcp.tools.notebook_tools as notebook_tools
        from papermill_mcp.tools.notebook_tools import (
            initialize_notebook_tools,
            register_notebook_tools,
        )

        monkeypatch.setattr(notebook_tools, "_bounded_file_op", _passthrough)
        initialize_notebook_tools(MCPConfig())
        app = FastMCP("test_set_notebook_metadata")
        register_notebook_tools(app)
        return app

    @pytest.mark.asyncio
    async def test_the_tool_is_registered_and_writes(self, app, tmp_path):
        path, _ = _write(tmp_path)
        names = [tool.name for tool in await app.list_tools()]
        assert "set_notebook_metadata" in names
        tool = app._tool_manager.get_tool("set_notebook_metadata")
        properties = tool.parameters["properties"]
        assert set(properties) == {"path", "set", "dry_run"}
        assert properties["set"]["type"] == "object"
        assert sorted(tool.parameters.get("required", [])) == ["path", "set"]

        result = await tool.run(
            {"path": str(path), "set": {"execution_signature": "sig-1"}}, None, None
        )

        assert (result["success"], result["changed"], result["dry_run"]) == (True, True, False)
        assert result["after"] == {"execution_signature": "sig-1"}
        stored = json.loads(path.read_bytes())
        assert stored["metadata"]["execution_signature"] == "sig-1"
        assert stored["cells"] == _notebook()["cells"]

    @pytest.mark.asyncio
    async def test_the_tool_reports_a_refusal_without_writing(self, app, tmp_path):
        path, text = _write(tmp_path)
        tool = app._tool_manager.get_tool("set_notebook_metadata")

        result = await tool.run(
            {"path": str(path), "set": {"kernelspec": "python3"}}, None, None
        )

        assert result["success"] is False
        assert result["error_type"] == "ValueError"
        assert "set_notebook_kernelspec" in result["error"]
        assert path.read_bytes() == text.encode("utf-8")

    @pytest.mark.asyncio
    async def test_the_tool_reports_a_missing_file(self, app, tmp_path):
        tool = app._tool_manager.get_tool("set_notebook_metadata")
        missing = str(tmp_path / "absent.ipynb")

        result = await tool.run({"path": missing, "set": {"cost": 1}}, None, None)

        assert result["success"] is False
        assert result["error_type"] == "FileNotFoundError"
        assert result["path"] == missing
