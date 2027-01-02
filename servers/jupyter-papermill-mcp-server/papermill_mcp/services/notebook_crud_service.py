"""
Notebook CRUD Service.

Handles basic Create, Read, Update, Delete operations for notebooks and cells.
Extracted from notebook_service.py for better modularity.
"""

import hashlib
import logging
import os
import threading
from pathlib import Path
from typing import Dict, List, Optional, Any, Union

import nbformat

from ..utils.file_utils import FileUtils

logger = logging.getLogger(__name__)

# The echo of the overwritten source is bounded so a large cell cannot flood
# the caller's context; the sha256 of the FULL source is what proves what was
# there, and it is never truncated (#4969).
PREVIOUS_SOURCE_ECHO_LIMIT = 4000


class NotebookCRUDService:
    """
    Service for notebook CRUD operations.

    Delegates low-level file operations to FileUtils but handles
    business logic, path resolution validation, and high-level structure.
    """

    def __init__(self, workspace_dir: str):
        """
        Initialize the CRUD service.

        Args:
            workspace_dir: Root workspace directory for path resolution
        """
        self.workspace_dir = workspace_dir
        # #4716 (second defect, measured 14/11 by ai-01:vllm): every mutating
        # method does read -> mutate -> write with no serialization. Two
        # concurrent writers on the same notebook (MCP tool calls run in
        # separate OS threads) both report success while the last writer
        # silently discards the other's edit. One lock per resolved path
        # serializes the whole cycle at the single choke point every writer
        # of this server goes through.
        self._path_locks: Dict[str, threading.Lock] = {}
        self._path_locks_guard = threading.Lock()

    def _lock_for(self, resolved_path: Union[str, Path]) -> "threading.Lock":
        """
        Return the write lock for one notebook path (#4716).

        Callers pass the already-resolved absolute path. The key is normcased
        so case variants of one Windows path share a single lock. Locks are
        never pruned: one small object per notebook ever written is an
        accepted cost for a long-lived server.

        Args:
            resolved_path: Absolute path (as returned by resolve_path)

        Returns:
            The threading.Lock guarding that notebook's read-modify-write cycle
        """
        key = os.path.normcase(os.path.abspath(str(resolved_path)))
        with self._path_locks_guard:
            lock = self._path_locks.get(key)
            if lock is None:
                lock = threading.Lock()
                self._path_locks[key] = lock
            return lock

    def path_write_lock(self, path: Union[str, Path]) -> "threading.Lock":
        """
        Return the write lock for one notebook path, resolved the same way
        the CRUD mutators resolve it (#4716, third defect).

        Writers OUTSIDE this service (kernel output persistence in
        KernelService) must take this lock instead of duplicating the lock
        map: the key has to be derived identically (resolve_path against the
        workspace, then normcase(abspath)) or the two "locks" guard nothing.

        Args:
            path: Notebook path exactly as the external writer knows it
                (absolute, or workspace-relative like the tool layer's input)

        Returns:
            The threading.Lock shared with every CRUD mutator of that notebook
        """
        return self._lock_for(self.resolve_path(path))

    def resolve_path(self, path: Union[str, Path]) -> str:
        """
        Resolve path to absolute path, handling workspace-relative paths.

        Args:
            path: Input path (relative or absolute)

        Returns:
            Absolute path string
        """
        path_str = str(path)

        # If already absolute, return as-is
        if os.path.isabs(path_str):
            # logger.debug(f"Path resolution (absolute): {path_str}")
            return path_str

        # If relative, resolve against workspace directory
        workspace_path = os.path.join(self.workspace_dir, path_str)
        absolute_path = os.path.abspath(workspace_path)

        # logger.debug(f"Path resolution: {path_str} -> {absolute_path}")
        return absolute_path

    async def read_notebook(self, path: Union[str, Path]) -> Dict[str, Any]:
        """
        Read a notebook from file and return its content.

        Args:
            path: Path to the notebook file

        Returns:
            Dictionary with notebook content and metadata

        Raises:
            FileNotFoundError: If notebook file doesn't exist
            ValueError: If notebook format is invalid
        """
        try:
            # Resolve path against workspace
            resolved_path = Path(self.resolve_path(path))
            logger.info(f"Reading notebook: {path} -> {resolved_path}")

            # Read notebook using FileUtils
            notebook = FileUtils.read_notebook(resolved_path)

            # Get file stats
            stat = resolved_path.stat()

            # Convert notebook to dictionary format
            result = {
                "nbformat": notebook.nbformat,
                "nbformat_minor": notebook.nbformat_minor,
                "metadata": dict(notebook.metadata),
                "cells": [],
            }

            # Convert cells to dictionary format
            for cell in notebook.cells:
                cell_dict = {
                    "cell_type": cell.cell_type,
                    "source": cell.source,
                    "metadata": dict(cell.metadata),
                }

                if "id" in cell:
                    cell_dict["id"] = cell["id"]

                # Add execution-specific fields for code cells
                if cell.cell_type == "code":
                    cell_dict["execution_count"] = getattr(
                        cell, "execution_count", None
                    )
                    cell_dict["outputs"] = getattr(cell, "outputs", [])

                result["cells"].append(cell_dict)

            # Add file information
            result["file_info"] = {
                "path": str(resolved_path),
                "size": stat.st_size,
                "modified": stat.st_mtime,
                "cell_count": len(notebook.cells),
            }

            logger.info(f"Successfully read notebook with {len(notebook.cells)} cells")
            return result

        except Exception as e:
            logger.error(f"Error reading notebook {path}: {e}")
            raise

    async def write_notebook(
        self, path: Union[str, Path], content: Dict[str, Any]
    ) -> Dict[str, Any]:
        """
        Write notebook content to a file.

        Args:
            path: Path where to save the notebook
            content: Notebook content in dictionary format

        Returns:
            Dictionary with operation result

        Raises:
            ValueError: If notebook content is invalid
        """
        try:
            # Resolve path against workspace
            resolved_path = Path(self.resolve_path(path))
            logger.info(f"Writing notebook: {path} -> {resolved_path}")

            with self._lock_for(resolved_path):
                # Convert dictionary to NotebookNode
                from nbformat.v4 import new_notebook

                notebook = new_notebook()
                notebook.nbformat = content.get("nbformat", 4)
                notebook.nbformat_minor = content.get("nbformat_minor", 5)
                # Some callers reach this tool through a layer that turns an
                # empty object into "" (reported on 01/01/2027): "" and null
                # mean {} here, as add_cell already reads them. Any other
                # non-object is still refused by the nbformat validation.
                notebook.metadata.update(content.get("metadata") or {})

                # Add cells
                from nbformat.v4 import new_code_cell, new_markdown_cell, new_raw_cell

                for cell_data in content.get("cells", []):
                    cell_type = cell_data["cell_type"]
                    source = cell_data["source"]
                    metadata = cell_data.get("metadata") or {}

                    if cell_type == "code":
                        cell = new_code_cell(source=source, metadata=metadata)
                        # Restore execution info if present
                        if "execution_count" in cell_data:
                            cell.execution_count = cell_data["execution_count"]
                        if "outputs" in cell_data:
                            # JSON-RPC delivers plain dicts; the v4 writer reads
                            # output.output_type as an attribute (rwbase.split_lines).
                            cell.outputs = [
                                nbformat.from_dict(
                                    {**o, "metadata": {}}
                                    if "metadata" in o and not o["metadata"]
                                    else o
                                )
                                for o in cell_data["outputs"]
                            ]
                    elif cell_type == "markdown":
                        cell = new_markdown_cell(source=source, metadata=metadata)
                    elif cell_type == "raw":
                        cell = new_raw_cell(source=source, metadata=metadata)
                    else:
                        raise ValueError(f"Unknown cell type: {cell_type}")
                    if cell_type in ("markdown", "raw") and "attachments" in cell_data:
                        cell["attachments"] = nbformat.from_dict(
                            cell_data["attachments"]
                        )

                    if "id" in cell_data:
                        cell["id"] = cell_data["id"]
                    notebook.cells.append(cell)

                # Write notebook using FileUtils
                written_path = FileUtils.write_notebook(notebook, resolved_path)

                # Get file stats
                stat = written_path.stat()

                result = {
                    "path": str(written_path),
                    "size": stat.st_size,
                    "cell_count": len(notebook.cells),
                    "success": True,
                }

            logger.info(f"Successfully wrote notebook with {len(notebook.cells)} cells")
            return result

        except Exception as e:
            logger.error(f"Error writing notebook {path}: {e}")
            raise

    async def create_notebook(
        self, path: Union[str, Path], kernel: str = "python3"
    ) -> Dict[str, Any]:
        """
        Create a new empty notebook.

        Args:
            path: Path for the new notebook
            kernel: Kernel name to use

        Returns:
            Dictionary with creation result
        """
        try:
            # Resolve path against workspace
            resolved_path = Path(self.resolve_path(path))
            logger.info(f"Creating new notebook: {path} -> {resolved_path}")

            with self._lock_for(resolved_path):
                # Create empty notebook using FileUtils
                notebook = FileUtils.create_empty_notebook(kernel)

                # Write to file
                written_path = FileUtils.write_notebook(notebook, resolved_path)

                # Get file stats
                stat = written_path.stat()

                result = {
                    "path": str(written_path),
                    "kernel": kernel,
                    "size": stat.st_size,
                    "cell_count": 0,
                    "success": True,
                }

            logger.info(f"Successfully created empty notebook with kernel {kernel}")
            return result

        except Exception as e:
            logger.error(f"Error creating notebook {path}: {e}")
            raise

    async def add_cell(
        self,
        path: Union[str, Path],
        cell_type: str,
        source: str,
        metadata: Optional[Dict[str, Any]] = None,
        index: Optional[int] = None,
        cell_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        """
        Add a cell to an existing notebook.

        Args:
            path: Path to the notebook file
            cell_type: Type of cell to add ('code', 'markdown', 'raw')
            source: Cell content
            metadata: Optional cell metadata
            index: Optional position to insert cell
            cell_id: Optional stable id for the cell (nbformat 4.5+ rules). An id outside
                the rules, or an id the notebook already carries, is REFUSED.

        Returns:
            Dictionary with operation result
        """
        try:
            resolved_path = self.resolve_path(path)
            path = Path(resolved_path)
            logger.info(f"Adding {cell_type} cell to notebook: {path}")

            with self._lock_for(resolved_path):
                # Read existing notebook
                notebook = FileUtils.read_notebook(path)

                # Add cell using FileUtils
                notebook = FileUtils.add_cell(notebook, cell_type, source, metadata, index,
                                             cell_id)

                # Write back, reusing the raw JSON of the cells not touched (#5194)
                FileUtils.write_notebook(notebook, path, keep_cells_from=path)

                result = {
                    "path": str(path),
                    "cell_type": cell_type,
                    "cell_count": len(notebook.cells),
                    "success": True,
                }

            logger.info(
                f"Successfully added {cell_type} cell, total cells: {len(notebook.cells)}"
            )
            return result

        except Exception as e:
            logger.error(f"Error adding cell to notebook {path}: {e}")
            raise

    async def remove_cell(self, path: Union[str, Path], index: int) -> Dict[str, Any]:
        """
        Remove a cell from a notebook.

        Args:
            path: Path to the notebook file
            index: Index of cell to remove

        Returns:
            Dictionary with operation result
        """
        try:
            resolved_path = self.resolve_path(path)
            path = Path(resolved_path)
            logger.info(f"Removing cell {index} from notebook: {path}")

            with self._lock_for(resolved_path):
                # Read existing notebook
                notebook = FileUtils.read_notebook(path)

                # Check bounds
                if index < 0 or index >= len(notebook.cells):
                    raise IndexError(
                        f"Cell index {index} out of range (0-{len(notebook.cells)-1})"
                    )

                # Remove cell using FileUtils
                notebook = FileUtils.remove_cell(notebook, index)

                # Write back, reusing the raw JSON of the cells not touched (#5194)
                FileUtils.write_notebook(notebook, path, keep_cells_from=path)

                result = {
                    "path": str(path),
                    "removed_index": index,
                    "cell_count": len(notebook.cells),
                    "success": True,
                }

            logger.info(
                f"Successfully removed cell {index}, remaining cells: {len(notebook.cells)}"
            )
            return result

        except Exception as e:
            logger.error(f"Error removing cell from notebook {path}: {e}")
            raise

    async def normalize_newlines(self, path: Union[str, Path]) -> Dict[str, Any]:
        """
        Rewrite a notebook with LF line endings, changing nothing else.

        An ``update_cell`` copies the untouched cells byte for byte (#5194),
        so a notebook written with CRLF keeps its CRs through every edit. This
        rewrites the line endings only. The file is read as a notebook first:
        ``FileUtils.normalize_newlines`` has no content guard and would strip
        a CR from any file, a binary included.

        Args:
            path: Path to the notebook file

        Returns:
            Dictionary with the operation result: ``rewritten`` (the file was
            rewritten), ``cr_before`` / ``cr_after`` (CR bytes counted in the
            file before and after)

        Raises:
            FileNotFoundError: If notebook file doesn't exist
            ValueError: If the path is not a ``.ipynb`` file or does not hold
                a readable notebook
        """
        try:
            resolved_path = Path(self.resolve_path(path))
            logger.info(f"Normalizing line endings of notebook: {path} -> {resolved_path}")

            if resolved_path.suffix.lower() != ".ipynb":
                raise ValueError(
                    "normalize_notebook_newlines rewrites a .ipynb file, "
                    f"not {resolved_path.name!r}"
                )

            # One writer at a time on this notebook (#4716)
            with self._lock_for(resolved_path):
                # The content guard, whatever the line endings: a document that
                # parses as a notebook has no CR inside a string (there it is
                # the two characters "\r"), so dropping its CRs leaves the same
                # document.
                FileUtils.read_notebook(resolved_path)

                cr_before = resolved_path.read_bytes().count(b"\r")
                if cr_before == 0:
                    # Nothing to rewrite: the file is not even touched.
                    return {
                        "path": str(resolved_path),
                        "rewritten": False,
                        "cr_before": 0,
                        "cr_after": 0,
                        "success": True,
                    }

                rewritten = FileUtils.normalize_newlines(resolved_path)
                result = {
                    "path": str(resolved_path),
                    "rewritten": rewritten,
                    "cr_before": cr_before,
                    "cr_after": resolved_path.read_bytes().count(b"\r"),
                    "success": True,
                }

            logger.info(
                f"Line endings of {path}: rewritten={result['rewritten']} "
                f"cr_before={cr_before} cr_after={result['cr_after']}"
            )
            return result

        except Exception as e:
            logger.error(f"Error normalizing line endings of notebook {path}: {e}")
            raise

    async def update_cell(
        self,
        path: Union[str, Path],
        index: Optional[int] = None,
        source: Optional[str] = None,
        metadata: Optional[Dict[str, Any]] = None,
        cell_id: Optional[str] = None,
        dry_run: bool = False,
        source_file: Optional[Union[str, Path]] = None,
        old_text: Optional[str] = None,
        new_text: Optional[str] = None,
    ) -> Dict[str, Any]:
        """
        Update a cell in a notebook, addressed by index and/or cell id.

        #4969: the result echoes the cell that was actually written (index, id,
        previous source, previous/new sha256). A caller holding a stale index
        map can then compare what it expected against what it overwrote
        instead of losing content silently. Addressing by ``cell_id`` is immune
        to index shifts caused by an insertion or a removal between two calls;
        passing both is accepted only when they designate the same cell.

        roo-extensions#6118: a caller that must send a very large source itself
        cuts it at its own output limit. The new text therefore comes in one of
        three ways: ``source``, ``source_file``, or ``old_text``/``new_text``.

        Args:
            path: Path to the notebook file
            index: Index of cell to update (required unless cell_id is given)
            source: New cell content (one new text is required unless dry_run
                is True)
            metadata: Optional new metadata
            cell_id: ``id`` of the cell to update (alternative or complement
                to ``index``)
            dry_run: Validate the addressing and return the echo without
                writing anything
            source_file: UTF-8 text file that holds the whole new content
            old_text: Passage of the cell to replace; refused unless it is
                found exactly once
            new_text: Text that takes the place of ``old_text``

        Returns:
            Dictionary with operation result and the echo of the target cell

        Raises:
            ValueError: Neither index nor cell_id given, unknown cell_id, no
                new text in a non dry-run call, several new texts at once, or
                an ``old_text`` that is not found exactly once
            FileNotFoundError: ``source_file`` does not exist
            IndexError: Index out of range, or index and cell_id disagree
        """
        try:
            resolved_path = self.resolve_path(path)
            path = Path(resolved_path)
            logger.info(
                f"Updating cell (index={index}, cell_id={cell_id}, dry_run={dry_run}) "
                f"in notebook: {path}"
            )

            with self._lock_for(resolved_path):
                # Read existing notebook
                notebook = FileUtils.read_notebook(path)

                resolved_index = self._resolve_cell_address(notebook, index, cell_id)
                cell = notebook.cells[resolved_index]
                previous_source = cell.get("source", "")
                written_id = cell.get("id")

                source = self._resolve_new_source(
                    previous_source, source, source_file, old_text, new_text
                )
                if not dry_run and source is None:
                    raise ValueError(
                        "update_cell requires 'source', 'source_file' or "
                        "'old_text' with 'new_text' when dry_run is False"
                    )

                echo = self._echo_of_cell(
                    previous_source,
                    new_source=None if dry_run else source,
                )
                # Two lengths side by side show a cut text, which two hashes do not (#6118)
                echo["previous_length"] = len(previous_source)
                echo["new_length"] = None if source is None else len(source)

                if dry_run:
                    result = {
                        "path": str(path),
                        "index": resolved_index,
                        "updated_index": resolved_index,
                        "id": written_id,
                        "cell_count": len(notebook.cells),
                        "dry_run": True,
                        "success": True,
                        **echo,
                    }
                else:
                    # Update cell using FileUtils
                    notebook = FileUtils.update_cell(
                        notebook, resolved_index, source, metadata
                    )

                    # Write back, reusing the raw JSON of the cells not touched (#5194)
                    FileUtils.write_notebook(notebook, path, keep_cells_from=path)

                    result = {
                        "path": str(path),
                        "index": resolved_index,
                        "updated_index": resolved_index,
                        "id": written_id,
                        "cell_count": len(notebook.cells),
                        "dry_run": False,
                        "success": True,
                        **echo,
                    }

            logger.info(
                f"Successfully {'validated' if dry_run else 'updated'} cell "
                f"{resolved_index} (id={written_id})"
            )
            return result

        except Exception as e:
            logger.error(f"Error updating cell in notebook {path}: {e}")
            raise

    def _resolve_new_source(
        self,
        previous_source: str,
        source: Optional[str],
        source_file: Optional[Union[str, Path]],
        old_text: Optional[str],
        new_text: Optional[str],
    ) -> Optional[str]:
        """
        Return the new content of the cell, whichever way it was given (#6118).

        Args:
            previous_source: Source of the cell before the write
            source: The whole new content, or None
            source_file: File that holds the whole new content, or None
            old_text: Passage to replace, or None
            new_text: Text that replaces ``old_text``, or None

        Returns:
            The new content, or None when no new text was given

        Raises:
            ValueError: Several new texts, ``old_text`` without ``new_text``
                (or the reverse), or ``old_text`` not found exactly once
        """
        if (old_text is None) != (new_text is None):
            raise ValueError("'old_text' and 'new_text' are given together")

        ways = {"source": source, "source_file": source_file, "old_text": old_text}
        given = [name for name, value in ways.items() if value is not None]
        if len(given) > 1:
            raise ValueError(
                f"update_cell takes one new text, got {len(given)}: {', '.join(given)}"
            )

        if source_file is not None:
            # utf-8-sig: a file written by Windows PowerShell 5.1 starts with a BOM
            return Path(self.resolve_path(source_file)).read_text(encoding="utf-8-sig")

        if old_text is not None:
            found = previous_source.count(old_text) if old_text else 0
            if found != 1:
                raise ValueError(
                    f"'old_text' must be found exactly once in the cell, found {found} "
                    f"time(s); nothing was written"
                )
            return previous_source.replace(old_text, new_text)

        return source

    @staticmethod
    def _echo_of_cell(
        previous_source: str, new_source: Optional[str] = None
    ) -> Dict[str, Any]:
        """
        Build the echo of the cell that was addressed (#4969).

        The echo is what lets a caller prove what it overwrote without
        re-reading the notebook: ``previous_source`` is the source that was
        there before the write, bounded to
        ``PREVIOUS_SOURCE_ECHO_LIMIT`` characters (with
        ``previous_source_truncated`` telling the caller that it was cut), and
        ``previous_sha256`` / ``new_sha256`` are the sha256 of the FULL
        previous source and of the source just written.

        The hashes are the proof; the truncated text is the readable part.

        Args:
            previous_source: Source of the cell before the write
            new_source: Source just written, or None in a dry run

        Returns:
            The echo fields
        """
        # A non-str source is an invariant break: let it raise, never hash "" as a false proof.
        truncated = len(previous_source) > PREVIOUS_SOURCE_ECHO_LIMIT
        echo: Dict[str, Any] = {
            "previous_source": (
                previous_source[:PREVIOUS_SOURCE_ECHO_LIMIT] if truncated else previous_source
            ),
            "previous_source_truncated": truncated,
            "previous_sha256": hashlib.sha256(
                previous_source.encode("utf-8")
            ).hexdigest(),
        }

        if new_source is not None:
            echo["new_sha256"] = hashlib.sha256(
                new_source.encode("utf-8")
            ).hexdigest()
        else:
            echo["new_sha256"] = None

        return echo

    @staticmethod
    def _resolve_cell_address(
        notebook, index: Optional[int], cell_id: Optional[str]
    ) -> int:
        """
        Resolve the addressed cell to a concrete index (#4969).

        Args:
            notebook: Parsed notebook
            index: Requested index, or None
            cell_id: Requested cell id, or None

        Returns:
            The index of the targeted cell

        Raises:
            ValueError: No address given, or cell_id not found
            IndexError: Index out of range, or index/cell_id disagree
        """
        if index is None and cell_id is None:
            raise ValueError(
                "update_cell requires either 'index' or 'cell_id'"
            )

        total = len(notebook.cells)
        resolved = index

        if cell_id is not None:
            id_index = next(
                (
                    position
                    for position, cell in enumerate(notebook.cells)
                    if cell.get("id") == cell_id
                ),
                None,
            )
            if id_index is None:
                available = [
                    cell.get("id") for cell in notebook.cells[:10] if cell.get("id")
                ]
                raise ValueError(
                    f"Cell id {cell_id!r} not found in notebook "
                    f"({total} cells, first ids: {available})"
                )
            if index is not None and index != id_index:
                raise IndexError(
                    f"Addressing mismatch: cell id {cell_id!r} is at index "
                    f"{id_index}, but index={index} was requested; refusing "
                    f"to guess which one to overwrite"
                )
            resolved = id_index

        if resolved < 0 or resolved >= total:
            raise IndexError(f"Cell index {resolved} out of range (0-{total-1})")

        return resolved

    async def list_notebooks(
        self, directory: Union[str, Path], recursive: bool = False
    ) -> List[Dict[str, Any]]:
        """
        List notebook files in a directory.

        Args:
            directory: Directory to search (relative to workspace or absolute)
            recursive: Whether to search recursively

        Returns:
            List of notebook information
        """
        try:
            resolved_dir = Path(self.resolve_path(directory))
            logger.info(f"Listing notebooks in: {resolved_dir} (recursive={recursive})")

            notebooks = FileUtils.list_notebooks(resolved_dir, recursive)

            logger.info(f"Found {len(notebooks)} notebooks")
            return notebooks

        except Exception as e:
            logger.error(f"Error listing notebooks in {directory}: {e}")
            raise

    async def read_cells(
        self,
        path: Union[str, Path],
        mode: str = "list",
        index: Optional[int] = None,
        start_index: Optional[int] = None,
        end_index: Optional[int] = None,
        include_preview: bool = True,
        preview_length: int = 100,
    ) -> Dict[str, Any]:
        """
        🆕 OUTIL CONSOLIDÉ - Lecture flexible de cellules d'un notebook.

        Remplace: read_cell, read_cells_range, list_notebook_cells

        Args:
            path: Chemin du fichier notebook
            mode: Mode de lecture
                - "single": Une seule cellule (requiert index)
                - "range": Plage de cellules (requiert start_index, end_index optionnel)
                - "list": Liste avec preview de toutes les cellules (défaut)
                - "all": Toutes les cellules complètes
            index: Index de la cellule pour mode="single" (0-based)
            start_index: Index de début pour mode="range" (0-based, inclus)
            end_index: Index de fin pour mode="range" (0-based, inclus, None = jusqu'à la fin)
            include_preview: Inclure preview dans mode="list" (défaut: True)
            preview_length: Longueur du preview (défaut: 100 caractères)

        Returns:
            Dictionary with cells data based on mode

        Raises:
            ValueError: If parameters are inconsistent with mode
            IndexError: If cell index is out of range
        """
        try:
            # Resolve path against workspace
            resolved_path = Path(self.resolve_path(path))
            logger.info(
                f"Reading cells from notebook (mode={mode}): {path} -> {resolved_path}"
            )

            # Validation des paramètres selon le mode
            if mode == "single":
                if index is None:
                    raise ValueError("mode='single' requires 'index' parameter")
            elif mode == "range":
                if start_index is None:
                    raise ValueError("mode='range' requires 'start_index' parameter")

            # Read notebook — use lightweight parse for list mode (#2108)
            file_has_outputs: List[bool] = []
            if mode == "list":
                notebook, file_has_outputs = (
                    FileUtils.read_notebook_light_with_output_flags(resolved_path)
                )
            else:
                notebook = FileUtils.read_notebook(resolved_path)
            total_cells = len(notebook.cells)

            # Mode SINGLE: Retourner une seule cellule
            if mode == "single":
                if index < 0 or index >= total_cells:
                    raise IndexError(
                        f"Cell index {index} out of range (0 to {total_cells - 1})"
                    )

                cell = notebook.cells[index]
                cell_data = {
                    "index": index,
                    "cell_type": cell.cell_type,
                    "source": cell.source,
                    "metadata": dict(cell.metadata),
                }
                if "id" in cell:
                    cell_data["id"] = cell["id"]

                # Add execution info for code cells
                if cell.cell_type == "code":
                    cell_data["execution_count"] = getattr(
                        cell, "execution_count", None
                    )
                    if hasattr(cell, "outputs") and cell.outputs:
                        cell_data["outputs"] = cell.outputs

                result = {
                    "path": str(path),
                    "mode": "single",
                    "cell": cell_data,
                    "index": index,
                    "success": True,
                }

                logger.info(f"Successfully read cell {index}")
                return result

            # Mode RANGE: Retourner une plage de cellules
            elif mode == "range":
                # Handle end_index
                if end_index is None:
                    end_index = total_cells - 1

                # Validate indices
                if start_index < 0 or start_index >= total_cells:
                    raise IndexError(
                        f"Start index {start_index} out of range (0 to {total_cells - 1})"
                    )
                if end_index < 0 or end_index >= total_cells:
                    raise IndexError(
                        f"End index {end_index} out of range (0 to {total_cells - 1})"
                    )
                if start_index > end_index:
                    raise ValueError(
                        f"Start index {start_index} must be <= end index {end_index}"
                    )

                # Extract cells in range
                cells_data = []
                for i in range(start_index, end_index + 1):
                    cell = notebook.cells[i]
                    cell_data = {
                        "index": i,
                        "cell_type": cell.cell_type,
                        "source": cell.source,
                        "metadata": dict(cell.metadata),
                    }
                    if "id" in cell:
                        cell_data["id"] = cell["id"]

                    # Add execution info for code cells
                    if cell.cell_type == "code":
                        cell_data["execution_count"] = getattr(
                            cell, "execution_count", None
                        )
                        if hasattr(cell, "outputs") and cell.outputs:
                            cell_data["outputs"] = cell.outputs

                    cells_data.append(cell_data)

                result = {
                    "path": str(path),
                    "mode": "range",
                    "cells": cells_data,
                    "start_index": start_index,
                    "end_index": end_index,
                    "cell_count": len(cells_data),
                    "success": True,
                }

                logger.info(f"Successfully read {len(cells_data)} cells")
                return result

            # Mode LIST: Liste avec preview
            elif mode == "list":
                cells_info = []
                for i, cell in enumerate(notebook.cells):
                    # Get source text
                    source_text = (
                        "".join(cell.source)
                        if isinstance(cell.source, list)
                        else cell.source
                    )

                    cell_info = {
                        "index": i,
                        "cell_type": cell.cell_type,
                        "full_length": len(source_text),
                    }

                    if "id" in cell:
                        cell_info["id"] = cell["id"]

                    # Add preview if requested
                    if include_preview:
                        preview = (
                            source_text[:preview_length] + "..."
                            if len(source_text) > preview_length
                            else source_text
                        )
                        cell_info["preview"] = preview

                    # Add execution info for code cells
                    if cell.cell_type == "code":
                        cell_info["execution_count"] = getattr(
                            cell, "execution_count", None
                        )
                        # Read from the FILE, never from `cell.outputs`: the light
                        # view this mode works on has its outputs emptied (#2108),
                        # so bool(cell.outputs) answered False for every cell (#5434).
                        cell_info["has_outputs"] = (
                            file_has_outputs[i]
                            if i < len(file_has_outputs)
                            else bool(getattr(cell, "outputs", None))
                        )

                    cells_info.append(cell_info)

                result = {
                    "path": str(path),
                    "mode": "list",
                    "cells": cells_info,
                    "cell_count": len(cells_info),
                    "success": True,
                }

                logger.info(f"Successfully listed {len(cells_info)} cells")
                return result

            # Mode ALL: Toutes les cellules complètes
            elif mode == "all":
                cells_data = []
                for i, cell in enumerate(notebook.cells):
                    cell_data = {
                        "index": i,
                        "cell_type": cell.cell_type,
                        "source": cell.source,
                        "metadata": dict(cell.metadata),
                    }
                    if "id" in cell:
                        cell_data["id"] = cell["id"]

                    # Add execution info for code cells
                    if cell.cell_type == "code":
                        cell_data["execution_count"] = getattr(
                            cell, "execution_count", None
                        )
                        if hasattr(cell, "outputs") and cell.outputs:
                            cell_data["outputs"] = cell.outputs

                    cells_data.append(cell_data)

                result = {
                    "path": str(path),
                    "mode": "all",
                    "cells": cells_data,
                    "cell_count": len(cells_data),
                    "success": True,
                }

                logger.info(f"Successfully read all {len(cells_data)} cells")
                return result

            else:
                raise ValueError(
                    f"Invalid mode: {mode}. Must be 'single', 'range', 'list', or 'all'"
                )

        except Exception as e:
            logger.error(f"Error reading cells from notebook {path}: {e}")
            raise

    async def normalize_papermill_paths(
        self, path: Union[str, Path]
    ) -> Dict[str, Any]:
        """
        Reduce the Papermill paths of a notebook's metadata to file names.

        Only ``metadata.papermill.input_path`` / ``output_path`` change: the
        cells, the outputs and every other byte of the file are written back
        as they were read (#5433). The file is rewritten only when at least one
        of the two values changes.

        Args:
            path: Path to the notebook file

        Returns:
            Dictionary with the operation result: ``changed`` (the file was
            rewritten), ``normalized`` (key -> file name), ``skipped`` (key ->
            reason) and ``reason`` when nothing was rewritten

        Raises:
            FileNotFoundError: If notebook file doesn't exist
            ValueError: If the file cannot be spliced without ambiguity
        """
        try:
            # Resolve path against workspace
            resolved_path = Path(self.resolve_path(path))
            logger.info(
                f"Normalizing papermill paths in notebook: {path} -> {resolved_path}"
            )

            # One writer at a time on this notebook (#4716)
            with self._lock_for(resolved_path):
                result = FileUtils.normalize_papermill_paths(resolved_path)

            logger.info(
                f"Papermill paths of {path}: changed={result['changed']} "
                f"normalized={sorted(result['normalized'])}"
            )
            return {"path": str(path), "success": True, **result}

        except Exception as e:
            logger.error(f"Error normalizing papermill paths in notebook {path}: {e}")
            raise

    async def set_kernelspec(
        self,
        path: Union[str, Path],
        name: str,
        display_name: Optional[str] = None,
        language: Optional[str] = None,
        dry_run: bool = False,
    ) -> Dict[str, Any]:
        """
        Set ``metadata.kernelspec`` of a notebook, changing no other byte.

        Only the kernelspec block changes: the cells, the outputs and every
        other byte of the file are written back as they were read (#5462).
        A ``dry_run`` reports the block a real call would write, and rewrites
        nothing.

        Args:
            path: Path to the notebook file
            name: Name of the kernel
            display_name: Display name of the kernel; None keeps or derives it
            language: Language of the kernel; None keeps or derives it
            dry_run: Report what a real call would write, without writing

        Returns:
            Dictionary with the operation result: ``changed`` (the file was
            rewritten), ``would_change``, ``created`` (the block was absent
            and is added), ``dry_run``, ``before`` and ``after`` (the block as
            it was and as written)

        Raises:
            FileNotFoundError: If notebook file doesn't exist
            ValueError: If ``name`` is not a kernel name or the block cannot
                be spliced without ambiguity
        """
        try:
            # Resolve path against workspace
            resolved_path = Path(self.resolve_path(path))
            logger.info(
                f"Setting kernelspec of notebook: {path} -> {resolved_path} "
                f"(name={name!r}, dry_run={dry_run})"
            )

            # One writer at a time on this notebook (#4716)
            with self._lock_for(resolved_path):
                result = FileUtils.set_kernelspec(
                    resolved_path,
                    name,
                    display_name=display_name,
                    language=language,
                    dry_run=dry_run,
                )

            logger.info(
                f"Kernelspec of {path}: changed={result['changed']} "
                f"created={result['created']} after={result['after']}"
            )
            return {"path": str(path), "success": True, **result}

        except Exception as e:
            logger.error(f"Error setting kernelspec of notebook {path}: {e}")
            raise

    async def set_coursia_id(
        self,
        path: Union[str, Path],
        id: str,
        dry_run: bool = False,
    ) -> Dict[str, Any]:
        """
        Set ``metadata.coursia.id`` of a notebook, changing no other byte.

        Only that member changes: the cells, the outputs and every other byte
        of the file are written back as they were read (roo-extensions#5528).
        A ``dry_run`` reports the member a real call would write, and rewrites
        nothing.

        Args:
            path: Path to the notebook file
            id: Value of ``metadata.coursia.id``
            dry_run: Report what a real call would write, without writing

        Returns:
            Dictionary with the operation result: ``changed`` (the file was
            rewritten), ``would_change``, ``created`` (the member was absent
            and is added), ``dry_run``, ``before`` and ``after`` (the member
            as it was and as written)

        Raises:
            FileNotFoundError: If notebook file doesn't exist
            ValueError: If ``id`` is not a coursia id or the member cannot be
                spliced without ambiguity
        """
        try:
            # Resolve path against workspace
            resolved_path = Path(self.resolve_path(path))
            logger.info(
                f"Setting coursia id of notebook: {path} -> {resolved_path} "
                f"(id={id!r}, dry_run={dry_run})"
            )

            # One writer at a time on this notebook (#4716)
            with self._lock_for(resolved_path):
                result = FileUtils.set_coursia_id(resolved_path, id, dry_run=dry_run)

            logger.info(
                f"Coursia id of {path}: changed={result['changed']} "
                f"created={result['created']} after={result['after']}"
            )
            return {"path": str(path), "success": True, **result}

        except Exception as e:
            logger.error(f"Error setting coursia id of notebook {path}: {e}")
            raise

    async def set_notebook_metadata(
        self,
        path: Union[str, Path],
        set: Dict[str, Any],
        dry_run: bool = False,
    ) -> Dict[str, Any]:
        """
        Set dotted members under ``metadata``, changing no other byte.

        Only those members change: the cells, the outputs and every other byte
        of the file are written back as they were read (roo-extensions#5714).
        A ``dry_run`` reports the members a real call would write, and rewrites
        nothing.

        Args:
            path: Path to the notebook file
            set: Dotted path under ``metadata`` -> value, or None to remove it
            dry_run: Report what a real call would write, without writing

        Returns:
            Dictionary with the operation result: ``changed`` (the file was
            rewritten), ``would_change``, ``created`` (the members added),
            ``dry_run``, ``before`` and ``after`` (per key)

        Raises:
            FileNotFoundError: If notebook file doesn't exist
            ValueError: If a key is reserved or a member cannot be spliced
                without ambiguity
        """
        try:
            # Resolve path against workspace
            resolved_path = Path(self.resolve_path(path))
            # Tolerate an invalid ``set`` here: FileUtils raises the refusal.
            keys = sorted(set) if isinstance(set, dict) else set
            logger.info(
                f"Setting metadata of notebook: {path} -> {resolved_path} "
                f"(keys={keys}, dry_run={dry_run})"
            )

            # One writer at a time on this notebook (#4716)
            with self._lock_for(resolved_path):
                result = FileUtils.set_notebook_metadata(
                    resolved_path, set, dry_run=dry_run
                )

            logger.info(
                f"Metadata of {path}: changed={result['changed']} "
                f"created={result['created']}"
            )
            return {"path": str(path), "success": True, **result}

        except Exception as e:
            logger.error(f"Error setting metadata of notebook {path}: {e}")
            raise
