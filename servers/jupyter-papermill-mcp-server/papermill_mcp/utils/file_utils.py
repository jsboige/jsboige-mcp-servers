"""
File utility functions for notebook operations.

Provides helper functions for notebook file manipulation.
"""

import json
import os
import tempfile
from pathlib import Path
from typing import Dict, List, Optional, Any, Union

import nbformat
from nbformat import NotebookNode
from nbformat.v4 import new_notebook, new_code_cell, new_markdown_cell, new_raw_cell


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
        path = Path(path)
        if not path.exists():
            raise FileNotFoundError(f"Notebook file not found: {path}")
        try:
            with open(path, "r", encoding="utf-8") as f:
                raw = json.load(f)
            for cell in raw.get("cells", []):
                if cell.get("cell_type") == "code":
                    cell["outputs"] = []
            return nbformat.reads(json.dumps(raw), as_version=4)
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
                started from. Cells equal to that document's are re-emitted as
                their RAW JSON objects instead of being re-serialized (#5194):
                `nbformat.writes` runs `split_lines`, which rewrites an
                untouched cell's `image/svg+xml` string output into a list of
                lines -- a git diff on cells nobody edited. The cells the edit
                changed keep the canonical serialization, and the result is
                validated before the swap.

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
            content = FileUtils._with_raw_untouched_cells(
                content, Path(keep_cells_from)
            )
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
            try:
                os.unlink(tmp_name)
            except OSError:
                pass
            raise

        return path

    @staticmethod
    def _with_raw_untouched_cells(content: str, source_path: Path) -> str:
        """Restore the on-disk JSON of the cells an edit did not change (#5194).

        ``nbformat.writes`` applies ``split_lines`` to every cell, so an output
        held as a single string (``image/svg+xml``, ``text/*``) is rewritten as
        a list of lines even on a cell the edit never addressed. For each cell
        whose canonical serialization round-trips to the SAME value as the
        on-disk original -- i.e. the edit did not touch it -- the raw object
        read from the file is substituted back. Cells the edit changed keep the
        canonical form. The assembled document is validated; if the source file
        cannot be read or the result does not validate, ``content`` is returned
        unchanged (a whole-notebook write is still better than no write).
        """
        try:
            raw_text = source_path.read_text(encoding="utf-8")
            original = json.loads(raw_text)
            edited = json.loads(content)
        except (OSError, ValueError):
            return content

        original_cells = original.get("cells") or []
        edited_cells = edited.get("cells") or []

        # Match each edited cell to its on-disk original: by id (survives
        # insert/remove), falling back to position for id-less notebooks.
        by_id = {c.get("id"): c for c in original_cells if c.get("id")}
        result_cells = []
        for idx, cell in enumerate(edited_cells):
            original_cell = None
            cell_id = cell.get("id")
            if cell_id and cell_id in by_id:
                original_cell = by_id[cell_id]
            elif idx < len(original_cells) and not original_cells[idx].get("id"):
                original_cell = original_cells[idx]
            if original_cell is None:
                result_cells.append(cell)
                continue
            # If canonically serializing the ORIGINAL yields this edited cell,
            # the edit left it untouched -> restore the raw on-disk object.
            # Wrap each cell in a minimal notebook so nbformat.writes applies
            # the same split_lines normalization to both sides: only real
            # content changes then keep the new serialization.
            try:
                original_canonical = FileUtils._canonical_cell(original_cell)
                if original_canonical == cell:
                    result_cells.append(original_cell)
                else:
                    result_cells.append(cell)
            except Exception:
                result_cells.append(cell)

        edited["cells"] = result_cells
        try:
            candidate = json.dumps(edited, indent=1, sort_keys=True, separators=(",", ": "), ensure_ascii=False)
            nbformat.validate(nbformat.reads(candidate, as_version=4))
        except Exception:
            return content
        return candidate

    @staticmethod
    def _canonical_cell(cell: Dict[str, Any]) -> Dict[str, Any]:
        """Serialize one cell the way ``nbformat.writes`` would (#5194).

        A cell is not a valid document on its own, so wrap it in a minimal
        notebook, serialize, and read the cell back: ``split_lines`` and
        ``strip_transient`` apply exactly as in a whole-notebook write.
        """
        wrapper = {
            "nbformat": 4,
            "nbformat_minor": 5,
            "metadata": {},
            "cells": [cell],
        }
        text = nbformat.writes(nbformat.from_dict(wrapper))
        return json.loads(text)["cells"][0]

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
            try:
                os.unlink(tmp_name)
            except OSError:
                pass
            raise

        return True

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
    def add_cell(
        notebook: NotebookNode,
        cell_type: str,
        source: str,
        metadata: Optional[Dict[str, Any]] = None,
        index: Optional[int] = None,
    ) -> NotebookNode:
        """
        Add a cell to a notebook.

        Args:
            notebook: Notebook to modify
            cell_type: Type of cell ('code', 'markdown', 'raw')
            source: Cell content
            metadata: Optional cell metadata
            index: Optional position to insert cell (appends if None)

        Returns:
            Modified notebook object
        """
        if cell_type == "code":
            cell = new_code_cell(source=source, metadata=metadata or {})
        elif cell_type == "markdown":
            cell = new_markdown_cell(source=source, metadata=metadata or {})
        elif cell_type == "raw":
            cell = new_raw_cell(source=source, metadata=metadata or {})
        else:
            raise ValueError(f"Invalid cell type: {cell_type}")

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
