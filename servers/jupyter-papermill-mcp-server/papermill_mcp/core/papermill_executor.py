"""
Papermill executor for MCP server.

Adapted from the robust CoursIA implementation for MCP server usage.
"""

import asyncio
import json
import logging
import os
import subprocess
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path
from typing import Dict, List, Optional, Any

import papermill as pm
from jupyter_client import AsyncKernelManager
from papermill.exceptions import PapermillExecutionError

try:
    import psutil
except ImportError:  # pragma: no cover - psutil is a declared dependency
    psutil = None

from ..config import get_config, MCPConfig
from ..utils.dotnet_environment import inject_dotnet_environment
from ..utils.file_utils import FileUtils
from ..utils.papermill_meta import normalize_papermill_metadata_paths


@dataclass
class ExecutionMetrics:
    """Execution metrics for monitoring."""

    start_time: datetime = field(default_factory=datetime.now)
    end_time: Optional[datetime] = None
    total_cells: int = 0
    executed_cells: int = 0
    failed_cells: int = 0
    execution_time_seconds: float = 0.0
    cells_per_second: float = 0.0
    kernel_used: Optional[str] = None

    @property
    def is_complete(self) -> bool:
        return self.end_time is not None

    @property
    def success_rate(self) -> float:
        """Calculate success rate based on executed cells."""
        if self.executed_cells == 0:
            return 0.0
        return ((self.executed_cells - self.failed_cells) / self.executed_cells) * 100


@dataclass
class ExecutionResult:
    """Complete notebook execution result."""

    success: bool
    input_path: str
    output_path: Optional[str]
    metrics: ExecutionMetrics
    errors: List[str] = field(default_factory=list)
    warnings: List[str] = field(default_factory=list)
    output_content: Optional[str] = None

    def to_dict(self) -> Dict[str, Any]:
        """Export for JSON responses."""
        return {
            "success": self.success,
            "input_path": self.input_path,
            "output_path": self.output_path,
            "metrics": {
                "execution_time": self.metrics.execution_time_seconds,
                "cells_per_second": self.metrics.cells_per_second,
                "success_rate": self.metrics.success_rate,
                "kernel": self.metrics.kernel_used,
                "total_cells": self.metrics.total_cells,
                "executed_cells": self.metrics.executed_cells,
                "failed_cells": self.metrics.failed_cells,
            },
            "errors": self.errors,
            "warnings": self.warnings,
            "timestamp": self.metrics.start_time.isoformat(),
        }


class _RunStop:
    """Stops one synchronous run from outside the thread it blocks (#6113).

    papermill waits on the kernel inside its thread, where neither the caller's
    ``timeout`` nor a cancelled call can reach it. Ending the kernel process
    frees it at once: nbclient raises DeadKernelError and papermill saves the
    cells already run.
    """

    def __init__(self) -> None:
        self.reason: Optional[str] = None
        self._manager: Optional[AsyncKernelManager] = None
        run = self

        class RecordingKernelManager(AsyncKernelManager):
            """The manager nbclient would create, known to this run."""

            def __init__(self, *args: Any, **kwargs: Any) -> None:
                super().__init__(*args, **kwargs)
                run._manager = self

        self.manager_class = RecordingKernelManager

    def before_cell(self, _cell: Any) -> None:
        """nbclient's ``timeout_func``: no limit per cell, no cell after a stop.

        A stop that comes while the kernel is still starting finds no process
        to end; the run then ends here, and nbclient shuts the kernel down.
        """
        if self.reason is not None:
            raise RuntimeError(self.reason)

    def stop(self, reason: str) -> None:
        """Record why the run ends, then end the kernel and its descendants."""
        if self.reason is None:
            self.reason = reason
        provisioner = getattr(self._manager, "provisioner", None)
        process = getattr(provisioner, "process", None)
        if process is None:
            return
        # Listed before the parent ends: afterwards nothing links them to it.
        # A venv's python.exe on Windows is a launcher, the kernel is its child.
        descendants = []
        if psutil is not None:
            try:
                descendants = psutil.Process(process.pid).children(recursive=True)
            except psutil.Error:
                pass
        try:
            process.kill()
        except OSError:
            pass  # already ended
        for child in descendants:
            try:
                child.kill()
            except psutil.Error:
                pass


class PapermillExecutor:
    """
    Robust Papermill wrapper for MCP server.

    Features:
    - Auto-detection of available kernels
    - Asynchronous execution with progress tracking
    - Error handling with detailed context
    - Configurable timeouts and output directories
    - Integration with MCP configuration system
    """

    def __init__(self, config: Optional[MCPConfig] = None):
        """
        Initialize PapermillExecutor with MCP configuration.

        Args:
            config: MCP configuration instance (uses global config if None)
        """
        self.config = config or get_config()
        self.logger = logging.getLogger(f"MCP.{self.__class__.__name__}")

        # Thread pool for async execution
        self._executor = ThreadPoolExecutor(max_workers=2)

        # Cache for available kernels
        self._available_kernels: Optional[Dict[str, Dict[str, Any]]] = None

        # Ensure output directory exists
        output_dir = Path(self.config.papermill.output_dir)
        output_dir.mkdir(parents=True, exist_ok=True)

        self.logger.info(f"PapermillExecutor initialized with output_dir: {output_dir}")

    def _get_available_kernels(self) -> Dict[str, Dict[str, Any]]:
        """
        Auto-detect available kernels.

        Primary source is the in-memory KernelSpecManager (same source as
        list_kernels) — no subprocess, no 60s stall per call. The subprocess
        remains as a fallback when the manager itself fails. The result is
        cached on every path, INCLUDING an empty discovery: an uncached empty
        result used to re-run the detection on each of the 3 call sites of a
        single kernel-less execute_notebook (3 x 60s measured).

        Returns:
            Dict mapping kernel names to their specifications
        """
        if self._available_kernels is not None:
            return self._available_kernels

        # Primary: in-memory discovery, same source as notebook_service.list_kernels
        try:
            from jupyter_client.kernelspec import KernelSpecManager

            self._available_kernels = dict(KernelSpecManager().get_all_specs())
            self.logger.info(
                f"Available kernels detected (in-memory): "
                f"{list(self._available_kernels.keys())}"
            )
            return self._available_kernels
        except Exception as e:
            self.logger.warning(
                f"In-memory kernel discovery failed, falling back to "
                f"subprocess: {e}"
            )

        # Fallback: subprocess with the configurable detection timeout
        try:
            # Utiliser le timeout configurable pour la détection des kernels
            kernel_timeout = getattr(
                self.config.papermill, "kernel_detection_timeout", 60
            )
            result = subprocess.run(
                [sys.executable, "-m", "jupyter", "kernelspec", "list", "--json"],
                stdin=subprocess.DEVNULL,
                capture_output=True,
                text=True,
                timeout=kernel_timeout,
            )

            if result.returncode == 0:
                kernel_data = json.loads(result.stdout)
                self._available_kernels = kernel_data.get("kernelspecs", {})

                kernel_names = list(self._available_kernels.keys())
                self.logger.info(f"Available kernels detected: {kernel_names}")

                return self._available_kernels
            else:
                # Cache the empty result: a transient failure must not
                # re-trigger a 60s subprocess on every call site.
                self.logger.warning(f"Failed to detect kernels: {result.stderr}")
                self._available_kernels = {}
                return self._available_kernels

        except Exception as e:
            self.logger.warning(f"Error detecting kernels: {e}")
            self._available_kernels = {}
            return self._available_kernels

    def _auto_detect_kernel(self, notebook_path: str) -> Optional[str]:
        """
        Auto-detect optimal kernel for notebook.

        Args:
            notebook_path: Path to the notebook file

        Returns:
            Best kernel name, or None if detection fails or if the notebook
            asks for a missing kernel in another language than Python
        """
        try:
            with open(notebook_path, "r", encoding="utf-8") as f:
                nb_data = json.load(f)

            # Extract kernel from metadata
            kernel_spec = nb_data.get("metadata", {}).get("kernelspec", {})
            preferred_kernel = kernel_spec.get("name")

            if preferred_kernel:
                available_kernels = self._get_available_kernels()
                if preferred_kernel in available_kernels:
                    self.logger.info(
                        f"Kernel detected from metadata: {preferred_kernel}"
                    )
                    return preferred_kernel
                else:
                    self.logger.warning(
                        f"Preferred kernel '{preferred_kernel}' not available"
                    )
                    # The heuristics below end on python3. That suits a Python
                    # notebook whose environment has another name here; any
                    # other language would be run as Python, cell after cell.
                    language = (
                        nb_data["metadata"].get("language_info", {}).get("name")
                        or kernel_spec.get("language")
                        or "python"
                    )
                    if language.lower() not in ("python", "ipython"):
                        return None

            # Fallback heuristics
            nb_content = str(nb_data).lower()
            available_kernels = self._get_available_kernels()

            if (
                ".net" in nb_content or "csharp" in nb_content
            ) and ".net-csharp" in available_kernels:
                return ".net-csharp"

            # Default Python for most notebooks
            if "python3" in available_kernels:
                return "python3"
            elif "python" in available_kernels:
                return "python"

            # Return first available kernel as last resort
            return list(available_kernels.keys())[0] if available_kernels else None

        except Exception as e:
            self.logger.warning(f"Failed to auto-detect kernel: {e}")
            return None

    def _generate_output_path(self, input_path: str, suffix: str = "-output") -> str:
        """Generate output path with MCP naming convention."""
        path_obj = Path(input_path)
        timestamp = datetime.now().strftime("%Y%m%d_%H%M%S")
        output_name = f"{path_obj.stem}{suffix}_{timestamp}{path_obj.suffix}"
        return str(Path(self.config.papermill.output_dir) / output_name)

    async def execute_notebook(
        self,
        input_path: str,
        output_path: Optional[str] = None,
        parameters: Optional[Dict[str, Any]] = None,
        kernel: Optional[str] = None,
        timeout: Optional[int] = None,
        relative_paths: bool = True,
        log_output: bool = True,
    ) -> ExecutionResult:
        """
        Execute notebook with robust error handling.

        Args:
            input_path: Path to input notebook
            output_path: Path for output notebook (auto-generated if None).
                ``output_path == input_path`` executes in place (#5337).
            parameters: Parameters to inject into notebook
            kernel: Specific kernel to use (auto-detected if None)
            timeout: Limit in seconds for the whole run, counted from its start
                (None = no limit). At the limit the kernel is stopped and the
                cells already run stay in the output notebook (#6113).
            relative_paths: When True (default), rewrite Papermill's absolute
                ``metadata.papermill.input_path`` / ``output_path`` to file
                names so an in-place run does not stamp the workstation path
                into a committed notebook (#5337).
            log_output: Relay cell outputs in papermill's log (#5376). The
                flag was accepted by ``execute_notebook`` but the synchronous
                path hardcoded ``True``; it now reaches papermill.

        Returns:
            ExecutionResult with metrics and error details
        """
        metrics = ExecutionMetrics()
        metrics.start_time = datetime.now()

        # Validate input path
        if not os.path.exists(input_path):
            error_msg = f"Input notebook not found: {input_path}"
            self.logger.error(error_msg)
            return ExecutionResult(
                success=False,
                input_path=input_path,
                output_path=None,
                metrics=metrics,
                errors=[error_msg],
            )

        # Generate output path if needed
        if output_path is None:
            output_path = self._generate_output_path(input_path)

        # Auto-detect kernel if needed
        if kernel is None:
            kernel = self._auto_detect_kernel(input_path)
            if kernel is None:
                available_kernels = list(self._get_available_kernels().keys())
                error_msg = (
                    "No suitable kernel found: the one this notebook asks for is "
                    "not installed here. Pass kernel_name to choose another. "
                    f"Available kernels: {available_kernels}"
                )
                self.logger.error(error_msg)
                return ExecutionResult(
                    success=False,
                    input_path=input_path,
                    output_path=output_path,
                    metrics=metrics,
                    errors=[error_msg],
                )

        metrics.kernel_used = kernel

        self.logger.info(f"Starting notebook execution: {Path(input_path).name}")
        self.logger.info(f"  Kernel: {kernel}")
        self.logger.info(f"  Timeout: {timeout}s" if timeout else "  Timeout: none")
        self.logger.info(f"  Output: {output_path}")
        if parameters:
            self.logger.info(f"  Parameters: {list(parameters.keys())}")

        run_stop = _RunStop()
        try:
            # Execute Papermill in thread pool
            loop = asyncio.get_event_loop()
            result = await loop.run_in_executor(
                self._executor,
                self._execute_papermill_sync,
                input_path,
                output_path,
                parameters,
                kernel,
                timeout,
                metrics,
                relative_paths,
                log_output,
                run_stop,
            )

            return result

        except asyncio.CancelledError:
            # The thread does not see the cancellation: without this the kernel
            # runs on, and holds one of the two threads of the pool (#6113).
            run_stop.stop("Execution cancelled by the caller")
            self.logger.warning(f"Run cancelled, kernel stopped: {input_path}")
            raise

        except Exception as e:
            metrics.end_time = datetime.now()
            metrics.execution_time_seconds = (
                metrics.end_time - metrics.start_time
            ).total_seconds()

            error_msg = run_stop.reason or f"Execution failed: {str(e)}"
            self.logger.error(error_msg)

            return ExecutionResult(
                success=False,
                input_path=input_path,
                output_path=output_path,
                metrics=metrics,
                errors=[error_msg],
            )

    def _execute_papermill_sync(
        self,
        input_path: str,
        output_path: str,
        parameters: Optional[Dict[str, Any]],
        kernel: str,
        timeout: Optional[int],
        metrics: ExecutionMetrics,
        relative_paths: bool = True,
        log_output: bool = True,
        run_stop: Optional[_RunStop] = None,
    ) -> ExecutionResult:
        """
        Synchronous Papermill execution avec injection d'environnement .NET.

        SOLUTION D?FINITIVE SDDD : Resolution du probleme heritage d'environnement
        insuffisant du processus MCP parent vers le kernel .NET enfant.
        """

        # papermill runs INSIDE notebook_dir (safe_working_directory below), so a
        # relative output_path would be written under notebook_dir while the
        # read-back and the normalization below run under the caller's cwd --
        # a silent no-op, or a rewrite of an unrelated sibling file. Pin it
        # once, against the cwd it was given in, before any chdir.
        output_path = os.path.abspath(output_path)

        run_stop = run_stop or _RunStop()
        limit = None
        if timeout:
            limit = threading.Timer(
                timeout,
                run_stop.stop,
                [
                    f"Execution stopped: the run passed its timeout of {timeout} s. "
                    f"The cells already run are in {output_path}"
                ],
            )
            limit.daemon = True
            limit.start()

        try:
            # CORRECTION BUG CRITIQUE : Context manager robuste pour working directory
            notebook_dir = os.path.dirname(os.path.abspath(input_path))

            self.logger.info(f"🔧 Working directory: {notebook_dir}")

            # Configure Papermill parameters
            pm_kwargs = {
                "input_path": input_path,
                "output_path": output_path,
                "parameters": parameters or {},
                "kernel_name": kernel,
                "progress_bar": False,  # Disable for MCP server
                "log_output": log_output,
                # Not "request_timeout": the engine accepts any keyword and drops
                # the ones it does not know, so that limit never existed (#6113).
                "timeout_func": run_stop.before_cell,
                "kernel_manager_class": run_stop.manager_class,
                "store_widget_state": True,  # Support ipywidgets for notebook 05
            }

            # Execute with timing + INJECTION D'ENVIRONNEMENT .NET
            start_exec = time.time()

            # Context manager robuste pour working directory (API Papermill nécessite os.chdir)
            from contextlib import contextmanager

            @contextmanager
            def safe_working_directory(target_dir):
                """Context manager thread-safe pour working directory"""
                original_cwd = os.getcwd()
                try:
                    os.chdir(target_dir)
                    self.logger.debug(f"✅ Switched to working directory: {target_dir}")
                    yield target_dir
                except Exception as e:
                    self.logger.error(f"❌ Failed to change working directory: {e}")
                    raise
                finally:
                    try:
                        os.chdir(original_cwd)
                        self.logger.debug(
                            f"🔄 Restored working directory: {original_cwd}"
                        )
                    except Exception as restore_error:
                        self.logger.error(
                            f"⚠️ CRITICAL: Failed to restore working directory: {restore_error}"
                        )

            with safe_working_directory(notebook_dir):
                # Optimisation : Injection .NET seulement si nécessaire ou si kernel inconnu
                is_dotnet_kernel = kernel and (
                    ".net" in kernel.lower()
                    or "csharp" in kernel.lower()
                    or "fsharp" in kernel.lower()
                    or "powershell" in kernel.lower()
                )

                if is_dotnet_kernel:
                    self.logger.info(
                        f"🚀 .NET Kernel detected ({kernel}): Injecting .NET environment..."
                    )
                    # SOLUTION DÉFINITIVE : Injection d'environnement .NET pour kernel
                    # Resout l'erreur "Value cannot be null. (Parameter 'path1')"
                    with inject_dotnet_environment() as injected_vars:
                        if injected_vars:
                            self.logger.info(
                                f".NET environment injected: {len(injected_vars)} variables"
                            )
                            # Log des variables critiques pour debug
                            critical_vars = [
                                "DOTNET_ROOT",
                                "MSBuildSDKsPath",
                                "NUGET_PACKAGES",
                            ]
                            for var in critical_vars:
                                if var in injected_vars:
                                    self.logger.debug(
                                        f"  [OK] {var}={injected_vars[var]}"
                                    )
                        else:
                            self.logger.warning(
                                "WARNING: No .NET environment variables injected"
                            )

                        # Execution Papermill avec environnement .NET enrichi
                        result_nb = pm.execute_notebook(**pm_kwargs)
                else:
                    self.logger.info(
                        f"🐍 Python/Other Kernel detected ({kernel}): Skipping .NET injection optimization"
                    )
                    # Execution standard sans overhead .NET
                    result_nb = pm.execute_notebook(**pm_kwargs)

            end_exec = time.time()

            # Calculate metrics
            metrics.end_time = datetime.now()
            metrics.execution_time_seconds = end_exec - start_exec

            # Extract metrics from result notebook
            if result_nb and hasattr(result_nb, "cells"):
                metrics.total_cells = len(result_nb.cells)
                metrics.executed_cells = sum(
                    1
                    for cell in result_nb.cells
                    if cell.cell_type == "code"
                    and hasattr(cell, "execution_count")
                    and cell.execution_count is not None
                )
                metrics.failed_cells = sum(
                    1
                    for cell in result_nb.cells
                    if cell.cell_type == "code"
                    and hasattr(cell, "outputs")
                    and any(
                        output.get("output_type") == "error" for output in cell.outputs
                    )
                )

            if metrics.execution_time_seconds > 0:
                metrics.cells_per_second = (
                    metrics.total_cells / metrics.execution_time_seconds
                )

            # papermill wrote output_path in text mode (newline= unset): on
            # Windows that means a CR per line. normalize_newlines answers
            # b"\r" in the bytes, so the read below would translate it anyway --
            # but the file on disk would keep the CR. The finally does it.
            # (see the finally clause: every exit path, not just this one)

            # Read output content for potential return
            output_content = None
            if os.path.exists(output_path):
                try:
                    with open(output_path, "r", encoding="utf-8") as f:
                        output_content = f.read()
                except Exception as e:
                    self.logger.warning(f"Failed to read output content: {e}")

            self.logger.info(
                f"Execution successful in {metrics.execution_time_seconds:.2f}s"
            )
            self.logger.info(f"Performance: {metrics.cells_per_second:.2f} cells/s")

            return ExecutionResult(
                success=True,
                input_path=input_path,
                output_path=output_path,
                metrics=metrics,
                output_content=output_content,
            )

        except PapermillExecutionError as e:
            metrics.end_time = datetime.now()
            metrics.execution_time_seconds = (
                metrics.end_time - metrics.start_time
            ).total_seconds()

            # papermill writes output_path before it raises: a failed run
            # leaves its partial notebook with the same CRLF line endings.
            # Normalized by the finally below, which also covers this case.

            # Extract educational error context
            error_details = self._extract_error_context(e)

            return ExecutionResult(
                success=False,
                input_path=input_path,
                output_path=output_path,
                metrics=metrics,
                errors=[f"Papermill execution error: {str(e)}"] + error_details,
            )

        finally:
            if limit is not None:
                limit.cancel()
            # Every exit path, not the two we happened to think of: a stopped
            # run raises DeadKernelError, which papermill does NOT wrap in
            # PapermillExecutionError, after its engine saved the partial
            # notebook -- that one reached the outer except Exception of
            # execute_notebook with no normalization at all. The helper is
            # idempotent and best effort, so a third call site costs nothing.
            # Path normalisation runs first: nbformat.write also rewrites the
            # file, so the newline normaliser below must be the last writer.
            if relative_paths:
                normalize_papermill_metadata_paths(output_path)
            self._normalize_output_newlines(output_path)

    def _extract_error_context(self, error: PapermillExecutionError) -> List[str]:
        """Extract meaningful error context for MCP responses."""
        context = []
        error_str = str(error).lower()

        # Common error patterns
        if "modulenotfounderror" in error_str:
            context.append(
                "Suggestion: Check that required Python packages are installed"
            )
        elif "filenotfounderror" in error_str:
            context.append("Suggestion: Verify file paths in the notebook")
        elif "timeout" in error_str:
            context.append("Suggestion: Notebook execution exceeded timeout. Consider:")
            context.append("  - Increasing timeout with timeout parameter")
            context.append("  - Optimizing slow operations in notebook cells")
        elif "kernel" in error_str:
            context.append("Suggestion: Check kernel configuration and availability")
        elif "memory" in error_str:
            context.append(
                "Suggestion: Reduce memory usage or increase available memory"
            )

        return context

    def _normalize_output_newlines(self, output_path: str) -> None:
        """Best effort: line endings must never turn a run into a failure.

        papermill writes output_path itself, in text mode without newline=
        (its LocalHandler.write), so on Windows every line of the executed
        notebook -- the one with the cell outputs, the one a course keeps in
        git -- comes back with a CR. FileUtils.normalize_newlines rewrites the
        bytes; it answers False when there is nothing to do or no output.
        """
        try:
            if FileUtils.normalize_newlines(output_path):
                self.logger.info(f"Output notebook normalized to LF: {output_path}")
        except Exception as e:  # noqa: BLE001 -- the promise is literal
            # Not just OSError: normalize_newlines reads the whole file, and a
            # MemoryError (or a ValueError on an odd path) is not an OSError.
            # "line endings never fail a run" has to hold for those too.
            self.logger.warning(
                f"Could not normalize line endings of {output_path}: {e}"
            )

    async def list_available_kernels(self) -> Dict[str, Dict[str, Any]]:
        """
        List all available kernels asynchronously.

        Returns:
            Dict mapping kernel names to their specifications
        """
        loop = asyncio.get_event_loop()
        return await loop.run_in_executor(self._executor, self._get_available_kernels)

    def close(self):
        """Clean up resources."""
        self._executor.shutdown(wait=True)
        self.logger.info("PapermillExecutor closed")


# Singleton instance for the MCP server
_papermill_executor: Optional[PapermillExecutor] = None


def get_papermill_executor() -> PapermillExecutor:
    """Get the global PapermillExecutor instance."""
    global _papermill_executor
    if _papermill_executor is None:
        _papermill_executor = PapermillExecutor()
    return _papermill_executor


def close_papermill_executor():
    """Close the global PapermillExecutor instance."""
    global _papermill_executor
    if _papermill_executor is not None:
        _papermill_executor.close()
        _papermill_executor = None  # Force reload
