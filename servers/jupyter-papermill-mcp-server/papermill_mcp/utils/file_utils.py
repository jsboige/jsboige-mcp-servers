"""
File utility functions for notebook operations.

Provides helper functions for notebook file manipulation.
"""

import copy
import difflib
import json
import logging
import os
import re
import tempfile
from pathlib import Path
from typing import Dict, List, Optional, Any, Tuple, Union

import nbformat
from nbformat import NotebookNode
from nbformat.v4 import new_notebook, new_code_cell, new_markdown_cell, new_raw_cell
from nbformat.v4.rwbase import rejoin_lines

logger = logging.getLogger(__name__)


class FileUtils:
    """Utility class for file operations."""

    @staticmethod
    def ensure_directory(path: Union[str, Path]) -> Path:
        """
        Ensure directory exists, create if necessary.

        Args:
            path: Directory path

        Returns:
            Path object for the directory
        """
        dir_path = Path(path)
        dir_path.mkdir(parents=True, exist_ok=True)
        return dir_path

    @staticmethod
    def read_notebook(path: Union[str, Path]) -> NotebookNode:
        """
        Read a Jupyter notebook from file.

        Args:
            path: Path to notebook file

        Returns:
            Notebook object

        Raises:
            FileNotFoundError: If file doesn't exist
            ValueError: If file is not valid JSON or notebook format
        """
        path = Path(path)
        if not path.exists():
            raise FileNotFoundError(f"Notebook file not found: {path}")

        try:
            with open(path, "r", encoding="utf-8") as f:
                return nbformat.read(f, as_version=4)
        except (json.JSONDecodeError, nbformat.ValidationError) as e:
            raise ValueError(f"Invalid notebook format in {path}: {e}")

    @staticmethod
    def read_notebook_light(path: Union[str, Path]) -> NotebookNode:
        """Read a notebook with outputs stripped from code cells."""
        return FileUtils.read_notebook_light_with_output_flags(path)[0]

    @staticmethod
    def read_notebook_light_with_output_flags(
        path: Union[str, Path],
    ) -> Tuple[NotebookNode, List[bool]]:
        """Read a notebook with outputs stripped, and say which cells HAD outputs.

        Returns the light notebook and, second, one boolean per cell of the
        file, in cell order: True for a code cell whose ``outputs`` list was
        not empty. The notebook itself cannot answer that question -- its
        outputs are emptied on purpose -- and ``bool(cell.outputs)`` on it said
        False for every cell (#5434).

        The flags cover the top-level ``cells`` of the file, i.e. of a v4
        notebook. A document nbformat upgrades from an older major version has
        none to walk, so nothing was stripped there: its flags list is empty
        and the returned notebook still carries the file's own outputs.
        """
        path = Path(path)
        if not path.exists():
            raise FileNotFoundError(f"Notebook file not found: {path}")
        try:
            with open(path, "r", encoding="utf-8") as f:
                raw = json.load(f)
            had_outputs: List[bool] = []
            for cell in raw.get("cells", []):
                if cell.get("cell_type") == "code":
                    had_outputs.append(bool(cell.get("outputs")))
                    cell["outputs"] = []
                else:
                    had_outputs.append(False)
            return nbformat.reads(json.dumps(raw), as_version=4), had_outputs
        except (json.JSONDecodeError, nbformat.ValidationError) as e:
            raise ValueError(f"Invalid notebook format in {path}: {e}")

    @staticmethod
    def write_notebook(
        notebook: NotebookNode,
        path: Union[str, Path],
        keep_cells_from: Optional[Union[str, Path]] = None,
    ) -> Path:
        """
        Write a Jupyter notebook to file.

        Args:
            notebook: Notebook object to write
            path: Path where to save the notebook
            keep_cells_from: Optional path of the on-disk document the edit
                started from. The document is then rebuilt from that file's own
                bytes: every cell the edit did not change keeps its RAW JSON
                span, and only the edited cell is re-serialized (#5194).
                `nbformat.writes` runs `split_lines`, which rewrites an
                untouched cell's `image/svg+xml` string output into a list of
                lines -- a git diff on cells nobody edited -- and re-imposes its
                own key order and indentation on the whole file. The promise
                holds whether or not the file's cells carry an `id`: an id
                nbformat would invent for a cell that has none is not written.
                The spliced result is validated before the swap; when the
                document cannot be spliced the canonical serialization is
                written instead, and the decline is logged.

        Returns:
            Path object for the written file
        """
        path = Path(path)

        # Ensure parent directory exists
        FileUtils.ensure_directory(path.parent)

        # A cell 'id' only exists from nbformat 4.5, but nbformat.read(as_version=4)
        # keeps the file's minor version AND the ids, so a 4.4 notebook that
        # carries ids fails validation ("Additional properties are not allowed
        # ('id' was unexpected)") on every write -- update_cell included.
        # nbformat.v4.upgrade() would fix that but REGENERATES every id, so
        # raise the minor ourselves and keep the identifiers untouched.
        if notebook.nbformat_minor < 5 and any("id" in cell for cell in notebook.cells):
            notebook.nbformat_minor = 5

        # Validate notebook before writing
        nbformat.validate(notebook)

        # Atomic write: serialize first, write a sibling temp file, then swap it in.
        # open(path, "w") truncated the target before writing, so an interrupted
        # call (an update_cell cancelled at its 900 s timeout, 27/10) left a
        # 0-byte notebook. The temp file sits in the same directory so that
        # os.replace stays a same-volume rename.
        content = nbformat.writes(notebook)
        if keep_cells_from is not None:
            spliced = FileUtils._splice_untouched_cells(notebook, Path(keep_cells_from))
            if spliced is not None:
                content = spliced
        if not content.endswith("\n"):
            content += "\n"
        # mkstemp creates the file 0600; keep the mode open() would have given
        # (the existing file's, else 0666 minus umask) or the swap narrows it.
        try:
            mode = path.stat().st_mode & 0o777
        except FileNotFoundError:
            umask = os.umask(0)
            os.umask(umask)
            mode = 0o666 & ~umask
        fd, tmp_name = tempfile.mkstemp(dir=str(path.parent), prefix=f".{path.name}.", suffix=".tmp")
        try:
            # newline="\n": in text mode a bare "w" translates every "\n" of
            # nbformat.writes() into os.linesep, so on Windows each save of an
            # LF notebook rewrites it as CRLF (reported by the EPITA lane, 04/12).
            with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as f:
                f.write(content)
                f.flush()
                os.fsync(f.fileno())
            os.chmod(tmp_name, mode)
            os.replace(tmp_name, path)
        except BaseException:
            # A temp file that received a read-only mode cannot be unlinked on
            # Windows: its write bit comes back first.
            try:
                os.chmod(tmp_name, mode | 0o200)
            except OSError:
                pass
            try:
                os.unlink(tmp_name)
            except OSError:
                pass
            raise

        return path

    @staticmethod
    def _splice_untouched_cells(notebook: NotebookNode, source_path: Path) -> Optional[str]:
        """Rebuild the notebook from the on-disk bytes, splicing only the edit (#5194).

        ``nbformat.writes`` re-serializes the WHOLE document: ``split_lines``
        rewrites an untouched cell's ``image/svg+xml`` string output into a list
        of lines, and the canonical ``indent=1, sort_keys=True`` layout rewrites
        a notebook that was written in another style. Either way the git diff
        covers cells the edit never addressed.

        Here the file's own bytes are kept for every cell the edit did not
        change: the raw JSON span of an untouched cell is copied verbatim, and
        only the edited cell is re-serialized by nbformat. The document around
        the ``cells`` array -- metadata, nbformat version, trailing newline -- is
        copied verbatim as well.

        Returns None when the document cannot be spliced (no ``cells`` array, an
        unreadable source, an unexpected layout, an invalid result): the caller
        then writes the canonical serialization, which is correct but not
        minimal -- and the reason is logged.
        """
        try:
            raw_text = source_path.read_bytes().decode("utf-8")
        except (OSError, UnicodeDecodeError):
            return FileUtils._decline_splice("the source could not be read as UTF-8 text")

        scan = FileUtils._scan_raw_notebook(raw_text)
        if scan is None:
            return FileUtils._decline_splice("no cells array could be located in the source")

        # The on-disk minor version can be older than the one the caller raised
        # the notebook to (a 4.4 file carrying cell ids): patch the number in
        # place so the document stays valid, then re-locate the cells.
        target_minor = int(notebook.get("nbformat_minor", 5))
        minor_span = scan["members"].get("nbformat_minor")
        if minor_span is not None:
            try:
                file_minor = int(raw_text[minor_span[0] : minor_span[1]])
            except ValueError:
                file_minor = target_minor
            if file_minor < target_minor:
                raw_text = (
                    raw_text[: minor_span[0]]
                    + str(target_minor)
                    + raw_text[minor_span[1] :]
                )
                scan = FileUtils._scan_raw_notebook(raw_text)
                if scan is None:
                    return FileUtils._decline_splice("the re-scan after the minor-version patch failed")

        spans = scan["spans"]
        if not spans:
            # An empty notebook: there is no cell to preserve byte-for-byte.
            return FileUtils._decline_splice("the source holds no cell yet")
        array_start, array_end = scan["array"]

        # The whitespace the file uses in front of each cell inside the array
        # (its own indentation and line breaks) and the whitespace that follows
        # the last cell.
        leads = []
        cursor = array_start + 1
        for start, end in spans:
            chunk = raw_text[cursor:start]
            # The separator between two cells holds the comma and the layout
            # the file chose; the comma itself is not part of the layout.
            if "," in chunk:
                chunk = chunk.replace(",", "", 1)
            leads.append(chunk)
            cursor = end
        trailing = raw_text[cursor : array_end - 1]

        try:
            original_cells = [json.loads(raw_text[start:end]) for start, end in spans]
            new_cells = [dict(cell) for cell in notebook.cells]
            # An id the file does not carry identifies no cell of THIS file: it
            # was invented on the way (nbformat gives one to any cell of a 4.5
            # document that lacks it, a different one at every read), so it
            # takes no part in the alignment.
            file_ids = {
                cell["id"] for cell in original_cells if isinstance(cell.get("id"), str)
            }
            original_keys = [FileUtils._canonical_key(cell) for cell in original_cells]
            new_keys = [
                FileUtils._canonical_key(cell)
                if cell.get("id") in file_ids
                else FileUtils._canonical_key(cell, drop_id=True)
                for cell in new_cells
            ]
        except Exception:
            return FileUtils._decline_splice("a cell could not be read back and keyed")

        # Align the edited cells with the on-disk ones. The alignment keys are
        # the canonical serialization of each cell, so an untouched cell is
        # recognized even when the edit shifted the positions (an insertion
        # moves every cell after it).
        parts: List[Tuple[str, str]] = []
        current_lead = leads[0]
        copied = 0
        for tag, i1, i2, j1, j2 in difflib.SequenceMatcher(None, original_keys, new_keys, autojunk=False).get_opcodes():
            if tag == "equal":
                for offset in range(i2 - i1):
                    index = i1 + offset
                    parts.append((leads[index], raw_text[spans[index][0] : spans[index][1]]))
                    current_lead = leads[index]
                copied += i2 - i1
            elif tag == "replace":
                reused = set()
                for offset in range(j2 - j1):
                    edited = j1 + offset
                    match = None
                    for index in range(i1, i2):
                        if index not in reused and original_keys[index] == new_keys[edited]:
                            match = index
                            break
                    if match is not None:
                        reused.add(match)
                        parts.append((leads[match], raw_text[spans[match][0] : spans[match][1]]))
                        current_lead = leads[match]
                        copied += 1
                    else:
                        lead = leads[i1 + offset] if i1 + offset < i2 else current_lead
                        parts.append((lead, FileUtils._canonical_cell_text(new_cells[edited], lead)))
                        current_lead = lead
            elif tag == "insert":
                for edited in range(j1, j2):
                    parts.append((current_lead, FileUtils._canonical_cell_text(new_cells[edited], current_lead)))
            # "delete": the removed cells simply do not appear any more.

        if parts:
            array_text = (
                "["
                + parts[0][0]
                + parts[0][1]
                + "".join("," + lead + text for lead, text in parts[1:])
                + trailing
                + "]"
            )
        else:
            array_text = "[" + trailing + "]"
        content = raw_text[:array_start] + array_text + raw_text[array_end:]

        try:
            nbformat.validate(nbformat.reads(content, as_version=4))
        except Exception:
            return FileUtils._decline_splice("the spliced document does not validate")
        if copied == 0 and original_cells and new_cells:
            # Every cell was re-serialized: the document is correct, but the
            # minimality this splice exists for is NOT delivered (#5194).
            logger.warning(
                "keep_cells_from: no cell of %s matched, every cell was re-serialized",
                source_path,
            )
        else:
            logger.debug(
                "keep_cells_from: %d of %d cells copied verbatim from %s",
                copied,
                len(original_cells),
                source_path,
            )
        return content

    @staticmethod
    def _decline_splice(reason: str) -> Optional[str]:
        """Record why the splice gave up; the caller writes the canonical form."""
        logger.info(
            "keep_cells_from declined (%s): the canonical serialization of the whole notebook is written",
            reason,
        )
        return None

    @staticmethod
    def _scan_raw_notebook(text: str) -> Optional[Dict[str, Any]]:
        """Locate the members and the cells of a raw notebook text.

        Returns the span of every top-level member, the span of the ``cells``
        array, and the span of each cell inside it -- the positions
        ``json.JSONDecoder.raw_decode`` stops at, so a cell's raw JSON can be
        copied out of the file without re-serializing it.
        """
        decoder = json.JSONDecoder()
        length = len(text)

        def skip_ws(index: int) -> int:
            while index < length and text[index] in " \t\r\n":
                index += 1
            return index

        index = skip_ws(0)
        if index >= length or text[index] != "{":
            return None
        index += 1
        members: Dict[str, Tuple[int, int]] = {}
        while True:
            index = skip_ws(index)
            if index >= length or text[index] == "}":
                break
            try:
                key, after_key = decoder.raw_decode(text, index)
            except ValueError:
                return None
            if not isinstance(key, str):
                return None
            colon = skip_ws(after_key)
            if colon >= length or text[colon] != ":":
                return None
            value_start = skip_ws(colon + 1)
            try:
                _, after_value = decoder.raw_decode(text, value_start)
            except ValueError:
                return None
            members[key] = (value_start, after_value)
            index = skip_ws(after_value)
            if index < length and text[index] == ",":
                index += 1
                continue
            break

        if "cells" not in members:
            return None
        array_start, array_end = members["cells"]
        if array_end - array_start < 2 or text[array_start] != "[" or text[array_end - 1] != "]":
            return None

        spans: List[Tuple[int, int]] = []
        index = array_start + 1
        while True:
            index = skip_ws(index)
            if index >= array_end - 1 or text[index] == "]":
                break
            try:
                _, after_value = decoder.raw_decode(text, index)
            except ValueError:
                return None
            spans.append((index, after_value))
            index = skip_ws(after_value)
            if index < length and text[index] == ",":
                index += 1
                continue
            break
        return {"members": members, "array": (array_start, array_end), "spans": spans}

    @staticmethod
    def _canonical_key(cell: Dict[str, Any], drop_id: bool = False) -> str:
        """A stable text key for a cell, whatever the file's own layout (#5194).

        Two cells are the same cell when nbformat's canonical serialization of
        them is the same: ``split_lines`` and ``strip_transient`` then apply to
        both sides, so a cell read back from the file (its ``source`` joined
        into a string) compares to the on-disk one (its ``source`` a list of
        lines).

        ``drop_id`` leaves the id out of the key. It is meant for a cell whose
        id the file does not carry: that id is nbformat's own invention and
        cannot identify anything here -- whereas a real id does, and keeps two
        same-content cells apart.
        """
        canonical = FileUtils._canonical_cell(cell)
        if drop_id:
            canonical.pop("id", None)
        return json.dumps(canonical, sort_keys=True, ensure_ascii=False)

    @staticmethod
    def _canonical_cell_text(cell: Dict[str, Any], lead: str) -> str:
        """Serialize a cell the way nbformat would, at the file's own indentation.

        ``lead`` is the whitespace the file uses in front of a cell inside the
        ``cells`` array; the cell's lines are shifted by the indentation that
        follows its last newline, so the spliced cell sits where the others do.
        """
        indent = lead.rsplit("\n", 1)[-1] if "\n" in lead else ""
        text = json.dumps(
            FileUtils._canonical_cell(cell),
            indent=1,
            sort_keys=True,
            separators=(",", ": "),
            ensure_ascii=False,
        )
        if indent:
            head, *rest = text.split("\n")
            text = head + "\n" + "\n".join(indent + line for line in rest)
        return text

    @staticmethod
    def _canonical_cell(cell: Dict[str, Any]) -> Dict[str, Any]:
        """Serialize one cell the way ``nbformat.writes`` would (#5194).

        A cell is not a valid document on its own, so wrap it in a minimal
        notebook, serialize, and read the cell back: ``split_lines`` and
        ``strip_transient`` apply exactly as in a whole-notebook write.
        ``split_lines`` only splits strings: a list already in the cell is
        joined first, as nbformat does when it reads a file. Otherwise a
        ``source`` cut elsewhere than at its line breaks would not compare to
        the same cell read back, and an untouched cell would be rewritten.

        The wrapper declares 4.5, the first version whose cells may carry an
        ``id``, and nbformat then gives one to any cell that lacks it -- a
        different one at every call. A cell that had none comes back without
        one: the invented id is not the cell's, and writing it into a 4.4
        document would make the document invalid.
        """
        wrapped = dict(cell)
        had_id = "id" in wrapped
        if not had_id:
            # A placeholder rather than a missing id: nbformat warns about a
            # missing id on every call otherwise. It is dropped below.
            wrapped["id"] = "unidentified"
        wrapper = {
            "nbformat": 4,
            "nbformat_minor": 5,
            "metadata": {},
            "cells": [wrapped],
        }
        document = rejoin_lines(nbformat.from_dict(wrapper))
        canonical = json.loads(nbformat.writes(document))["cells"][0]
        if not had_id:
            canonical.pop("id", None)
        return canonical

    @staticmethod
    def normalize_newlines(path: Union[str, Path]) -> bool:
        """
        Rewrite a text file with LF line endings, changing nothing else.

        papermill writes the executed notebook itself, in text mode without
        ``newline=`` (its ``LocalHandler.write``): on Windows every line of
        that file comes back with a CR. Re-serializing it through
        ``write_notebook`` would also reorder the JSON formatting papermill
        chose; replacing the bytes changes the line endings and nothing else.

        It has NO content guard: any file holding a 0x0D byte is rewritten,
        a binary included (a PNG signature ``89 50 4E 47 0D 0A 1A 0A`` would
        come back corrupted). That is safe only because the single caller
        hands it the ``.ipynb`` papermill just wrote -- do not point it at an
        arbitrary path without checking the suffix first.

        Args:
            path: File to rewrite

        Returns:
            True when the file was rewritten, False when it held no CR or does
            not exist (papermill leaves no output when it fails early)
        """
        path = Path(path)
        try:
            data = path.read_bytes()
            mode = path.stat().st_mode & 0o777
        except FileNotFoundError:
            return False
        if b"\r" not in data:
            return False
        # CRLF and a lone CR both end a line in a text file; an escaped "\r"
        # inside a JSON string is a backslash and an r, and is not a CR byte.
        normalized = data.replace(b"\r\n", b"\n").replace(b"\r", b"\n")
        # Same atomic swap as write_notebook: sibling temp file, then rename.
        fd, tmp_name = tempfile.mkstemp(dir=str(path.parent), prefix=f".{path.name}.", suffix=".tmp")
        try:
            with os.fdopen(fd, "wb") as f:
                f.write(normalized)
                f.flush()
                os.fsync(f.fileno())
            os.chmod(tmp_name, mode)
            os.replace(tmp_name, path)
        except BaseException:
            # A temp file that received a read-only mode cannot be unlinked on
            # Windows: its write bit comes back first.
            try:
                os.chmod(tmp_name, mode | 0o200)
            except OSError:
                pass
            try:
                os.unlink(tmp_name)
            except OSError:
                pass
            raise

        return True

    @staticmethod
    def _scan_raw_members(
        text: str, start: int, end: int
    ) -> Optional[Dict[str, Tuple[int, int]]]:
        """
        Locate the members of the raw JSON object spanning ``text[start:end]``.

        Same walk as the top level of ``_scan_raw_notebook``, bounded by the
        object's own span: returns, per key, the span of its value -- the
        positions ``json.JSONDecoder.raw_decode`` stops at. None when a key
        appears twice: the walk maps a name to ONE span, and the other value
        would stay in place.
        """
        decoder = json.JSONDecoder()

        def skip_ws(index: int) -> int:
            while index < end and text[index] in " \t\r\n":
                index += 1
            return index

        members: Dict[str, Tuple[int, int]] = {}
        index = start + 1
        while True:
            index = skip_ws(index)
            if index >= end - 1 or text[index] == "}":
                break
            try:
                key, after_key = decoder.raw_decode(text, index)
            except ValueError:
                return None
            if not isinstance(key, str) or key in members:
                return None
            colon = skip_ws(after_key)
            if colon >= end or text[colon] != ":":
                return None
            value_start = skip_ws(colon + 1)
            try:
                _, after_value = decoder.raw_decode(text, value_start)
            except ValueError:
                return None
            members[key] = (value_start, after_value)
            index = skip_ws(after_value)
            if index < end and text[index] == ",":
                index += 1
                continue
            break
        return members

    @staticmethod
    def _scan_raw_members_detailed(
        text: str, start: int, end: int
    ) -> Optional[Dict[str, Dict[str, Any]]]:
        """Same walk as ``_scan_raw_members``, keeping each key's span too.

        Removing a member means removing its key as well as its value, plus one
        comma, which needs the neighbour's positions: returns, per key, ``key``
        (span of the key literal), ``value`` (span of the value) and ``parsed``.
        None on the same conditions as ``_scan_raw_members``.
        """
        decoder = json.JSONDecoder()

        def skip_ws(index: int) -> int:
            while index < end and text[index] in " \t\r\n":
                index += 1
            return index

        members: Dict[str, Dict[str, Any]] = {}
        index = start + 1
        while True:
            index = skip_ws(index)
            if index >= end - 1 or text[index] == "}":
                break
            try:
                key, after_key = decoder.raw_decode(text, index)
            except ValueError:
                return None
            if not isinstance(key, str) or key in members:
                return None
            colon = skip_ws(after_key)
            if colon >= end or text[colon] != ":":
                return None
            value_start = skip_ws(colon + 1)
            try:
                parsed, after_value = decoder.raw_decode(text, value_start)
            except ValueError:
                return None
            members[key] = {
                "key": (index, after_key),
                "value": (value_start, after_value),
                "parsed": parsed,
            }
            index = skip_ws(after_value)
            if index < end and text[index] == ",":
                index += 1
                continue
            break
        return members

    @staticmethod
    def _drop_identical_copies(
        text: str, span: Tuple[int, int]
    ) -> Tuple[str, List[str]]:
        """Remove the extra copies of a key the object at ``span`` repeats.

        Only a key whose copies all hold the same value is touched: the last
        copy, the one ``json.loads`` reads, stays as it is written, and each
        earlier one goes from its key to the next key's start. A key repeated
        with different values is left for the caller to refuse: choosing one
        would lose the other.

        Returns the text and the names of the keys that lost a copy.
        """
        decoder = json.JSONDecoder()
        end = span[1]

        def skip_ws(index: int) -> int:
            while index < end and text[index] in " \t\r\n":
                index += 1
            return index

        # The caller has already parsed the whole document: the walk below
        # only meets well-formed JSON.
        members: List[Tuple[str, int, Any]] = []
        index = skip_ws(span[0] + 1)
        while text[index] != "}":
            key, after_key = decoder.raw_decode(text, index)
            value, after_value = decoder.raw_decode(
                text, skip_ws(skip_ws(after_key) + 1)
            )
            members.append((key, index, value))
            index = skip_ws(after_value)
            if text[index] == ",":
                index = skip_ws(index + 1)

        last = {key: position for position, (key, _, _) in enumerate(members)}
        differing = {
            key
            for key, _, value in members
            if not FileUtils._json_equal(value, members[last[key]][2])
        }
        dropped: List[str] = []
        for position in reversed(range(len(members))):
            key, key_start, _ = members[position]
            if position != last[key] and key not in differing:
                text = text[:key_start] + text[members[position + 1][1] :]
                dropped.insert(0, key)
        return text, dropped

    @staticmethod
    def _remove_raw_member(
        text: str, span: Tuple[int, int], members: Dict[str, Dict[str, Any]], key: str
    ) -> str:
        """Remove ``key`` -- key literal, value and one comma -- from the object.

        A member followed by another goes from its key to the next key's start;
        the last one goes from the end of the previous value to its own value's
        end (the comma before it). The only member leaves the empty object
        nbformat writes, ``{}``. Nothing outside that slice moves.
        """
        keys = list(members)
        position = keys.index(key)
        key_start = members[key]["key"][0]
        value_end = members[key]["value"][1]
        if position + 1 < len(keys):
            # Its lead stays, as the lead of the member that follows it.
            return text[:key_start] + text[members[keys[position + 1]]["key"][0] :]
        if position > 0:
            # The comma that separated it from the previous member goes too.
            previous_end = members[keys[position - 1]]["value"][1]
            return text[:previous_end] + text[value_end:]
        return text[: span[0]] + "{}" + text[span[1] :]

    @staticmethod
    def normalize_papermill_paths(
        path: Union[str, Path], final_output_name: Optional[str] = None
    ) -> Dict[str, Any]:
        """
        Reduce the Papermill paths of a notebook to file names, changing no
        other byte of the file.

        ``final_output_name`` (#5503, contract of the vendored
        ``normalize_papermill_metadata_paths``): when given, ``output_path``
        is reduced to this name instead of the file's own last segment --
        the async flow normalises a partial whose name is not the
        reader-facing one. Since #5503 this writer is the ONLY write channel
        of the automatic path normalisation: ``nbformat.write`` would
        re-serialise the cells, the outputs and the formatting, while this
        splice changes the two string literals and no other byte.

        Papermill stamps ``metadata.papermill.input_path`` and ``output_path``
        with the absolute paths of the machine that ran it. Re-serializing the
        notebook (``write_notebook``) would also rewrite the cells, the outputs
        and the formatting; here the file is spliced: each of the two JSON
        string literals is replaced in place, and every other byte -- line
        endings included -- is written back as it was read.

        The file is rewritten only when at least one value changes.

        Args:
            path: Notebook file to rewrite
            final_output_name: When given, ``output_path`` is reduced to
                this name (the async partial flow); ``input_path`` still
                reduces to its own file name. The name is a file name: a
                value that still carries a directory is reduced to its
                last segment, as the stored paths are

        Returns:
            ``changed``: True when the file was rewritten. ``normalized``:
            key -> file name, for the keys rewritten. ``skipped``: key ->
            reason, for the keys left as they are. ``reason``: why nothing was
            rewritten, when ``changed`` is False.

        Raises:
            FileNotFoundError: The file does not exist
            ValueError: The file is not UTF-8, is not a notebook JSON object,
                or the block to edit cannot be located without ambiguity --
                the file is then left untouched
            OSError: The write failed
        """
        path = Path(path)
        data = path.read_bytes()
        try:
            text = data.decode("utf-8")
        except UnicodeDecodeError as e:
            raise ValueError(f"Notebook file is not UTF-8: {path}") from e

        scan = FileUtils._scan_raw_notebook(text)
        if scan is None:
            raise ValueError(f"Not a notebook JSON object: {path}")
        members = scan["members"]

        def object_members(
            span: Optional[Tuple[int, int]], where: str
        ) -> Optional[Dict[str, Tuple[int, int]]]:
            """Members of the object at ``span``; None when ``span`` holds no object."""
            if span is None or text[span[0]] != "{":
                return None
            found = FileUtils._scan_raw_members(text, span[0], span[1])
            if found is None:
                raise ValueError(
                    f"The {where} object cannot be spliced without ambiguity "
                    f"(a key appears twice): {path}"
                )
            return found

        metadata_members = object_members(members.get("metadata"), "metadata")
        block_members = (
            object_members(
                metadata_members.get("papermill"), "metadata.papermill"
            )
            if metadata_members is not None
            else None
        )

        # #5503 (review): final_output_name is a FILE name. A value that
        # still carries a directory would defeat the reduction it exists
        # for, so it is reduced by the rule applied to the stored paths;
        # what reduces to nothing falls back to the file's own name.
        # str values only: anything else keeps the path it had.
        if isinstance(final_output_name, str) and final_output_name:
            final_output_name = final_output_name.replace("\\", "/").rsplit("/", 1)[-1]

        normalized: Dict[str, str] = {}
        skipped: Dict[str, str] = {}
        edits: List[Tuple[int, int, str]] = []
        if block_members is None:
            reason = "no metadata.papermill block"
        else:
            for key in ("input_path", "output_path"):
                if key not in block_members:
                    skipped[key] = "absent"
                    continue
                value_start, value_end = block_members[key]
                value = json.loads(text[value_start:value_end])
                if not isinstance(value, str):
                    skipped[key] = "not a string"
                    continue
                # The last segment, whichever separator the path was written with.
                name = value.replace("\\", "/").rsplit("/", 1)[-1]
                if key == "output_path" and final_output_name:
                    name = final_output_name
                if not value:
                    skipped[key] = "empty"
                elif not name:
                    skipped[key] = "reduces to an empty name"
                elif name == value:
                    skipped[key] = "already a file name"
                else:
                    normalized[key] = name
                    edits.append(
                        (
                            value_start,
                            value_end,
                            json.dumps(name, ensure_ascii=False),
                        )
                    )
            reason = "no path to reduce"

        if not edits:
            return {
                "changed": False,
                "normalized": {},
                "skipped": skipped,
                "reason": reason,
            }

        spliced = text
        # From the end, so the offsets of the edits still to come stay valid.
        for value_start, value_end, literal in sorted(edits, reverse=True):
            spliced = spliced[:value_start] + literal + spliced[value_end:]
        # Proven on the parsed model before anything is written: the result is
        # the original notebook with the two values replaced, nothing else.
        expected = json.loads(text)
        for key, name in normalized.items():
            expected["metadata"]["papermill"][key] = name
        if json.loads(spliced) != expected:
            raise ValueError(
                f"The rewritten notebook would not match the original: {path}"
            )

        # Same atomic swap as normalize_newlines: sibling temp file, then rename.
        mode = path.stat().st_mode & 0o777
        fd, tmp_name = tempfile.mkstemp(
            dir=str(path.parent), prefix=f".{path.name}.", suffix=".tmp"
        )
        try:
            with os.fdopen(fd, "wb") as f:
                f.write(spliced.encode("utf-8"))
                f.flush()
                os.fsync(f.fileno())
            os.chmod(tmp_name, mode)
            os.replace(tmp_name, path)
        except BaseException:
            # A temp file that received a read-only mode cannot be unlinked on
            # Windows: its write bit comes back first.
            try:
                os.chmod(tmp_name, mode | 0o200)
            except OSError:
                pass
            try:
                os.unlink(tmp_name)
            except OSError:
                pass
            raise

        return {"changed": True, "normalized": normalized, "skipped": skipped}

    @staticmethod
    def _member_layout(text: str, span: Tuple[int, int]) -> Optional[Dict[str, Any]]:
        """
        How the object spanning ``text[start:end]`` lays out its members.

        Returns ``newline``, ``pad`` (the whitespace in front of the members)
        and ``closing`` (what stands between the last member and the closing
        brace: its line ending and indentation, or only a space when the brace
        is glued to the member). None when the object sits on one line, i.e.
        when no line break follows its opening brace.
        """
        start, end = span
        first = start + 1
        while first < end and text[first] in " \t\r\n":
            first += 1
        if "\n" not in text[start:first]:
            return None
        pad_start = first
        while text[pad_start - 1] in " \t":
            pad_start -= 1
        close = end - 1
        while text[close - 1] in " \t":
            close -= 1
        if text[close - 1] in "\r\n":
            closing = (
                "\r\n" if text[close - 2 : close] == "\r\n" else "\n"
            ) + text[close : end - 1]
        else:
            closing = text[close : end - 1]
        return {
            "newline": "\r\n" if text[pad_start - 2 : pad_start] == "\r\n" else "\n",
            "pad": text[pad_start:first],
            "closing": closing,
        }

    @staticmethod
    def _indent_step(text: str) -> str:
        """
        The whitespace the document puts in front of its first member; ""
        when that member is written on the opening brace's line.
        """
        after = text.index("{") + 1
        stop = after
        while stop < len(text) and text[stop] in " \t\r\n":
            stop += 1
        gap = text[after:stop]
        return gap.rsplit("\n", 1)[-1] if "\n" in gap else ""

    @staticmethod
    def _line_indent(text: str, position: int) -> str:
        """The whitespace that starts the line holding ``position``."""
        line_start = text.rfind("\n", 0, position) + 1
        head = text[line_start:position]
        return head[: len(head) - len(head.lstrip(" \t"))]

    @staticmethod
    def _newline_at(text: str, index: int) -> str:
        """The line ending of the first line that ends at or after ``index``."""
        eol = text.find("\n", index)
        return "\r\n" if eol > 0 and text[eol - 1] == "\r" else "\n"

    @staticmethod
    def _pretty_object(obj: Dict[str, Any], newline: str, pad: str, closing: str) -> str:
        """``obj`` as a JSON object, one member per line, closed by ``closing`` and a brace."""
        members = [
            pad + json.dumps(key, ensure_ascii=False) + ": "
            + json.dumps(value, ensure_ascii=False)
            for key, value in obj.items()
        ]
        return "{" + newline + ("," + newline).join(members) + closing + "}"

    @staticmethod
    def _pretty_value(value: Any, newline: str, pad: str, closing: str) -> str:
        """``value`` as a member: an object one member per line, the rest on one line."""
        if isinstance(value, dict):
            return FileUtils._pretty_object(value, newline, pad, closing)
        return json.dumps(value, ensure_ascii=False)

    @staticmethod
    def _prepend_member(
        text: str,
        span: Tuple[int, int],
        key: str,
        value: Any,
        empty: bool,
    ) -> str:
        """
        ``key: value`` inserted as the first member of the object at ``span``,
        laid out like the object it enters (or, for an empty one, like the
        document, every byte that stood between its braces kept): an object
        one member per line, any other value on one line.
        """
        start, end = span
        member = json.dumps(key, ensure_ascii=False) + ": "
        compact = json.dumps(value, ensure_ascii=False)
        layout = FileUtils._member_layout(text, span)
        if layout is not None and not empty:
            pad, newline = layout["pad"], layout["newline"]
            own = FileUtils._line_indent(text, start)
            step = (
                pad[len(own) :]
                if pad.startswith(own) and len(pad) > len(own)
                else FileUtils._indent_step(text)
            )
            member += FileUtils._pretty_value(value, newline, pad + step, newline + pad)
            return text[: start + 1] + newline + pad + member + "," + text[start + 1 :]

        if not empty:
            # One line, like the object it enters.
            spacer = "" if text[start + 1] in " \t\r\n" else " "
            return text[: start + 1] + member + compact + "," + spacer + text[start + 1 :]

        # An empty object takes the layout of the document; what stood between
        # its braces stays, after the member.
        inner = text[start + 1 : end - 1]
        step = FileUtils._indent_step(text)
        if not step:
            return text[:start] + "{" + member + compact + inner + "}" + text[end:]
        own = FileUtils._line_indent(text, start)
        pad = own + step
        lf = inner.find("\n")
        newline = (
            FileUtils._newline_at(text, start)
            if lf < 0
            else ("\r\n" if lf > 0 and inner[lf - 1] == "\r" else "\n")
        )
        return (
            text[:start]
            + "{"
            + newline
            + pad
            + member
            + FileUtils._pretty_value(value, newline, pad + step, newline + pad)
            + (inner or newline + own)
            + "}"
            + text[end:]
        )

    @staticmethod
    def set_kernelspec(
        path: Union[str, Path],
        name: str,
        display_name: Optional[str] = None,
        language: Optional[str] = None,
        dry_run: bool = False,
    ) -> Dict[str, Any]:
        """
        Set ``metadata.kernelspec`` of a notebook, changing no other byte of
        the file.

        The block is replaced by exactly ``display_name``, ``language`` and
        ``name``, the way ``create_notebook`` writes it for a new notebook --
        a seat-specific kernel name, or a key the seat added, does not
        survive. A field left None keeps the value of the block being
        replaced when that block names the same kernel, and is derived from
        ``name`` otherwise. A notebook without a kernelspec block gets one,
        as the first member of ``metadata``, in the layout of that object: on
        one line when its first member sits on its opening brace's line.
        Every other byte -- cells,
        outputs (base64 included), cell ids, the other metadata, line
        endings -- is written back as it was read: the file is spliced, not
        re-serialized. The block is written in the layout of the one it
        replaces (line ending, indentation, one line or several); a block
        whose layout cannot be reproduced is refused.

        The file is rewritten only when the block differs from the one asked
        for, and never on a dry run.

        Args:
            path: Notebook file to rewrite
            name: Name of the kernel (``jupyter kernelspec list``), e.g. ``python3``
            display_name: Display name of the kernel; None keeps or derives it
            language: Language of the kernel; None keeps or derives it
            dry_run: Report what a real call would write, and write nothing

        Returns:
            ``changed``: the file was rewritten. ``would_change``: a call
            without ``dry_run`` rewrites it. ``created``: the block was
            absent, so one is -- or, on a dry run, would be -- added.
            ``dry_run``. ``before``: the block as it was (None when absent).
            ``after``: the block written, or that a real call would write.
            ``reason`` when nothing would be rewritten.

        Raises:
            FileNotFoundError: The file does not exist
            ValueError: ``name`` is not a kernel name, the file is not UTF-8,
                is not a notebook JSON object, holds no ``metadata`` object,
                its ``kernelspec`` is not an object or is written in a layout
                the operation does not reproduce, or the block cannot be
                spliced without ambiguity -- the file is then left untouched
            OSError: The write failed
        """
        if not name or name.split() != [name] or "/" in name or "\\" in name:
            raise ValueError(f"Not a kernel name: {name!r}")
        path = Path(path)
        data = path.read_bytes()
        try:
            text = data.decode("utf-8")
        except UnicodeDecodeError as e:
            raise ValueError(f"Notebook file is not UTF-8: {path}") from e

        # The whole document is parsed before any answer, the "already this
        # kernelspec" one included: text after the notebook object is refused.
        try:
            parsed = json.loads(text)
        except json.JSONDecodeError as e:
            raise ValueError(f"Not a notebook JSON object: {path}") from e
        scan = FileUtils._scan_raw_notebook(text)
        if scan is None or not isinstance(parsed, dict):
            raise ValueError(f"Not a notebook JSON object: {path}")
        span = scan["members"].get("metadata")
        if span is None or text[span[0]] != "{":
            raise ValueError(
                f"The notebook has no metadata object to hold a kernelspec: {path}"
            )
        text, dropped = FileUtils._drop_identical_copies(text, span)
        if dropped:
            span = FileUtils._scan_raw_notebook(text)["members"]["metadata"]
        metadata = FileUtils._scan_raw_members(text, span[0], span[1])
        if metadata is None:
            raise ValueError(
                "The metadata object cannot be spliced without ambiguity "
                f"(a key appears twice): {path}"
            )

        before = None
        if "kernelspec" in metadata:
            before = json.loads(text[slice(*metadata["kernelspec"])])
            if not isinstance(before, dict):
                raise ValueError(f"metadata.kernelspec is not an object: {path}")
        # An omitted field describes the kernel being asked for: it is kept
        # from the block being replaced only when that one names that kernel.
        same_kernel = before is not None and before.get("name") == name
        if display_name is None:
            display_name = (
                before["display_name"]
                if same_kernel and isinstance(before.get("display_name"), str)
                else name.title()
            )
        if language is None:
            language = (
                before["language"]
                if same_kernel and isinstance(before.get("language"), str)
                else ("python" if "python" in name.lower() else name)
            )
        block = {"display_name": display_name, "language": language, "name": name}

        result: Dict[str, Any] = {
            "changed": False,
            "created": False,
            "dry_run": dry_run,
            "before": before,
            "after": block,
        }
        if dropped:
            result["duplicates_removed"] = dropped
        if before == block and not dropped:
            return {**result, "would_change": False, "reason": "already this kernelspec"}

        if before is None:
            spliced = FileUtils._prepend_member(
                text, span, "kernelspec", block, empty=not metadata
            )
            result["created"] = True
        elif before == block:
            # Only an extra copy to remove: the block itself stays as written.
            spliced = text
        else:
            block_span = metadata["kernelspec"]
            layout = FileUtils._member_layout(text, block_span)
            old_block = text[slice(*block_span)]
            multiline = "\n" in old_block or "\r" in old_block
            # A raw CR can only be whitespace here (a JSON string escapes it).
            if multiline and (layout is None or re.search(r"\r(?!\n)", old_block)):
                # Written over several lines, but not one member per line under
                # the opening brace, or with a line that ends with a lone CR: no
                # layout to reproduce, so nothing is written.
                raise ValueError(
                    "The kernelspec block is written in a layout this operation "
                    "does not reproduce (a member on the opening brace's line, "
                    f"or a line that ends with a lone CR): {path}"
                )
            literal = (
                json.dumps(block, ensure_ascii=False)
                if layout is None
                else FileUtils._pretty_object(
                    block, layout["newline"], layout["pad"], layout["closing"]
                )
            )
            start, end = block_span
            spliced = text[:start] + literal + text[end:]

        # Proven on the parsed model before anything is written: the result is
        # the original notebook with the kernelspec block replaced, nothing else.
        expected = parsed
        expected["metadata"]["kernelspec"] = block
        if json.loads(spliced) != expected:
            raise ValueError(
                f"The rewritten notebook would not match the original: {path}"
            )

        result["would_change"] = True
        if dry_run:
            return result

        # Same atomic swap as normalize_papermill_paths: sibling temp file, then rename.
        mode = path.stat().st_mode & 0o777
        fd, tmp_name = tempfile.mkstemp(
            dir=str(path.parent), prefix=f".{path.name}.", suffix=".tmp"
        )
        try:
            with os.fdopen(fd, "wb") as f:
                f.write(spliced.encode("utf-8"))
                f.flush()
                os.fsync(f.fileno())
            os.chmod(tmp_name, mode)
            os.replace(tmp_name, path)
        except BaseException:
            # A temp file that received a read-only mode cannot be unlinked on
            # Windows: its write bit comes back first.
            try:
                os.chmod(tmp_name, mode | 0o200)
            except OSError:
                pass
            try:
                os.unlink(tmp_name)
            except OSError:
                pass
            raise

        result["changed"] = True
        return result

    @staticmethod
    def set_coursia_id(
        path: Union[str, Path], id: str, dry_run: bool = False
    ) -> Dict[str, Any]:
        """
        Set ``metadata.coursia.id`` of a notebook, changing no other byte of
        the file.

        The member becomes exactly ``id``. A ``metadata.coursia`` object
        without an ``id`` gets one as its first member; a notebook without a
        ``metadata.coursia`` object gets one, holding that ``id`` only, as the
        first member of ``metadata`` -- the two forms the CoursIA organ
        ``notebook_ids.py`` writes, which mints ``nb-`` followed by ten
        hexadecimal digits. Every other byte -- cells, outputs (base64
        included), cell ids, the other metadata, line endings -- is written
        back as it was read: the file is spliced, not re-serialized. One
        exception: a ``metadata`` key written twice with the same value loses
        its extra copy, named in ``duplicates_removed``; with two different
        values the call is refused. A value already in place rewrites nothing
        else. The object the member enters is never re-laid out, so no layout
        is refused. A ``metadata`` key written twice at the root of the
        notebook is not refused either: the last block is the one
        ``json.loads`` reads, and the one that receives the id; the earlier
        block is left as it was read.

        Args:
            path: Notebook file to rewrite
            id: Value of ``metadata.coursia.id``: a non-empty string without
                whitespace, that UTF-8 can encode; its format is the caller's
                to keep
            dry_run: Report what a real call would write, and write nothing

        Returns:
            ``changed``: the file was rewritten. ``would_change``: a call
            without ``dry_run`` rewrites it. ``created``: the member was
            absent, so one is -- or, on a dry run, would be -- added.
            ``dry_run``. ``before``: the member as it was (None when absent).
            ``after``: the member written, or that a real call would write.
            ``reason`` when nothing would be rewritten.

        Raises:
            FileNotFoundError: The file does not exist
            ValueError: ``id`` is not a coursia id, the file is not UTF-8,
                is not a notebook JSON object, holds no ``metadata`` object,
                its ``coursia`` member is not an object, or a block cannot be
                spliced without ambiguity -- the file is then left untouched
            OSError: The write failed
        """
        if not isinstance(id, str) or not id or id.split() != [id]:
            raise ValueError(f"Not a coursia id: {id!r}")
        try:
            id.encode("utf-8")
        except UnicodeEncodeError as e:
            # A lone surrogate passes the test above and no file can carry it:
            # refused here, so that a dry run does not announce that write.
            raise ValueError(f"Not a coursia id: {id!r}") from e
        path = Path(path)
        data = path.read_bytes()
        try:
            text = data.decode("utf-8")
        except UnicodeDecodeError as e:
            raise ValueError(f"Notebook file is not UTF-8: {path}") from e

        # The whole document is parsed before any answer, the "already this
        # id" one included: text after the notebook object is refused.
        try:
            parsed = json.loads(text)
        except json.JSONDecodeError as e:
            raise ValueError(f"Not a notebook JSON object: {path}") from e
        scan = FileUtils._scan_raw_notebook(text)
        if scan is None or not isinstance(parsed, dict):
            raise ValueError(f"Not a notebook JSON object: {path}")
        span = scan["members"].get("metadata")
        if span is None or text[span[0]] != "{":
            raise ValueError(
                f"The notebook has no metadata object to hold a coursia id: {path}"
            )
        text, dropped = FileUtils._drop_identical_copies(text, span)
        if dropped:
            span = FileUtils._scan_raw_notebook(text)["members"]["metadata"]
        metadata = FileUtils._scan_raw_members(text, span[0], span[1])
        if metadata is None:
            raise ValueError(
                "The metadata object cannot be spliced without ambiguity "
                f"(a key appears twice): {path}"
            )

        block = None
        present = False
        before = None
        if "coursia" in metadata:
            block_span = metadata["coursia"]
            if text[block_span[0]] != "{":
                raise ValueError(f"metadata.coursia is not an object: {path}")
            block = FileUtils._scan_raw_members(text, block_span[0], block_span[1])
            if block is None:
                raise ValueError(
                    "The metadata.coursia object cannot be spliced without ambiguity "
                    f"(a key appears twice): {path}"
                )
            present = "id" in block
            if present:
                before = json.loads(text[slice(*block["id"])])

        result: Dict[str, Any] = {
            "changed": False,
            "created": False,
            "dry_run": dry_run,
            "before": before,
            "after": id,
        }
        if dropped:
            result["duplicates_removed"] = dropped
        if before == id and not dropped:
            return {**result, "would_change": False, "reason": "already this coursia id"}

        if not present:
            if block is None:
                # No coursia object: one is created, holding the id only, as
                # the first member of metadata.
                insertion = (span, "coursia", {"id": id}, not metadata)
            else:
                # A coursia object without an id: the id becomes its first member.
                insertion = (metadata["coursia"], "id", id, not block)
            spliced = FileUtils._prepend_member(text, *insertion)
            result["created"] = True
        elif before == id:
            # Only an extra copy to remove: the id itself stays as written.
            spliced = text
        else:
            start, end = block["id"]
            spliced = text[:start] + json.dumps(id, ensure_ascii=False) + text[end:]

        # Proven on the parsed model before anything is written: the result is
        # the original notebook with the id member set, nothing else.
        expected = parsed
        expected["metadata"].setdefault("coursia", {})["id"] = id
        if json.loads(spliced) != expected:
            raise ValueError(
                f"The rewritten notebook would not match the original: {path}"
            )

        result["would_change"] = True
        if dry_run:
            return result

        # Same atomic swap as set_kernelspec: sibling temp file, then rename.
        mode = path.stat().st_mode & 0o777
        fd, tmp_name = tempfile.mkstemp(
            dir=str(path.parent), prefix=f".{path.name}.", suffix=".tmp"
        )
        try:
            with os.fdopen(fd, "wb") as f:
                f.write(spliced.encode("utf-8"))
                f.flush()
                os.fsync(f.fileno())
            os.chmod(tmp_name, mode)
            os.replace(tmp_name, path)
        except BaseException:
            # A temp file that received a read-only mode cannot be unlinked on
            # Windows: its write bit comes back first.
            try:
                os.chmod(tmp_name, mode | 0o200)
            except OSError:
                pass
            try:
                os.unlink(tmp_name)
            except OSError:
                pass
            raise

        result["changed"] = True
        return result

    # The two members that already have a setter of their own (roo-extensions
    # #5462 and #5528): the generic writer refuses them and names those tools.
    RESERVED_METADATA_PATHS = {
        "kernelspec": "set_notebook_kernelspec",
        "coursia.id": "set_notebook_coursia_id",
    }

    @staticmethod
    def _member_literal(text: str, span: Tuple[int, int], value: Any) -> str:
        """``value`` as the literal of the member at ``span``, in its own layout.

        A member written on one line is replaced on one line; one written on
        several lines keeps its line endings and indentation, the way
        ``set_kernelspec`` rewrites its block. None when the value is not an
        object: a scalar, a list or null is one JSON literal.
        """
        if not isinstance(value, dict):
            return json.dumps(value, ensure_ascii=False)
        layout = FileUtils._member_layout(text, span)
        if layout is None:
            return json.dumps(value, ensure_ascii=False)
        return FileUtils._pretty_object(
            value, layout["newline"], layout["pad"], layout["closing"]
        )

    @staticmethod
    def _json_equal(left: Any, right: Any) -> bool:
        """JSON equality, not Python's: true is not 1, nor is 1.0 equal to 1."""
        if isinstance(left, dict) and isinstance(right, dict):
            return left.keys() == right.keys() and all(
                FileUtils._json_equal(left[k], right[k]) for k in left
            )
        if isinstance(left, list) and isinstance(right, list):
            return len(left) == len(right) and all(
                FileUtils._json_equal(a, b) for a, b in zip(left, right)
            )
        return type(left) is type(right) and left == right

    @staticmethod
    def set_notebook_metadata(
        path: Union[str, Path],
        set: Dict[str, Any],
        dry_run: bool = False,
    ) -> Dict[str, Any]:
        """
        Set dotted members under ``metadata``, changing no other byte of the file.

        Each key of ``set`` is a path of members under ``metadata``: the value
        replaces the member, and ``None`` removes it. The value is written as
        given -- never derived, never computed: ``execution_signature`` in
        particular is what the caller passes (roo-extensions#5714). An absent
        member is added as the first member of its object, in that object's
        layout; absent intermediate objects are created the same way, in the
        order the caller gave the keys. Every other byte -- cells, outputs
        (base64 included), cell ids, the other metadata, line endings -- is
        written back as it was read: the file is spliced, not re-serialized.
        One exception: a ``metadata`` key written twice with the same value
        loses its extra copy, named in ``duplicates_removed``.

        ``metadata.kernelspec`` and ``metadata.coursia.id`` are refused:
        ``set_notebook_kernelspec`` and ``set_notebook_coursia_id`` own them.
        So are the members under them and the object holding ``coursia.id``
        (``metadata.coursia``); the other members of ``coursia`` are written.
        An empty ``set``, a non-object ``metadata`` and a path whose parent
        exists and is not an object are refused too. A missing file, a refusal
        and a dry run write nothing, an identity call rewrites nothing, and
        no call ever writes into the objects of ``set`` themselves.

        Args:
            path: Notebook file to rewrite
            set: Dotted path under ``metadata`` -> value to write, or None to
                remove the member
            dry_run: Report what a real call would write, and write nothing

        Returns:
            ``changed``: the file was rewritten. ``would_change``: a call
            without ``dry_run`` rewrites it. ``created``: the keys whose member
            was absent and is added. ``dry_run``. ``before`` / ``after``: per
            key, the member as it was in the file and as asked (``before`` is
            None for an absent member). ``reason`` when nothing is rewritten.

        Raises:
            FileNotFoundError: The file does not exist
            ValueError: A key is empty or reserved, a value is not
                JSON-serializable or not UTF-8 encodable, the file is not
                UTF-8, is not a notebook JSON object, holds no ``metadata``
                object, a parent is not an object, or an object cannot be
                spliced without ambiguity -- the file is then left untouched
            OSError: The write failed
        """
        if not isinstance(set, dict) or not set:
            raise ValueError("No metadata key to set: pass an object holding at least one")
        edits: List[Tuple[str, Tuple[str, ...], Any]] = []
        for key, value in set.items():
            if not isinstance(key, str) or not key or any(
                not part for part in key.split(".")
            ):
                raise ValueError(f"Not a dotted path under metadata: {key!r}")
            # Refused: the member itself, anything under it, and any object
            # holding it -- writing that object would write the member too.
            if any(
                key == reserved
                or key.startswith(reserved + ".")
                or reserved.startswith(key + ".")
                for reserved in FileUtils.RESERVED_METADATA_PATHS
            ):
                raise ValueError(
                    f"metadata.{key} is owned by its own tool: "
                    + ", ".join(
                        f"metadata.{p} -> {t}"
                        for p, t in FileUtils.RESERVED_METADATA_PATHS.items()
                    )
                )
            if value is not None:
                # Serialize now, so a dry run never announces an impossible write.
                try:
                    literal = json.dumps(value, ensure_ascii=False, allow_nan=False)
                    literal.encode("utf-8")
                except (TypeError, ValueError, UnicodeEncodeError) as e:
                    raise ValueError(
                        f"metadata.{key}: the value is not JSON-serializable "
                        f"in UTF-8: {e}"
                    ) from e
            # A private copy: the caller's object is never written to, neither
            # by a later key of the same call (``a`` then ``a.b``) nor on a dry run.
            edits.append((key, tuple(key.split(".")), copy.deepcopy(value)))

        path = Path(path)
        data = path.read_bytes()
        try:
            text = data.decode("utf-8")
        except UnicodeDecodeError as e:
            raise ValueError(f"Notebook file is not UTF-8: {path}") from e

        # The whole document is parsed before any answer, the identity one
        # included: text after the notebook object is refused.
        try:
            parsed = json.loads(text)
        except json.JSONDecodeError as e:
            raise ValueError(f"Not a notebook JSON object: {path}") from e
        scan = FileUtils._scan_raw_notebook(text)
        if scan is None or not isinstance(parsed, dict):
            raise ValueError(f"Not a notebook JSON object: {path}")
        span = scan["members"].get("metadata")
        if span is None or text[span[0]] != "{":
            raise ValueError(
                f"The notebook has no metadata object to hold these members: {path}"
            )

        def members_at(current: str, object_span: Tuple[int, int], where: str):
            found = FileUtils._scan_raw_members_detailed(
                current, object_span[0], object_span[1]
            )
            if found is None:
                raise ValueError(
                    f"The {where} object cannot be spliced without ambiguity "
                    f"(a key appears twice): {path}"
                )
            return found

        def not_an_object(dotted: str) -> ValueError:
            return ValueError(f"metadata.{dotted} is not an object: {path}")

        def held(model: Any, parts: Tuple[str, ...]) -> Any:
            """The member ``parts`` names in ``model``; None when the path stops."""
            for part in parts:
                if not isinstance(model, dict) or part not in model:
                    return None
                model = model[part]
            return model

        # ``before`` is read on ``parsed``, the notebook as the FILE held it:
        # when two keys of the call overlap (``a.b`` then ``a``), the earlier
        # edit must not become the "before" of the later one.
        before = {
            key: copy.deepcopy(held(parsed["metadata"], parts))
            for key, parts, _ in edits
        }
        # Each key reports the value asked for IT: when a later key of the
        # call edits inside the object of an earlier one, ``after`` still
        # holds what that earlier key asked.
        after = {key: copy.deepcopy(value) for key, _, value in edits}

        # An independent model of what the file must become -- the splice
        # never consults it: the original notebook, deep-copied, with the
        # same dotted updates applied in the order of the call, each on its
        # own copy of the value (an object given to two keys is written to
        # both, not to one through the other). This is also where a parent
        # that is not an object is refused, before any splice.
        expected = copy.deepcopy(parsed)
        for _, parts, value in edits:
            target: Any = expected["metadata"]
            for depth, part in enumerate(parts[:-1]):
                if part not in target:
                    if value is None:
                        # Removing a member under an absent parent: nothing to
                        # remove, and no parent to create.
                        target = None
                        break
                    target[part] = {}
                elif not isinstance(target[part], dict):
                    raise not_an_object(".".join(parts[: depth + 1]))
                target = target[part]
            if target is None:
                continue
            if value is None:
                target.pop(parts[-1], None)
            else:
                target[parts[-1]] = copy.deepcopy(value)

        created: List[str] = []
        spliced, dropped = FileUtils._drop_identical_copies(text, span)
        for key, parts, value in edits:
            # Re-scan at every key: the previous splice moved every offset.
            scan = FileUtils._scan_raw_notebook(spliced)
            if scan is None:
                raise ValueError(f"Not a notebook JSON object after a splice: {path}")
            object_span = scan["members"]["metadata"]
            current = members_at(spliced, object_span, "metadata")
            for depth, part in enumerate(parts[:-1]):
                if part not in current:
                    if value is None:
                        # Removing a member whose parent is absent: nothing to do.
                        break
                    # An absent parent is created, holding the rest of the path.
                    rest: Any = value
                    for name in reversed(parts[depth + 1 :]):
                        rest = {name: rest}
                    spliced = FileUtils._prepend_member(
                        spliced, object_span, part, rest, empty=not current
                    )
                    created.append(key)
                    break
                member = current[part]
                if spliced[member["value"][0]] != "{":
                    raise not_an_object(".".join(parts[: depth + 1]))
                object_span = member["value"]
                current = members_at(
                    spliced, object_span, "metadata." + ".".join(parts[: depth + 1])
                )
            else:
                leaf = parts[-1]
                if leaf not in current:
                    if value is not None:
                        spliced = FileUtils._prepend_member(
                            spliced, object_span, leaf, value, empty=not current
                        )
                        created.append(key)
                elif value is None:
                    spliced = FileUtils._remove_raw_member(
                        spliced, object_span, current, leaf
                    )
                elif not FileUtils._json_equal(current[leaf]["parsed"], value):
                    start, end = current[leaf]["value"]
                    spliced = (
                        spliced[:start]
                        + FileUtils._member_literal(spliced, (start, end), value)
                        + spliced[end:]
                    )

        result: Dict[str, Any] = {
            "changed": False,
            "created": created,
            "dry_run": dry_run,
            "before": before,
            "after": after,
        }
        if dropped:
            result["duplicates_removed"] = dropped
        if spliced == text:
            return {**result, "would_change": False, "reason": "already these metadata"}

        # Proven on the parsed model before anything is written: the result is
        # the original notebook with exactly the asked members set or removed.
        if json.loads(spliced) != expected:
            raise ValueError(
                f"The rewritten notebook would not match the original: {path}"
            )

        result["would_change"] = True
        if dry_run:
            return result

        # Same atomic swap as set_kernelspec: sibling temp file, then rename.
        mode = path.stat().st_mode & 0o777
        fd, tmp_name = tempfile.mkstemp(
            dir=str(path.parent), prefix=f".{path.name}.", suffix=".tmp"
        )
        try:
            with os.fdopen(fd, "wb") as f:
                f.write(spliced.encode("utf-8"))
                f.flush()
                os.fsync(f.fileno())
            os.chmod(tmp_name, mode)
            os.replace(tmp_name, path)
        except BaseException:
            # A temp file that received a read-only mode cannot be unlinked on
            # Windows: its write bit comes back first.
            try:
                os.chmod(tmp_name, mode | 0o200)
            except OSError:
                pass
            try:
                os.unlink(tmp_name)
            except OSError:
                pass
            raise

        result["changed"] = True
        return result

    @staticmethod
    def create_empty_notebook(kernel_name: str = "python3") -> NotebookNode:
        """
        Create a new empty notebook.

        Args:
            kernel_name: Name of the kernel to use

        Returns:
            Empty notebook object
        """
        notebook = new_notebook()

        # Set kernel metadata
        notebook.metadata.kernelspec = {
            "display_name": kernel_name.title(),
            "language": "python" if "python" in kernel_name.lower() else kernel_name,
            "name": kernel_name,
        }

        # Set language info for Python kernels
        if "python" in kernel_name.lower():
            notebook.metadata.language_info = {
                "name": "python",
                "version": "3.8.0",
                "mimetype": "text/x-python",
                "codemirror_mode": {"name": "ipython", "version": 3},
                "pygments_lexer": "ipython3",
                "nbconvert_exporter": "python",
                "file_extension": ".py",
            }

        return notebook

    @staticmethod
    def validate_cell_id(cell_id: str) -> str:
        """The nbformat 4.5+ rules for a cell id: 1 to 64 characters, letters, digits,
        '-' and '_' only. An id outside them is REFUSED, not repaired: a rewritten id
        would break the addressing the caller already published.

        Args:
            cell_id: The id to check

        Returns:
            The id, unchanged

        Raises:
            ValueError: The id does not satisfy the nbformat rules
        """
        if not isinstance(cell_id, str) or not cell_id:
            raise ValueError("cell id must be a non-empty string")
        if len(cell_id) > 64:
            raise ValueError(f"cell id too long ({len(cell_id)} characters, max 64)")
        if not re.fullmatch(r"[a-zA-Z0-9_-]+", cell_id):
            raise ValueError(
                "cell id must match [a-zA-Z0-9_-]+ (nbformat 4.5+): "
                f"{cell_id!r}"
            )
        return cell_id

    @staticmethod
    def add_cell(
        notebook: NotebookNode,
        cell_type: str,
        source: str,
        metadata: Optional[Dict[str, Any]] = None,
        index: Optional[int] = None,
        cell_id: Optional[str] = None,
    ) -> NotebookNode:
        """
        Add a cell to a notebook.

        Args:
            notebook: Notebook to modify
            cell_type: Type of cell ('code', 'markdown', 'raw')
            source: Cell content
            metadata: Optional cell metadata
            index: Optional position to insert cell (appends if None)
            cell_id: Optional stable id for the cell (nbformat 4.5+ rules). When it is
                given, the cell carries THAT id instead of a random one, so a later
                write can address the cell by id and not by position. When it is
                omitted, nbformat draws one as before. An id outside the rules, or an
                id the notebook already carries, is REFUSED (never repaired).

        Returns:
            Modified notebook object

        Raises:
            ValueError: The id is outside the nbformat rules, or the notebook already
                carries it
        """
        if cell_type == "code":
            cell = new_code_cell(source=source, metadata=metadata or {})
        elif cell_type == "markdown":
            cell = new_markdown_cell(source=source, metadata=metadata or {})
        elif cell_type == "raw":
            cell = new_raw_cell(source=source, metadata=metadata or {})
        else:
            raise ValueError(f"Invalid cell type: {cell_type}")

        if cell_id is not None:
            FileUtils.validate_cell_id(cell_id)
            # An id the notebook ALREADY carries is REFUSED, never repaired: nbformat
            # rewrites the duplicate when it writes the file, and the caller would then
            # address a cell that is not the one it created (review of ms#2608, 01/01).
            if any(isinstance(c, dict) and c.get("id") == cell_id for c in notebook.cells):
                raise ValueError(f"cell id already present in the notebook: {cell_id!r}")
            cell["id"] = cell_id

        if index is None:
            notebook.cells.append(cell)
        else:
            notebook.cells.insert(index, cell)

        return notebook

    @staticmethod
    def remove_cell(notebook: NotebookNode, index: int) -> NotebookNode:
        """
        Remove a cell from a notebook.

        Args:
            notebook: Notebook to modify
            index: Index of cell to remove

        Returns:
            Modified notebook object

        Raises:
            IndexError: If index is out of range
        """
        if index < 0 or index >= len(notebook.cells):
            raise IndexError(
                f"Cell index {index} out of range (0-{len(notebook.cells)-1})"
            )

        del notebook.cells[index]
        return notebook

    @staticmethod
    def update_cell(
        notebook: NotebookNode,
        index: int,
        source: str,
        metadata: Optional[Dict[str, Any]] = None,
    ) -> NotebookNode:
        """
        Update a cell in a notebook.

        Args:
            notebook: Notebook to modify
            index: Index of cell to update
            source: New cell content
            metadata: Optional new metadata

        Returns:
            Modified notebook object

        Raises:
            IndexError: If index is out of range
        """
        if index < 0 or index >= len(notebook.cells):
            raise IndexError(
                f"Cell index {index} out of range (0-{len(notebook.cells)-1})"
            )

        cell = notebook.cells[index]
        cell.source = source

        if metadata is not None:
            cell.metadata.update(metadata)

        return notebook

    @staticmethod
    def list_notebooks(
        directory: Union[str, Path], recursive: bool = False
    ) -> List[Dict[str, Any]]:
        """
        List notebook files in a directory.

        Args:
            directory: Directory to search
            recursive: Whether to search recursively

        Returns:
            List of notebook information dictionaries
        """
        directory = Path(directory)

        if not directory.exists():
            return []

        notebooks = []
        pattern = "**/*.ipynb" if recursive else "*.ipynb"

        for notebook_path in directory.glob(pattern):
            try:
                stat = notebook_path.stat()

                # Try to read notebook metadata
                notebook_info = {
                    "name": notebook_path.name,
                    "path": str(notebook_path),
                    "size": stat.st_size,
                    "modified": stat.st_mtime,
                    "kernel": "unknown",
                    "cell_count": 0,
                    "language": "unknown",
                }

                # Try to extract metadata from notebook
                try:
                    nb = FileUtils.read_notebook(notebook_path)
                    notebook_info["cell_count"] = len(nb.cells)

                    # Extract kernel info
                    if hasattr(nb.metadata, "kernelspec") and nb.metadata.kernelspec:
                        notebook_info["kernel"] = nb.metadata.kernelspec.get(
                            "name", "unknown"
                        )

                    # Extract language info
                    if (
                        hasattr(nb.metadata, "language_info")
                        and nb.metadata.language_info
                    ):
                        notebook_info["language"] = nb.metadata.language_info.get(
                            "name", "unknown"
                        )

                except Exception:
                    # If we can't read the notebook, still include basic info
                    pass

                notebooks.append(notebook_info)

            except Exception:
                # Skip files that can't be processed
                continue

        return sorted(notebooks, key=lambda x: x["name"])

    @staticmethod
    def get_notebook_metadata(path: Union[str, Path]) -> Dict[str, Any]:
        """
        Get metadata from a notebook file.

        Args:
            path: Path to notebook file

        Returns:
            Dictionary with notebook metadata
        """
        try:
            nb = FileUtils.read_notebook(path)

            metadata = {
                "kernelspec": dict(nb.metadata.get("kernelspec", {})),
                "language_info": dict(nb.metadata.get("language_info", {})),
                "cell_count": len(nb.cells),
                "cells_by_type": {},
            }

            # Count cells by type
            for cell in nb.cells:
                cell_type = cell.cell_type
                metadata["cells_by_type"][cell_type] = (
                    metadata["cells_by_type"].get(cell_type, 0) + 1
                )

            return metadata

        except Exception as e:
            return {"error": str(e)}

    @staticmethod
    def safe_filename(filename: str) -> str:
        """
        Create a safe filename by removing/replacing problematic characters.

        Args:
            filename: Original filename

        Returns:
            Safe filename
        """
        # Remove or replace problematic characters
        safe_chars = []
        for char in filename:
            if char.isalnum() or char in ".-_()[]":
                safe_chars.append(char)
            elif char in " /\\":
                safe_chars.append("_")

        return "".join(safe_chars)

    @staticmethod
    def is_notebook_file(path: Union[str, Path]) -> bool:
        """
        Check if a file is a valid Jupyter notebook.

        Args:
            path: Path to check

        Returns:
            True if file is a valid notebook
        """
        path = Path(path)

        if not path.exists() or not path.is_file():
            return False

        if not path.name.endswith(".ipynb"):
            return False

        try:
            FileUtils.read_notebook(path)
            return True
        except Exception:
            return False
