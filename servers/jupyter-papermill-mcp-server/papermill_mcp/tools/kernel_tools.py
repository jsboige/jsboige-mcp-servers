"""
MCP tools for kernel operations.

Defines all kernel-related MCP tools using FastMCP.
"""

import asyncio
import logging
from typing import Any, Dict, Optional, Literal

from mcp.server.fastmcp import FastMCP
from ..core.jupyter_manager import DEFAULT_KERNEL_START_TIMEOUT
from ..services.kernel_service import KernelService
from ..config import MCPConfig

logger = logging.getLogger(__name__)

# Global service instance
_kernel_service: Optional[KernelService] = None
_config: Optional[MCPConfig] = None

# Transport cap of manage_kernel (#2206): start can take longer (kernel
# init), the other actions should be fast.
MGMT_START_TIMEOUT = 120.0
MGMT_FAST_TIMEOUT = 30.0
# #5458: the start cap follows the handshake wait resolved for that kernel.
# The historical flat 120 s is the 30 s default wait plus these 90 s, which
# cover the process launch and the bounded failed-start cleanup (tree kill +
# 15 s shutdown). A configured wait of 120 s or more used to be pre-empted by
# the flat cap.
KERNEL_START_CAP_MARGIN = MGMT_START_TIMEOUT - DEFAULT_KERNEL_START_TIMEOUT


def _kernel_mgmt_timeout(action: str, handshake_wait: Optional[float]) -> float:
    """
    Transport cap of manage_kernel for ``action`` (#2206, #5458).

    ``handshake_wait`` is the start wait resolved for the kernel; None (no
    kernel name yet) sizes the cap for the default wait.
    """
    if action != "start":
        return MGMT_FAST_TIMEOUT
    wait = DEFAULT_KERNEL_START_TIMEOUT if handshake_wait is None else handshake_wait
    return max(MGMT_START_TIMEOUT, wait + KERNEL_START_CAP_MARGIN)


def initialize_kernel_tools(
    config: MCPConfig, notebook_crud: Optional[Any] = None
) -> KernelService:
    """Initialize the kernel service for tools.

    #4716 (third defect): pass the server's NotebookCRUDService so the
    kernel output persistence shares its per-path write lock. Standalone
    callers omit it and keep the previous (unserialized) behavior.
    """
    global _kernel_service, _config
    _kernel_service = KernelService(config, notebook_crud=notebook_crud)
    _config = config
    return _kernel_service


def get_kernel_service() -> KernelService:
    """Get the kernel service instance."""
    if _kernel_service is None:
        raise RuntimeError("Kernel service not initialized")
    return _kernel_service


def _transport_hard_timeout(
    mode: str,
    path: Optional[str],
    effective_timeout: int,
    max_timeout: int,
) -> int:
    """
    #3346: transport-level hard timeout for a logical tool call.

    For mode="notebook" the call spans ALL code cells and `effective_timeout` is
    a PER-CELL budget (forwarded to each execute_code). A flat
    effective_timeout + 30 is LOWER than one slow cell's own budget (e.g. 900s
    config default vs 450s transport cap) -- the transport then cancels the
    call mid-cell before any per-cell timeout can fire, which is exactly the
    inversion that leaked .NET kernels on po-2025 (#3346). Bound the transport
    by the sum of the per-cell budgets, clamped to the configured max.
    """
    if mode != "notebook" or not path:
        return effective_timeout + 30
    try:
        from ..utils.file_utils import FileUtils

        nb = FileUtils.read_notebook(path)
        n_code_cells = max(
            1, sum(1 for c in nb.cells if c.cell_type == "code")
        )
        return min(effective_timeout * n_code_cells + 60, max_timeout)
    except Exception as e:
        logger.warning(
            f"#3346 could not count code cells for notebook-mode transport "
            f"timeout ({e}); falling back to flat hard timeout"
        )
        return effective_timeout + 30

def register_kernel_tools(app: FastMCP) -> None:
    """Register all kernel tools with the FastMCP app."""

    @app.tool()
    async def list_kernels() -> Dict[str, Any]:
        """
        Liste les kernels disponibles et actifs

        Returns:
            Information sur les kernels disponibles et actifs
        """
        try:
            logger.info("Listing kernels")
            service = get_kernel_service()
            result = await service.list_kernels()
            logger.info("Successfully listed kernels")
            return result
        except Exception as e:
            logger.error(f"Error listing kernels: {e}")
            return {"error": str(e), "success": False}

    @app.tool()
    async def execute_on_kernel(
        kernel_id: str,
        mode: Literal["code", "notebook", "notebook_cell"],
        code: Optional[str] = None,
        path: Optional[str] = None,
        cell_index: Optional[int] = None,
        timeout: Optional[int] = None,
        persist_error_outputs: bool = False,
    ) -> Dict[str, Any]:
        """
        OUTIL CONSOLIDÉ - Exécution de code sur un kernel avec transport timeout (#2206).

        Remplace: execute_cell, execute_notebook, execute_notebook_cell

        Args:
            kernel_id: ID du kernel sur lequel exécuter
            mode: Type d'exécution
                - "code": Code Python brut (requiert code)
                - "notebook": Toutes les cellules d'un notebook (requiert path)
                - "notebook_cell": Une cellule spécifique (requiert path + cell_index)
            code: Code Python à exécuter (pour mode="code")
            path: Chemin du notebook (pour mode="notebook" | "notebook_cell")
            cell_index: Index de la cellule (pour mode="notebook_cell", 0-based)
            timeout: Timeout en secondes, PAR CELLULE pour mode="notebook"
                (défaut: MCP_JUPYTER_DEFAULT_TIMEOUT, max: MCP_JUPYTER_MAX_TIMEOUT=3600).
                #3346: pour mode="notebook", le timeout transport couvre l'ensemble
                des cellules (somme des budgets par cellule, clampée au max).
            persist_error_outputs: #4817 suivi — opt-in EXPLICITE pour persister
                les outputs d'erreur d'une cellule qui raise dans le .ipynb
                (comportement pré-#4817). Pour les copies scratch dont c'est le
                but (boucle de réparation nb_coder, vllm#471) ; défaut False :
                une cellule qui raise ne mute jamais le notebook source.

        Returns:
            Execution result dict with status, outputs, and timing info.

        Validation:
            - mode="code" → code requis
            - mode="notebook" → path requis
            - mode="notebook_cell" → path + cell_index requis
        """
        try:
            logger.info(f"Executing on kernel {kernel_id} in mode: {mode}")
            service = get_kernel_service()

            # Resolve timeout from config defaults (#2206)
            default_timeout = _config.papermill.transport_default_timeout if _config else 30
            max_timeout = _config.papermill.transport_max_timeout if _config else 3600

            effective_timeout = timeout if timeout is not None else default_timeout
            if effective_timeout > max_timeout:
                logger.warning(
                    f"Requested timeout {effective_timeout}s exceeds max {max_timeout}s, clamping"
                )
                effective_timeout = max_timeout

            # Hard timeout at MCP transport level — always enforced (#2206).
            # #3346: proportional for notebook mode (see _transport_hard_timeout).
            hard_timeout = _transport_hard_timeout(
                mode, path, effective_timeout, max_timeout
            )

            async def _execute():
                return await service.execute_on_kernel_consolidated(
                    kernel_id=kernel_id,
                    mode=mode,
                    code=code,
                    path=path,
                    cell_index=cell_index,
                    timeout=effective_timeout,
                    persist_error_outputs=persist_error_outputs,
                )

            result = await asyncio.wait_for(_execute(), timeout=hard_timeout)

            logger.info(f"Successfully executed on kernel {kernel_id} in mode: {mode}")
            return result
        except asyncio.TimeoutError:
            logger.error(
                f"execute_on_kernel timed out (hard limit {hard_timeout}s) "
                f"on kernel {kernel_id} in mode: {mode}"
            )
            # #3346: the inner execute_code finalizer ran during the cancellation
            # (interrupt, then force-stop if non-cooperative). Report the
            # post-cleanup kernel state so the caller knows where it stands:
            # None = deregistered (kernel stopped), a dict = registered state.
            kernel_state = None
            try:
                kernel_state = service.jupyter_manager.get_kernel_info(kernel_id)
            except Exception:
                pass
            return {
                "error": f"Execution timed out (hard limit {hard_timeout}s, kernel timeout {effective_timeout}s)",
                "kernel_id": kernel_id,
                "mode": mode,
                "status": "timeout",
                "success": False,
                "kernel_state": kernel_state,
                "cleanup": (
                    "kernel stopped and deregistered"
                    if kernel_state is None
                    else f"kernel left in state '{kernel_state.get('status')}' "
                    f"(see recovery hint in its status)"
                ),
            }
        except Exception as e:
            logger.error(f"Error executing on kernel {kernel_id} in mode {mode}: {e}")
            return {
                "error": str(e),
                "kernel_id": kernel_id,
                "mode": mode,
                "success": False,
            }

    @app.tool()
    async def manage_kernel(
        action: Literal["start", "stop", "interrupt", "restart"],
        kernel_name: Optional[str] = None,
        kernel_id: Optional[str] = None,
        working_dir: Optional[str] = None,
    ) -> Dict[str, Any]:
        """
        🆕 OUTIL CONSOLIDÉ - Gestion du cycle de vie des kernels Jupyter.

        Remplace: start_kernel, stop_kernel, interrupt_kernel, restart_kernel

        Args:
            action: Action à effectuer sur le kernel
                - "start": Démarrer un nouveau kernel
                - "stop": Arrêter un kernel existant
                - "interrupt": Interrompre l'exécution d'un kernel
                - "restart": Redémarrer un kernel existant
            kernel_name: Nom du kernel à démarrer (requis pour action="start")
            kernel_id: ID du kernel (requis pour stop/interrupt/restart)
            working_dir: Répertoire de travail (optionnel, pour action="start")

        Returns:
            Action "start":
            {
                "action": "start",
                "kernel_id": str,
                "kernel_name": str,
                "status": "started",
                "working_dir": Optional[str],
                "connection_info": dict,
                "started_at": str,  # ISO 8601
                "success": bool
            }

            Action "stop":
            {
                "action": "stop",
                "kernel_id": str,
                "status": "stopped",
                "message": str,
                "stopped_at": str,
                "success": bool
            }

            Action "interrupt":
            {
                "action": "interrupt",
                "kernel_id": str,
                "status": "interrupted",
                "message": str,
                "interrupted_at": str,
                "success": bool
            }

            Action "restart":
            {
                "action": "restart",
                "kernel_id": str,
                "old_kernel_id": str,
                "status": "restarted",
                "kernel_name": str,
                "message": str,
                "restarted_at": str,
                "success": bool
            }

        Validation:
            - action="start" → kernel_name requis
            - action="stop"|"interrupt"|"restart" → kernel_id requis
            - kernel_id doit exister pour stop/interrupt/restart
        """
        try:
            logger.info(f"Managing kernel with action: {action}")
            service = get_kernel_service()

            # Transport timeout for kernel management ops (#2206). Start can
            # take longer (kernel init), others should be fast. #5458: the
            # start cap follows the handshake wait resolved for that kernel,
            # so a configured wait is never pre-empted by the cap.
            handshake_wait = (
                service.kernel_start_timeout(kernel_name)
                if action == "start" and kernel_name
                else None
            )
            mgmt_timeout = _kernel_mgmt_timeout(action, handshake_wait)

            async def _manage():
                return await service.manage_kernel_consolidated(
                    action=action,
                    kernel_name=kernel_name,
                    kernel_id=kernel_id,
                    working_dir=working_dir,
                )

            result = await asyncio.wait_for(_manage(), timeout=mgmt_timeout)
            logger.info(f"Successfully managed kernel with action: {action}")
            return result
        except asyncio.TimeoutError:
            logger.error(
                f"manage_kernel timed out ({mgmt_timeout:g}s) for action: {action}"
            )
            return {
                "error": f"Kernel management timed out ({mgmt_timeout:g}s)",
                "action": action,
                "kernel_id": kernel_id,
                "status": "timeout",
                "success": False,
            }
        except Exception as e:
            logger.error(f"Error managing kernel with action {action}: {e}")
            return {"error": str(e), "action": action, "success": False}

    @app.tool()
    async def stream_execute(
        kernel_id: str,
        code: str,
        timeout: Optional[int] = None,
    ) -> Dict[str, Any]:
        """
        Start streaming code execution. Returns immediately with execution_id.

        Unlike execute_on_kernel which blocks until completion, this starts
        execution in the background and returns an execution_id for polling
        incremental outputs via stream_outputs.

        Args:
            kernel_id: ID of the kernel to use
            code: Python code to execute
            timeout: Maximum execution time in seconds (défaut: 60, max: 3600)

        Returns:
            {"execution_id": str, "kernel_id": str, "status": "running"}
        """
        try:
            service = get_kernel_service()
            effective_timeout = timeout or 60
            max_timeout = _config.papermill.transport_max_timeout if _config else 3600
            effective_timeout = min(effective_timeout, max_timeout)

            return await service.start_streaming_execution(
                kernel_id=kernel_id,
                code=code,
                timeout=effective_timeout,
            )
        except Exception as e:
            logger.error(f"Error starting streaming execution: {e}")
            return {"error": str(e), "kernel_id": kernel_id, "success": False}

    @app.tool()
    async def stream_outputs(
        execution_id: str,
        cleanup: bool = False,
    ) -> Dict[str, Any]:
        """
        Poll incremental outputs from a streaming execution.

        Call repeatedly to get accumulated outputs as the execution progresses.
        When status != "running", the execution is complete.

        Args:
            execution_id: ID from stream_execute
            cleanup: If true, remove tracking data after fetching (for completed executions)

        Returns:
            {
                "execution_id": str,
                "status": "running" | "ok" | "error" | "timeout",
                "outputs": [...],  # incremental output items
                "text_output": str,  # accumulated text
                "started_at": str,
                "completed_at": str | null,
                "execution_time": float | null
            }
        """
        try:
            service = get_kernel_service()
            result = service.get_streaming_output(execution_id)

            if cleanup and result.get("status") not in ("running", None):
                service.cleanup_streaming_execution(execution_id)

            return result
        except Exception as e:
            logger.error(f"Error polling streaming output: {e}")
            return {"error": str(e), "execution_id": execution_id, "success": False}

    logger.info("Registered kernel tools")
