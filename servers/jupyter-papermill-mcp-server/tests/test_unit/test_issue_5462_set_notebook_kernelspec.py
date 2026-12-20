"""#5462 -- set metadata.kernelspec of an existing notebook, touching no other byte.

Asked by myia-po-2023:CoursIA (roo-extensions workspace, 16/12 16:14Z): the
Neuro notebook is executed with its real outputs, but ``metadata.kernelspec``
stays specific to the seat that ran it, and every notebook edition has to go
through this MCP -- whose only writes re-serialized the whole file
(``write_notebook``) or a cell (``update_cell``). ``normalize_papermill_paths``
(#5433) answers the half about the absolute Papermill paths.

``set_notebook_kernelspec`` answers the other half: the kernelspec block is
spliced in place of the old one, and every other byte -- cells, outputs
(base64 included), cell ids, line endings -- is written back as it was read.
The notebooks below are deliberately NOT in the form ``nbformat.writes``
produces, so a re-serialization could not pass the byte comparison.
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

# The kernelspec of a notebook that ran on one seat: a kernel installed there
# only, and a key that seat's editor added.
SEAT_KERNEL = {
    "display_name": "Python (coursia-py313)",
    "language": "python",
    "name": "coursia-py313",
    "path": "C:\\seat\\miniconda3\\envs\\coursia-py313\\python.exe",
}
# What ``create_notebook(path, "python3")`` writes, in the order it writes it.
PORTABLE = {"display_name": "Python 3", "language": "python", "name": "python3"}
WINDOWS_INPUT = "C:\\work\\project\\notebooks\\analysis.ipynb"
POSIX_OUTPUT = "/srv/project/analysis.ipynb"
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
            "metadata": {"collapsed": False},
            # A string, where nbformat writes a list of lines: no serialization
            # of this notebook gives back the text of the file.
            "source": "# Titre\nDeuxième ligne — accentué\n",
        },
    ]


def _papermill():
    return {
        "input_path": WINDOWS_INPUT,
        "output_path": POSIX_OUTPUT,
        "start_time": "2026-12-15T09:59:47.623456+00:00",
        "end_time": "2026-12-15T10:00:00.123456+00:00",
        "duration": 12.5,
        "exception": False,
    }


def _notebook(kernelspec=SEAT_KERNEL, metadata=None):
    """A notebook as a dict: outputs (base64 included), cell ids, Papermill metadata.

    ``kernelspec=None`` leaves the block out; ``metadata`` replaces the whole
    metadata object (an empty dict gives ``"metadata": {}``).
    """
    if metadata is None:
        metadata = {
            "language_info": {"name": "python"},
            "papermill": _papermill(),
        }
        if kernelspec is not None:
            # Where Jupyter writes it: first member of the metadata.
            metadata = {"kernelspec": kernelspec, **metadata}
    return {
        "nbformat": 4,
        "nbformat_minor": 5,
        "metadata": metadata,
        "cells": _cells(),
    }


# The three pretty layouts a file comes in, each with the indentation the
# kernelspec block gets: its members (``pad``) and its closing brace.
LAYOUTS = {
    "two-spaces": (2, "      ", "    ", "  "),
    "nbformat-one-space": (1, "   ", "  ", " "),
    "tabs": ("\t", "\t\t\t", "\t\t", "\t"),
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
    assert text.count(old) == 1
    return text.replace(old, new).encode("utf-8")


@pytest.fixture
def service():
    return NotebookService(MCPConfig())


class TestBlockReplaced:
    @pytest.mark.parametrize("layout", sorted(LAYOUTS))
    @pytest.mark.parametrize("crlf", [False, True])
    @pytest.mark.asyncio
    async def test_only_the_kernelspec_block_changes(
        self, service, tmp_path, layout, crlf
    ):
        path, text = _write(tmp_path, _notebook(), crlf=crlf, layout=layout)
        # The fixture is not in the form nbformat writes: a re-serialization
        # could not pass the byte comparison below.
        assert nbformat.writes(nbformat.reads(text, as_version=4), version=4) != text

        result = await service.set_kernelspec(
            str(path), name="python3", display_name="Python 3", language="python"
        )

        newline = "\r\n" if crlf else "\n"
        pad, outdent, _step = LAYOUTS[layout][1:]
        old = _laid_out(SEAT_KERNEL, newline, pad, outdent)
        new = _laid_out(PORTABLE, newline, pad, outdent)
        after = path.read_bytes()
        assert result == {
            "path": str(path),
            "success": True,
            "changed": True,
            "would_change": True,
            "created": False,
            "dry_run": False,
            "before": SEAT_KERNEL,
            "after": PORTABLE,
        }
        # Every byte outside the block is the same -- so are the cells, the
        # base64 output, the ids and the line endings; the block keeps the layout.
        assert after == _swapped(text, old, new)
        nbformat.validate(nbformat.reads(after.decode("utf-8"), as_version=4))

    @pytest.mark.asyncio
    async def test_block_written_on_one_line_stays_on_one_line(self, service, tmp_path):
        old = json.dumps(SEAT_KERNEL)
        text = (
            '{"cells": [{"cell_type": "code", "execution_count": null, "id": "a1b2c3d4", '
            '"metadata": {}, "outputs": [], "source": ["print(1)"]}], "metadata": '
            '{"kernelspec": ' + old + ', "language_info": {"name": "python"}}, '
            '"nbformat": 4, "nbformat_minor": 5}'
        )
        path = tmp_path / NAME
        path.write_bytes(text.encode("utf-8"))

        result = await service.set_kernelspec(str(path), "python3", display_name="Python 3")

        assert result["changed"] is True
        assert path.read_bytes() == _swapped(
            text, old, json.dumps(PORTABLE)
        )

    @pytest.mark.asyncio
    async def test_name_only_derives_the_other_two_fields(self, service, tmp_path):
        path, text = _write(tmp_path, _notebook())

        result = await service.set_kernelspec(str(path), "python3")

        derived = {"display_name": "Python3", "language": "python", "name": "python3"}
        assert result["after"] == derived
        assert path.read_bytes() == _swapped(
            text,
            _laid_out(SEAT_KERNEL, "\n", "      ", "    "),
            _laid_out(derived, "\n", "      ", "    "),
        )

    @pytest.mark.asyncio
    async def test_a_non_python_kernel_keeps_its_name_as_language(self, service, tmp_path):
        path, _ = _write(tmp_path, _notebook())

        result = await service.set_kernelspec(str(path), ".net-csharp", language="C#")

        assert result["after"] == {
            "display_name": ".Net-Csharp",
            "language": "C#",
            "name": ".net-csharp",
        }

    @pytest.mark.asyncio
    async def test_same_kernel_keeps_the_fields_left_out(self, service, tmp_path):
        installed = {
            "display_name": "Python 3 (ipykernel)",
            "language": "python",
            "name": "python3",
        }
        path, text = _write(tmp_path, _notebook(kernelspec=installed))

        result = await service.set_kernelspec(str(path), "python3", display_name="Python 3")

        assert result["before"] == installed
        assert result["after"] == PORTABLE
        assert path.read_bytes() == _swapped(
            text,
            _laid_out(installed, "\n", "      ", "    "),
            _laid_out(PORTABLE, "\n", "      ", "    "),
        )

    @pytest.mark.asyncio
    async def test_second_call_writes_nothing(self, service, tmp_path):
        path, _ = _write(tmp_path, _notebook())
        first = await service.set_kernelspec(str(path), "python3")
        after_first = path.read_bytes()
        stat_first = path.stat()

        second = await service.set_kernelspec(str(path), "python3")

        assert first["changed"] is True
        assert second == {
            "path": str(path),
            "success": True,
            "changed": False,
            "would_change": False,
            "created": False,
            "dry_run": False,
            "before": first["after"],
            "after": first["after"],
            "reason": "already this kernelspec",
        }
        assert path.read_bytes() == after_first
        stat_second = path.stat()
        assert stat_second.st_ino == stat_first.st_ino
        assert stat_second.st_mtime_ns == stat_first.st_mtime_ns

    @pytest.mark.asyncio
    async def test_same_block_in_another_key_order_is_left_alone(self, service, tmp_path):
        path, text = _write(
            tmp_path,
            _notebook(kernelspec=dict(reversed(list(PORTABLE.items())))),
        )
        assert json.loads(text)["metadata"]["kernelspec"] == PORTABLE

        result = await service.set_kernelspec(
            str(path), "python3", display_name="Python 3", language="python"
        )

        assert result["changed"] is False
        assert result["would_change"] is False
        assert path.read_bytes() == text.encode("utf-8")

    @pytest.mark.parametrize(
        "old_closing, new_closing",
        [
            (" }", " }"),  # glued to the last member, one space
            ("}", "}"),  # glued to the last member
            ("\n}", "\n}"),  # its own line, column 0
        ],
    )
    @pytest.mark.asyncio
    async def test_the_closing_brace_keeps_its_place(
        self, service, tmp_path, old_closing, new_closing
    ):
        pad = "      "
        old = (
            "{\n" + pad + '"display_name": "Python (coursia-py313)",\n'
            + pad + '"language": "python",\n' + pad + '"name": "coursia-py313"'
            + old_closing
        )
        text = (
            '{\n  "cells": [],\n  "metadata": {\n    "kernelspec": ' + old
            + ',\n    "language_info": {"name": "python"}\n  },\n  "nbformat": 4,'
            '\n  "nbformat_minor": 5\n}\n'
        )
        path = tmp_path / NAME
        path.write_bytes(text.encode("utf-8"))

        result = await service.set_kernelspec(str(path), "python3", display_name="Python 3")

        new = (
            "{\n" + pad + '"display_name": "Python 3",\n'
            + pad + '"language": "python",\n' + pad + '"name": "python3"'
            + new_closing
        )
        assert result["changed"] is True
        assert path.read_bytes() == _swapped(text, old, new)

    @pytest.mark.asyncio
    async def test_fields_with_quotes_backslash_and_accents(self, service, tmp_path):
        path, text = _write(tmp_path, _notebook())
        fancy = 'Py "thon" \\ ünïcödé — ok'

        result = await service.set_kernelspec(str(path), "python3", display_name=fancy)

        asked = {"display_name": fancy, "language": "python", "name": "python3"}
        assert result["after"] == asked
        assert path.read_bytes() == _swapped(
            text,
            _laid_out(SEAT_KERNEL, "\n", "      ", "    "),
            _laid_out(asked, "\n", "      ", "    "),
        )
        assert json.loads(path.read_bytes())["metadata"]["kernelspec"] == asked

    @pytest.mark.asyncio
    async def test_a_block_with_other_line_endings_than_the_file_keeps_its_own(
        self, service, tmp_path
    ):
        # The file is CRLF; the block alone is LF.
        path, text = _write(tmp_path, _notebook(), crlf=True)
        old = _laid_out(SEAT_KERNEL, "\n", "      ", "    ")
        text = text.replace(_laid_out(SEAT_KERNEL, "\r\n", "      ", "    "), old)
        path.write_bytes(text.encode("utf-8"))

        result = await service.set_kernelspec(str(path), "python3", display_name="Python 3")

        assert result["changed"] is True
        assert path.read_bytes() == _swapped(
            text, old, _laid_out(PORTABLE, "\n", "      ", "    ")
        )


class TestBlockCreated:
    @pytest.mark.parametrize("layout", sorted(LAYOUTS))
    @pytest.mark.parametrize("crlf", [False, True])
    @pytest.mark.asyncio
    async def test_absent_block_becomes_the_first_member_of_metadata(
        self, service, tmp_path, layout, crlf
    ):
        path, text = _write(tmp_path, _notebook(kernelspec=None), crlf=crlf, layout=layout)
        assert "kernelspec" not in json.loads(text)["metadata"]

        result = await service.set_kernelspec(
            str(path), name="python3", display_name="Python 3", language="python"
        )

        newline = "\r\n" if crlf else "\n"
        step = LAYOUTS[layout][3]
        pad = step + step  # the metadata object's own members
        # Inserted right after the metadata object opens, before language_info.
        anchor = '"metadata": {' + newline + pad + '"language_info"'
        block = _laid_out(PORTABLE, newline, pad + step, pad)
        inserted = newline + pad + '"kernelspec": ' + block + "," + newline + pad + '"language_info"'
        after = path.read_bytes()
        assert result["changed"] is True
        assert result["created"] is True
        assert result["before"] is None
        assert result["after"] == PORTABLE
        # Every byte outside the inserted member is the same -- so are the cells.
        assert after == _swapped(text, anchor, '"metadata": {' + inserted)
        nbformat.validate(nbformat.reads(after.decode("utf-8"), as_version=4))

    @pytest.mark.parametrize("crlf", [False, True])
    @pytest.mark.asyncio
    async def test_absent_block_in_an_empty_metadata(self, service, tmp_path, crlf):
        path, text = _write(tmp_path, _notebook(metadata={}), crlf=crlf)
        # The notebook's metadata, not a cell's: top-level members sit at two spaces.
        anchor = "\n  " + '"metadata": {}'

        result = await service.set_kernelspec(str(path), "python3", display_name="Python 3")

        newline = "\r\n" if crlf else "\n"
        # The two-space layout of the fixture: metadata at two spaces, its
        # members at four, the block's at six.
        block = _laid_out(PORTABLE, newline, "      ", "    ")
        opened = '"metadata": {' + newline + "    " + '"kernelspec": ' + block + newline + "  }"
        assert result["created"] is True
        assert path.read_bytes() == _swapped(text, anchor, "\n  " + opened)
        nbformat.validate(nbformat.reads(path.read_bytes().decode("utf-8"), as_version=4))

    @pytest.mark.asyncio
    async def test_absent_block_in_an_empty_metadata_written_over_several_lines(
        self, service, tmp_path
    ):
        path, text = _write(tmp_path, _notebook(metadata={}))
        # The empty object spread over two lines holds no member to insert before.
        text = text.replace('\n  "metadata": {},', '\n  "metadata": {\n  },')
        path.write_bytes(text.encode("utf-8"))

        result = await service.set_kernelspec(str(path), "python3", display_name="Python 3")

        block = _laid_out(PORTABLE, "\n", "      ", "    ")
        opened = '"metadata": {\n    "kernelspec": ' + block + "\n  }"
        assert result["created"] is True
        assert path.read_bytes() == _swapped(text, '"metadata": {\n  }', opened)
        json.loads(path.read_bytes())

    @pytest.mark.parametrize(
        "metadata, before_anchor, after_anchor",
        [
            # An empty metadata object, document on one line.
            (
                '"metadata": {}',
                '"metadata": {}, "nbformat"',
                '"metadata": {"kernelspec": ' + json.dumps(PORTABLE) + '}, "nbformat"',
            ),
            # A metadata object on one line, document on one line.
            (
                '"metadata": {"language_info": {"name": "python"}}',
                '"metadata": {"language_info": {"name": "python"}}',
                '"metadata": {"kernelspec": ' + json.dumps(PORTABLE)
                + ', "language_info": {"name": "python"}}',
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

        result = await service.set_kernelspec(str(path), "python3", display_name="Python 3")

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

        result = await service.set_kernelspec(str(path), "python3", display_name="Python 3")

        assert result["created"] is True
        # One line, like the object it enters.
        assert path.read_bytes() == _swapped(
            text,
            one_line,
            '"metadata": {"kernelspec": ' + json.dumps(PORTABLE) + ", " + one_line[len('"metadata": {'):],
        )
        assert json.loads(path.read_bytes())["metadata"]["kernelspec"] == PORTABLE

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
        path, text = _write(tmp_path, _notebook(metadata={}))
        # The notebook's metadata, not a cell's: top-level members sit at two spaces.
        empty = "\n  " + '"metadata": {' + inner + "}"
        text = text.replace("\n  " + '"metadata": {}', empty)
        path.write_bytes(text.encode("utf-8"))

        result = await service.set_kernelspec(str(path), "python3", display_name="Python 3")

        # The two-space layout of the fixture: metadata at two spaces, its
        # member at four, the block's members at six.
        opened = (
            "\n  " + '"metadata": {' + newline + '    "kernelspec": '
            + _laid_out(PORTABLE, newline, "      ", "    ") + inner + "}"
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

        result = await service.set_kernelspec(str(path), "python3", display_name="Python 3")

        inserted = (
            '\n  "kernelspec": ' + _laid_out(PORTABLE, "\n", "    ", "  ")
            + ',\n  "language_info"'
        )
        assert result["created"] is True
        assert path.read_bytes() == _swapped(
            text, '"metadata": {\n  "language_info"', '"metadata": {' + inserted
        )


class TestDryRun:
    @pytest.mark.asyncio
    async def test_dry_run_rewrites_nothing_and_shows_before_and_after(
        self, service, tmp_path
    ):
        path, text = _write(tmp_path, _notebook())
        stat_before = path.stat()

        result = await service.set_kernelspec(
            str(path), "python3", display_name="Python 3", dry_run=True
        )

        assert result == {
            "path": str(path),
            "success": True,
            "changed": False,
            "would_change": True,
            "created": False,
            "dry_run": True,
            "before": SEAT_KERNEL,
            "after": PORTABLE,
        }
        assert path.read_bytes() == text.encode("utf-8")
        stat_after = path.stat()
        assert stat_after.st_ino == stat_before.st_ino
        assert stat_after.st_mtime_ns == stat_before.st_mtime_ns
        assert [entry.name for entry in tmp_path.iterdir()] == [NAME]

    @pytest.mark.asyncio
    async def test_the_real_call_writes_what_the_dry_run_announced(self, service, tmp_path):
        path, _ = _write(tmp_path, _notebook())

        announced = await service.set_kernelspec(str(path), "python3", dry_run=True)
        written = await service.set_kernelspec(str(path), "python3")

        assert announced["after"] == written["after"]
        assert json.loads(path.read_bytes())["metadata"]["kernelspec"] == announced["after"]

    @pytest.mark.asyncio
    async def test_dry_run_on_an_absent_block_announces_its_creation(self, service, tmp_path):
        path, text = _write(tmp_path, _notebook(kernelspec=None))

        result = await service.set_kernelspec(str(path), "python3", dry_run=True)

        assert (result["changed"], result["would_change"], result["created"]) == (
            False,
            True,
            True,
        )
        assert result["before"] is None
        assert path.read_bytes() == text.encode("utf-8")
        assert [entry.name for entry in tmp_path.iterdir()] == [NAME]

    @pytest.mark.asyncio
    async def test_dry_run_on_the_block_already_in_place(self, service, tmp_path):
        path, text = _write(
            tmp_path, _notebook(kernelspec=dict(PORTABLE, name="python3"))
        )

        result = await service.set_kernelspec(str(path), "python3", display_name="Python 3")

        assert result["changed"] is False
        assert result["would_change"] is False
        assert result["reason"] == "already this kernelspec"
        assert path.read_bytes() == text.encode("utf-8")


class TestRefusals:
    @pytest.mark.asyncio
    async def test_missing_file_raises(self, service, tmp_path):
        with pytest.raises(FileNotFoundError):
            await service.set_kernelspec(str(tmp_path / "absent.ipynb"), "python3")
        with pytest.raises(FileNotFoundError):
            await service.set_kernelspec(
                str(tmp_path / "absent.ipynb"), "python3", dry_run=True
            )

    @pytest.mark.parametrize(
        "name", ["", " ", "python3 ", " python3", "py thon3", "python\n3", "a/b", "a\\b"]
    )
    @pytest.mark.asyncio
    async def test_a_name_that_is_not_a_kernel_name_is_refused(
        self, service, tmp_path, name
    ):
        path, text = _write(tmp_path, _notebook())

        with pytest.raises(ValueError, match="Not a kernel name"):
            await service.set_kernelspec(str(path), name)

        assert path.read_bytes() == text.encode("utf-8")

    @pytest.mark.parametrize(
        "payload",
        [
            b'{"metadata": {}, "cells": [}',  # not JSON
            "\ufeff{\"cells\": [], \"metadata\": {}}".encode("utf-8"),  # BOM
            b"\xff\xfe\x00z",  # not UTF-8
            b"[1, 2]",  # not an object
            # A duplicate key where the splice would land: JSON keeps the last
            # one, the earlier block would stay in the file.
            b'{"cells": [], "metadata": {"kernelspec": {"name": "a"}, '
            b'"kernelspec": {"name": "b"}}, "nbformat": 4, "nbformat_minor": 5}',
            b'{"cells": [], "metadata": {"kernelspec": "python3"}, '
            b'"nbformat": 4, "nbformat_minor": 5}',
            b'{"cells": [], "metadata": {"kernelspec": null}, '
            b'"nbformat": 4, "nbformat_minor": 5}',
            b'{"cells": [], "metadata": {"kernelspec": []}, '
            b'"nbformat": 4, "nbformat_minor": 5}',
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
            FileUtils.set_kernelspec(path, "python3", dry_run=dry_run)

        assert path.read_bytes() == payload
        assert [entry.name for entry in tmp_path.iterdir()] == ["odd.ipynb"]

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
                FileUtils.set_kernelspec(path, "python3")
        finally:
            path.chmod(0o666)

        assert removed == [True]
        assert path.read_bytes() == text.encode("utf-8")
        assert [entry.name for entry in tmp_path.iterdir()] == [NAME]

    @pytest.mark.skipif(os.name != "nt", reason="on POSIX os.replace swaps a read-only file")
    def test_a_read_only_notebook_is_refused_and_leaves_no_temp_file(self, tmp_path):
        path, text = _write(tmp_path, _notebook())
        path.chmod(0o444)

        try:
            with pytest.raises(PermissionError):
                FileUtils.set_kernelspec(path, "python3")
        finally:
            path.chmod(0o666)

        assert path.read_bytes() == text.encode("utf-8")
        assert [entry.name for entry in tmp_path.iterdir()] == [NAME]

    @pytest.mark.parametrize(
        "block",
        [
            # First member on the opening brace's line.
            '{"display_name": "a",\n      "language": "python",\n      "name": "a"\n    }',
            # Lines that end with a lone CR.
            '{\r      "display_name": "a",\r      "language": "python",\r      "name": "a"\r    }',
            # CRLF members, the last line alone ending with a lone CR.
            '{\r\n      "display_name": "a",\r\n      "language": "python",\r\n      "name": "a"\r    }',
        ],
    )
    @pytest.mark.parametrize("dry_run", [False, True])
    def test_a_block_in_a_layout_that_cannot_be_reproduced_is_refused(
        self, tmp_path, block, dry_run
    ):
        text = (
            '{"cells": [], "metadata": {"kernelspec": ' + block
            + ', "language_info": {"name": "python"}}, "nbformat": 4, "nbformat_minor": 5}'
        )
        path = tmp_path / NAME
        path.write_bytes(text.encode("utf-8"))

        with pytest.raises(ValueError, match="does not reproduce"):
            FileUtils.set_kernelspec(path, "python3", dry_run=dry_run)

        assert path.read_bytes() == text.encode("utf-8")
        assert [entry.name for entry in tmp_path.iterdir()] == [NAME]

    @pytest.mark.parametrize("kernelspec", [PORTABLE, SEAT_KERNEL])
    @pytest.mark.parametrize("trailer", ["}", "x", "{}"])
    @pytest.mark.parametrize("dry_run", [False, True])
    def test_text_after_the_notebook_object_is_refused(
        self, tmp_path, kernelspec, trailer, dry_run
    ):
        # The block already asked for (PORTABLE) must not short-circuit the
        # validation of the whole document into "already this kernelspec".
        text = _text(_notebook(kernelspec=kernelspec)) + trailer
        path = tmp_path / NAME
        path.write_bytes(text.encode("utf-8"))

        with pytest.raises(ValueError, match="Not a notebook JSON object"):
            FileUtils.set_kernelspec(path, "python3", dry_run=dry_run)

        assert path.read_bytes() == text.encode("utf-8")
        assert [entry.name for entry in tmp_path.iterdir()] == [NAME]

    def test_a_splice_that_changes_another_byte_is_refused(self, tmp_path, monkeypatch):
        # The last defence of the contract: a literal that does not give back
        # the notebook with only the block replaced is never written.
        path, text = _write(tmp_path, _notebook())
        monkeypatch.setattr(
            FileUtils,
            "_pretty_object",
            staticmethod(lambda *args, **kwargs: '{"name": "another-kernel"}'),
        )

        with pytest.raises(ValueError, match="would not match"):
            FileUtils.set_kernelspec(path, "python3")

        assert path.read_bytes() == text.encode("utf-8")
        assert [entry.name for entry in tmp_path.iterdir()] == [NAME]


class TestFileMode:
    def test_a_rewritten_notebook_keeps_its_mode(self, tmp_path):
        # mkstemp creates the temp file 0600 on POSIX: the mode of the notebook
        # must be given back to it before the swap.
        path, _ = _write(tmp_path, _notebook())
        path.chmod(0o640)
        mode_before = path.stat().st_mode & 0o777

        result = FileUtils.set_kernelspec(path, "python3")

        assert result["changed"] is True
        assert path.stat().st_mode & 0o777 == mode_before


class TestWriteLock:
    @pytest.mark.asyncio
    async def test_the_block_is_written_under_the_notebook_lock(self, service, tmp_path, monkeypatch):
        # #4716: one writer at a time per notebook. The read-modify-write runs
        # with the lock of the resolved path held.
        crud = service.crud_service
        path, _ = _write(tmp_path, _notebook())
        real = FileUtils.set_kernelspec
        held = []

        def spy(target, *args, **kwargs):
            key = os.path.normcase(os.path.abspath(str(target)))
            held.append(crud._path_locks[key].locked())
            return real(target, *args, **kwargs)

        monkeypatch.setattr(FileUtils, "set_kernelspec", staticmethod(spy))

        result = await service.set_kernelspec(str(path), "python3")

        assert result["changed"] is True
        assert held == [True]
        assert json.loads(path.read_bytes())["metadata"]["kernelspec"]["name"] == "python3"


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
    app = FastMCP("test_set_notebook_kernelspec")
    register_notebook_tools(app)
    return app


class TestTool:
    @pytest.mark.asyncio
    async def test_tool_is_registered_and_runs_the_operation(self, tmp_path, monkeypatch):
        path, text = _write(tmp_path, _notebook())
        app = _tool_app(monkeypatch)

        names = [tool.name for tool in await app.list_tools()]

        assert "set_notebook_kernelspec" in names
        tool = app._tool_manager.get_tool("set_notebook_kernelspec")
        assert set(tool.parameters["properties"]) == {
            "path",
            "name",
            "display_name",
            "language",
            "dry_run",
        }
        assert sorted(tool.parameters.get("required", [])) == ["name", "path"]
        result = await tool.run({"path": str(path), "name": "python3", "display_name": "Python 3"}, None, None)
        assert result["success"] is True
        assert result["changed"] is True
        assert result["after"] == PORTABLE
        assert path.read_bytes() == _swapped(
            text,
            _laid_out(SEAT_KERNEL, "\n", "      ", "    "),
            _laid_out(PORTABLE, "\n", "      ", "    "),
        )

    @pytest.mark.asyncio
    async def test_tool_dry_run_writes_nothing(self, tmp_path, monkeypatch):
        path, text = _write(tmp_path, _notebook())
        app = _tool_app(monkeypatch)
        tool = app._tool_manager.get_tool("set_notebook_kernelspec")

        result = await tool.run({"path": str(path), "name": "python3", "dry_run": True}, None, None)

        assert (result["success"], result["dry_run"], result["changed"], result["would_change"]) == (
            True,
            True,
            False,
            True,
        )
        assert result["before"] == SEAT_KERNEL
        assert path.read_bytes() == text.encode("utf-8")

    @pytest.mark.asyncio
    async def test_tool_reports_a_missing_file(self, tmp_path, monkeypatch):
        app = _tool_app(monkeypatch)
        tool = app._tool_manager.get_tool("set_notebook_kernelspec")
        missing = str(tmp_path / "absent.ipynb")

        result = await tool.run({"path": missing, "name": "python3"}, None, None)

        assert result["success"] is False
        assert result["error_type"] == "FileNotFoundError"
        assert result["path"] == missing
        assert result["error"]

    @pytest.mark.asyncio
    async def test_tool_reports_a_refused_name(self, tmp_path, monkeypatch):
        path, text = _write(tmp_path, _notebook())
        app = _tool_app(monkeypatch)
        tool = app._tool_manager.get_tool("set_notebook_kernelspec")

        result = await tool.run({"path": str(path), "name": "python 3"}, None, None)

        assert result["success"] is False
        assert result["error_type"] == "ValueError"
        assert "Not a kernel name" in result["error"]
        assert path.read_bytes() == text.encode("utf-8")
