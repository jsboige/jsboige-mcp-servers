"""
MCP tools for advanced execution operations.

Defines advanced execution tools including Papermill execution,
Jupyter server management, and debugging utilities.
"""

import logging
import time
from pathlib import Path
from typing import Any, Dict, List, Optional

from mcp.server.fastmcp import FastMCP
from pydantic import BaseModel, Field

from ..services.notebook_service import NotebookService
from ..services.kernel_service import KernelService
from ..config import MCPConfig

logger = logging.getLogger(__name__)

# Global service instances
_notebook_service: Optional[NotebookService] = None
_kernel_service: Optional[KernelService] = None


def initialize_execution_tools(
    config: MCPConfig,
    kernel_service: Optional[KernelService] = None,
) -> tuple[NotebookService, KernelService]:
    """Initialize services for execution tools.

    #4716: when the caller already holds the server's kernel service (the one
    built by initialize_kernel_tools), it MUST pass it here. Each KernelService
    builds its own JupyterManager, and the active-kernel registry
    (JupyterManager._active_kernels) is a per-instance dict — a second service
    makes every kernel started via manage_kernel invisible to
    execute_notebook_cell / get_kernel_status / cleanup_all_kernels ("Kernel
    not found" while list_kernels sees it). The default stays for standalone
    callers and tests that exercise this module alone.
    """
    global _notebook_service, _kernel_service
    _notebook_service = NotebookService(config)
    _kernel_service = kernel_service if kernel_service is not None else KernelService(config)
    return _notebook_service, _kernel_service


def get_services() -> tuple[NotebookService, KernelService]:
    """Get the service instances."""
    if _notebook_service is None or _kernel_service is None:
        raise RuntimeError("Execution services not initialized")
    return _notebook_service, _kernel_service


# Input models for tools
class ExecuteNotebookPapermillInput(BaseModel):
    """Input model for execute_notebook_papermill tool."""

    input_path: str = Field(description="Chemin du notebook d'entree")
    output_path: Optional[str] = Field(
        default=None, description="Chemin du notebook de sortie (optionnel)"
    )
    parameters: Optional[Dict[str, Any]] = Field(
        default=None, description="Parametres a injecter"
    )
    kernel_name: Optional[str] = Field(
        default=None, description="Nom du kernel a utiliser"
    )


class StartJupyterServerInput(BaseModel):
    """Input model for start_jupyter_server tool."""

    env_path: str = Field(
        description="Chemin vers l'executable jupyter-lab.exe dans l'environnement Conda (ou autre)."
    )


class DebugListRuntimeDirInput(BaseModel):
    """Input model for debug_list_runtime_dir tool."""

    pass


def register_execution_tools(app: FastMCP) -> None:
    """Register all execution tools with the FastMCP app."""

    @app.tool()
    async def execute_notebook(
        input_path: str,
        output_path: Optional[str] = None,
        parameters: Optional[Dict[str, Any]] = None,
        mode: str = "sync",
        kernel_name: Optional[str] = None,
        timeout: Optional[int] = None,
        log_output: bool = True,
        progress_bar: bool = False,
        report_mode: str = "summary",
        relative_paths: bool = True,
    ) -> Dict[str, Any]:
        """
        🆕 OUTIL CONSOLIDÉ - Exécution de notebook avec Papermill.

        Remplace: execute_notebook_papermill, parameterize_notebook,
                  execute_notebook_solution_a, execute_notebook_sync, start_notebook_async

        Args:
            input_path: Chemin du notebook source
            output_path: Chemin du notebook de sortie. MODES (#5337) :
                - output_path == input_path : exécution EN PLACE — les sorties
                  remplacent le notebook d'entrée (mode documenté, utilisé pour
                  construire les carnets du dépôt) ;
                - output_path omis (None) : un fichier séparé
                  <nom>_output_<horodatage>.ipynb est créé à côté de l'entrée ;
                - autre chemin : fichier séparé — la réponse porte in_place=false
                  et un avertissement (warnings) nommant le fichier écrit.
            parameters: Paramètres à injecter dans le notebook (dict clé-valeur)
            mode: Mode d'exécution
                - "sync": Exécution synchrone (bloquant, pour notebooks courts)
                - "async": Exécution asynchrone (non-bloquant, retourne job_id)
            kernel_name: Nom du kernel à utiliser (auto-détecté si None)
            timeout: Limite en secondes pour tout le run (None = illimité). À
                l'échéance le noyau est arrêté ; les cellules déjà exécutées
                restent dans le notebook de sortie
            log_output: Activer logging des outputs pendant exécution
            progress_bar: Afficher barre de progression (mode sync uniquement)
            report_mode: Niveau de détail du rapport
                - "full": Toutes les cellules avec outputs
                - "summary": Statistiques + erreurs
                - "minimal": Status uniquement
            relative_paths: Réécrire metadata.papermill.input_path et
                output_path de Papermill en noms de fichiers (défaut True) pour
                que le carnet exécuté en place ne porte pas le chemin du poste
                (#5337) ; False conserve les chemins absolus de Papermill.

        Returns:
            Mode "sync":
            {
                "status": "success" | "error",
                "mode": "sync",
                "input_path": str,
                "output_path": str,
                "in_place": bool,
                "warnings": [str],
                "execution_time": float,
                "cells_executed": int,
                "cells_succeeded": int,
                "cells_failed": int,
                "parameters_injected": Dict[str, Any],
                "kernel_name": str,
                "report": {...},
                "error": Optional[dict]
            }

            Mode "async":
            {
                "status": "submitted",
                "mode": "async",
                "job_id": str,
                "input_path": str,
                "output_path": str,
                "in_place": bool,
                "warnings": [str],
                "parameters_injected": Dict[str, Any],
                "kernel_name": str,
                "submitted_at": str,
                "estimated_duration": Optional[float],
                "message": "..."
            }
        """
        try:
            logger.info(f"🆕 CONSOLIDATED execute_notebook (mode={mode}): {input_path}")
            notebook_service, _ = get_services()

            result = await notebook_service.execute_notebook_consolidated(
                input_path=input_path,
                output_path=output_path,
                parameters=parameters,
                mode=mode,
                kernel_name=kernel_name,
                timeout=timeout,
                log_output=log_output,
                progress_bar=progress_bar,
                report_mode=report_mode,
                relative_paths=relative_paths,
            )

            logger.info(f"✅ Execute notebook completed (status={result.get('status')})")
            return result

        except Exception as e:
            logger.error(f"❌ Error in execute_notebook {input_path}: {e}")
            return {
                "status": "error",
                "mode": mode,
                "error": str(e),
                "input_path": input_path,
                "output_path": output_path,
            }

    @app.tool()
    async def list_notebook_files(
        directory: str = ".", recursive: bool = False
    ) -> Dict[str, Any]:
        """
        Liste les fichiers notebook dans un repertoire

        Args:
            directory: Repertoire a explorer (defaut: repertoire courant)
            recursive: Recherche recursive (defaut: False)

        Returns:
            Liste des notebooks trouves avec leurs metadonnees
        """
        try:
            logger.info(f"Listing notebooks in: {directory} (recursive={recursive})")
            notebook_service, _ = get_services()

            notebooks = await notebook_service.list_notebooks(directory, recursive)

            result = {
                "directory": directory,
                "recursive": recursive,
                "notebooks": notebooks,
                "count": len(notebooks),
                "success": True,
            }

            logger.info(f"Found {len(notebooks)} notebooks in {directory}")
            return result

        except Exception as e:
            logger.error(f"Error listing notebooks in {directory}: {e}")
            return {"error": str(e), "directory": directory, "success": False}

    @app.tool()
    async def get_notebook_info(path: str) -> Dict[str, Any]:
        """
        Recupere les metadonnees detaillees d'un notebook

        Args:
            path: Chemin du notebook

        Returns:
            Metadonnees completes du notebook
        """
        try:
            logger.info(f"Getting notebook info: {path}")
            notebook_service, _ = get_services()

            metadata = await notebook_service.get_notebook_metadata(path)

            # Add file information
            path_obj = Path(path)
            if path_obj.exists():
                stat = path_obj.stat()
                metadata.update(
                    {
                        "file_path": str(path_obj.absolute()),
                        "file_size": stat.st_size,
                        "last_modified": stat.st_mtime,
                        "exists": True,
                    }
                )
            else:
                metadata.update(
                    {"file_path": str(path_obj.absolute()), "exists": False}
                )

            metadata["success"] = True

            logger.info(f"Successfully retrieved notebook info: {path}")
            return metadata

        except Exception as e:
            logger.error(f"Error getting notebook info {path}: {e}")
            return {"error": str(e), "path": path, "success": False}

    @app.tool()
    async def get_kernel_status(kernel_id: str) -> Dict[str, Any]:
        """
        Recupere le statut detaille d'un kernel

        Args:
            kernel_id: ID du kernel a verifier

        Returns:
            Statut detaille du kernel
        """
        try:
            logger.info(f"Getting kernel status: {kernel_id}")
            _, kernel_service = get_services()

            result = await kernel_service.get_kernel_status(kernel_id)

            logger.info(f"Successfully retrieved kernel status: {kernel_id}")
            return result

        except Exception as e:
            logger.error(f"Error getting kernel status {kernel_id}: {e}")
            return {"error": str(e), "kernel_id": kernel_id, "success": False}

    @app.tool()
    async def cleanup_all_kernels() -> Dict[str, Any]:
        """
        Nettoie tous les kernels actifs (arret propre)

        Returns:
            Resultat du nettoyage de tous les kernels
        """
        try:
            logger.info("Cleaning up all kernels")
            _, kernel_service = get_services()

            result = await kernel_service.cleanup_kernels()

            logger.info("Successfully cleaned up all kernels")
            return result

        except Exception as e:
            logger.error(f"Error cleaning up kernels: {e}")
            return {"error": str(e), "success": False}

    @app.tool()
    async def start_jupyter_server(env_path: str) -> Dict[str, Any]:
        """
        Demarre un serveur Jupyter Lab et le connecte au MCP.

        Args:
            env_path: Chemin vers l'executable jupyter-lab.exe dans l'environnement Conda (ou autre).

        Returns:
            Information sur le serveur demarre
        """
        try:
            logger.info(f"Starting Jupyter server with env: {env_path}")

            import subprocess
            import asyncio
            from pathlib import Path

            env_path_obj = Path(env_path)
            if not env_path_obj.exists():
                raise FileNotFoundError(f"Jupyter executable not found: {env_path}")

            # Start Jupyter Lab server
            cmd = [str(env_path_obj), "--no-browser", "--ip=127.0.0.1", "--port=8888"]

            # Use asyncio to start the process
            process = await asyncio.create_subprocess_exec(
                *cmd,
                stdin=asyncio.subprocess.DEVNULL,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
            )

            # Give it a moment to start
            await asyncio.sleep(2)

            # Check if process is still running
            if process.returncode is None:
                result = {
                    "status": "started",
                    "env_path": env_path,
                    "process_id": process.pid,
                    "url": "http://127.0.0.1:8888",
                    "success": True,
                }
                logger.info(f"Successfully started Jupyter server (PID: {process.pid})")
            else:
                stderr_output = await process.stderr.read()
                result = {
                    "status": "failed",
                    "env_path": env_path,
                    "error": stderr_output.decode()
                    if stderr_output
                    else "Unknown error",
                    "success": False,
                }
                logger.error("Failed to start Jupyter server")

            return result

        except Exception as e:
            logger.error(f"Error starting Jupyter server: {e}")
            return {"error": str(e), "env_path": env_path, "success": False}

    @app.tool()
    async def stop_jupyter_server() -> Dict[str, Any]:
        """
        Arrete le serveur Jupyter gere par le MCP.

        Returns:
            Resultat de l'arret du serveur
        """
        try:
            logger.info("Stopping Jupyter server")

            # This is a simplified implementation
            # In a real implementation, you'd track the server process
            import subprocess
            import platform

            if platform.system() == "Windows":
                # Kill jupyter-lab processes on Windows
                subprocess.run(
                    ["taskkill", "/f", "/im", "jupyter-lab.exe"],
                    stdin=subprocess.DEVNULL,
                    capture_output=True,
                    check=False,
                )
            else:
                # Kill jupyter-lab processes on Unix-like systems
                subprocess.run(
                    ["pkill", "-f", "jupyter-lab"],
                    stdin=subprocess.DEVNULL,
                    capture_output=True,
                    check=False,
                )

            result = {"status": "stopped", "success": True}

            logger.info("Successfully stopped Jupyter server")
            return result

        except Exception as e:
            logger.error(f"Error stopping Jupyter server: {e}")
            return {"error": str(e), "success": False}

    @app.tool()
    async def debug_list_runtime_dir() -> Dict[str, Any]:
        """
        DEBUG: Lists files in the Jupyter runtime directory.

        Returns:
            List of files in Jupyter runtime directory for debugging
        """
        try:
            logger.info("Listing Jupyter runtime directory for debugging")

            import jupyter_core.paths
            import os

            runtime_dir = jupyter_core.paths.jupyter_runtime_dir()

            files = []
            if os.path.exists(runtime_dir):
                for item in os.listdir(runtime_dir):
                    item_path = os.path.join(runtime_dir, item)
                    if os.path.isfile(item_path):
                        stat = os.stat(item_path)
                        files.append(
                            {
                                "name": item,
                                "size": stat.st_size,
                                "modified": stat.st_mtime,
                                "is_file": True,
                            }
                        )
                    else:
                        files.append({"name": item, "is_file": False})

            result = {
                "runtime_dir": runtime_dir,
                "exists": os.path.exists(runtime_dir),
                "files": files,
                "file_count": len(files),
                "success": True,
            }

            logger.info(f"Found {len(files)} items in runtime directory")
            return result

        except Exception as e:
            logger.error(f"Error listing runtime directory: {e}")
            return {"error": str(e), "success": False}

    @app.tool()
    async def execute_notebook_cell(
        path: str, cell_index: int, kernel_id: str
    ) -> Dict[str, Any]:
        """
        Execute une cellule specifique d'un notebook sur un kernel

        Args:
            path: Chemin du fichier notebook (.ipynb)
            cell_index: Index de la cellule a executer
            kernel_id: ID du kernel sur lequel executer la cellule

        Returns:
            Resultat de l'execution de la cellule
        """
        try:
            logger.info(f"Executing cell {cell_index} from notebook: {path}")
            _, kernel_service = get_services()

            # #3346: the service parameter is `notebook_path` -- calling with
            # `path=` raised "unexpected keyword argument 'path'" immediately.
            result = await kernel_service.execute_notebook_cell(
                notebook_path=path, cell_index=cell_index, kernel_id=kernel_id
            )

            logger.info(
                f"Successfully executed cell {cell_index} from notebook: {path}"
            )
            return result

        except Exception as e:
            logger.error(f"Error executing cell {cell_index} from notebook {path}: {e}")
            return {
                "error": str(e),
                "path": path,
                "cell_index": cell_index,
                "kernel_id": kernel_id,
                "success": False,
            }

    @app.tool()
    async def get_execution_status() -> Dict[str, Any]:
        """
        Recupere le statut d'execution global du serveur

        Returns:
            Statut global du serveur et des kernels actifs
        """
        try:
            logger.info("Getting global execution status")
            _, kernel_service = get_services()

            kernel_status = await kernel_service.list_kernels()

            result = {
                "status": "active",
                "timestamp": time.time(),
                "kernel_count": len(kernel_status.get("active_kernels", [])),
                "kernels": kernel_status,
                "success": True,
            }

            logger.info("Successfully retrieved global execution status")
            return result

        except Exception as e:
            logger.error(f"Error getting execution status: {e}")
            return {"error": str(e), "success": False}

    # ==================== PHASE 4: ASYNC JOB MANAGEMENT ====================

    @app.tool()
    async def manage_async_job(
        action: str,
        job_id: Optional[str] = None,
        include_logs: bool = False,
        log_tail: Optional[int] = None,
        filter_status: Optional[str] = None,
        cleanup_older_than: Optional[int] = None,
    ) -> Dict[str, Any]:
        """
        🆕 OUTIL CONSOLIDÉ - Gestion des jobs d'exécution asynchrone.

        Remplace: get_execution_status_async, get_job_logs, cancel_job,
                  list_jobs, cleanup_jobs

        Args:
            action: Action à effectuer
                - "status": Obtenir le statut d'un job (requiert job_id)
                - "logs": Obtenir les logs d'un job (requiert job_id)
                - "cancel": Annuler un job en cours (requiert job_id)
                - "list": Lister tous les jobs
                - "cleanup": Nettoyer les jobs terminés
            job_id: ID du job (requis pour status/logs/cancel)
            include_logs: Inclure les logs dans la réponse (action="status")
            log_tail: Nombre de lignes de logs à retourner (action="logs")
            filter_status: Filtrer les jobs par statut (action="list")
            cleanup_older_than: Supprimer jobs terminés il y a plus de N heures (action="cleanup")

        Returns:
            Payload depending on ``action``.

            "status": ``status`` is "queued" while the papermill process has
            not started; ``progress.percent`` is null and ``progress.known``
            false when the progress is not measured (#5364); ``log_state``
            explains an empty log (lines per stream, capture threads,
            ``empty_reason``); ``partial_output_path`` is the partial result
            of an interrupted in-place run; ``archived_partials`` lists the
            abandoned partials of earlier runs on the same notebook that this
            run's start moved into ``.partials-archive/`` next to the
            notebook (never deleted).
            "logs": both streams in arrival order, plus ``log_state``.
            ``total_lines`` counts the lines retained after the log bound;
            the real total is ``total_lines + log_state.dropped_lines``.
        """
        try:
            logger.info(
                f"🆕 CONSOLIDATED manage_async_job (action={action}, job_id={job_id})"
            )
            notebook_service, _ = get_services()

            # Récupérer l'ExecutionManager
            from ..services.notebook_service import get_execution_manager

            exec_manager = get_execution_manager()

            result = await exec_manager.manage_async_job_consolidated(
                action=action,
                job_id=job_id,
                include_logs=include_logs,
                log_tail=log_tail,
                filter_status=filter_status,
                cleanup_older_than=cleanup_older_than,
            )

            logger.info(f"✅ Manage async job completed (action={action})")
            return result

        except Exception as e:
            logger.error(f"❌ Error in manage_async_job (action={action}): {e}")
            return {
                "action": action,
                "error": str(e),
                "error_type": type(e).__name__,
                "job_id": job_id,
            }

    logger.info("Registered execution tools: Consolidated and cleaned up.")
