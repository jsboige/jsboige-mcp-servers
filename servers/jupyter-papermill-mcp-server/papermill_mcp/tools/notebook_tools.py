"""
MCP tools for notebook operations.

Defines all notebook-related MCP tools using FastMCP.
"""

import asyncio
import inspect
import logging
from pathlib import Path
from typing import Any, Dict, Optional

from mcp.server.fastmcp import FastMCP
from pydantic import BaseModel, Field

from ..services.notebook_service import NotebookService
from ..config import MCPConfig

logger = logging.getLogger(__name__)

# Global service instance
_notebook_service: Optional[NotebookService] = None


def initialize_notebook_tools(config: MCPConfig) -> NotebookService:
    """Initialize the notebook service for tools."""
    global _notebook_service
    _notebook_service = NotebookService(config)
    return _notebook_service


def get_notebook_service() -> NotebookService:
    """Get the notebook service instance."""
    if _notebook_service is None:
        raise RuntimeError("Notebook service not initialized")
    return _notebook_service


async def _bounded_file_op(op, op_name: str, timeout: Optional[float] = None):
    """
    #4481: bound every notebook file operation with a transport-level timeout
    and an explicit error payload. Before this, a call stuck below the service
    layer never returned on its own -- the harness burned its whole 900 s MCP
    timeout per attempt with no server-side diagnosis.

    ``op`` is a zero-argument callable (or a plain awaitable for other callers).
    #4481 (W1): the work runs in a worker thread. Every notebook service method
    is an ``async def`` whose body is purely synchronous, so ``wait_for`` around
    the coroutine could never preempt it -- measured: a 1e-6 s budget still
    returned a 400-cell notebook, i.e. the promise bounded nothing. Off the
    event loop the caller gets an explicit ``status: "timeout"`` payload and the
    server stays responsive. A timed-out thread cannot be killed: it finishes in
    the background and its result is dropped.
    """
    budget = timeout or 60.0

    def _run():
        result = op() if callable(op) else op
        if inspect.isawaitable(result):
            # A loop owned by this worker thread drives the service coroutine,
            # off the event loop. Not asyncio.run: under nest_asyncio (main.py)
            # it becomes get_event_loop().run_until_complete(), and once
            # papermill's execute has switched the global policy to
            # WindowsSelectorEventLoopPolicy (papermill/clientwrap.py, win32), a
            # class nest_asyncio never patched, get_event_loop() raises "There
            # is no current event loop in thread 'asyncio_0'" here -- for every
            # file op until the server restarts.
            loop = asyncio.new_event_loop()
            try:
                return loop.run_until_complete(result)
            finally:
                loop.close()
        return result

    try:
        return await asyncio.wait_for(asyncio.to_thread(_run), timeout=budget)
    except asyncio.TimeoutError:
        logger.error(f"{op_name} timed out after {budget}s (file operation)")
        return {
            "error": f"{op_name} timed out after {budget}s",
            "operation": op_name,
            "status": "timeout",
            "success": False,
        }


# Input models for tools
class ReadNotebookInput(BaseModel):
    """Input model for read_notebook tool."""

    path: str = Field(description="Chemin du fichier notebook (.ipynb)")


class WriteNotebookInput(BaseModel):
    """Input model for write_notebook tool."""

    path: str = Field(description="Chemin du fichier notebook (.ipynb)")
    content: Dict[str, Any] = Field(
        description="Contenu du notebook au format nbformat"
    )


class CreateNotebookInput(BaseModel):
    """Input model for create_notebook tool."""

    path: str = Field(description="Chemin du fichier notebook (.ipynb)")
    kernel: str = Field(default="python3", description="Nom du kernel (ex: python3)")


class AddCellInput(BaseModel):
    """Input model for add_cell tool."""

    path: str = Field(description="Chemin du fichier notebook (.ipynb)")
    cell_type: str = Field(
        description="Type de cellule", enum=["code", "markdown", "raw"]
    )
    source: str = Field(description="Contenu de la cellule")
    metadata: Optional[Dict[str, Any]] = Field(
        default=None, description="Metadonnees de la cellule (optionnel)"
    )


class RemoveCellInput(BaseModel):
    """Input model for remove_cell tool."""

    path: str = Field(description="Chemin du fichier notebook (.ipynb)")
    index: int = Field(description="Index de la cellule a supprimer")


class UpdateCellInput(BaseModel):
    """Input model for update_cell tool."""

    path: str = Field(description="Chemin du fichier notebook (.ipynb)")
    index: Optional[int] = Field(
        default=None,
        description="Index de la cellule a modifier (requis si cell_id absent)",
    )
    source: Optional[str] = Field(
        default=None,
        description="Nouveau contenu de la cellule (requis sauf si dry_run)",
    )
    cell_id: Optional[str] = Field(
        default=None,
        description="Id de la cellule a modifier (alternative ou complement de index)",
    )
    dry_run: bool = Field(
        default=False,
        description="Valider l'adressage et renvoyer la cellule visee sans ecrire",
    )


def register_notebook_tools(app: FastMCP) -> None:
    """Register all notebook tools with the FastMCP app."""

    @app.tool()
    async def read_notebook(path: str) -> Dict[str, Any]:
        """
        Lit un notebook Jupyter a partir d'un fichier

        Args:
            path: Chemin du fichier notebook (.ipynb)

        Returns:
            Contenu complet du notebook avec metadonnees
        """
        try:
            logger.info(f"Reading notebook: {path}")
            service = get_notebook_service()
            result = await _bounded_file_op(
                lambda: service.read_notebook(path), "read_notebook"
            )
            logger.info(f"Successfully read notebook: {path}")
            return result
        except Exception as e:
            logger.error(f"Error reading notebook {path}: {e}")
            return {"error": str(e), "path": path, "success": False}

    @app.tool()
    async def write_notebook(path: str, content: Dict[str, Any]) -> Dict[str, Any]:
        """
        ?crit un notebook Jupyter dans un fichier

        Args:
            path: Chemin du fichier notebook (.ipynb)
            content: Contenu du notebook au format nbformat

        Returns:
            Resultat de l'operation d'ecriture
        """
        try:
            logger.info(f"Writing notebook: {path}")
            service = get_notebook_service()
            result = await _bounded_file_op(
                lambda: service.write_notebook(path, content), "write_notebook"
            )
            logger.info(f"Successfully wrote notebook: {path}")
            return result
        except Exception as e:
            logger.error(f"Error writing notebook {path}: {e}")
            return {"error": str(e), "path": path, "success": False}

    @app.tool()
    async def create_notebook(path: str, kernel: str = "python3") -> Dict[str, Any]:
        """
        Cree un nouveau notebook vide

        Args:
            path: Chemin du fichier notebook (.ipynb)
            kernel: Nom du kernel (ex: python3)

        Returns:
            Resultat de la creation du notebook
        """
        try:
            logger.info(f"Creating notebook: {path} with kernel: {kernel}")
            service = get_notebook_service()
            result = await _bounded_file_op(
                lambda: service.create_notebook(path, kernel), "create_notebook"
            )
            logger.info(f"Successfully created notebook: {path}")
            return result
        except Exception as e:
            logger.error(f"Error creating notebook {path}: {e}")
            return {"error": str(e), "path": path, "kernel": kernel, "success": False}

    @app.tool()
    async def add_cell(
        path: str,
        cell_type: str,
        source: str,
        metadata: Optional[Dict[str, Any]] = None,
        index: Optional[int] = None,
        cell_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        """
        Ajoute une cellule a un notebook

        Args:
            path: Chemin du fichier notebook (.ipynb)
            cell_type: Type de cellule
            source: Contenu de la cellule
            metadata: Metadonnees de la cellule (optionnel)
            index: Position d'insertion, 0-based (optionnel, defaut: fin du notebook)
            cell_id: Identifiant stable de la cellule (optionnel, regles nbformat
                4.5+ : 1 a 64 caracteres, lettres, chiffres, '-' et '_'). Quand il est
                donne, la cellule porte CET identifiant au lieu d'un identifiant
                tire au hasard : une ecriture ulterieure adresse la cellule par son
                id et non par sa position. Un identifiant hors regles est REFUSE, et
                un identifiant que le carnet porte deja est REFUSE aussi : nbformat
                reecrirait le doublon a l'ecriture, et l'appelant n'adresserait plus
                la cellule qu'il a creee.

        Returns:
            Resultat de l'ajout de cellule
        """
        try:
            logger.info(f"Adding {cell_type} cell to notebook: {path}")
            service = get_notebook_service()
            result = await _bounded_file_op(
                lambda: service.add_cell(path, cell_type, source, metadata, index, cell_id),
                "add_cell"
            )
            logger.info(f"Successfully added cell to notebook: {path}")
            return result
        except Exception as e:
            logger.error(f"Error adding cell to notebook {path}: {e}")
            return {
                "error": str(e),
                "path": path,
                "cell_type": cell_type,
                "success": False,
            }

    @app.tool()
    async def remove_cell(path: str, index: int) -> Dict[str, Any]:
        """
        Supprime une cellule d'un notebook

        Args:
            path: Chemin du fichier notebook (.ipynb)
            index: Index de la cellule a supprimer

        Returns:
            Resultat de la suppression
        """
        try:
            logger.info(f"Removing cell {index} from notebook: {path}")
            service = get_notebook_service()
            result = await _bounded_file_op(
                lambda: service.remove_cell(path, index), "remove_cell"
            )
            logger.info(f"Successfully removed cell from notebook: {path}")
            return result
        except Exception as e:
            logger.error(f"Error removing cell from notebook {path}: {e}")
            return {"error": str(e), "path": path, "index": index, "success": False}

    @app.tool()
    async def normalize_notebook_newlines(path: str) -> Dict[str, Any]:
        """
        Réécrit un notebook avec des fins de ligne LF, sans rien changer d'autre.

        Un ``update_cell`` recopie à l'octet les cellules non touchées, donc un
        notebook écrit en CRLF garde ses CR d'édition en édition. Cette
        opération réécrit uniquement les fins de ligne (CRLF et CR seuls
        deviennent LF) : cellules, sorties, métadonnées et mise en page sont
        conservées à l'octet près. Le fichier n'est réécrit que s'il contient
        au moins un CR ; un chemin qui n'est pas un notebook ``.ipynb``
        lisible est refusé et laissé intact.

        Args:
            path: Chemin du fichier notebook (.ipynb)

        Returns:
            Résultat de l'opération : ``rewritten`` (le fichier a été réécrit),
            ``cr_before`` et ``cr_after`` (nombre d'octets CR avant et après)

        Examples:
            # Passer un carnet CRLF en LF
            normalize_notebook_newlines("nb.ipynb")
        """
        try:
            logger.info(f"Normalizing line endings of notebook: {path}")
            service = get_notebook_service()
            result = await _bounded_file_op(
                lambda: service.normalize_newlines(path),
                "normalize_notebook_newlines",
            )
            logger.info(f"Successfully normalized line endings of notebook: {path}")
            return result
        except Exception as e:
            logger.error(f"Error normalizing line endings of notebook {path}: {e}")
            return {
                "error": str(e),
                "error_type": type(e).__name__,
                "path": path,
                "success": False,
            }

    @app.tool()
    async def update_cell(
        path: str,
        index: Optional[int] = None,
        source: Optional[str] = None,
        cell_id: Optional[str] = None,
        dry_run: bool = False,
        source_file: Optional[str] = None,
        old_text: Optional[str] = None,
        new_text: Optional[str] = None,
    ) -> Dict[str, Any]:
        """
        Modifie une cellule d'un notebook

        Adressage : `index` et/ou `cell_id`. `cell_id` est immunise contre un
        decalage d'index (insertion ou suppression survenue entre deux appels).
        Si les deux sont fournis, ils doivent designer la meme cellule.

        Nouveau contenu : UN des trois. `source` : le texte entier. Pour une
        grande cellule, que l'appelant couperait en la recopiant :
        `source_file`, un fichier qui contient le texte entier, ou `old_text`
        avec `new_text`, un seul passage a remplacer.

        Le resultat renvoie la cellule reellement visee : `index`, `id` et
        `previous_source` (borne a 4000 caracteres, au-dela
        `previous_source_truncated` vaut True), avec les empreintes
        `previous_sha256` et `new_sha256` de la source complete avant et apres
        l'ecriture, et les longueurs `previous_length` et `new_length`.
        Un appelant qui garde une carte d'index peut ainsi
        prouver ce qu'il a ecrase au lieu de le perdre silencieusement.

        Args:
            path: Chemin du fichier notebook (.ipynb)
            index: Index de la cellule a modifier (requis si cell_id absent)
            source: Nouveau contenu entier de la cellule
            cell_id: Id de la cellule a modifier (alternative ou complement de index)
            dry_run: Valider l'adressage et le nouveau contenu sans ecrire
            source_file: Chemin d'un fichier texte UTF-8 qui contient le nouveau
                contenu entier (fins de ligne lues comme LF)
            old_text: Passage a remplacer ; refuse s'il n'est pas trouve
                exactement une fois dans la cellule
            new_text: Texte mis a la place de old_text (vide = supprimer le passage)

        Returns:
            Resultat de la modification, avec echo de la cellule visee
        """
        try:
            logger.info(
                f"Updating cell (index={index}, cell_id={cell_id}, "
                f"dry_run={dry_run}) in notebook: {path}"
            )
            service = get_notebook_service()
            result = await _bounded_file_op(
                lambda: service.update_cell(
                    path, index, source, cell_id=cell_id, dry_run=dry_run,
                    source_file=source_file, old_text=old_text, new_text=new_text,
                ),
                "update_cell",
            )
            logger.info(f"Successfully updated cell in notebook: {path}")
            return result
        except Exception as e:
            logger.error(f"Error updating cell in notebook {path}: {e}")
            return {
                "error": str(e),
                "path": path,
                "index": index,
                "cell_id": cell_id,
                "success": False,
            }

    @app.tool()
    async def read_cells(
        path: str,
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
            path: Chemin du fichier notebook (.ipynb)
            mode: Mode de lecture
                - "single": Une seule cellule (requiert index)
                - "range": Plage de cellules (requiert start_index, end_index optionnel)
                - "list": Liste avec preview de toutes les cellules (défaut).
                  Chaque cellule code porte "has_outputs": le FICHIER contient des
                  sorties pour cette cellule (les sorties ne sont pas renvoyées)
                - "all": Toutes les cellules complètes
            index: Index de la cellule pour mode="single" (0-based)
            start_index: Index de début pour mode="range" (0-based, inclus)
            end_index: Index de fin pour mode="range" (0-based, inclus, None = jusqu'à la fin)
            include_preview: Inclure preview dans mode="list" (défaut: True)
            preview_length: Longueur du preview (défaut: 100 caractères)

        Returns:
            Dictionary with cells data based on mode

        Examples:
            # Lire cellule 5
            read_cells("nb.ipynb", mode="single", index=5)

            # Lire cellules 10-20
            read_cells("nb.ipynb", mode="range", start_index=10, end_index=20)

            # Lire cellules 10 jusqu'à la fin
            read_cells("nb.ipynb", mode="range", start_index=10)

            # Liste avec preview (défaut)
            read_cells("nb.ipynb")

            # Toutes les cellules complètes
            read_cells("nb.ipynb", mode="all")
        """
        try:
            logger.info(f"Reading cells from notebook (mode={mode}): {path}")
            service = get_notebook_service()
            result = await _bounded_file_op(
                lambda: service.read_cells(
                    path=path,
                    mode=mode,
                    index=index,
                    start_index=start_index,
                    end_index=end_index,
                    include_preview=include_preview,
                    preview_length=preview_length,
                ),
                "read_cells",
            )
            logger.info(f"Successfully read cells from notebook: {path}")
            return result
        except Exception as e:
            logger.error(f"Error reading cells from notebook {path}: {e}")
            return {
                "error": str(e),
                "error_type": type(e).__name__,
                "path": path,
                "mode": mode,
                "success": False,
            }

    @app.tool()
    async def normalize_papermill_paths(path: str) -> Dict[str, Any]:
        """
        Réduit les chemins Papermill d'un notebook au nom du fichier.

        Papermill écrit dans ``metadata.papermill.input_path`` et
        ``metadata.papermill.output_path`` les chemins absolus de la machine
        qui l'a exécuté. Cette opération remplace chacun par le nom du fichier,
        et rien d'autre : les cellules, les sorties (base64 compris), les ``id``
        de cellules et les fins de ligne du fichier sont réécrits à l'octet
        près. Le fichier n'est réécrit que si au moins une valeur change.

        Args:
            path: Chemin du fichier notebook (.ipynb)

        Returns:
            Dictionary with ``changed`` (le fichier a été réécrit),
            ``normalized`` (clé -> nouveau nom de fichier), ``skipped`` (clé ->
            raison de ne pas y toucher) et ``reason`` quand rien n'a été réécrit

        Examples:
            # Réduire les deux chemins au nom du fichier
            normalize_papermill_paths("nb.ipynb")
        """
        try:
            logger.info(f"Normalizing papermill paths in notebook: {path}")
            service = get_notebook_service()
            result = await _bounded_file_op(
                lambda: service.normalize_papermill_paths(path),
                "normalize_papermill_paths",
            )
            logger.info(f"Successfully normalized papermill paths in notebook: {path}")
            return result
        except Exception as e:
            logger.error(
                f"Error normalizing papermill paths in notebook {path}: {e}"
            )
            return {
                "error": str(e),
                "error_type": type(e).__name__,
                "path": path,
                "success": False,
            }

    @app.tool()
    async def set_notebook_kernelspec(
        path: str,
        name: str,
        display_name: Optional[str] = None,
        language: Optional[str] = None,
        dry_run: bool = False,
    ) -> Dict[str, Any]:
        """
        Remplace le bloc metadata.kernelspec d'un notebook, et rien d'autre.

        Le bloc devient exactement ``display_name``, ``language`` et ``name``
        (comme ``create_notebook`` l'écrit) : un nom de kernel propre au siège
        ou une clé ajoutée par le siège ne survit pas. ``display_name`` et
        ``language`` omis sont gardés du bloc remplacé s'il nomme le même
        kernel, et déduits de ``name`` sinon. Un notebook sans bloc
        ``kernelspec`` en reçoit un, en tête de ``metadata``. Les cellules,
        les sorties (base64 compris), les ``id`` de cellules, les autres
        métadonnées et les fins de ligne sont réécrits à l'octet près. Le
        fichier n'est réécrit que si le bloc diffère de celui demandé.

        Args:
            path: Chemin du fichier notebook (.ipynb)
            name: Nom du kernel (``jupyter kernelspec list``), par exemple python3
            display_name: Nom affiché du kernel (optionnel : gardé ou déduit)
            language: Langage du kernel (optionnel : gardé ou déduit)
            dry_run: Rendre le bloc avant et après, sans rien écrire

        Returns:
            Dictionary with ``changed`` (le fichier a été réécrit),
            ``would_change`` (un appel sans dry_run le réécrit), ``created``
            (le bloc était absent : il est ajouté, ou le serait sans dry_run),
            ``dry_run``, ``before`` et ``after`` (le bloc avant et après),
            ``reason`` (pourquoi rien n'est réécrit : ``already this kernelspec``)

        Examples:
            # Rendre un carnet portable : kernel python3
            set_notebook_kernelspec("nb.ipynb", name="python3")

            # Voir le changement sans écrire
            set_notebook_kernelspec("nb.ipynb", name="python3", dry_run=True)
        """
        try:
            logger.info(f"Setting kernelspec in notebook: {path}")
            service = get_notebook_service()
            result = await _bounded_file_op(
                lambda: service.set_kernelspec(
                    path,
                    name,
                    display_name=display_name,
                    language=language,
                    dry_run=dry_run,
                ),
                "set_notebook_kernelspec",
            )
            logger.info(f"Successfully set kernelspec in notebook: {path}")
            return result
        except Exception as e:
            logger.error(f"Error setting kernelspec in notebook {path}: {e}")
            return {
                "error": str(e),
                "error_type": type(e).__name__,
                "path": path,
                "success": False,
            }

    @app.tool()
    async def set_notebook_coursia_id(
        path: str,
        id: str,
        dry_run: bool = False,
    ) -> Dict[str, Any]:
        """
        Remplace le seul membre metadata.coursia.id d'un notebook, et rien d'autre.

        Le membre devient exactement ``id``. Un bloc ``metadata.coursia`` sans
        ``id`` en reçoit un en tête ; un notebook sans bloc ``metadata.coursia``
        en reçoit un, tenant seulement ``id``, en tête de ``metadata`` -- les
        deux formes que frappe ``notebook_ids.py`` (CoursIA), qui tire
        ``nb-`` suivi de dix chiffres hexadécimaux ; l'identifiant ne se tire
        pas ici. Les cellules, les sorties (base64 compris), les ``id`` de
        cellules, les autres métadonnées et les fins de ligne sont réécrits à
        l'octet près. Une clé de ``metadata`` écrite deux fois avec la même
        valeur perd sa copie en trop (``duplicates_removed``) ; avec deux
        valeurs différentes, l'appel est refusé. Le fichier n'est réécrit que
        s'il y a une copie à retirer ou si le membre diffère.

        Args:
            path: Chemin du fichier notebook (.ipynb)
            id: Valeur de metadata.coursia.id (chaîne non vide, sans blanc)
            dry_run: Rendre le membre avant et après, sans rien écrire

        Returns:
            Dictionary with ``changed`` (le fichier a été réécrit),
            ``would_change`` (un appel sans dry_run le réécrit), ``created``
            (le membre était absent : il est ajouté, ou le serait sans dry_run),
            ``dry_run``, ``before`` et ``after`` (le membre avant et après),
            ``reason`` (pourquoi rien n'est réécrit : ``already this coursia id``)

        Examples:
            # Frapper l'identifiant stable d'un carnet
            set_notebook_coursia_id("nb.ipynb", id="nb-0123456789")

            # Voir le changement sans écrire
            set_notebook_coursia_id("nb.ipynb", id="nb-0123456789", dry_run=True)
        """
        try:
            logger.info(f"Setting coursia id in notebook: {path}")
            service = get_notebook_service()
            result = await _bounded_file_op(
                lambda: service.set_coursia_id(path, id, dry_run=dry_run),
                "set_notebook_coursia_id",
            )
            logger.info(f"Successfully set coursia id in notebook: {path}")
            return result
        except Exception as e:
            logger.error(f"Error setting coursia id in notebook {path}: {e}")
            return {
                "error": str(e),
                "error_type": type(e).__name__,
                "path": path,
                "success": False,
            }

    @app.tool()
    async def set_notebook_metadata(
        path: str,
        set: Dict[str, Any],
        dry_run: bool = False,
    ) -> Dict[str, Any]:
        """
        Écrire des membres de metadata d'un notebook, et rien d'autre.

        Chaque clé de ``set`` est un chemin en points sous ``metadata`` (par
        exemple ``cost`` ou ``papermill.output_path``) : la valeur remplace le
        membre, ``null`` le retire. La valeur s'écrit telle quelle, sans être
        calculée : ``execution_signature`` est celle que donne
        ``check_execution_signature.py`` (CoursIA). Un membre absent s'ajoute en
        tête de son objet, un objet parent absent est créé. Les cellules, les
        sorties (base64 compris), les ``id`` de cellules, les autres
        métadonnées et les fins de ligne sont réécrits à l'octet près ; une clé
        de ``metadata`` écrite deux fois avec la même valeur perd sa copie en
        trop (``duplicates_removed``). Refus sans écriture : ``kernelspec`` et
        ``coursia.id`` (leurs outils propres existent), un ``set`` vide, un
        chemin dont un parent n'est pas un objet. Le fichier n'est réécrit que
        s'il y a une copie à retirer ou si un membre diffère.

        Args:
            path: Chemin du fichier notebook (.ipynb)
            set: Chemin en points sous metadata -> valeur à écrire (null pour retirer)
            dry_run: Rendre les membres avant et après, sans rien écrire

        Returns:
            Dictionary with ``changed`` (le fichier a été réécrit),
            ``would_change`` (un appel sans dry_run le réécrit), ``created``
            (les clés dont le membre était absent : il est ajouté, ou le
            serait sans dry_run), ``dry_run``, ``before`` et ``after`` (par
            clé, le membre avant et après ; ``before`` vaut null pour un
            membre absent), ``reason`` (pourquoi rien n'est réécrit)

        Examples:
            # Les trois membres demandés par CoursIA
            set_notebook_metadata("nb.ipynb", set={
                "cost": {"tokens": 1234},
                "papermill.output_path": "D:/out/analysis.ipynb",
                "execution_signature": "abc123",
            })

            # Retirer un membre
            set_notebook_metadata("nb.ipynb", set={"cost": None})

            # Voir le changement sans écrire
            set_notebook_metadata("nb.ipynb", set={"cost": {"tokens": 1}}, dry_run=True)
        """
        try:
            logger.info(f"Setting metadata in notebook: {path}")
            service = get_notebook_service()
            result = await _bounded_file_op(
                lambda: service.set_notebook_metadata(path, set, dry_run=dry_run),
                "set_notebook_metadata",
            )
            logger.info(f"Successfully set metadata in notebook: {path}")
            return result
        except Exception as e:
            logger.error(f"Error setting metadata in notebook {path}: {e}")
            return {
                "error": str(e),
                "error_type": type(e).__name__,
                "path": path,
                "success": False,
            }

    # ============================================================================
    # DEPRECATED WRAPPERS - Commentés Phase 6c (2025-10-10)
    # Ces wrappers ont été remplacés par les outils consolidés (Phase 1A + 1B).
    # Code conservé pour référence historique et possibilité de rollback.
    # NE PAS DÉCOMMENTER sans validation architecture.
    # ============================================================================

    # @app.tool()
    # async def read_cell(path: str, index: int) -> Dict[str, Any]:
    #     """
    #     Lit une cellule specifique d'un notebook
    #
    #     ⚠️ DEPRECATED: Use read_cells(path, mode="single", index=...) instead.
    #
    #     Args:
    #         path: Chemin du fichier notebook (.ipynb)
    #         index: Index de la cellule a lire (0-based)
    #
    #     Returns:
    #         Informations detaillees sur la cellule
    #     """
    #     logger.warning("read_cell is deprecated, use read_cells(mode='single', index=...) instead")
    #     try:
    #         logger.info(f"Reading cell {index} from notebook: {path}")
    #         service = get_notebook_service()
    #         result = await service.read_cells(path, mode="single", index=index)
    #         logger.info(f"Successfully read cell {index} from notebook: {path}")
    #         return result
    #     except Exception as e:
    #         logger.error(f"Error reading cell {index} from notebook {path}: {e}")
    #         return {
    #             "error": str(e),
    #             "path": path,
    #             "index": index,
    #             "success": False
    #         }

    # @app.tool()
    # async def read_cells_range(path: str, start_index: int, end_index: Optional[int] = None) -> Dict[str, Any]:
    #     """
    #     Lit une plage de cellules d'un notebook
    #
    #     ⚠️ DEPRECATED: Use read_cells(path, mode="range", start_index=..., end_index=...) instead.
    #
    #     Args:
    #         path: Chemin du fichier notebook (.ipynb)
    #         start_index: Index de debut (0-based, inclus)
    #         end_index: Index de fin (0-based, inclus). Si None, lit jusqu'a la fin
    #
    #     Returns:
    #         Informations sur les cellules dans la plage
    #     """
    #     logger.warning("read_cells_range is deprecated, use read_cells(mode='range', start_index=..., end_index=...) instead")
    #     try:
    #         logger.info(f"Reading cells range {start_index}-{end_index} from notebook: {path}")
    #         service = get_notebook_service()
    #         result = await service.read_cells(path, mode="range", start_index=start_index, end_index=end_index)
    #         logger.info(f"Successfully read cells range from notebook: {path}")
    #         return result
    #     except Exception as e:
    #         logger.error(f"Error reading cells range from notebook {path}: {e}")
    #         return {
    #             "error": str(e),
    #             "path": path,
    #             "start_index": start_index,
    #             "end_index": end_index,
    #             "success": False
    #         }

    # @app.tool()
    # async def list_notebook_cells(path: str) -> Dict[str, Any]:
    #     """
    #     Liste les cellules d'un notebook avec apercu du contenu
    #
    #     ⚠️ DEPRECATED: Use read_cells(path, mode="list") instead.
    #
    #     Args:
    #         path: Chemin du fichier notebook (.ipynb)
    #
    #     Returns:
    #         Liste detaillee des cellules avec preview
    #     """
    #     logger.warning("list_notebook_cells is deprecated, use read_cells(mode='list') instead")
    #     try:
    #         logger.info(f"Listing cells from notebook: {path}")
    #         service = get_notebook_service()
    #         result = await service.read_cells(path, mode="list")
    #         logger.info(f"Successfully listed cells from notebook: {path}")
    #         return result
    #     except Exception as e:
    #         logger.error(f"Error listing cells from notebook {path}: {e}")
    #         return {
    #             "error": str(e),
    #             "path": path,
    #             "success": False
    #         }

    @app.tool()
    async def inspect_notebook(path: str, mode: str = "metadata") -> Dict[str, Any]:
        """
        🆕 OUTIL CONSOLIDÉ - Inspection et validation de notebooks.

        Remplace: get_notebook_metadata, inspect_notebook_outputs, validate_notebook

        Args:
            path: Chemin du fichier notebook (.ipynb)
            mode: Type d'inspection
                - "metadata": Métadonnées du notebook (kernel, language, auteur)
                - "outputs": Analyse des sorties de toutes les cellules code
                - "validate": Validation nbformat + rapport de problèmes
                - "full": Combinaison de metadata + outputs + validate

        Returns:
            Dictionary with inspection results based on mode

        Examples:
            # Métadonnées seulement
            inspect_notebook("nb.ipynb", mode="metadata")

            # Analyse des outputs
            inspect_notebook("nb.ipynb", mode="outputs")

            # Validation du notebook
            inspect_notebook("nb.ipynb", mode="validate")

            # Inspection complète
            inspect_notebook("nb.ipynb", mode="full")
        """
        try:
            logger.info(f"Inspecting notebook (mode={mode}): {path}")
            service = get_notebook_service()
            result = await _bounded_file_op(
                lambda: service.inspect_notebook(path, mode=mode), "inspect_notebook"
            )
            logger.info(f"Successfully inspected notebook: {path}")
            return result
        except Exception as e:
            logger.error(f"Error inspecting notebook {path}: {e}")
            return {
                "error": str(e),
                "error_type": type(e).__name__,
                "path": path,
                "mode": mode,
                "success": False,
            }

    # @app.tool()
    # async def get_notebook_metadata(path: str) -> Dict[str, Any]:
    #     """
    #     Recupere les metadonnees completes d'un notebook
    #
    #     ⚠️ DEPRECATED: Use inspect_notebook(path, mode="metadata") instead.
    #
    #     Args:
    #         path: Chemin du fichier notebook (.ipynb)
    #
    #     Returns:
    #         Metadonnees completes du notebook
    #     """
    #     logger.warning("get_notebook_metadata is deprecated, use inspect_notebook(mode='metadata') instead")
    #     try:
    #         logger.info(f"Getting metadata from notebook: {path}")
    #         service = get_notebook_service()
    #         result = await service.get_notebook_metadata(path)
    #         logger.info(f"Successfully got metadata from notebook: {path}")
    #         return result
    #     except Exception as e:
    #         logger.error(f"Error getting metadata from notebook {path}: {e}")
    #         return {
    #             "error": str(e),
    #             "path": path,
    #             "success": False
    #         }

    # @app.tool()
    # async def inspect_notebook_outputs(path: str) -> Dict[str, Any]:
    #     """
    #     Inspecte les sorties des cellules d'un notebook
    #
    #     ⚠️ DEPRECATED: Use inspect_notebook(path, mode="outputs") instead.
    #
    #     Args:
    #         path: Chemin du fichier notebook (.ipynb)
    #
    #     Returns:
    #         Inspection detaillee des outputs de chaque cellule
    #     """
    #     logger.warning("inspect_notebook_outputs is deprecated, use inspect_notebook(mode='outputs') instead")
    #     try:
    #         logger.info(f"Inspecting outputs from notebook: {path}")
    #         service = get_notebook_service()
    #         result = await service.inspect_notebook_outputs(path)
    #         logger.info(f"Successfully inspected outputs from notebook: {path}")
    #         return result
    #     except Exception as e:
    #         logger.error(f"Error inspecting outputs from notebook {path}: {e}")
    #         return {
    #             "error": str(e),
    #             "path": path,
    #             "success": False
    #         }

    # @app.tool()
    # async def validate_notebook(path: str) -> Dict[str, Any]:
    #     """
    #     Valide la structure d'un notebook Jupyter
    #
    #     ⚠️ DEPRECATED: Use inspect_notebook(path, mode="validate") instead.
    #
    #     Args:
    #         path: Chemin du fichier notebook (.ipynb)
    #
    #     Returns:
    #         Resultat de la validation avec problemes detectes
    #     """
    #     logger.warning("validate_notebook is deprecated, use inspect_notebook(mode='validate') instead")
    #     try:
    #         logger.info(f"Validating notebook: {path}")
    #         service = get_notebook_service()
    #         result = await service.validate_notebook(path)
    #         logger.info(f"Successfully validated notebook: {path}")
    #         return result
    #     except Exception as e:
    #         logger.error(f"Error validating notebook {path}: {e}")
    #         return {
    #             "error": str(e),
    #             "path": path,
    #             "success": False
    #         }

    @app.tool()
    async def system_info() -> Dict[str, Any]:
        """
        Informations systeme rapides et fiables

        Returns:
            Informations detaillees sur le systeme, Python, et Jupyter
        """
        try:
            logger.info("Getting system information")
            service = get_notebook_service()
            result = await service.system_info()
            logger.info("Successfully got system information")
            return result
        except Exception as e:
            logger.error(f"Error getting system information: {e}")
            return {"error": str(e), "success": False}

    logger.info("Registered notebook tools (13 total)")
