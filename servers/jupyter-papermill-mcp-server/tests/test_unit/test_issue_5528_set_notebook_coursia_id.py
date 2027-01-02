"""roo-extensions#5528 -- set metadata.coursia.id of an existing notebook, touching no other byte.

Asked by myia-po-2023:CoursIA (roo-extensions global, 19/12): a seat may edit a
notebook only through this MCP, and no tool set ``metadata.coursia.id``. The
CoursIA organ that stamps it (``scripts/notebook_tools/notebook_ids.py``)
writes the file directly, so it is out of reach there, and ``write_notebook``
rebuilds the whole file, cells and outputs included.

``set_notebook_coursia_id`` answers with the splice of ``set_notebook_kernelspec``
(roo-extensions#5462): the member ``metadata.coursia.id`` alone is replaced or
inserted, and every other byte -- cells, outputs (base64 included), cell ids,
line endings -- is written back as it was read. The notebooks below are
deliberately NOT in the form ``nbformat.writes`` produces, so a re-serialization
could not pass the byte comparison.
"""

import inspect
import json
import os

import nbformat
import pytest

from papermill_mcp.config import MCPConfig
from papermill_mcp.services.notebook_service import NotebookService
from papermill_mcp.utils.file_utils import FileUtils

# A 1x1 transparent PNG, as a notebook stores it (base64 text).
PNG_1X1_B64 = (
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kg"
    "AAAABJRU5ErkJggg=="
)

# The shape notebook_ids.py mints: ``nb-`` and ten hexadecimal digits.
NEW_ID = "nb-0123456789"
OTHER_ID = "nb-fedcba9876"
# The same member, on a cell: the notebook's own metadata is the target.
CELL_BLOCK_ID = "nb-0a0a0a0a0a"
# The block of the historical CoursIA notebooks: the id first, then the rest.
HISTORICAL = {
    "id": OTHER_ID,
    "issue": 12411,
    "level": "advanced",
    "topic": "Mécanique d'inférence LLM et KV-cache",
}
WITHOUT_ID = {key: value for key, value in HISTORICAL.items() if key != "id"}
NAME = "analysis.ipynb"


def _cells():
    return [
        {
            "cell_type": "code",
            "execution_count": 1,
            "id": "a1b2c3d4",
            "metadata": {
                "tags": ["run"],
                "papermill": {"status": "completed", "duration": 0.5},
            },
            "outputs": [{"output_type": "stream", "name": "stdout", "text": ["hello\n"]}],
            "source": ["print('hello')"],
        },
        {
            "cell_type": "code",
            "execution_count": 2,
            "id": "e5f6a7b8",
            "metadata": {},
            "outputs": [
                {
                    "output_type": "display_data",
                    "data": {"image/png": PNG_1X1_B64, "text/plain": ["<Figure>"]},
                    "metadata": {},
                }
            ],
            "source": ["plot()"],
        },
        {
            "cell_type": "markdown",
            "id": "c9d0e1f2",
            "metadata": {"collapsed": False, "coursia": {"id": CELL_BLOCK_ID}},
            # A string, where nbformat writes a list of lines: no serialization
            # of this notebook gives back the text of the file.
            "source": "# Titre\nDeuxième ligne — accentué\n",
        },
    ]


def _kernel():
    return {"display_name": "Python 3", "language": "python", "name": "python3"}


def _papermill():
    return {
        "input_path": "C:\\work\\project\\notebooks\\analysis.ipynb",
        "output_path": "/srv/project/analysis.ipynb",
        "start_time": "2026-12-15T09:59:47.623456+00:00",
        "end_time": "2026-12-15T10:00:00.123456+00:00",
        "duration": 12.5,
        "exception": False,
    }


def _notebook(coursia="historical", metadata=None):
    """A notebook as a dict: outputs (base64 included), cell ids, Papermill metadata.

    ``coursia`` is the notebook's ``metadata.coursia`` member: ``"historical"``
    (the block with its id), ``"without-id"``, ``None`` (no block), or any JSON
    value. ``metadata`` replaces the whole metadata object (an empty dict
    gives ``"metadata": {}``).
    """
    if metadata is None:
        metadata = {"language_info": {"name": "python"}, "papermill": _papermill()}
        metadata = {"kernelspec": _kernel(), **metadata}
        if coursia == "historical":
            metadata = {"coursia": HISTORICAL, **metadata}
        elif coursia == "without-id":
            metadata = {"coursia": WITHOUT_ID, **metadata}
        elif coursia is not None:
            metadata = {"coursia": coursia, **metadata}
    return {
        "nbformat": 4,
        "nbformat_minor": 5,
        "metadata": metadata,
        "cells": _cells(),
    }


# The three pretty layouts a file comes in, each with the indentation of the
# members of a metadata block (``pad``) and of its closing brace (``outdent``):
# the file's step, times three and times two.
LAYOUTS = {
    "two-spaces": (2, "      ", "    "),
    "nbformat-one-space": (1, "   ", "  "),
    "tabs": ("\t", "\t\t\t", "\t\t"),
}


def _text(notebook, crlf=False, layout="two-spaces"):
    """The file text, in one of ``LAYOUTS``; not in the form nbformat writes."""
    if layout == "nbformat-one-space":
        # The layout of nbformat.writes: one space, sorted keys, ":" followed by a space.
        text = json.dumps(
            notebook, indent=1, sort_keys=True, separators=(",", ": "), ensure_ascii=False
        )
    else:
        text = json.dumps(notebook, indent=LAYOUTS[layout][0])
    text += "\n"
    return text.replace("\n", "\r\n") if crlf else text


def _write(tmp_path, notebook, crlf=False, layout="two-spaces", name=NAME):
    path = tmp_path / name
    text = _text(notebook, crlf=crlf, layout=layout)
    path.write_bytes(text.encode("utf-8"))
    return path, text


def _laid_out(block, newline, pad, outdent):
    """A flat JSON object as a pretty-printed file writes it: one member per line.

    The layout comes from ``json.dumps`` itself -- its ``indent`` is the step
    from ``outdent`` (the closing brace) to ``pad`` (the members) -- not from
    a formula of this file.
    """
    step = pad[len(outdent) :]
    assert pad.startswith(outdent) and step, (pad, outdent)
    lines = json.dumps(
        block, indent=step if step == "\t" else len(step), ensure_ascii=False
    ).split("\n")
    return lines[0] + "".join(newline + outdent + line for line in lines[1:])


def _swapped(text, old, new):
    """The same text with its single ``old`` swapped for ``new``, as bytes."""
    assert text.count(old) == 1, text.count(old)
    return text.replace(old, new).encode("utf-8")


def _entries(tmp_path):
    return [entry.name for entry in tmp_path.iterdir()]


def _with_an_earlier_metadata(text):
    """The same notebook text, with a second ``metadata`` key written before it."""
    return '{"metadata": {"foo": 1},' + text[1:]


@pytest.fixture
def service():
    return NotebookService(MCPConfig())


class TestIdReplaced:
    @pytest.mark.parametrize("layout", sorted(LAYOUTS))
    @pytest.mark.parametrize("crlf", [False, True])
    @pytest.mark.asyncio
    async def test_only_the_id_literal_changes(self, service, tmp_path, layout, crlf):
        path, text = _write(tmp_path, _notebook(), crlf=crlf, layout=layout)
        # The fixture is not in the form nbformat writes: a re-serialization
        # could not pass the byte comparison below.
        assert nbformat.writes(nbformat.reads(text, as_version=4), version=4) != text

        result = await service.set_coursia_id(str(path), NEW_ID)

        after = path.read_bytes()
        assert result == {
            "path": str(path),
            "success": True,
            "changed": True,
            "would_change": True,
            "created": False,
            "dry_run": False,
            "before": OTHER_ID,
            "after": NEW_ID,
        }
        # Every byte outside the id literal is the same -- so are the other
        # members of the block, the cell's own coursia block, the cells, the
        # base64 output, the ids and the line endings.
        assert after == _swapped(text, json.dumps(OTHER_ID), json.dumps(NEW_ID))
        nbformat.validate(nbformat.reads(after.decode("utf-8"), as_version=4))
        assert json.loads(after)["metadata"]["coursia"] == dict(HISTORICAL, id=NEW_ID)
        assert json.loads(after)["cells"][2]["metadata"]["coursia"]["id"] == CELL_BLOCK_ID

    @pytest.mark.parametrize(
        "block",
        [
            # First member on the opening brace's line.
            '{"id": ' + json.dumps(OTHER_ID) + ',\n      "issue": 12411\n    }',
            # Lines that end with a lone CR.
            '{\r      "id": ' + json.dumps(OTHER_ID) + ',\r      "issue": 12411\r    }',
            # CRLF members, the last line alone ending with a lone CR.
            '{\r\n      "id": ' + json.dumps(OTHER_ID)
            + ',\r\n      "issue": 12411\r    }',
        ],
    )
    @pytest.mark.asyncio
    async def test_a_block_in_a_layout_set_kernelspec_refuses_is_no_obstacle(
        self, service, tmp_path, block
    ):
        # Nothing of the block is written again: only the id literal is swapped.
        text = (
            '{"cells": [], "metadata": {"coursia": ' + block
            + ', "kernelspec": {"name": "python3"}}, "nbformat": 4, "nbformat_minor": 5}'
        )
        path = tmp_path / NAME
        path.write_bytes(text.encode("utf-8"))

        result = await service.set_coursia_id(str(path), NEW_ID)

        assert result["changed"] is True
        assert path.read_bytes() == _swapped(
            text, json.dumps(OTHER_ID), json.dumps(NEW_ID)
        )

    @pytest.mark.parametrize("old", [12411, None, True, 1.5])
    @pytest.mark.asyncio
    async def test_an_id_that_is_not_a_string_is_replaced_in_place(
        self, service, tmp_path, old
    ):
        path, text = _write(tmp_path, _notebook(coursia={"id": old, "issue": 1}))

        result = await service.set_coursia_id(str(path), NEW_ID)

        assert (result["changed"], result["created"]) == (True, False)
        assert result["before"] == old
        assert path.read_bytes() == _swapped(
            text, '"id": ' + json.dumps(old), '"id": ' + json.dumps(NEW_ID)
        )
        assert json.loads(path.read_bytes())["metadata"]["coursia"] == {
            "id": NEW_ID,
            "issue": 1,
        }

    @pytest.mark.asyncio
    async def test_second_call_writes_nothing(self, service, tmp_path):
        path, _ = _write(tmp_path, _notebook())
        first = await service.set_coursia_id(str(path), NEW_ID)
        after_first = path.read_bytes()
        stat_first = path.stat()

        second = await service.set_coursia_id(str(path), NEW_ID)

        assert first["changed"] is True
        assert second == {
            "path": str(path),
            "success": True,
            "changed": False,
            "would_change": False,
            "created": False,
            "dry_run": False,
            "before": NEW_ID,
            "after": NEW_ID,
            "reason": "already this coursia id",
        }
        assert path.read_bytes() == after_first
        stat_second = path.stat()
        assert stat_second.st_ino == stat_first.st_ino
        assert stat_second.st_mtime_ns == stat_first.st_mtime_ns

    @pytest.mark.asyncio
    async def test_an_id_already_in_place_under_another_escaping_is_left_alone(
        self, service, tmp_path
    ):
        # The same string, written with a JSON escape: the file keeps its bytes.
        text = _text(_notebook()).replace(json.dumps(OTHER_ID), r'"nb-fed\u0063ba9876"')
        path = tmp_path / NAME
        path.write_bytes(text.encode("utf-8"))
        assert json.loads(text)["metadata"]["coursia"]["id"] == OTHER_ID

        result = await service.set_coursia_id(str(path), OTHER_ID)

        assert (result["changed"], result["would_change"]) == (False, False)
        assert path.read_bytes() == text.encode("utf-8")


class TestIdInserted:
    @pytest.mark.parametrize("layout", sorted(LAYOUTS))
    @pytest.mark.parametrize("crlf", [False, True])
    @pytest.mark.asyncio
    async def test_a_block_without_an_id_gets_it_as_its_first_member(
        self, service, tmp_path, layout, crlf
    ):
        path, text = _write(
            tmp_path, _notebook(coursia="without-id"), crlf=crlf, layout=layout
        )

        result = await service.set_coursia_id(str(path), NEW_ID)

        newline = "\r\n" if crlf else "\n"
        pad = LAYOUTS[layout][1]
        # Inserted right after the block opens, before issue.
        anchor = pad + '"issue": 12411'
        after = path.read_bytes()
        assert result["changed"] is True
        assert result["created"] is True
        assert result["before"] is None
        assert result["after"] == NEW_ID
        # Every byte outside the inserted member is the same.
        assert after == _swapped(
            text,
            anchor,
            pad + '"id": ' + json.dumps(NEW_ID) + "," + newline + anchor,
        )
        nbformat.validate(nbformat.reads(after.decode("utf-8"), as_version=4))
        assert json.loads(after)["metadata"]["coursia"] == dict(WITHOUT_ID, id=NEW_ID)

    @pytest.mark.parametrize("inner", ["", " ", "\n    "])
    @pytest.mark.parametrize("crlf", [False, True])
    @pytest.mark.asyncio
    async def test_an_empty_block_gets_it_and_keeps_what_stood_between_the_braces(
        self, service, tmp_path, inner, crlf
    ):
        path, text = _write(tmp_path, _notebook(coursia={}), crlf=crlf)
        newline = "\r\n" if crlf else "\n"
        # The notebook's metadata, not a cell's: the block sits at four spaces.
        empty = '"coursia": {' + inner.replace("\n", newline) + "}"
        text = text.replace('"coursia": {}', empty)
        path.write_bytes(text.encode("utf-8"))

        result = await service.set_coursia_id(str(path), NEW_ID)

        # The two-space step of the fixture: the block at four spaces, its
        # member at six; a pair of braces that held nothing closes on its own
        # line, what they held otherwise stays after the member.
        inner = inner.replace("\n", newline)
        closing = inner or newline + "    "
        opened = (
            '"coursia": {' + newline + '      "id": ' + json.dumps(NEW_ID) + closing + "}"
        )
        assert result["created"] is True
        assert path.read_bytes() == _swapped(text, empty, opened)
        assert json.loads(path.read_bytes())["metadata"]["coursia"] == {"id": NEW_ID}

    @pytest.mark.parametrize("layout", sorted(LAYOUTS))
    @pytest.mark.parametrize("crlf", [False, True])
    @pytest.mark.asyncio
    async def test_absent_block_becomes_the_first_member_of_metadata(
        self, service, tmp_path, layout, crlf
    ):
        path, text = _write(tmp_path, _notebook(coursia=None), crlf=crlf, layout=layout)
        assert "coursia" not in json.loads(text)["metadata"]

        result = await service.set_coursia_id(str(path), NEW_ID)

        newline = "\r\n" if crlf else "\n"
        pad, outdent = LAYOUTS[layout][1:]
        # Inserted right after the metadata object opens, before kernelspec.
        anchor = '"metadata": {' + newline + outdent + '"kernelspec"'
        inserted = (
            newline + outdent + '"coursia": '
            + _laid_out({"id": NEW_ID}, newline, pad, outdent)
            + "," + newline + outdent + '"kernelspec"'
        )
        after = path.read_bytes()
        assert result["changed"] is True
        assert result["created"] is True
        assert result["before"] is None
        assert result["after"] == NEW_ID
        # Every byte outside the inserted member is the same -- so are the cells.
        assert after == _swapped(text, anchor, '"metadata": {' + inserted)
        nbformat.validate(nbformat.reads(after.decode("utf-8"), as_version=4))

    @pytest.mark.parametrize("crlf", [False, True])
    @pytest.mark.asyncio
    async def test_absent_block_in_an_empty_metadata(self, service, tmp_path, crlf):
        path, text = _write(tmp_path, _notebook(coursia=None, metadata={}), crlf=crlf)
        # The notebook's metadata, not a cell's: top-level members sit at two spaces.
        anchor = "\n  " + '"metadata": {}'

        result = await service.set_coursia_id(str(path), NEW_ID)

        newline = "\r\n" if crlf else "\n"
        # The two-space layout of the fixture: metadata at two spaces, its
        # member at four, the block's member at six.
        opened = (
            '"metadata": {' + newline + '    "coursia": '
            + _laid_out({"id": NEW_ID}, newline, "      ", "    ")
            + newline + "  }"
        )
        assert result["created"] is True
        assert path.read_bytes() == _swapped(text, anchor, "\n  " + opened)
        nbformat.validate(nbformat.reads(path.read_bytes().decode("utf-8"), as_version=4))

    @pytest.mark.parametrize(
        "metadata, before_anchor, after_anchor",
        [
            # An empty metadata object, document on one line.
            (
                '"metadata": {}',
                '"metadata": {}, "nbformat"',
                '"metadata": {"coursia": {"id": ' + json.dumps(NEW_ID) + '}}, "nbformat"',
            ),
            # A metadata object on one line, document on one line.
            (
                '"metadata": {"language_info": {"name": "python"}}',
                '"metadata": {"language_info": {"name": "python"}}',
                '"metadata": {"coursia": {"id": ' + json.dumps(NEW_ID)
                + '}, "language_info": {"name": "python"}}',
            ),
        ],
    )
    @pytest.mark.asyncio
    async def test_absent_block_in_a_document_written_on_one_line(
        self, service, tmp_path, metadata, before_anchor, after_anchor
    ):
        text = (
            '{"cells": [{"cell_type": "code", "execution_count": null, "id": "a1b2c3d4", '
            '"metadata": {}, "outputs": [], "source": ["print(1)"]}], '
            + metadata
            + ', "nbformat": 4, "nbformat_minor": 5}'
        )
        path = tmp_path / NAME
        path.write_bytes(text.encode("utf-8"))

        result = await service.set_coursia_id(str(path), NEW_ID)

        assert result["created"] is True
        assert path.read_bytes() == _swapped(text, before_anchor, after_anchor)

    @pytest.mark.asyncio
    async def test_absent_block_in_a_metadata_object_written_on_one_line(
        self, service, tmp_path
    ):
        # A line-by-line document whose metadata object happens to sit on one line.
        one_line = '"metadata": {"language_info": {"name": "python"}}'
        text = (
            '{\n  "cells": [\n    {\n      "cell_type": "code",\n      "id": "a1b2c3d4",\n'
            '      "metadata": {},\n      "outputs": [],\n      "source": [\n        "print(1)"\n      ]\n'
            "    }\n  ],\n  " + one_line + ',\n  "nbformat": 4,\n  "nbformat_minor": 5\n}\n'
        )
        path = tmp_path / NAME
        path.write_bytes(text.encode("utf-8"))
        assert text.count(one_line) == 1

        result = await service.set_coursia_id(str(path), NEW_ID)

        assert result["created"] is True
        # One line, like the object it enters.
        assert path.read_bytes() == _swapped(
            text,
            one_line,
            '"metadata": {"coursia": ' + json.dumps({"id": NEW_ID}) + ", " + one_line[len('"metadata": {'):],
        )
        assert json.loads(path.read_bytes())["metadata"]["coursia"] == {"id": NEW_ID}

    @pytest.mark.parametrize(
        "inner, newline",
        [
            (" ", "\n"),  # a space between the braces
            ("\n", "\n"),  # the closing brace on its own line, column 0
            ("\n\n  ", "\n"),  # a blank line before the closing brace
            ("\r\n  ", "\r\n"),  # the object's own line ending, in an LF file
        ],
    )
    @pytest.mark.asyncio
    async def test_absent_block_in_an_empty_metadata_keeps_what_stood_between_the_braces(
        self, service, tmp_path, inner, newline
    ):
        path, text = _write(tmp_path, _notebook(coursia=None, metadata={}))
        # The notebook's metadata, not a cell's: top-level members sit at two spaces.
        empty = "\n  " + '"metadata": {' + inner + "}"
        text = text.replace("\n  " + '"metadata": {}', empty)
        path.write_bytes(text.encode("utf-8"))

        result = await service.set_coursia_id(str(path), NEW_ID)

        # The two-space layout of the fixture: metadata at two spaces, its
        # member at four, the block's member at six.
        opened = (
            "\n  " + '"metadata": {' + newline + '    "coursia": '
            + _laid_out({"id": NEW_ID}, newline, "      ", "    ") + inner + "}"
        )
        assert result["created"] is True
        assert path.read_bytes() == _swapped(text, empty, opened)
        nbformat.validate(nbformat.reads(path.read_bytes().decode("utf-8"), as_version=4))

    @pytest.mark.asyncio
    async def test_absent_block_in_a_metadata_indented_like_its_key(self, service, tmp_path):
        # The metadata object shows no indentation step (its member sits at the
        # key's own indent): the document's step is used.
        text = (
            '{\n  "cells": [{"cell_type": "code", "id": "a1b2c3d4", "metadata": {},'
            ' "outputs": [], "source": ["print(1)"]}],\n  "metadata": {\n'
            '  "language_info": {"name": "python"}\n  },\n  "nbformat": 4,\n'
            '  "nbformat_minor": 5\n}\n'
        )
        path = tmp_path / NAME
        path.write_bytes(text.encode("utf-8"))

        result = await service.set_coursia_id(str(path), NEW_ID)

        inserted = (
            '\n  "coursia": ' + _laid_out({"id": NEW_ID}, "\n", "    ", "  ")
            + ',\n  "language_info"'
        )
        assert result["created"] is True
        assert path.read_bytes() == _swapped(
            text, '"metadata": {\n  "language_info"', '"metadata": {' + inserted
        )


class TestDuplicatedRootMetadata:
    # Inherited from the notebook walk and shared with set_kernelspec: a root
    # key written twice is not refused. json.loads keeps the last block, and
    # so does the splice; the earlier block is left as it was read.
    @pytest.mark.asyncio
    async def test_the_id_of_the_last_block_is_replaced(self, service, tmp_path):
        path, text = _write(tmp_path, _notebook())
        duplicated = _with_an_earlier_metadata(text)
        path.write_bytes(duplicated.encode("utf-8"))

        result = await service.set_coursia_id(str(path), NEW_ID)

        assert (result["changed"], result["created"], result["before"]) == (
            True,
            False,
            OTHER_ID,
        )
        after = path.read_bytes()
        assert after == _swapped(duplicated, json.dumps(OTHER_ID), json.dumps(NEW_ID))
        assert json.loads(after)["metadata"]["coursia"] == dict(HISTORICAL, id=NEW_ID)
        assert "foo" not in json.loads(after)["metadata"]

    @pytest.mark.asyncio
    async def test_the_block_is_created_in_the_last_metadata(self, service, tmp_path):
        path, text = _write(tmp_path, _notebook(coursia=None))
        duplicated = _with_an_earlier_metadata(text)
        path.write_bytes(duplicated.encode("utf-8"))

        result = await service.set_coursia_id(str(path), NEW_ID)

        assert (result["changed"], result["created"], result["before"]) == (
            True,
            True,
            None,
        )
        newline = "\n"
        pad, outdent = LAYOUTS["two-spaces"][1:]
        # Inserted right after the last metadata object opens, before kernelspec.
        anchor = '"metadata": {' + newline + outdent + '"kernelspec"'
        inserted = (
            newline + outdent + '"coursia": '
            + _laid_out({"id": NEW_ID}, newline, pad, outdent)
            + "," + newline + outdent + '"kernelspec"'
        )
        after = path.read_bytes()
        assert after == _swapped(duplicated, anchor, '"metadata": {' + inserted)
        assert json.loads(after)["metadata"]["coursia"] == {"id": NEW_ID}
        assert "foo" not in json.loads(after)["metadata"]


class TestDryRun:
    @pytest.mark.asyncio
    async def test_dry_run_rewrites_nothing_and_shows_before_and_after(
        self, service, tmp_path
    ):
        path, text = _write(tmp_path, _notebook())
        stat_before = path.stat()

        result = await service.set_coursia_id(str(path), NEW_ID, dry_run=True)

        assert result == {
            "path": str(path),
            "success": True,
            "changed": False,
            "would_change": True,
            "created": False,
            "dry_run": True,
            "before": OTHER_ID,
            "after": NEW_ID,
        }
        assert path.read_bytes() == text.encode("utf-8")
        stat_after = path.stat()
        assert stat_after.st_ino == stat_before.st_ino
        assert stat_after.st_mtime_ns == stat_before.st_mtime_ns
        assert _entries(tmp_path) == [NAME]

    @pytest.mark.asyncio
    async def test_the_real_call_writes_what_the_dry_run_announced(self, service, tmp_path):
        path, _ = _write(tmp_path, _notebook(coursia="without-id"))

        announced = await service.set_coursia_id(str(path), NEW_ID, dry_run=True)
        written = await service.set_coursia_id(str(path), NEW_ID)

        assert announced["after"] == written["after"] == NEW_ID
        assert announced["created"] is written["created"] is True
        assert json.loads(path.read_bytes())["metadata"]["coursia"]["id"] == announced["after"]

    @pytest.mark.asyncio
    async def test_dry_run_on_an_absent_block_announces_its_creation(self, service, tmp_path):
        path, text = _write(tmp_path, _notebook(coursia=None))

        result = await service.set_coursia_id(str(path), NEW_ID, dry_run=True)

        assert (result["changed"], result["would_change"], result["created"]) == (
            False,
            True,
            True,
        )
        assert result["before"] is None
        assert path.read_bytes() == text.encode("utf-8")
        assert _entries(tmp_path) == [NAME]

    @pytest.mark.parametrize("dry_run", [False, True])
    @pytest.mark.asyncio
    async def test_the_id_already_in_place_rewrites_nothing(
        self, service, tmp_path, dry_run
    ):
        path, text = _write(tmp_path, _notebook())

        result = await service.set_coursia_id(str(path), OTHER_ID, dry_run=dry_run)

        assert result["changed"] is False
        assert result["would_change"] is False
        assert result["reason"] == "already this coursia id"
        assert path.read_bytes() == text.encode("utf-8")
        assert _entries(tmp_path) == [NAME]


class TestRefusals:
    @pytest.mark.asyncio
    async def test_missing_file_raises(self, service, tmp_path):
        with pytest.raises(FileNotFoundError):
            await service.set_coursia_id(str(tmp_path / "absent.ipynb"), NEW_ID)
        with pytest.raises(FileNotFoundError):
            await service.set_coursia_id(str(tmp_path / "absent.ipynb"), NEW_ID, dry_run=True)

    @pytest.mark.parametrize(
        "id", ["", " ", "nb-x ", " nb-x", "nb x", "nb\nx", None, 12411, ["nb-x"]]
    )
    @pytest.mark.asyncio
    async def test_an_id_that_is_not_a_coursia_id_is_refused(self, service, tmp_path, id):
        path, text = _write(tmp_path, _notebook())

        with pytest.raises(ValueError, match="Not a coursia id"):
            await service.set_coursia_id(str(path), id)

        assert path.read_bytes() == text.encode("utf-8")

    @pytest.mark.parametrize("dry_run", [False, True])
    @pytest.mark.asyncio
    async def test_an_id_that_no_file_can_carry_is_refused_by_the_dry_run_too(
        self, service, tmp_path, dry_run
    ):
        # A lone surrogate passes the whitespace test, and no UTF-8 file can
        # carry it: the dry run must not announce a write the real call
        # cannot make.
        path, text = _write(tmp_path, _notebook())

        with pytest.raises(ValueError, match="Not a coursia id"):
            await service.set_coursia_id(str(path), "nb-\ud800", dry_run=dry_run)

        assert path.read_bytes() == text.encode("utf-8")
        assert _entries(tmp_path) == [NAME]

    @pytest.mark.parametrize(
        "payload",
        [
            b'{"metadata": {}, "cells": [}',  # not JSON
            "\ufeff{\"cells\": [], \"metadata\": {}}".encode("utf-8"),  # BOM
            b"\xff\xfe\x00z",  # not UTF-8
            b"[1, 2]",  # not an object
            # A duplicate key where the splice would land: JSON keeps the last
            # one, the earlier one would stay in the file.
            b'{"cells": [], "metadata": {"coursia": {"id": "nb-0000000001", '
            b'"id": "nb-0000000002"}}, "nbformat": 4, "nbformat_minor": 5}',
            b'{"cells": [], "metadata": {"coursia": {"id": "nb-0000000001"}, '
            b'"coursia": {"id": "nb-0000000002"}}, "nbformat": 4, "nbformat_minor": 5}',
            b'{"cells": [], "metadata": {"coursia": {"issue": 1, "issue": 2}}, '
            b'"nbformat": 4, "nbformat_minor": 5}',
            b'{"cells": [], "metadata": {"language_info": {}, "language_info": {"a": 1}}, '
            b'"nbformat": 4, "nbformat_minor": 5}',
            # No coursia object to hold the id.
            b'{"cells": [], "metadata": {"coursia": "nb-0123456789"}, '
            b'"nbformat": 4, "nbformat_minor": 5}',
            b'{"cells": [], "metadata": {"coursia": null}, '
            b'"nbformat": 4, "nbformat_minor": 5}',
            b'{"cells": [], "metadata": {"coursia": []}, "nbformat": 4, "nbformat_minor": 5}',
            b'{"cells": [], "metadata": {"coursia": 3}, "nbformat": 4, "nbformat_minor": 5}',
            # No metadata object to hold the block.
            b'{"cells": [], "nbformat": 4, "nbformat_minor": 5}',
            b'{"cells": [], "metadata": 3, "nbformat": 4, "nbformat_minor": 5}',
            b'{"cells": [], "metadata": [], "nbformat": 4, "nbformat_minor": 5}',
            b'{"cells": [], "metadata": null, "nbformat": 4, "nbformat_minor": 5}',
        ],
    )
    @pytest.mark.parametrize("dry_run", [False, True])
    def test_file_is_refused_and_left_as_it_was(self, tmp_path, payload, dry_run):
        path = tmp_path / "odd.ipynb"
        path.write_bytes(payload)

        with pytest.raises(ValueError):
            FileUtils.set_coursia_id(path, NEW_ID, dry_run=dry_run)

        assert path.read_bytes() == payload
        assert _entries(tmp_path) == ["odd.ipynb"]

    @pytest.mark.parametrize("coursia", [HISTORICAL, None])
    @pytest.mark.parametrize("trailer", ["}", "x", "{}"])
    @pytest.mark.parametrize("dry_run", [False, True])
    def test_text_after_the_notebook_object_is_refused(
        self, tmp_path, coursia, trailer, dry_run
    ):
        # The id already asked for must not short-circuit the validation of
        # the whole document into "already this coursia id".
        text = _text(_notebook(coursia=dict(HISTORICAL, id=NEW_ID) if coursia else None)) + trailer
        path = tmp_path / NAME
        path.write_bytes(text.encode("utf-8"))

        with pytest.raises(ValueError, match="Not a notebook JSON object"):
            FileUtils.set_coursia_id(path, NEW_ID, dry_run=dry_run)

        assert path.read_bytes() == text.encode("utf-8")
        assert _entries(tmp_path) == [NAME]

    def test_a_failed_write_leaves_the_file_and_the_directory_as_they_were(
        self, tmp_path, monkeypatch
    ):
        path, text = _write(tmp_path, _notebook())
        # Read-only: the temp file receives that mode too, and on Windows a
        # read-only file cannot be unlinked -- the cleanup must undo that first.
        path.chmod(0o444)
        removed = []
        real_unlink = os.unlink

        def refuse(*args, **kwargs):
            raise OSError("disk full")

        def spy_unlink(target, *args, **kwargs):
            removed.append(bool(os.stat(target).st_mode & 0o200))
            real_unlink(target, *args, **kwargs)

        monkeypatch.setattr(os, "replace", refuse)
        monkeypatch.setattr(os, "unlink", spy_unlink)

        try:
            with pytest.raises(OSError, match="disk full"):
                FileUtils.set_coursia_id(path, NEW_ID)
        finally:
            path.chmod(0o666)

        assert removed == [True]
        assert path.read_bytes() == text.encode("utf-8")
        assert _entries(tmp_path) == [NAME]

    @pytest.mark.skipif(os.name != "nt", reason="on POSIX os.replace swaps a read-only file")
    def test_a_read_only_notebook_is_refused_and_leaves_no_temp_file(self, tmp_path):
        path, text = _write(tmp_path, _notebook())
        path.chmod(0o444)

        try:
            with pytest.raises(PermissionError):
                FileUtils.set_coursia_id(path, NEW_ID)
        finally:
            path.chmod(0o666)

        assert path.read_bytes() == text.encode("utf-8")
        assert _entries(tmp_path) == [NAME]

    def test_a_splice_that_changes_another_byte_is_refused(self, tmp_path, monkeypatch):
        # The last defence of the contract: a literal that does not give back
        # the notebook with only the id member set is never written.
        path, text = _write(tmp_path, _notebook(coursia=None))
        monkeypatch.setattr(
            FileUtils,
            "_pretty_value",
            staticmethod(lambda *args, **kwargs: '"another-id"'),
        )

        with pytest.raises(ValueError, match="would not match"):
            FileUtils.set_coursia_id(path, NEW_ID)

        assert path.read_bytes() == text.encode("utf-8")
        assert _entries(tmp_path) == [NAME]


class TestFileMode:
    def test_a_rewritten_notebook_keeps_its_mode(self, tmp_path):
        # mkstemp creates the temp file 0600 on POSIX: the mode of the notebook
        # must be given back to it before the swap.
        path, _ = _write(tmp_path, _notebook())
        path.chmod(0o640)
        mode_before = path.stat().st_mode & 0o777

        result = FileUtils.set_coursia_id(path, NEW_ID)

        assert result["changed"] is True
        assert path.stat().st_mode & 0o777 == mode_before


class TestWriteLock:
    @pytest.mark.asyncio
    async def test_the_id_is_written_under_the_notebook_lock(self, service, tmp_path, monkeypatch):
        # #4716: one writer at a time per notebook. The read-modify-write runs
        # with the lock of the resolved path held.
        crud = service.crud_service
        path, _ = _write(tmp_path, _notebook())
        real = FileUtils.set_coursia_id
        held = []

        def spy(target, *args, **kwargs):
            key = os.path.normcase(os.path.abspath(str(target)))
            held.append(crud._path_locks[key].locked())
            return real(target, *args, **kwargs)

        monkeypatch.setattr(FileUtils, "set_coursia_id", staticmethod(spy))

        result = await service.set_coursia_id(str(path), NEW_ID)

        assert result["changed"] is True
        assert held == [True]
        assert json.loads(path.read_bytes())["metadata"]["coursia"]["id"] == NEW_ID


async def _passthrough(op, op_name, timeout=None):
    result = op()
    return await result if inspect.isawaitable(result) else result


def _tool_app(monkeypatch):
    from mcp.server.fastmcp import FastMCP

    import papermill_mcp.tools.notebook_tools as notebook_tools
    from papermill_mcp.tools.notebook_tools import (
        initialize_notebook_tools,
        register_notebook_tools,
    )

    # The #4481 transport guard runs the service coroutine on a loop it owns in
    # a worker thread; it has its own tests. This one exercises the tool
    # contract on a plain passthrough (as test_update_cell_addressing_and_echo
    # does).
    monkeypatch.setattr(notebook_tools, "_bounded_file_op", _passthrough)
    initialize_notebook_tools(MCPConfig())
    app = FastMCP("test_set_notebook_coursia_id")
    register_notebook_tools(app)
    return app


class TestIdenticalCopies:
    """A ``metadata`` key written twice with the same value loses its extra copy.

    Three CoursIA notebooks hold ``coursia`` twice, both copies equal
    (SemanticKernel 09, 10a and 10b): every setter refused them, and no other
    tool could repair them without rewriting the whole file.
    """

    HEAD = '{\n "cells": [],\n "metadata": {\n'
    TAIL = '  "kernelspec": {"name": "python3"}\n },\n "nbformat": 4,\n "nbformat_minor": 5\n}\n'
    FIRST = f'  "coursia": {{"id": "{OTHER_ID}"}},\n'
    LAST = f'  "coursia": {{\n   "id": "{OTHER_ID}"\n  }},\n'

    @pytest.mark.parametrize("crlf", [False, True])
    def test_the_last_copy_stays_as_it_was_written(self, tmp_path, crlf):
        eol = "\r\n" if crlf else "\n"
        raw = (self.HEAD + self.FIRST + self.LAST + self.TAIL).replace("\n", eol)
        path = tmp_path / NAME
        path.write_bytes(raw.encode("utf-8"))

        result = FileUtils.set_coursia_id(path, OTHER_ID)

        assert result["changed"] is True
        assert result["created"] is False
        assert result["duplicates_removed"] == ["coursia"]
        expected = (self.HEAD + self.LAST + self.TAIL).replace("\n", eol)
        assert path.read_bytes() == expected.encode("utf-8")
        # Nothing is left to repair.
        again = FileUtils.set_coursia_id(path, OTHER_ID)
        assert again["changed"] is False
        assert "duplicates_removed" not in again

    def test_a_dry_run_announces_it_and_writes_nothing(self, tmp_path):
        raw = self.HEAD + self.FIRST + self.LAST + self.TAIL
        path = tmp_path / NAME
        path.write_bytes(raw.encode("utf-8"))

        result = FileUtils.set_coursia_id(path, OTHER_ID, dry_run=True)

        assert result["would_change"] is True
        assert result["duplicates_removed"] == ["coursia"]
        assert path.read_bytes() == raw.encode("utf-8")

    def test_the_other_setters_remove_it_too(self, tmp_path):
        raw = self.HEAD + self.FIRST + self.LAST + self.TAIL
        path = tmp_path / NAME

        path.write_bytes(raw.encode("utf-8"))
        result = FileUtils.set_notebook_metadata(path, {"cost": 1})
        assert result["duplicates_removed"] == ["coursia"]
        text = path.read_text(encoding="utf-8")
        assert text.count('"coursia"') == 1 and self.LAST in text

        path.write_bytes(raw.encode("utf-8"))
        result = FileUtils.set_kernelspec(path, "python3-other")
        assert result["duplicates_removed"] == ["coursia"]
        text = path.read_text(encoding="utf-8")
        assert text.count('"coursia"') == 1 and self.LAST in text

    def test_a_key_repeated_with_another_value_is_still_refused(self, tmp_path):
        """Even beside a key that could be repaired: no half-repaired file."""
        other = f'  "coursia": {{"id": "{NEW_ID}"}},\n'
        raw = (
            self.HEAD + '  "a": 1,\n  "a": 1,\n' + other + self.LAST + self.TAIL
        )
        path = tmp_path / NAME
        path.write_bytes(raw.encode("utf-8"))

        with pytest.raises(ValueError, match="a key appears twice"):
            FileUtils.set_coursia_id(path, OTHER_ID)

        assert path.read_bytes() == raw.encode("utf-8")


class TestTool:
    @pytest.mark.asyncio
    async def test_tool_is_registered_and_runs_the_operation(self, tmp_path, monkeypatch):
        path, text = _write(tmp_path, _notebook())
        app = _tool_app(monkeypatch)

        names = [tool.name for tool in await app.list_tools()]

        assert "set_notebook_coursia_id" in names
        tool = app._tool_manager.get_tool("set_notebook_coursia_id")
        assert set(tool.parameters["properties"]) == {"path", "id", "dry_run"}
        assert sorted(tool.parameters.get("required", [])) == ["id", "path"]
        result = await tool.run({"path": str(path), "id": NEW_ID}, None, None)
        assert result["success"] is True
        assert result["changed"] is True
        assert result["before"] == OTHER_ID
        assert result["after"] == NEW_ID
        assert path.read_bytes() == _swapped(
            text, json.dumps(OTHER_ID), json.dumps(NEW_ID)
        )

    @pytest.mark.asyncio
    async def test_tool_dry_run_writes_nothing(self, tmp_path, monkeypatch):
        path, text = _write(tmp_path, _notebook())
        app = _tool_app(monkeypatch)
        tool = app._tool_manager.get_tool("set_notebook_coursia_id")

        result = await tool.run({"path": str(path), "id": NEW_ID, "dry_run": True}, None, None)

        assert (result["success"], result["dry_run"], result["changed"], result["would_change"]) == (
            True,
            True,
            False,
            True,
        )
        assert result["before"] == OTHER_ID
        assert path.read_bytes() == text.encode("utf-8")

    @pytest.mark.asyncio
    async def test_tool_reports_a_missing_file(self, tmp_path, monkeypatch):
        app = _tool_app(monkeypatch)
        tool = app._tool_manager.get_tool("set_notebook_coursia_id")
        missing = str(tmp_path / "absent.ipynb")

        result = await tool.run({"path": missing, "id": NEW_ID}, None, None)

        assert result["success"] is False
        assert result["error_type"] == "FileNotFoundError"
        assert result["path"] == missing
        assert result["error"]

    @pytest.mark.asyncio
    async def test_tool_reports_a_refused_id(self, tmp_path, monkeypatch):
        path, text = _write(tmp_path, _notebook())
        app = _tool_app(monkeypatch)
        tool = app._tool_manager.get_tool("set_notebook_coursia_id")

        result = await tool.run({"path": str(path), "id": "nb 0123456789"}, None, None)

        assert result["success"] is False
        assert result["error_type"] == "ValueError"
        assert "Not a coursia id" in result["error"]
        assert path.read_bytes() == text.encode("utf-8")

    @pytest.mark.asyncio
    async def test_tool_reports_a_coursia_member_that_is_not_an_object(
        self, tmp_path, monkeypatch
    ):
        path, text = _write(tmp_path, _notebook(coursia="nb-0123456789"))
        app = _tool_app(monkeypatch)
        tool = app._tool_manager.get_tool("set_notebook_coursia_id")

        result = await tool.run({"path": str(path), "id": NEW_ID}, None, None)

        assert result["success"] is False
        assert result["error_type"] == "ValueError"
        assert "metadata.coursia is not an object" in result["error"]
        assert path.read_bytes() == text.encode("utf-8")
