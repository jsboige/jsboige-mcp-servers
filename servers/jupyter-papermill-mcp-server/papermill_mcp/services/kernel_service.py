"""
Kernel service for managing Jupyter kernel operations.

Provides business logic for kernel lifecycle and execution operations,
using the JupyterManager for low-level kernel interactions.
"""

import asyncio
import hashlib
import logging
from datetime import datetime, timezone
from pathlib import Path
from typing import Dict, List, Optional, Any, Union, Literal

from ..core.jupyter_manager import (
    DEFAULT_KERNEL_START_TIMEOUT,
    JupyterManager,
    ExecutionResult,
    ExecutionOutput,
)
from ..config import MCPConfig

logger = logging.getLogger(__name__)


class KernelService:
    """Service class for kernel operations."""

    def __init__(self, config: MCPConfig, notebook_crud: Optional[Any] = None):
        """
        Initialize the kernel service.

        Args:
            config: MCP configuration object
            notebook_crud: The server's NotebookCRUDService, whose per-path
                write lock (#4716) the output persistence must share. When
                None (standalone/test callers), persistence runs unserialized
                exactly as before -- no hidden global is invented here.
        """
        self.config = config
        self.jupyter_manager = JupyterManager(config)
        self.notebook_crud = notebook_crud

    async def list_kernels(self) -> Dict[str, Any]:
        """
        List all available and active kernels.

        Returns:
            Dictionary with available and active kernel information
        """
        try:
            logger.info("Listing kernels")

            # Get available kernelspecs - NO await needed, these are sync methods!
            available_kernels = self.jupyter_manager.list_available_kernels()

            # Get active kernels - NO await needed, these are sync methods!
            active_kernels = self.jupyter_manager.list_active_kernels()

            result = {
                "available_kernels": available_kernels,
                "active_kernels": active_kernels,
                "total_available": len(available_kernels),
                "total_active": len(active_kernels),
            }

            logger.info(
                f"Found {len(available_kernels)} available kernels, {len(active_kernels)} active"
            )
            return result

        except Exception as e:
            logger.error(f"Error listing kernels: {e}")
            raise

    def kernel_start_timeout(self, kernel_name: str) -> float:
        """
        Handshake wait resolved for this kernel, in seconds (#5458).

        Never raises: manage_kernel sizes its transport cap from it, and an
        unknown kernelspec must still reach the real start error.
        """
        try:
            return self.jupyter_manager._kernel_start_timeout(kernel_name)
        except Exception as e:
            logger.warning(
                f"#5458 could not resolve the kernel start timeout for "
                f"'{kernel_name}': {e}"
            )
            return DEFAULT_KERNEL_START_TIMEOUT

    async def start_kernel(
        self, kernel_name: str = "python3", working_dir: Optional[str] = None
    ) -> Dict[str, Any]:
        """
        Start a new kernel.

        Args:
            kernel_name: Name of the kernel to start
            working_dir: Optional working directory for the kernel process
                (#4481: previously accepted by manage_kernel then dropped --
                the kernel inherited the server's cwd instead)

        Returns:
            Dictionary with kernel startup information
        """
        try:
            logger.info(f"Starting kernel: {kernel_name} (working_dir={working_dir})")

            # Only forward working_dir when one was asked for: the parameter is
            # optional all the way down, and callers/tests that mirror the
            # manager signature must keep working for a plain start.
            extra = {"working_dir": working_dir} if working_dir is not None else {}
            kernel_id = await self.jupyter_manager.start_kernel(kernel_name, **extra)

            result = {
                "kernel_id": kernel_id,
                "kernel_name": kernel_name,
                "status": "started",
                "working_dir": working_dir,
                "success": True,
            }

            # #3346: surface same-name kernels still busy/unresponsive from a prior
            # run so the caller doesn't stack a new attempt on top of a leaked
            # kernel (the incident stacked two .net-csharp kernels this way).
            # Advisory only: a failure here must never fail the kernel start.
            try:
                lingering = [
                    k
                    for k in self.jupyter_manager.list_active_kernels()
                    if k["kernel_name"] == kernel_name
                    and k["kernel_id"] != kernel_id
                    and k.get("status") in ("busy", "unresponsive")
                ]
                if lingering:
                    result["warning"] = {
                        "message": (
                            f"{len(lingering)} kernel(s) '{kernel_name}' from a prior run "
                            f"are still registered as busy/unresponsive"
                        ),
                        "kernels": lingering,
                        "suggestion": (
                            "Reclaim them with manage_kernel(action='stop'|'restart') "
                            "before piling new attempts"
                        ),
                    }
                    logger.warning(f"#3346 lingering kernels on start: {lingering}")
            except Exception as warn_err:
                logger.debug(f"#3346 lingering-kernel check skipped: {warn_err}")

            logger.info(
                f"Successfully started kernel {kernel_name} with ID {kernel_id}"
            )
            return result

        except Exception as e:
            logger.error(f"Error starting kernel {kernel_name}: {e}")
            raise

    async def stop_kernel(self, kernel_id: str) -> Dict[str, Any]:
        """
        Stop an active kernel.

        Args:
            kernel_id: ID of the kernel to stop

        Returns:
            Dictionary with operation result
        """
        try:
            logger.info(f"Stopping kernel: {kernel_id}")

            await self.jupyter_manager.stop_kernel(kernel_id)

            result = {"kernel_id": kernel_id, "status": "stopped", "success": True}

            logger.info(f"Successfully stopped kernel {kernel_id}")
            return result

        except Exception as e:
            logger.error(f"Error stopping kernel {kernel_id}: {e}")
            raise

    async def interrupt_kernel(self, kernel_id: str) -> Dict[str, Any]:
        """
        Interrupt a running kernel.

        Args:
            kernel_id: ID of the kernel to interrupt

        Returns:
            Dictionary with operation result
        """
        try:
            logger.info(f"Interrupting kernel: {kernel_id}")

            await self.jupyter_manager.interrupt_kernel(kernel_id)

            result = {"kernel_id": kernel_id, "status": "interrupted", "success": True}

            logger.info(f"Successfully interrupted kernel {kernel_id}")
            return result

        except Exception as e:
            logger.error(f"Error interrupting kernel {kernel_id}: {e}")
            raise

    async def restart_kernel(self, kernel_id: str) -> Dict[str, Any]:
        """
        Restart a kernel.

        Args:
            kernel_id: ID of the kernel to restart

        Returns:
            Dictionary with restart result
        """
        try:
            logger.info(f"Restarting kernel: {kernel_id}")

            # jupyter_manager.restart_kernel() returns a bool (True if restarted,
            # False if not found) and a jupyter kernel restart keeps the SAME
            # kernel_id (km.restart_kernel() is in-place). Previously the bool was
            # assigned as the new kernel_id, producing "kernel_id": true (#667).
            await self.jupyter_manager.restart_kernel(kernel_id)

            result = {
                "old_kernel_id": kernel_id,
                "kernel_id": kernel_id,
                "status": "restarted",
                "success": True,
            }

            logger.info(f"Successfully restarted kernel {kernel_id}")
            return result

        except Exception as e:
            logger.error(f"Error restarting kernel {kernel_id}: {e}")
            raise

    async def execute_cell(
        self, kernel_id: str, code: str, timeout: float = 60.0
    ) -> Dict[str, Any]:
        """
        Execute code in a specific kernel.

        Args:
            kernel_id: ID of the kernel to use
            code: Code to execute
            timeout: Maximum execution time in seconds

        Returns:
            Dictionary with execution result
        """
        try:
            logger.info(f"Executing code in kernel {kernel_id}")
            logger.debug(
                f"Code to execute: {code[:100]}{'...' if len(code) > 100 else ''}"
            )

            # Execute code using JupyterManager
            result = await self.jupyter_manager.execute_code(kernel_id, code, timeout)

            # Convert ExecutionResult to dictionary
            outputs_dict = []
            for output in result.outputs:
                if hasattr(output, "__dict__"):
                    # Convert dataclass to dict
                    output_dict = {
                        "output_type": output.output_type,
                        "content": output.content,
                    }
                    if hasattr(output, "metadata") and output.metadata:
                        output_dict["metadata"] = output.metadata
                    if (
                        hasattr(output, "execution_count")
                        and output.execution_count is not None
                    ):
                        output_dict["execution_count"] = output.execution_count
                    outputs_dict.append(output_dict)
                else:
                    outputs_dict.append(output)

            execution_dict = {
                "kernel_id": kernel_id,
                "execution_count": result.execution_count,
                "status": result.status,
                "outputs": outputs_dict,
                "error": result.error_name or result.error_value
                if (result.error_name or result.error_value)
                else None,
                "execution_time": getattr(result, "execution_time", None),
                "success": result.status == "ok",
            }

            logger.info(f"Code execution completed with status: {result.status}")
            return execution_dict

        except Exception as e:
            logger.error(f"Error executing code in kernel {kernel_id}: {e}")
            raise

    async def execute_notebook_in_kernel(
        self,
        kernel_id: str,
        notebook_path: str,
        timeout: Optional[float] = None,
    ) -> Dict[str, Any]:
        """
        Execute all code cells in a notebook using a specific kernel.

        Args:
            kernel_id: ID of the kernel to use
            notebook_path: Path to the notebook to execute
            timeout: Per-cell execution timeout in seconds (#3346: forwarded from
                the tool call -- previously the caller's timeout was silently
                dropped and the config default (900s) used, which exceeded the
                transport hard timeout and guaranteed a mid-cell cancellation)

        Returns:
            Dictionary with execution results for all cells
        """
        try:
            logger.info(f"Executing notebook {notebook_path} in kernel {kernel_id}")

            from ..utils.file_utils import FileUtils

            cell_timeout = (
                float(timeout)
                if timeout is not None
                else float(self.config.papermill.timeout)
            )

            # Read the notebook
            notebook = FileUtils.read_notebook(notebook_path)

            results = []
            total_execution_time = 0.0
            cleanup_diag: Optional[Dict[str, Any]] = None

            # Execute each code cell
            for i, cell in enumerate(notebook.cells):
                if cell.cell_type == "code" and cell.source.strip():
                    logger.info(f"Executing cell {i}")

                    try:
                        # Execute the cell
                        cell_result = await self.jupyter_manager.execute_code(
                            kernel_id,
                            cell.source,
                            timeout=cell_timeout,
                        )

                        cell_dict = {
                            "cell_index": i,
                            "execution_count": cell_result.execution_count,
                            "status": cell_result.status,
                            "outputs": cell_result.outputs,
                            "error": cell_result.error_name or cell_result.error_value
                            if (cell_result.error_name or cell_result.error_value)
                            else None,
                            "execution_time": getattr(
                                cell_result, "execution_time", None
                            ),
                        }

                        # #3346: a timed-out cell leaves the kernel potentially busy
                        # or unresponsive (execute_code's finally already ran the
                        # bounded interrupt). Report the post-cleanup kernel state
                        # and stop the run if the kernel is not usable -- re-queueing
                        # on a busy/unresponsive kernel is exactly the "stuck for
                        # hours" failure mode.
                        if cell_result.status == "timeout":
                            info = self.jupyter_manager.get_kernel_info(kernel_id)
                            kernel_status_after = (
                                info["status"] if info else "removed"
                            )
                            cleanup_diag = {
                                "phase": "interrupt",
                                "failed_cell_index": i,
                                "kernel_status": kernel_status_after,
                                "result": {
                                    "idle": "kernel_idle",
                                    "unresponsive": "kernel_unresponsive_restart_required",
                                    "removed": "kernel_removed",
                                }.get(kernel_status_after, f"kernel_{kernel_status_after}"),
                            }
                            cell_dict["cleanup"] = cleanup_diag

                            if kernel_status_after != "idle":
                                logger.warning(
                                    f"Stopping notebook execution after timeout in "
                                    f"cell {i}: kernel status '{kernel_status_after}'"
                                )
                                results.append(cell_dict)
                                break

                        total_execution_time += getattr(cell_result, "execution_time", 0.0)
                        results.append(cell_dict)

                        # Stop on error if configured to do so
                        if (
                            cell_result.status == "error"
                            and not self.config.continue_on_error
                        ):
                            logger.warning(
                                f"Stopping execution due to error in cell {i}"
                            )
                            break

                    except Exception as cell_error:
                        logger.error(f"Error executing cell {i}: {cell_error}")

                        cell_dict = {
                            "cell_index": i,
                            "status": "error",
                            "error": str(cell_error),
                            "execution_time": 0.0,
                        }
                        results.append(cell_dict)

                        if not self.config.continue_on_error:
                            break

            # Summary
            successful_cells = sum(1 for r in results if r["status"] == "ok")
            error_cells = sum(1 for r in results if r["status"] == "error")
            # #3346: timeout cells are not 'error' -- counting them separately keeps
            # the success flag honest (a run killed by a cell timeout is NOT a success).
            timeout_cells = sum(1 for r in results if r["status"] == "timeout")

            result = {
                "kernel_id": kernel_id,
                "notebook_path": notebook_path,
                "total_cells": len(
                    [c for c in notebook.cells if c.cell_type == "code"]
                ),
                "executed_cells": len(results),
                "successful_cells": successful_cells,
                "error_cells": error_cells,
                "timeout_cells": timeout_cells,
                "total_execution_time": total_execution_time,
                "results": results,
                "success": error_cells == 0 and timeout_cells == 0,
            }

            # #3346: name the failing cell, the phase and the cleanup outcome in the
            # response so the caller knows whether the kernel survived.
            if cleanup_diag is not None:
                result["cleanup"] = cleanup_diag
                result["timeout_cell_index"] = cleanup_diag["failed_cell_index"]

            logger.info(
                f"Notebook execution completed: {successful_cells} successful, {error_cells} errors"
            )
            return result

        except Exception as e:
            logger.error(
                f"Error executing notebook {notebook_path} in kernel {kernel_id}: {e}"
            )
            raise

    async def execute_notebook_cell(
        self,
        notebook_path: str,
        cell_index: int,
        kernel_id: str,
        timeout: Optional[float] = None,
        persist_error_outputs: bool = False,
    ) -> Dict[str, Any]:
        """
        Execute a specific cell from a notebook in a kernel.

        Args:
            notebook_path: Path to the notebook
            cell_index: Index of the cell to execute
            kernel_id: ID of the kernel to use
            timeout: Execution timeout in seconds (#3346: forwarded from the tool
                call instead of silently using the config default)
            persist_error_outputs: #4817 follow-up — EXPLICIT opt-in to persist
                a raising cell's error outputs into the .ipynb (pre-#4817
                behaviour). Meant for scratch copies whose whole purpose is to
                be read back (nb_coder's repair loop, vllm#471); the default
                (False) keeps committed sources intangible after a failed run.

        Returns:
            Dictionary with cell execution result
        """
        try:
            logger.info(
                f"Executing cell {cell_index} from notebook {notebook_path} in kernel {kernel_id}"
            )

            from ..utils.file_utils import FileUtils

            # Read the notebook
            notebook = FileUtils.read_notebook(notebook_path)

            # Check bounds
            if cell_index < 0 or cell_index >= len(notebook.cells):
                raise IndexError(
                    f"Cell index {cell_index} out of range (0-{len(notebook.cells)-1})"
                )

            cell = notebook.cells[cell_index]

            # Only execute code cells
            if cell.cell_type != "code":
                raise ValueError(
                    f"Cell {cell_index} is not a code cell (type: {cell.cell_type})"
                )

            if not cell.source.strip():
                result = {
                    "notebook_path": notebook_path,
                    "cell_index": cell_index,
                    "kernel_id": kernel_id,
                    "status": "ok",
                    "outputs": [],
                    "execution_time": 0.0,
                    "message": "Empty cell, nothing to execute",
                    "persisted": {
                        "written": False,
                        "path": str(notebook_path),
                        "execution_count": None,
                        "outputs_written": 0,
                        "reason": "empty cell: nothing executed, nothing persisted",
                    },
                }
                return result

            # Execute the cell
            cell_result = await self.jupyter_manager.execute_code(
                kernel_id,
                cell.source,
                timeout=(
                    float(timeout)
                    if timeout is not None
                    else float(self.config.papermill.timeout)
                ),
            )

            # #4481: persist execution_count + outputs into the .ipynb. Before
            # this, the outputs lived ONLY in the JSON response -- the file on
            # disk stayed byte-identical (ec=None, outs=[]), so a caller that
            # trusted the response (or a pre-commit checking ec) discovered
            # after a whole session that nothing was ever written.
            persisted = await asyncio.to_thread(
                self._persist_cell_execution,
                notebook_path,
                cell_index,
                cell.source,
                cell_result,
                persist_error_outputs,
            )

            result = {
                "notebook_path": notebook_path,
                "cell_index": cell_index,
                "kernel_id": kernel_id,
                "execution_count": cell_result.execution_count,
                "status": cell_result.status,
                "outputs": cell_result.outputs,
                "error": cell_result.error_name or cell_result.error_value
                if (cell_result.error_name or cell_result.error_value)
                else None,
                "execution_time": getattr(cell_result, "execution_time", None),
                "success": cell_result.status == "ok",
                "persisted": persisted,
            }

            logger.info(
                f"Cell {cell_index} execution completed with status: {cell_result.status}"
            )
            return result

        except Exception as e:
            logger.error(
                f"Error executing cell {cell_index} from notebook {notebook_path}: {e}"
            )
            raise

    @staticmethod
    def _outputs_to_nbformat(outputs: List[ExecutionOutput]) -> List[Dict[str, Any]]:
        """Convert manager ExecutionOutput objects to nbformat outputs.

        Returns NotebookNode objects (not plain dicts): nbformat's writer
        accesses `output.output_type` by attribute, so plain dicts raise
        AttributeError at write time.
        """
        converted: List[Dict[str, Any]] = []
        for out in outputs:
            if out.output_type == "stream":
                converted.append(
                    {
                        "output_type": "stream",
                        "name": out.content.get("name", "stdout"),
                        "text": out.content.get("text", ""),
                    }
                )
            elif out.output_type == "execute_result":
                converted.append(
                    {
                        "output_type": "execute_result",
                        "data": dict(out.content),
                        "metadata": dict(out.metadata or {}),
                        "execution_count": out.execution_count,
                    }
                )
            elif out.output_type == "display_data":
                converted.append(
                    {
                        "output_type": "display_data",
                        "data": dict(out.content),
                        "metadata": dict(out.metadata or {}),
                    }
                )
            elif out.output_type == "error":
                converted.append(
                    {
                        "output_type": "error",
                        "ename": out.content.get("ename", "Error"),
                        "evalue": out.content.get("evalue", ""),
                        "traceback": list(out.content.get("traceback", [])),
                    }
                )
        from nbformat import from_dict

        return [from_dict(d) for d in converted]

    def _persist_cell_execution(
        self,
        notebook_path: str,
        cell_index: int,
        expected_source: str,
        cell_result: ExecutionResult,
        persist_error_outputs: bool = False,
    ) -> Dict[str, Any]:
        """
        #4481: write the executed cell's execution_count and outputs back into
        the .ipynb on disk. Ok results are persisted; a cell that RAISES is
        refused by default (#4817: persisting a failed run mutates the source
        for no committed value) UNLESS the caller explicitly opts in via
        persist_error_outputs — the scratch-copy contract (nb_coder's repair
        loop reads compiler errors back from its scratch copy, vllm#471). A
        timed-out cell is NEVER persisted: its outputs are partial and the
        kernel was interrupted.

        Never raises -- persistence is reported, not thrown.
        """
        from ..utils.file_utils import FileUtils

        info: Dict[str, Any] = {
            "written": False,
            "path": str(notebook_path),
            "execution_count": None,
            "outputs_written": 0,
            "reason": None,
        }

        if cell_result.status == "timeout":
            info["reason"] = (
                "status=timeout: partial outputs not persisted "
                "(kernel was interrupted mid-run)"
            )
            return info

        try:
            # #4716 (third defect): this read-modify-write cycle must hold the
            # SAME per-path lock as the CRUD mutators. Without it, an
            # update_cell/add_cell racing the persistence on one notebook
            # reads pre-persistence state, completes its edit, then gets
            # clobbered by this write -- the nb-coder flow (write during
            # execution) hits exactly this interleaving.
            from contextlib import nullcontext

            lock_ctx = (
                self.notebook_crud.path_write_lock(notebook_path)
                if self.notebook_crud is not None
                else nullcontext()
            )
            with lock_ctx:
                # Fresh read: never clobber concurrent edits to other cells.
                nb = FileUtils.read_notebook(notebook_path)
                if cell_index < 0 or cell_index >= len(nb.cells):
                    info["reason"] = (
                        f"cell {cell_index} out of range after re-read "
                        f"({len(nb.cells)} cells) -- notebook changed during execution"
                    )
                    return info
                cell = nb.cells[cell_index]
                if cell.cell_type != "code":
                    info["reason"] = (
                        f"cell {cell_index} is no longer a code cell -- "
                        f"notebook changed during execution"
                    )
                    return info
                if cell.source != expected_source:
                    info["reason"] = (
                        "cell source changed on disk during execution -- "
                        f"outputs not persisted for cell {cell_index}"
                    )
                    return info

                ec = cell_result.execution_count
                if not isinstance(ec, int) or ec <= 0:
                    # #4481 (C1): no honest execution counter means this run cannot
                    # account for the cell -- a foreign `idle` after an in-flight
                    # restart, or a shell reply that never arrived. Writing here
                    # replaced the outputs already on disk with an empty list and
                    # still reported `written: true, reason: null`.
                    info["reason"] = (
                        "no execution_count from the kernel "
                        f"(got {ec!r}) -- outputs not persisted, "
                        f"cell {cell_index} left exactly as it was on disk"
                    )
                    logger.warning(f"#4481 {info['reason']}")
                    return info

                if any(
                    out.output_type == "error" for out in cell_result.outputs
                ) and not persist_error_outputs:
                    # #4817: a cell that RAISES still gets an honest
                    # execution_count, so the #4481 C1 guard above cannot
                    # distinguish it from a successful run -- and persisting
                    # here mutates the committed source (git-visible diff)
                    # for a FAILED execution. The failure is already fully
                    # reported to the caller (status/success/error fields);
                    # the source stays intangible. Supersedes the #4481 D2
                    # decision to persist error outputs. The explicit
                    # persist_error_outputs opt-in (4817 follow-up, vllm#471
                    # constraint) restores the pre-#4817 behaviour for
                    # scratch copies whose whole purpose is to be read back.
                    info["reason"] = (
                        "cell raised -- error output not persisted to source "
                        f"(#4817); cell {cell_index} left exactly as it was "
                        "on disk"
                    )
                    logger.warning(f"#4817 {info['reason']}")
                    return info

                if persist_error_outputs and any(
                    out.output_type == "error" for out in cell_result.outputs
                ):
                    # Opted-in scratch flow: make the exception visible in the
                    # report, not just in the log.
                    info["error_outputs_persisted"] = True

                cell.outputs = self._outputs_to_nbformat(cell_result.outputs)
                cell.execution_count = ec
                info["execution_count"] = cell.execution_count
                info["outputs_written"] = len(cell.outputs)

                # This rewrite is NOT a Papermill pass: a metadata.papermill /
                # metadata.execution left by an earlier Papermill run would keep
                # dating the outputs just written to that old run (STALE_BLOCK,
                # CoursIA #11155). Strip them via the shared organ before the
                # write (#12722) -- the locations are reported so the caller can
                # see the notebook was cleaned, not silently altered.
                from ..utils.papermill_meta import strip_stale_papermill_metadata

                info["stale_papermill_metadata_stripped"] = self._stale_papermill_locations(nb)
                strip_stale_papermill_metadata(nb)

                FileUtils.write_notebook(nb, notebook_path)
                raw = Path(notebook_path).read_bytes()
                info["written"] = True
                info["sha256"] = hashlib.sha256(raw).hexdigest()
                logger.info(
                    f"#4481 persisted cell {cell_index} of {notebook_path}: "
                    f"ec={cell.execution_count}, {len(cell.outputs)} output(s)"
                )
        except Exception as e:
            info["reason"] = f"persistence failed: {e}"
            logger.error(f"#4481 {info['reason']}")
        return info

    @staticmethod
    def _stale_papermill_locations(nb) -> List[str]:
        """Locations the stale-metadata strip is about to remove, for the
        persisted report (same key set as the vendored organ: top-level and
        per-cell ``papermill`` / ``execution`` wrappers)."""
        locations: List[str] = []
        metadata = nb.get("metadata") or {}
        for key in ("papermill", "execution"):
            if key in metadata:
                locations.append(f"metadata.{key}")
        for i, cell in enumerate(nb.get("cells", []) or []):
            cell_meta = cell.get("metadata") or {}
            for key in ("papermill", "execution"):
                if key in cell_meta:
                    locations.append(f"cells[{i}].metadata.{key}")
        return locations

    async def get_kernel_status(self, kernel_id: str) -> Dict[str, Any]:
        """
        Get the status of a specific kernel.

        Args:
            kernel_id: ID of the kernel to check

        Returns:
            Dictionary with kernel status information
        """
        try:
            logger.info(f"Getting status for kernel: {kernel_id}")

            # Check if kernel exists in active kernels - NO await needed, this is a sync method!
            active_kernels = self.jupyter_manager.list_active_kernels()

            kernel_info = None
            for kernel in active_kernels:
                if kernel["kernel_id"] == kernel_id:
                    kernel_info = kernel
                    break

            if not kernel_info:
                result = {
                    "kernel_id": kernel_id,
                    "status": "not_found",
                    "exists": False,
                }
            else:
                result = {
                    "kernel_id": kernel_id,
                    "kernel_name": kernel_info["kernel_name"],
                    "status": "active",
                    "exists": True,
                    "execution_state": kernel_info.get("execution_state", "unknown"),
                    "connections": kernel_info.get("connections", 0),
                }

            logger.info(f"Kernel {kernel_id} status: {result['status']}")
            return result

        except Exception as e:
            logger.error(f"Error getting status for kernel {kernel_id}: {e}")
            raise

    async def cleanup_kernels(self) -> Dict[str, Any]:
        """
        Clean up all active kernels.

        Returns:
            Dictionary with cleanup results
        """
        try:
            logger.info("Cleaning up all kernels")

            # Get list of active kernels
            active_kernels = self.jupyter_manager.list_active_kernels()

            cleanup_results = []
            for kernel in active_kernels:
                kernel_id = kernel["kernel_id"]
                try:
                    await self.jupyter_manager.stop_kernel(kernel_id)
                    cleanup_results.append(
                        {"kernel_id": kernel_id, "status": "stopped", "success": True}
                    )
                    logger.info(f"Stopped kernel {kernel_id}")
                except Exception as e:
                    cleanup_results.append(
                        {
                            "kernel_id": kernel_id,
                            "status": "error",
                            "error": str(e),
                            "success": False,
                        }
                    )
                    logger.error(f"Error stopping kernel {kernel_id}: {e}")

            successful_cleanups = sum(1 for r in cleanup_results if r["success"])

            result = {
                "total_kernels": len(active_kernels),
                "successful_cleanups": successful_cleanups,
                "failed_cleanups": len(active_kernels) - successful_cleanups,
                "results": cleanup_results,
                "success": successful_cleanups == len(active_kernels),
            }

            logger.info(
                f"Cleanup completed: {successful_cleanups}/{len(active_kernels)} kernels stopped"
            )
            return result

        except Exception as e:
            logger.error(f"Error during kernel cleanup: {e}")
            raise

    async def manage_kernel_consolidated(
        self,
        action: Literal["start", "stop", "interrupt", "restart"],
        kernel_name: Optional[str] = None,
        kernel_id: Optional[str] = None,
        working_dir: Optional[str] = None,
    ) -> Dict[str, Any]:
        """
        Consolidated method for managing kernel lifecycle.
        """
        if action == "start":
            if not kernel_name:
                raise ValueError("kernel_name is required for start action")
            # #4481: working_dir is honored (it was accepted then silently
            # dropped here, so kernels always inherited the server's cwd).
            return await self.start_kernel(kernel_name, working_dir=working_dir)

        if not kernel_id:
            raise ValueError(f"kernel_id is required for {action} action")

        if action == "stop":
            return await self.stop_kernel(kernel_id)
        elif action == "interrupt":
            return await self.interrupt_kernel(kernel_id)
        elif action == "restart":
            return await self.restart_kernel(kernel_id)
        else:
            raise ValueError(f"Invalid action: {action}")

    async def execute_on_kernel_consolidated(
        self,
        kernel_id: str,
        mode: Literal["code", "notebook", "notebook_cell"],
        code: Optional[str] = None,
        path: Optional[str] = None,
        cell_index: Optional[int] = None,
        timeout: int = 60,
        persist_error_outputs: bool = False,
    ) -> Dict[str, Any]:
        """
        Consolidated method for executing code/notebooks on a kernel.

        persist_error_outputs (#4817 follow-up): forwarded to mode
        ``notebook_cell`` persistence — explicit opt-in for scratch-copy
        flows that read error outputs back from the file (nb_coder,
        vllm#471). Default False: a raising cell never mutates the source.
        """
        if mode == "code":
            if code is None:
                raise ValueError("code is required for mode='code'")
            # Execute cell logic handles single code block
            result = await self.execute_cell(kernel_id, code, float(timeout))

            # Reshape result to match consolidated output format if needed
            # For now returning as-is mostly matches but we wrap it
            return {
                "kernel_id": kernel_id,
                "mode": "code",
                "execution_count": result.get("execution_count"),
                "outputs": result.get("outputs", []),
                "status": result.get("status"),
                "error": result.get("error"),
                "execution_time": result.get("execution_time"),
                "success": result.get("success", False),
            }

        elif mode == "notebook":
            if path is None:
                raise ValueError("path is required for mode='notebook'")
            # #3346: forward the caller's timeout as the per-cell budget (it was
            # silently dropped here before, see execute_notebook_in_kernel).
            return await self.execute_notebook_in_kernel(
                kernel_id, path, timeout=float(timeout)
            )

        elif mode == "notebook_cell":
            if path is None or cell_index is None:
                raise ValueError(
                    "path and cell_index are required for mode='notebook_cell'"
                )
            return await self.execute_notebook_cell(
                path,
                cell_index,
                kernel_id,
                timeout=float(timeout),
                persist_error_outputs=persist_error_outputs,
            )

        else:
            raise ValueError(f"Invalid mode: {mode}")

    async def start_streaming_execution(
        self, kernel_id: str, code: str, timeout: int = 60
    ) -> Dict[str, Any]:
        """
        Start a streaming code execution. Returns immediately with execution_id.

        Use get_streaming_output() to poll for incremental outputs.

        Args:
            kernel_id: ID of the kernel to use
            code: Code to execute
            timeout: Maximum execution time in seconds

        Returns:
            Dict with execution_id and status
        """
        execution_id = await self.jupyter_manager.execute_code_streaming(
            kernel_id, code, float(timeout)
        )
        return {
            "execution_id": execution_id,
            "kernel_id": kernel_id,
            "status": "running",
            "message": "Execution started. Poll with stream_outputs(execution_id).",
        }

    def get_streaming_output(self, execution_id: str) -> Dict[str, Any]:
        """
        Get accumulated output for a streaming execution.

        Args:
            execution_id: ID from start_streaming_execution

        Returns:
            Dict with status, outputs, text_output
        """
        result = self.jupyter_manager.get_stream_output(execution_id)
        if result is None:
            return {
                "execution_id": execution_id,
                "status": "not_found",
                "error": f"No streaming execution with id '{execution_id}'",
            }
        return result

    def cleanup_streaming_execution(self, execution_id: str) -> Dict[str, Any]:
        """Remove a completed streaming execution from tracking."""
        removed = self.jupyter_manager.cleanup_stream_execution(execution_id)
        return {"execution_id": execution_id, "removed": removed}
