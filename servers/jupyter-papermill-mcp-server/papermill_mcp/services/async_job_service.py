"""
Async Job Service for managing asynchronous notebook execution.

Extracts ExecutionManager from NotebookService to provide better separation
of concerns and independent testing capabilities.
"""

import glob
import logging
import os
import re
import sys
import threading
import uuid
import subprocess
import time
from pathlib import Path
from typing import Dict, List, Optional, Any, Tuple
from datetime import datetime, timedelta, timezone
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from enum import Enum

from ..utils.dotnet_environment import get_dotnet_injector
from ..utils.papermill_meta import normalize_papermill_metadata_paths

logger = logging.getLogger(__name__)

try:
    import psutil
except ImportError:  # pragma: no cover - declared dependency (pyproject)
    psutil = None

# Papermill's own progress bar. papermill creates its tqdm bar with
# ``unit="cell", desc="Executing"`` (papermill/engines.py), so tqdm renders
# ``Executing[ <cell>]:  NN%|bar| n/N [elapsed<remaining,  x.xxcell/s]``
# (tqdm/std.py, format_meter). A bar the notebook itself printed — another
# description, another unit — cannot be attributed to papermill and is not a
# measurement (#5364). With ``text=True`` a carriage return ends the line,
# so readline() surfaces each bar state (#5376); the pattern only matters
# when such a line is captured.
_PAPERMILL_BAR_RE = re.compile(
    r"^\s*Executing\b[^|%]*:\s*(\d{1,3})%\|[^|]*\|\s*(\d+)/(\d+)\s*"
    r"\[[^\]]*(?:cell/s|s/cell)\]"
)

#: Short bounded backoff for the single os.replace that publishes an
#: in-place result (#5364). Windows denies the replace while another process
#: holds the target open (indexer, antivirus, sync client) — a few
#: milliseconds at the end of a long run must not turn success into failure.
#: Total wait stays under two seconds.
_REPLACE_RETRY_DELAYS = (0.1, 0.2, 0.4, 0.8)

#: #5432 -- ``python -m`` puts the working directory first on ``sys.path``, so
#: a file next to the notebook named like a standard-library module
#: (``inspect.py``, ``json.py``...) replaced the real one inside the papermill
#: process itself. This code runs first in the driver and drops that folder
#: from ``sys.path``. It only looks at the entries the start-up put at the head
#: of ``sys.path`` -- the current-directory entry and the entries ``PYTHONPATH``
#: lists -- and stops at the first entry that comes from neither. So the
#: entries of the installation that are not that folder stay: from
#: ``site-packages``, from ``<prefix>\DLLs`` and from the standard library's
#: folder, the driver still starts (measured on Windows, Python 3.11, with
#: the ``PYTHONPATH`` the service sets). The folder of the notebook goes,
#: whatever else it is. On Windows (Python 3.11), a notebook kept in
#: ``<prefix>\DLLs`` with that folder on ``PYTHONPATH``: the raw ``sys.path``
#: holds it once, at the ``PYTHONPATH`` position; the filter removes that
#: entry and ``unicodedata`` is not found any more. The kernel is another
#: process -- it keeps its working directory and its environment, so relative
#: reads and local imports in the notebook work as before. Standard library
#: only (``os`` and ``sys``, both already loaded here), on every supported
#: Python.
DRIVER_PATH_FILTER = (
    "import os, sys; "
    "folder = os.path.realpath(os.getcwd()); "
    "fed = [os.path.realpath(p) "
    "for p in os.environ.get('PYTHONPATH', '').split(os.pathsep) if p]; "
    "limit = next((i for i, p in enumerate(sys.path) "
    "if p and os.path.realpath(p) not in fed), len(sys.path)); "
    "sys.path[:limit] = ["
    "p for p in sys.path[:limit] if p and os.path.realpath(p) != folder]; "
)

#: #5490 -- what the driver says before it imports papermill. Importing
#: papermill loads close to 2 800 modules (measured on Windows, Python 3.11:
#: 4.1 s on a quiet seat), and papermill's first line ("Input Notebook:")
#: only comes once they are. A job that expired with an empty log could not
#: tell an interpreter still importing from an interpreter that runs no
#: Python at all (reported on two seats: 120 s, not one line). Written
#: before the import, the line separates the two in the job's logs: no
#: start line, the interpreter itself did not get that far; a start line
#: and nothing after it, the import did not finish -- or the capture
#: stopped (``capture_threads_alive`` / ``capture_note`` in
#: ``_describe_log_state``). ASCII only, so that the line never fails on an
#: encoding.
DRIVER_START_STAMP = (
    "sys.stderr.write('[papermill-driver] interpreter ' + sys.version.split()[0]"
    " + ' started, importing papermill\\n'); sys.stderr.flush(); "
)

#: #5490 -- the driver's first line, written before the path filter runs.
#: ``DRIVER_START_STAMP`` comes after the filter; when the filter itself
#: never returns (``os.path.realpath`` opens every path of the working
#: folder and of ``sys.path`` -- on a stalled network or cloud volume that
#: call waits without using the CPU), the later line would blame the
#: interpreter. This one is the first statement the ``-c`` program runs, so
#: it imports ``sys`` itself. ASCII only, as for the start line.
DRIVER_UP_STAMP = (
    "import sys; sys.stderr.write('[papermill-driver] interpreter ' + "
    "sys.version.split()[0] + ' up\\n'); sys.stderr.flush(); "
)

#: #5490 -- what the driver says while an import lasts. Four jobs on two
#: seats stopped inside ``import papermill`` with about two seconds of CPU
#: over ten to fifteen minutes: the two lines above name the phase, not the
#: statement. This code runs after the start line. It wraps
#: ``builtins.__import__`` -- one Python call per import statement of the
#: main thread -- and keeps the stack of the statements in progress. A daemon
#: thread looks at it every five seconds and writes one ASCII line to stderr
#: while the stack is not empty: when what it sees has changed, and at least
#: every fifteen seconds. The line names the import statement being run, how
#: long it has been running, and the code running now.
#: What the lines say: a beat that keeps moving, the import goes on; the
#: start line and no beat in five seconds, the main thread kept the
#: interpreter through a call that waits (the beat cannot run), or the line
#: did not reach the capture (``capture_threads_alive``). An import that ends
#: inside a tick leaves no line, and the papermill run itself -- no import
#: statement in progress -- keeps the thread silent.
#: Sent as one line (``exec`` of the text): the program stays a single
#: ``-c`` argument, as the rest of the bootstrap. A raw string: it reads as
#: the interpreter that runs it reads it.
_DRIVER_HEARTBEAT_CODE = r"""
import builtins, sys, threading, time
_beat = {"stack": [], "t0": time.monotonic(), "main": threading.get_ident(),
         "printed": None, "key": None}
_import = builtins.__import__


def _counted_import(name, globals=None, locals=None, fromlist=None, level=0):
    if threading.get_ident() != _beat["main"]:
        return _import(name, globals, locals, fromlist, level)
    _beat["stack"].append((name, time.monotonic()))
    try:
        return _import(name, globals, locals, fromlist, level)
    finally:
        _beat["stack"].pop()


def _where(frame):
    code = frame.f_code
    path = code.co_filename.replace("\\", "/")
    name = code.co_name if code.co_name.startswith("<") else code.co_name + "()"
    return "%s:%d %s" % (path[-48:], frame.f_lineno, name)


def _beat_thread():
    while True:
        time.sleep(5)
        # One slice: the main thread may pop its last entry at any moment,
        # so the stack is never indexed after a separate emptiness check.
        tail = _beat["stack"][-1:]
        if not tail:
            _beat["key"] = None
            continue
        try:
            now = time.monotonic()
            frame = sys._current_frames().get(_beat["main"])
            where = _where(frame) if frame is not None else "no frame"
            key = (tail[0][0], where)
            if key == _beat["key"] and now - _beat["printed"] < 15:
                continue
        except Exception:
            continue
        line = "[papermill-driver] still importing: %s entered %.0f s ago, " \
               "%.0f s after the start line; now %s\n" % (
                   tail[0][0], now - tail[0][1], now - _beat["t0"], where)
        try:
            sys.stderr.write(line.encode("ascii", "replace").decode("ascii"))
            sys.stderr.flush()
        except Exception:
            return
        _beat["key"] = key
        _beat["printed"] = now


builtins.__import__ = _counted_import
try:
    threading.Thread(target=_beat_thread, daemon=True,
                     name="papermill-import-beat").start()
except Exception as error:
    sys.stderr.write("[papermill-driver] import beat unavailable: %s\n"
                     % type(error).__name__)
"""

#: The same text, as one ``-c`` argument (closed by ``; ``, as each part of
#: the bootstrap is).
DRIVER_IMPORT_HEARTBEAT = "exec(" + repr(_DRIVER_HEARTBEAT_CODE) + "); "

#: #5490 -- the beat line, as the capture buffers carry it.
_IMPORT_BEAT_RE = re.compile(
    r"\[papermill-driver\] still importing: (?P<module>\S{1,80}) entered "
    r"(?P<entered>\d+) s ago, (?P<after>\d+) s after the start line; "
    r"now (?P<where>.{1,160})$"
)

#: What the driver runs instead of ``-m papermill``: the up line, the filter,
#: the start line, the import beat, then papermill the way ``-m`` starts it
#: (``alter_sys=True`` sets ``sys.argv[0]`` likewise).
#: ``-P`` needs Python >= 3.11 and leaves ``PYTHONPATH`` alone; ``-I`` also
#: drops the user site and every ``PYTHON*`` variable of the environment built
#: for the job.
DRIVER_BOOTSTRAP = (
    DRIVER_UP_STAMP
    + DRIVER_PATH_FILTER
    + DRIVER_START_STAMP
    + DRIVER_IMPORT_HEARTBEAT
    + (
        "import runpy; runpy.run_module('papermill', run_name='__main__', alter_sys=True)"
    )
)

#: #5490 -- how long each witness started at a stop may take (seconds).
WITNESS_TIMEOUT_S = 5

#: Bornes des journaux d'un job (#5376) : un job très bavard ne fait plus
#: croître la mémoire du serveur sans limite. Les lignes les plus anciennes
#: sont écartées au-delà, et leur nombre est compté — jamais silencieusement.
_DEFAULT_MAX_LOG_LINES = 5000

#: TTL d'un résultat partiel laissé par un run in-place interrompu (#5376).
#: Au-delà, le prochain run sur le même notebook l'archive.
_PARTIAL_OUTPUT_TTL_HOURS = 24

#: Dossier où le balayage range un partiel abandonné (#5376), à côté du
#: notebook cible. Un partiel est la seule copie des sorties d'un run
#: interrompu : on le déplace, on ne le supprime pas.
_PARTIALS_ARCHIVE_DIRNAME = ".partials-archive"


def _as_utc(value: datetime) -> datetime:
    """Lit une date naïve comme UTC (#5376).

    Les jobs de ce service écrivent leurs dates en UTC aware ; les dates
    naïves viennent d'un appelant (état construit à la main, ancien job).
    Comparer naïf et aware lève ``TypeError`` : on normalise d'abord.
    """
    return value if value.tzinfo is not None else value.replace(tzinfo=timezone.utc)


class JobStatus(Enum):
    """États possibles des jobs d'exécution asynchrone."""

    PENDING = "PENDING"
    RUNNING = "RUNNING"
    SUCCEEDED = "SUCCEEDED"
    FAILED = "FAILED"
    CANCELED = "CANCELED"
    TIMEOUT = "TIMEOUT"


@dataclass
class ExecutionJob:
    """Représente un job d'exécution de notebook asynchrone."""

    job_id: str
    input_path: str
    output_path: str
    parameters: Dict[str, Any] = field(default_factory=dict)
    status: JobStatus = JobStatus.PENDING
    started_at: Optional[datetime] = None
    updated_at: Optional[datetime] = None
    ended_at: Optional[datetime] = None
    return_code: Optional[int] = None
    error_message: Optional[str] = None
    process: Optional[subprocess.Popen] = None
    stdout_buffer: List[str] = field(default_factory=list)
    stderr_buffer: List[str] = field(default_factory=list)
    timeout_seconds: Optional[int] = None
    kernel_name: Optional[str] = None
    #: #5337 — chemins relatifs dans metadata.papermill (noms de fichiers).
    relative_paths: bool = True
    # #5364
    #: Relayer les sorties de cellules dans les journaux (papermill --log-output).
    log_output: bool = True
    #: Les deux flux dans leur ordre d'arrivée : (stream, ligne horodatée).
    log_entries: List[Tuple[str, str]] = field(default_factory=list)
    #: Threads de capture stdout/stderr (état de capture visible).
    capture_threads: List[threading.Thread] = field(default_factory=list)
    #: #5490 : ce que le lancement a reçu -- interpréteur résolu, dossier de
    #: travail, pid, arguments (la valeur des paramètres est masquée),
    #: entrée standard, drapeaux de création, nombre de variables
    #: d'environnement (aucune valeur hors ``PYTHONPATH``). Vide pour un job
    #: construit à la main ou antérieur à ce champ.
    launch: Dict[str, Any] = field(default_factory=dict)
    #: #5490 : l'environnement même passé à ``Popen`` (aucune copie), gardé en
    #: mémoire pour lancer les témoins d'un arrêt dans le contexte du job. Ni
    #: lu ni rendu par un statut : il porte des clés. ``None`` pour un job
    #: construit à la main.
    launch_env: Optional[Dict[str, str]] = field(default=None, repr=False, compare=False)
    #: #5490 : un arrêt de ce job est en cours (expiration ou annulation).
    #: Un arrêt peut durer -- le temps des deux témoins, cinq secondes chacun
    #: au plus -- ; pendant ce temps le statut est encore ``RUNNING``. Un
    #: second appelant (une annulation pendant l'expiration) lit ce drapeau au
    #: lieu de publier son propre statut par-dessus le premier.
    terminating: bool = field(default=False, repr=False, compare=False)
    #: #5490 : temps CPU et threads du pilote relevés juste avant son arrêt
    #: (expiration ou annulation) -- un processus bloqué sur une
    #: entrée/sortie attend sans consommer de CPU ; ce relevé le dit. Il
    #: porte aussi les descendants vivants du pilote (``tree``) et, une fois
    #: l'arbre arrêté, deux témoins chronométrés (``witnesses``).
    stop_snapshot: Optional[Dict[str, Any]] = None
    #: Résultat partiel d'un run interrompu quand input == output (None sinon).
    partial_output_path: Optional[str] = None
    #: #5376 (suivi 2) : partiels abandonnés que le balayage au démarrage de CE
    #: run a rangés dans ``.partials-archive/``, à côté du notebook cible.
    archived_partials: List[str] = field(default_factory=list)
    #: Lignes écartées par les bornes de journal (#5376) — visible, jamais tu.
    dropped_log_lines: int = 0
    #: Lignes écartées en tête de chaque flux (#5376) : ``stdout_buffer[0]``
    #: est la ligne absolue ``stdout_dropped_lines`` du flux. Le curseur de
    #: ``get_job_logs`` reste un numéro de ligne absolu quand la borne fait
    #: glisser le tampon.
    stdout_dropped_lines: int = 0
    stderr_dropped_lines: int = 0

    @property
    def duration_seconds(self) -> Optional[float]:
        """Calcule la durée d'exécution en secondes.

        Les deux bornes se lisent dans la même horloge (#5376). Toutes deux
        naïves : ``datetime.now()``, le même ``now`` que celui qui les a
        produites. Une seule naïve : elle est lue comme UTC, convention de ce
        service qui écrit ses propres dates en UTC aware — une date naïve
        LOCALE lue ainsi glisse de l'écart avec UTC (négative en début de job
        à l'est de UTC, ex. −3300 s à UTC+1) ; convention antérieure à #5376,
        gardée telle quelle et attestée par un test. Jamais de comparaison
        naïf/aware telle quelle (``TypeError``).
        """
        if not self.started_at:
            return None

        start = self.started_at
        end = self.ended_at
        if start.tzinfo is None and (end is None or end.tzinfo is None):
            return ((end or datetime.now()) - start).total_seconds()

        end = _as_utc(end) if end is not None else datetime.now(timezone.utc)
        return (end - _as_utc(start)).total_seconds()


class AsyncJobService:
    """
    Service dédié à la gestion des jobs d'exécution asynchrones.

    Anciennement ExecutionManager, renommé pour cohérence avec l'architecture.
    Implémente une architecture job-based qui permet d'exécuter des notebooks
    de longue durée (>60s) sans heurter les timeouts MCP côté client.

    Utilise subprocess.Popen pour capture stdout/stderr non bloquante et
    ThreadPoolExecutor pour gestion thread-safe des jobs multiples.
    """

    def __init__(
        self,
        max_concurrent_jobs: int = 5,
        max_log_lines: int = _DEFAULT_MAX_LOG_LINES,
        partial_output_ttl_hours: float = _PARTIAL_OUTPUT_TTL_HOURS,
    ):
        """
        Initialise le gestionnaire d'exécution.

        Args:
            max_concurrent_jobs: Nombre maximum de jobs simultanés
            max_log_lines: Lignes de journal conservées par flux et dans le
                journal fusionné (#5376) ; au-delà, les plus anciennes sont
                écartées et comptées dans ``dropped_log_lines``.
            partial_output_ttl_hours: Âge au-delà duquel le prochain run sur
                le même notebook archive un ``.partial-*.ipynb`` abandonné
                (#5376).
        """
        if max_log_lines < 1:
            raise ValueError("max_log_lines must be at least 1")
        if partial_output_ttl_hours < 0:
            raise ValueError("partial_output_ttl_hours must not be negative")
        self.jobs: Dict[str, ExecutionJob] = {}
        self.lock = threading.RLock()
        self.executor = ThreadPoolExecutor(max_workers=max_concurrent_jobs)
        self.max_concurrent_jobs = max_concurrent_jobs
        self.max_log_lines = max_log_lines
        self.partial_output_ttl_hours = partial_output_ttl_hours
        logger.info(
            f"AsyncJobService initialized with max {max_concurrent_jobs} concurrent jobs"
        )

    def _generate_job_id(self) -> str:
        """Génère un ID unique pour un job."""
        return str(uuid.uuid4())[:8]

    def _count_running_jobs(self) -> int:
        """Compte les jobs actuellement en cours d'exécution."""
        with self.lock:
            return sum(
                1
                for job in self.jobs.values()
                if job.status in [JobStatus.RUNNING, JobStatus.PENDING]
            )

    def start_notebook_async(
        self,
        input_path: str,
        output_path: Optional[str] = None,
        parameters: Optional[Dict[str, Any]] = None,
        working_dir_override: Optional[str] = None,
        env_overrides: Optional[Dict[str, str]] = None,
        timeout_seconds: Optional[int] = None,
        kernel_name: Optional[str] = None,
        wait_seconds: float = 0,
        log_output: bool = True,
        relative_paths: bool = True,
    ) -> Dict[str, Any]:
        """
        Démarre l'exécution asynchrone d'un notebook.

        Args:
            input_path: Chemin du notebook d'entrée
            output_path: Chemin du notebook de sortie (optionnel)
            parameters: Paramètres à injecter (optionnel)
            working_dir_override: Répertoire de travail personnalisé
            env_overrides: Variables d'environnement supplémentaires
            timeout_seconds: Timeout personnalisé (auto-calculé si None)
            kernel_name: Kernel papermill demandé (None = kernelspec du notebook)
            wait_seconds: Attendre la confirmation de démarrage (0 = immédiat)
            log_output: Relayer les sorties de cellules dans les journaux
                (papermill --log-output, défaut False côté papermill ; #5364)
            relative_paths: Réécrire metadata.papermill.input_path/output_path en
                noms de fichiers (défaut True) au lieu des chemins absolus (#5337)

        Returns:
            Dictionary avec job_id, status, started_at, etc.
        """
        with self.lock:
            # Vérifier la limite de jobs concurrent
            if self._count_running_jobs() >= self.max_concurrent_jobs:
                return {
                    "success": False,
                    "error": f"Too many concurrent jobs ({self.max_concurrent_jobs} max)",
                    "running_jobs": self._count_running_jobs(),
                }

            # Créer le job
            job_id = self._generate_job_id()
            resolved_input_path = str(Path(input_path).resolve())

            if output_path is None:
                timestamp = datetime.now().strftime("%Y%m%d_%H%M%S")
                output_path = str(
                    Path(input_path).parent
                    / f"{Path(input_path).stem}_executed_{timestamp}.ipynb"
                )

            # Calculer timeout optimal si non spécifié
            if timeout_seconds is None:
                timeout_seconds = self._calculate_optimal_timeout(
                    Path(resolved_input_path)
                )

            job = ExecutionJob(
                job_id=job_id,
                input_path=resolved_input_path,
                output_path=str(Path(output_path).resolve()),
                parameters=parameters or {},
                timeout_seconds=timeout_seconds,
                kernel_name=kernel_name,
                log_output=log_output,
                relative_paths=relative_paths,
            )

            self.jobs[job_id] = job
            logger.info(f"Created job {job_id} for notebook: {input_path}")

            # Lancer l'exécution en arrière-plan
            future = self.executor.submit(
                self._execute_job, job, working_dir_override, env_overrides
            )

            # Attendre le démarrage si demandé
            if wait_seconds > 0:
                time.sleep(wait_seconds)
                with self.lock:
                    job = self.jobs[job_id]  # Refresh status

            return {
                "success": True,
                "job_id": job_id,
                "status": job.status.value,
                "started_at": job.started_at.isoformat() if job.started_at else None,
                "notebook": job.input_path,
                "output_path": job.output_path,
                "timeout_seconds": job.timeout_seconds,
            }

    def _execute_job(
        self,
        job: ExecutionJob,
        working_dir_override: Optional[str],
        env_overrides: Optional[Dict[str, str]],
    ) -> None:
        """
        Exécute un job en arrière-plan avec subprocess.Popen.

        Cette méthode s'exécute dans un thread séparé via ThreadPoolExecutor.
        """
        try:
            with self.lock:
                job.status = JobStatus.RUNNING
                # Use UTC aware datetime
                job.started_at = datetime.now(timezone.utc)
                job.updated_at = job.started_at

            logger.info(f"Starting job {job.job_id}: {job.input_path}")

            # Déterminer le répertoire de travail
            if working_dir_override:
                work_dir = Path(working_dir_override)
            else:
                work_dir = Path(job.input_path).parent

            # Construire l'environnement complet
            env = self._build_complete_environment()
            if env_overrides:
                env.update(env_overrides)

            # Interpréteur résolu (MCP_JUPYTER_PYTHON > sys.executable) —
            # remplace le chemin utilisateur hardcodé qui produisait WinError 2
            # sur tout siège sans l'env conda d'origine (rapport po-2028 2026-11-09)
            conda_python = self._resolve_interpreter()
            # #5364 : avec input == output, écrire ailleurs que dans la cible.
            final_output = Path(job.output_path)
            run_output = self._run_output_path(job, final_output)

            # #5432 : le dossier du notebook reste hors du sys.path du pilote ;
            # le répertoire de travail passé à Popen ci-dessous est inchangé.
            cmd = [
                conda_python,
                "-c",
                DRIVER_BOOTSTRAP,
                Path(job.input_path).name,  # Nom relatif dans le répertoire de travail
                run_output.name
                if run_output.parent == work_dir
                else str(run_output),
                "--progress-bar",
            ]

            # Sorties de cellules dans les journaux (#5364) : papermill ne les
            # relaie que sur option (log_output=False par défaut, cli.py).
            if job.log_output:
                cmd.append("--log-output")

            # Kernel demandé (#5261) : sans --kernel, papermill suit le
            # kernelspec du notebook et le paramètre de l'appelant est ignoré.
            if job.kernel_name:
                cmd.extend(["--kernel", job.kernel_name])

            # Ajouter les paramètres si spécifiés
            for key, value in job.parameters.items():
                cmd.extend(["-p", key, str(value)])

            logger.info(f"Job {job.job_id} command: {' '.join(cmd)}")
            logger.info(f"Job {job.job_id} working directory: {work_dir}")

            # Démarrer le processus avec subprocess.Popen pour capture non-bloquante.
            # #5490 : l'entrée standard est fermée. Sans ``stdin``, l'enfant
            # hérite du tube JSON-RPC du serveur, qu'un fil de l'hôte lit en
            # permanence ; sous Windows cette lecture en cours bloque toute
            # opération de l'enfant sur le même tube, dès le démarrage de
            # l'interpréteur ou pendant ``import papermill``, jusqu'au
            # message suivant reçu par l'hôte. Aucun drapeau de création.
            # Les deux sont consignés dans ``job.launch`` ci-dessous.
            process = subprocess.Popen(
                cmd,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                cwd=str(work_dir),
                env=env,
            )

            with self.lock:
                job.process = process
                job.launch_env = env
                job.launch = self._describe_launch(
                    cmd, conda_python, work_dir, process.pid, env
                )
            logger.info(
                f"Job {job.job_id} launched: interpreter={conda_python} "
                f"cwd={work_dir} pid={process.pid} stdin=devnull creationflags=0"
            )

            # Capturer stdout/stderr en continu
            self._capture_output_streams(job)

            # Attendre la fin ou timeout
            try:
                return_code = process.wait(timeout=job.timeout_seconds)

                with self.lock:
                    job.return_code = return_code
                    # Use UTC aware datetime
                    job.ended_at = datetime.now(timezone.utc)
                    job.updated_at = job.ended_at

                    if return_code == 0 and run_output.exists():
                        # #5337 over #5364 : papermill écrit dans run_output ;
                        # normaliser AVANT le remplacement atomique, sinon la
                        # cible garderait les chemins absolus du siège. Quand
                        # input == output le partiel porte un autre nom que la
                        # cible : l'output_path normalisé doit être le nom de
                        # la CIBLE, sinon le carnet committé nomme un fichier
                        # .partial-<job>.ipynb qui n'existe plus. Si la
                        # normalisation échoue, NE PAS remplacer : le partiel
                        # reste à côté (partial_output_path) plutôt que d'être
                        # absorbé par la cible avec son erreur. strict=True :
                        # sans lui la fonction best-effort avale l'échec
                        # d'écriture (qui tronque déjà le partiel) et rend
                        # False — le except ci-dessous serait mort (#5337 revue).
                        if job.relative_paths:
                            try:
                                normalize_papermill_metadata_paths(
                                    run_output,
                                    final_output_name=final_output.name,
                                    strict=True,
                                )
                            except Exception as normalize_error:
                                raise RuntimeError(
                                    f"metadata path normalisation failed for "
                                    f"{run_output} — the partial file is kept "
                                    f"aside, the target was not replaced"
                                ) from normalize_error
                        if run_output != final_output:
                            # Atomic replace, same folder so same volume; the
                            # target is only touched after success. Retried
                            # briefly when Windows denies it because the
                            # target is held open (#5364).
                            self._replace_with_retry(
                                run_output, final_output, job.job_id
                            )
                            job.partial_output_path = None
                        job.status = JobStatus.SUCCEEDED
                        logger.info(
                            f"Job {job.job_id} completed successfully in {job.duration_seconds:.2f}s"
                        )
                    else:
                        job.status = JobStatus.FAILED
                        job.error_message = (
                            f"Process failed with return code {return_code}"
                        )
                        logger.error(
                            f"Job {job.job_id} failed with return code {return_code}"
                        )

            except subprocess.TimeoutExpired:
                logger.warning(
                    f"Job {job.job_id} timed out after {job.timeout_seconds}s"
                )
                self._terminate_job(
                    job,
                    JobStatus.TIMEOUT,
                    f"Execution timed out after {job.timeout_seconds}s",
                )

        except Exception as e:
            logger.error(f"Job {job.job_id} failed with exception: {e}")
            with self.lock:
                job.status = JobStatus.FAILED
                job.error_message = str(e)
                # Use UTC aware datetime
                job.ended_at = datetime.now(timezone.utc)
                job.updated_at = job.ended_at

    def _describe_launch(
        self,
        cmd: List[str],
        interpreter: str,
        work_dir: Path,
        pid: int,
        env: Dict[str, str],
    ) -> Dict[str, Any]:
        """Contexte de lancement du pilote, tel que l'enregistrement du job le porte (#5490).

        Ce que le processus enfant reçoit réellement, pour qu'un journal vide
        se lise depuis l'enregistrement du job : l'interpréteur résolu, le
        dossier de travail (celui du carnet par défaut), le pid, les
        arguments (le code du pilote et la valeur des paramètres sont
        masqués), le nombre de variables d'environnement -- leurs valeurs ne
        sont jamais recopiées, l'environnement porte des clés ; ``PYTHONPATH``
        est gardé, c'est un chemin --, l'entrée standard (fermée, #5490) et
        les drapeaux de création (``Popen`` n'en passe aucun).
        """
        masked: List[str] = []
        index = 0
        while index < len(cmd):
            arg = cmd[index]
            if arg == "-c" and index + 1 < len(cmd):
                masked.extend(["-c", "<DRIVER_BOOTSTRAP>"])
                index += 2
                continue
            if arg == "-p" and index + 2 < len(cmd):
                masked.extend(["-p", cmd[index + 1], "<value>"])
                index += 3
                continue
            masked.append(arg)
            index += 1
        return {
            "interpreter": interpreter,
            "cwd": str(work_dir),
            "pid": pid,
            "argv": masked,
            "stdin": "devnull",
            "creationflags": 0,
            "env_var_count": len(env),
            "pythonpath": env.get("PYTHONPATH"),
            "host_python": sys.version.split()[0],
        }

    def _driver_process(self, job: ExecutionJob) -> Optional[Any]:
        """Le ``psutil.Process`` du pilote d'un job, ouvert une fois avant son arrêt.

        Le relevé (#5490) et la lecture de l'arbre lisent le même objet. ``None``
        quand psutil manque, quand le job n'a pas de processus, ou quand le
        processus a disparu ou refuse la lecture.
        """
        if psutil is None or job.process is None:
            return None
        try:
            return psutil.Process(job.process.pid)
        except (psutil.NoSuchProcess, psutil.AccessDenied):
            return None
        except Exception as e:  # pragma: no cover - plateforme
            logger.warning(f"Cannot open job {job.job_id} process: {e}")
            return None

    def _process_snapshot(self, job: ExecutionJob, child: Any = None) -> Optional[Dict[str, Any]]:
        """Temps CPU et threads du pilote, relevés juste avant son arrêt (#5490).

        Un enfant bloqué sur une entrée/sortie attend sans consommer de CPU ;
        les compteurs Windows sont échantillonnés par tick (15,625 ms), ce qui
        rend un démarrage court invisible (zéro tick utilisateur). Le relevé
        donne les deux temps, le nombre de threads et la part de CPU sur la
        durée du job -- de quoi lire « il attendait » sans le confondre avec
        « il calculait ». ``None`` quand le processus n'existe pas ou que
        psutil manque : aucune mesure n'est inventée. Quand le pilote a des
        descendants vivants, ``tree`` les porte (``_tree_reading``) et
        ``reading`` lit l'arbre entier, avec ``tree_cpu_s`` et
        ``tree_cpu_share`` ; ``cpu_user_s``, ``cpu_system_s`` et
        ``cpu_share`` restent ceux du pilote seul.

        Ne lève jamais : une lecture ou une valeur qui ne s'y prête pas rend
        ``None``. Le relevé est une observation ; appelé depuis ``_terminate_job``,
        il ne doit pas empêcher l'arrêt. ``child`` est l'objet déjà ouvert par
        ``_driver_process`` (ouvert ici quand il manque).
        """
        if job.process is None or psutil is None:
            return None
        if child is None:
            child = self._driver_process(job)
        if child is None:
            return None
        elapsed = job.duration_seconds
        try:
            with child.oneshot():
                cpu = child.cpu_times()
                threads = child.num_threads()
                status = child.status()
            # float() : un temps qui n'en est pas un est refusé ici, dans la garde.
            user_s = round(float(cpu.user), 3)
            system_s = round(float(cpu.system), 3)
        except (psutil.NoSuchProcess, psutil.AccessDenied):
            return None
        except Exception as e:  # pragma: no cover - plateforme
            logger.warning(f"Cannot sample job {job.job_id} process: {e}")
            return None
        snapshot: Dict[str, Any] = {
            "cpu_user_s": user_s,
            "cpu_system_s": system_s,
            "threads": threads,
            "status": status,
        }
        # #5490 : sous un venv de Windows ``python.exe`` est un lanceur -- le
        # vrai interpréteur est son fils (mesuré sur un siège : lanceur à
        # 0,047 s de CPU, fils à 2 094 s). Le pilote seul peut donc lire « il
        # attendait » pendant que l'interpréteur calcule : le relevé lit aussi
        # les descendants vivants, et la lecture suit l'arbre entier.
        tree_reading = self._tree_reading(job, child)
        tree = tree_reading[0] if tree_reading is not None else None
        not_read = tree_reading[1] if tree_reading is not None else 0
        if tree is not None:
            snapshot["tree"] = tree
            if not_read:
                snapshot["tree_not_read"] = not_read
        if elapsed:
            total_s = user_s + system_s
            snapshot["cpu_share"] = round(total_s / elapsed, 4)
            if tree:
                tree_s = total_s + sum(
                    entry["cpu_user_s"] + entry["cpu_system_s"] for entry in tree
                )
                snapshot["tree_cpu_s"] = round(tree_s, 3)
                snapshot["tree_cpu_share"] = round(tree_s / elapsed, 4)
                snapshot["reading"] = (
                    f"{tree_s:.3f} s of CPU over {elapsed:.1f} s in the driver's "
                    f"process tree ({len(tree) + 1} processes read"
                    f"{f', {not_read} not read' if not_read else ''}; the driver pid "
                    f"itself {total_s:.3f} s): "
                    + (
                        "the tree was waiting, not running code"
                        if tree_s < 0.25
                        else "the tree did run code"
                    )
                )
            else:
                snapshot["reading"] = (
                    f"{total_s:.3f} s of CPU over {elapsed:.1f} s: "
                    + (
                        "the process was waiting, not running Python code"
                        if total_s < 0.25
                        else "the process did run code"
                    )
                )
        return snapshot

    def _tree_reading(
        self, job: ExecutionJob, child: Any
    ) -> Optional[Tuple[List[Dict[str, Any]], int]]:
        """Temps CPU et threads des descendants vivants du pilote (#5490).

        Le pilote lui-même reste le relevé de ``_process_snapshot`` ; ici ses
        fils, petits-fils... tels qu'ils sont à l'instant de l'arrêt. Rend
        ``(descendants lus, refusés)`` : une liste vide, aucun descendant lu ;
        ``refusés`` compte les descendants qu'un refus d'accès a empêchés de
        lire -- ils manquent aux totaux, et le relevé le dit plutôt que de
        laisser croire qu'ils étaient absents. ``None`` : l'arbre n'a pas pu
        être lu -- rien n'est inventé. Un descendant disparu entre le listage
        et la lecture a simplement fini. Ne lève jamais.
        """
        if psutil is None:
            return None
        entries: List[Dict[str, Any]] = []
        denied = 0
        try:
            for proc in child.children(recursive=True):
                try:
                    with proc.oneshot():
                        cpu = proc.cpu_times()
                        entry = {
                            "pid": int(proc.pid),
                            "parent_pid": int(proc.ppid()),
                            "name": str(proc.name())[:80],
                            "cpu_user_s": round(float(cpu.user), 3),
                            "cpu_system_s": round(float(cpu.system), 3),
                            "threads": int(proc.num_threads()),
                            "status": proc.status(),
                        }
                except psutil.NoSuchProcess:
                    continue
                except psutil.AccessDenied:
                    denied += 1
                    continue
                entries.append(entry)
        except Exception as e:  # pragma: no cover - plateforme
            logger.warning(f"Cannot read the process tree of job {job.job_id}: {e}")
            return None
        return entries, denied

    def _driver_phase(self, job: ExecutionJob) -> Optional[str]:
        """Où le pilote s'est arrêté, lu dans ses propres marques (#5490).

        - ``None`` : le processus n'a pas démarré, ou sa sortie ne dit rien ;
        - ``"not-up"`` : démarré sans sa première marque -- le programme
          ``-c`` n'a pas exécuté sa première instruction (chargement de
          l'interpréteur, console, handles) ;
        - ``"path-filter"`` : la marque « up » est là, pas la suivante --
          arrêt dans le filtre ``sys.path`` (``os.path.realpath`` sur le
          dossier de travail et les entrées de ``sys.path``) ;
        - ``"importing"`` : les deux marques, pas la première ligne de
          papermill -- l'import n'a pas fini ;
        - ``"papermill"`` : la première ligne de papermill est arrivée.
        """
        if job.process is None:
            return None
        lines = [line.rstrip() for line in job.stderr_buffer]
        has_papermill = any("Input Notebook:" in line for line in lines)
        has_start = any("started, importing papermill" in line for line in lines)
        has_up = any(
            "] [papermill-driver] interpreter " in line and line.endswith(" up")
            for line in lines
        )
        if has_papermill:
            return "papermill"
        if has_start:
            return "importing"
        if has_up:
            return "path-filter"
        return "not-up"

    def _last_import_beat(self, job: ExecutionJob) -> Optional[Dict[str, Any]]:
        """Le dernier battement d'import du pilote, lu dans ses lignes (#5490).

        Écrit par le pilote pendant qu'une instruction ``import`` est en
        cours (``_DRIVER_HEARTBEAT_CODE``), une ligne toutes les cinq
        secondes au plus vite : elle nomme l'instruction, depuis quand elle
        tourne, et le code qui tourne maintenant. ``None`` quand le tampon
        n'en porte aucune -- un import fini dans le premier battement, ou un
        pilote qui n'a pas démarré.
        """
        beats = [
            line
            for line in job.stderr_buffer
            if "[papermill-driver] still importing: " in line
        ]
        if not beats:
            return None
        reading: Dict[str, Any] = {"lines": len(beats)}
        match = _IMPORT_BEAT_RE.search(beats[-1])
        if match is None:
            reading["readable"] = False
            return reading
        reading.update(
            module=match.group("module"),
            entered_s=int(match.group("entered")),
            after_start_s=int(match.group("after")),
            now=match.group("where"),
        )
        return reading

    def _run_output_path(self, job: ExecutionJob, final_output: Path) -> Path:
        """
        Chemin vers lequel papermill écrit (#5364).

        input == output : papermill sauvegarde la sortie dès `notebook_start`
        puis au fil des cellules, par ``open(..., 'w')`` — non atomique. Un
        run interrompu (échec, timeout, annulation) réécrirait donc le
        notebook d'entrée. On exécute vers un fichier partiel distinct, dans
        le même dossier (même volume : ``os.replace`` atomique).

        Politique du résultat partiel : un run interrompu le laisse en place,
        signalé par ``partial_output_path`` — jamais dans la cible. Un run
        réussi le remplace atomiquement par la cible et ``partial_output_path``
        revient à ``None``. Sans input == output, la cible elle-même, comme
        avant.

        ``input == output`` couvre le même fichier atteint par un autre nom :
        un lien physique (``os.link``) a deux chemins résolus distincts mais
        une seule cible sur disque (#5376). Entrée A, sortie B liée à A : à la
        promotion, B reçoit le nouveau notebook et A garde l'ancien — le lien
        est rompu, décidé ainsi (l'entrée n'est jamais réécrite ; suivi 3 de
        la revue ms#2176).

        Le balayage des partiels abandonnés rend les chemins archivés : ils
        restent sur le job (``archived_partials``) et l'action ``status`` les
        rend (suivi 2 de la revue ms#2176).
        """
        same_file = self._same_file(final_output, Path(job.input_path))
        if same_file:
            job.archived_partials = self._sweep_stale_partials(final_output)
            partial = final_output.with_name(
                f"{final_output.stem}.partial-{job.job_id}.ipynb"
            )
            job.partial_output_path = str(partial)
            return partial
        job.partial_output_path = None
        job.archived_partials = []
        return final_output

    @staticmethod
    def _same_file(path_a: Path, path_b: Path) -> bool:
        """Même fichier sur disque, pas seulement le même chemin (#5376).

        Deux chemins distincts peuvent désigner un seul fichier : un lien
        physique (``os.link``), ou deux montages du même volume. Comparer les
        chemins résolus laissait alors papermill réécrire l'entrée par son
        autre nom ; ``os.path.samefile`` compare l'identité sur disque.
        """
        resolved_a = os.path.normcase(str(path_a.resolve()))
        resolved_b = os.path.normcase(str(path_b.resolve()))
        if resolved_a == resolved_b:
            return True
        try:
            return os.path.samefile(path_a, path_b)
        except OSError:
            return False

    def _sweep_stale_partials(self, final_output: Path) -> List[str]:
        """Archive les partiels abandonnés à côté du notebook cible (#5376).

        Un run in-place interrompu laisse ``<stem>.partial-<job>.ipynb`` : sans
        fin de vie, il s'accumule. Au démarrage du run suivant sur le même
        notebook, ceux qui dépassent ``partial_output_ttl_hours`` et dont le job
        n'est pas suivi par CE service sont déplacés dans ``.partials-archive/``
        — jamais ceux d'un job encore suivi, ni un fichier plus récent.

        ``self.jobs`` est propre au processus : l'absence d'un ``job_id`` n'y
        prouve pas l'abandon — un partiel peut appartenir à une autre session
        ou avoir survécu au redémarrage du serveur. Il reste alors la seule
        copie des sorties du run interrompu, d'où l'archive au lieu d'une
        suppression. Chaque déplacement est journalisé ; le retour liste les
        chemins archivés. Un nom déjà pris dans l'archive n'est jamais écrasé :
        un suffixe numérique le distingue. Le préfixe est échappé : un nom de
        notebook peut contenir des métacaractères de glob (``[...]``), qui
        désignaient les partiels d'un autre notebook (#5410).
        """
        archived: List[str] = []
        cutoff = time.time() - self.partial_output_ttl_hours * 3600
        try:
            candidates = list(
                final_output.parent.glob(
                    f"{glob.escape(final_output.stem)}.partial-*.ipynb"
                )
            )
        except OSError as e:
            logger.warning(
                f"Cannot list partial outputs next to {final_output}: {e}"
            )
            return archived
        archive_dir = final_output.parent / _PARTIALS_ARCHIVE_DIRNAME
        for candidate in candidates:
            try:
                if candidate.stat().st_mtime > cutoff:
                    continue
                job_id = candidate.stem.rsplit(".partial-", 1)[-1]
                if job_id in self.jobs:
                    continue
                target = self._archive_partial(candidate, archive_dir)
                archived.append(str(target))
                logger.info(f"Archived stale partial output {candidate} -> {target}")
            except FileNotFoundError:
                continue
            except OSError as e:
                logger.warning(
                    f"Cannot archive stale partial output {candidate}: {e}"
                )
        return archived

    @staticmethod
    def _archived_not_removed(candidate: Path, target: Path) -> bool:
        """Vrai si ``target`` est un lien physique de ``candidate`` (#5410).

        État laissé par un balayage qui a lié puis n'a pu retirer l'original.
        ``os.path.samefile`` seul ne suffit pas : sur un volume dont l'index de
        fichier ne distingue pas deux fichiers, il répond vrai à tort et le
        balayage retirerait un partiel jamais archivé. On exige donc aussi au
        moins deux liens sur le partiel : un fichier jamais lié n'en a qu'un.
        Compteur de liens non tenu : faux négatif, copie numérotée comme avant.
        """
        try:
            source, archived = candidate.stat(), target.stat()
        except OSError:
            return False
        return source.st_nlink >= 2 and (source.st_dev, source.st_ino) == (
            archived.st_dev,
            archived.st_ino,
        )

    @staticmethod
    def _archive_partial(candidate: Path, archive_dir: Path) -> Path:
        """Déplace ``candidate`` dans ``archive_dir`` sans jamais écraser (#5376).

        ``os.link`` crée le nom d'archive de façon exclusive : si le nom est
        déjà pris il lève ``FileExistsError`` et un suffixe numérique est
        essayé — sauf si l'entrée prise est déjà ``candidate`` elle-même : un
        balayage précédent l'a archivée sans pouvoir retirer l'original, on
        rejoue ce retrait au lieu d'ajouter une copie (#5410). Un retrait qui
        échoue ne remet pas en cause l'archive : un avertissement le signale.
        Un système de fichiers sans lien physique passe par
        ``_archive_by_rename``.
        """
        archive_dir.mkdir(exist_ok=True)
        stem, suffix = candidate.stem, candidate.suffix
        counter = 0
        while True:
            name = candidate.name if counter == 0 else f"{stem}.{counter}{suffix}"
            target = archive_dir / name
            try:
                os.link(candidate, target)
            except FileExistsError:
                if AsyncJobService._archived_not_removed(candidate, target):
                    break
                counter += 1
            except OSError:
                return AsyncJobService._archive_by_rename(
                    candidate, archive_dir, stem, suffix, counter
                )
            else:
                break
        try:
            candidate.unlink(missing_ok=True)
        except OSError as e:
            logger.warning(
                f"Archived stale partial output {candidate} -> {target}, but could "
                f"not remove the original: {e}"
            )
        return target

    @staticmethod
    def _archive_by_rename(
        candidate: Path, archive_dir: Path, stem: str, suffix: str, counter: int
    ) -> Path:
        """Archive par renommage, pour un volume sans lien physique (#5410).

        Le nom est réservé par création exclusive (``O_CREAT | O_EXCL``) et le
        renommage passe par-dessus cette réservation, vide et à nous.
        Vérifier que le nom est libre puis renommer laissait une fenêtre où un
        autre balayage le prenait et se faisait écraser. Nom pris :
        ``FileExistsError`` et suffixe numérique, comme pour ``os.link``.
        """
        while True:
            name = candidate.name if counter == 0 else f"{stem}.{counter}{suffix}"
            target = archive_dir / name
            try:
                os.close(os.open(target, os.O_CREAT | os.O_EXCL | os.O_WRONLY))
            except FileExistsError:
                counter += 1
                continue
            try:
                os.replace(candidate, target)
            except OSError:
                try:
                    target.unlink()
                except OSError:
                    pass
                raise
            return target

    def _replace_with_retry(self, source: Path, target: Path, job_id: str) -> None:
        """
        ``os.replace`` with a few retries on sharing/permission errors (#5364).

        Windows raises ``PermissionError`` (WinError 5/32) while another
        process holds the target open. The retries stay bounded (~1.5 s);
        after that the error propagates and the job ends ``FAILED`` with its
        partial file, as before. The caller holds the job lock: the target is
        only ever replaced under it, and the input is never touched.
        """
        delays = list(_REPLACE_RETRY_DELAYS)
        while True:
            try:
                os.replace(source, target)
                return
            except PermissionError as error:
                if not delays:
                    raise
                delay = delays.pop(0)
                logger.warning(
                    f"Job {job_id}: replacing {target.name} is denied "
                    f"({error}); retrying in {delay}s"
                )
                time.sleep(delay)

    def _capture_output_streams(self, job: ExecutionJob) -> None:
        """
        Capture stdout/stderr en continu dans des threads séparés.

        Chaque ligne est rangée dans le tampon de son flux et dans
        ``log_entries`` (#5364), l'ordre d'arrivée commun aux deux flux.

        Args:
            job: Job dont capturer les sorties
        """

        def capture_stdout():
            try:
                for line in iter(job.process.stdout.readline, ""):
                    if line:
                        with self.lock:
                            # Use UTC aware datetime
                            now = datetime.now(timezone.utc)
                            entry = f"[{now.isoformat()}] {line.rstrip()}"
                            self._record_line(job, "stdout", entry)
                            job.updated_at = now
            except Exception as e:
                logger.warning(f"Error capturing stdout for job {job.job_id}: {e}")

        def capture_stderr():
            try:
                for line in iter(job.process.stderr.readline, ""):
                    if line:
                        with self.lock:
                            # Use UTC aware datetime
                            now = datetime.now(timezone.utc)
                            entry = f"[{now.isoformat()}] {line.rstrip()}"
                            self._record_line(job, "stderr", entry)
                            job.updated_at = now
            except Exception as e:
                logger.warning(f"Error capturing stderr for job {job.job_id}: {e}")

        # Démarrer les threads de capture (gardés sur le job : #5364, l'état
        # de capture fait partie du diagnostic des journaux vides)
        stdout_thread = threading.Thread(target=capture_stdout, daemon=True)
        stderr_thread = threading.Thread(target=capture_stderr, daemon=True)
        job.capture_threads = [stdout_thread, stderr_thread]
        stdout_thread.start()
        stderr_thread.start()

    def _record_line(self, job: ExecutionJob, stream: str, entry: str) -> None:
        """Range une ligne capturée sous les bornes de journal du job (#5376).

        Trois listes grandissent avec les sorties (stdout, stderr, et le
        journal fusionné ``log_entries``) ; un job très bavard les faisait
        croître sans limite. Chacune garde les ``max_log_lines`` dernières
        lignes. Les lignes qui sortent du journal fusionné sont comptées dans
        ``dropped_log_lines`` : la troncature se voit, elle ne se devine pas.
        """
        buffer = job.stdout_buffer if stream == "stdout" else job.stderr_buffer
        buffer.append(entry)
        job.log_entries.append((stream, entry))
        for lines in (buffer, job.log_entries):
            overflow = len(lines) - self.max_log_lines
            if overflow > 0:
                del lines[:overflow]
                if lines is job.log_entries:
                    job.dropped_log_lines += overflow
                elif stream == "stdout":
                    job.stdout_dropped_lines += overflow
                else:
                    job.stderr_dropped_lines += overflow

    def _descendants_of(self, job: ExecutionJob, parent: Any = None) -> List[Any]:
        """Descendants vivants du processus d'un job (psutil), avant l'arrêt.

        ``parent`` : le ``psutil.Process`` déjà ouvert pour ce job (le relevé de
        #5490) ; sans lui, il est ouvert ici.
        """
        if parent is None:
            parent = self._driver_process(job)
        if parent is None:
            return []
        try:
            return parent.children(recursive=True)
        except (psutil.NoSuchProcess, psutil.AccessDenied):
            return []
        except Exception as e:
            logger.warning(f"Cannot list descendants of job {job.job_id}: {e}")
            return []

    def _kill_survivors(self, job: ExecutionJob, descendants: List[Any]) -> int:
        """Termine les descendants encore vivants après l'arrêt du parent."""
        if psutil is None:
            return 0
        killed = 0
        for child in descendants:
            try:
                if child.is_running():
                    child.kill()
                    killed += 1
            except psutil.NoSuchProcess:
                continue
            except Exception as e:
                logger.warning(
                    f"Cannot kill descendant {getattr(child, 'pid', '?')} of job {job.job_id}: {e}"
                )
        if killed:
            logger.info(
                f"Job {job.job_id} killed {killed} descendant process(es) "
                "left behind by the parent"
            )
        return killed

    def _terminate_job(
        self, job: ExecutionJob, status: JobStatus, error_message: str
    ) -> None:
        """
        Termine un job avec gestion Windows appropriée.

        Arrête l'**arbre** de processus (#5364) : sous Windows ``terminate()``
        vaut ``TerminateProcess`` sur le seul parent, et un noyau Jupyter (ou
        ses enfants) peut lui survivre. Les descendants sont relevés avant
        l'arrêt du parent — après, ils ne lui sont plus rattachables.

        Args:
            job: Job à terminer
            status: Nouveau statut
            error_message: Message d'erreur
        """
        try:
            # #5490 : un seul arrêt à la fois par job. Le second (une
            # annulation qui arrive pendant que l'expiration relève le
            # contexte et lance les témoins) ne publie pas son statut.
            with self.lock:
                if job.terminating:
                    return
                job.terminating = True
            # #5490 : le processus est ouvert une fois, avant son arrêt -- temps
            # CPU et threads pour le relevé, arbre pour les descendants. Un
            # relevé qui ne se fait pas rend None : il n'empêche jamais l'arrêt.
            driver = self._driver_process(job)
            if job.stop_snapshot is None:
                job.stop_snapshot = self._process_snapshot(job, driver)
            if job.process and job.process.poll() is None:
                descendants = self._descendants_of(job, driver)

                # Tentative de terminaison gracieuse
                job.process.terminate()
                try:
                    job.process.wait(timeout=5)
                    logger.info(f"Job {job.job_id} terminated gracefully")
                except subprocess.TimeoutExpired:
                    # Force kill si nécessaire (Windows)
                    job.process.kill()
                    job.process.wait()
                    logger.warning(f"Job {job.job_id} force-killed")

                self._kill_survivors(job, descendants)

                # #5490 : deux témoins chronométrés dans le contexte du job,
                # une fois son arbre arrêté. Une observation : elle n'arrête
                # jamais l'arrêt, et n'a lieu que pour un job vraiment arrêté.
                self._record_stop_witnesses(job)

            with self.lock:
                job.status = status
                job.error_message = error_message
                # Use UTC aware datetime
                job.ended_at = datetime.now(timezone.utc)
                job.updated_at = job.ended_at

        except Exception as e:
            logger.error(f"Error terminating job {job.job_id}: {e}")
            with self.lock:
                # L'arrêt n'a pas abouti : un nouvel essai (annulation) reste
                # possible, le drapeau ne doit pas le refuser.
                job.terminating = False

    def _witness_shell(self) -> Optional[List[str]]:
        """La commande la plus courte du siège : ``cmd /d /c exit`` (un shell POSIX ailleurs).

        ``None`` sous Windows sans ``ComSpec`` lisible : le témoin n'a pas
        lieu, il est dit absent -- jamais remplacé par un autre programme.
        """
        if os.name != "nt":
            return ["/bin/sh", "-c", "exit"]
        comspec = os.environ.get("ComSpec") or ""
        if comspec and Path(comspec).is_file():
            return [comspec, "/d", "/c", "exit"]
        return None

    def _run_witness(
        self, argv: List[str], cwd: str, env: Dict[str, str]
    ) -> Dict[str, Any]:
        """Lance un témoin et le chronomètre, borné par ``WITNESS_TIMEOUT_S``.

        Ne lève jamais. ``timed_out`` : le témoin n'a pas fini dans la borne,
        il a été tué avec ses descendants -- c'est une mesure, pas un échec
        du relevé. Un lancement qui échoue rend ``{"error": <type>}`` : la
        lecture dit que le témoin n'a pas été lancé. Une erreur après le
        lancement rend ``{"error": <type>, "launched": True}`` : lancé, puis
        pas lu -- les deux cas ne se lisent pas pareil. Un processus qui ne
        rend pas un code de sortie entier (banc : ``Popen`` remplacé) rend
        ``{"error": "NotAProcess"}``.
        """
        start = time.monotonic()
        try:
            witness = subprocess.Popen(
                argv,
                cwd=cwd,
                env=env,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
        except Exception as e:  # le relevé ne casse jamais l'arrêt
            return {"error": type(e).__name__}
        try:
            witness.wait(timeout=WITNESS_TIMEOUT_S)
        except subprocess.TimeoutExpired:
            elapsed_s = round(time.monotonic() - start, 2)
            self._kill_witness(witness)
            return {"timed_out": True, "elapsed_s": elapsed_s}
        except Exception as e:
            self._kill_witness(witness)
            return {"error": type(e).__name__, "launched": True}
        if not isinstance(witness.returncode, int):
            return {"error": "NotAProcess"}
        return {
            "returncode": witness.returncode,
            "elapsed_s": round(time.monotonic() - start, 3),
        }

    def _kill_witness(self, witness: Any) -> None:
        """Tue un témoin et ses descendants ; ne lève jamais.

        Sous un venv de Windows ``python.exe`` est un lanceur : ``kill()``
        ne tue que lui, et l'interpréteur -- son fils -- reste vivant, avec
        ce qu'il a lancé. Les descendants sont tués avant le père, comme
        pour l'arbre d'un job (#5364). Sans ``psutil``, ou sur un faux
        processus (banc) : ``kill()`` seul.
        """
        if psutil is not None and isinstance(getattr(witness, "pid", None), int):
            try:
                for child in psutil.Process(witness.pid).children(recursive=True):
                    try:
                        child.kill()
                    except psutil.Error:
                        continue
            except psutil.Error:
                pass
        try:
            witness.kill()
            witness.poll()  # le témoin est récupéré s'il est déjà mort
        except Exception:
            pass

    @staticmethod
    def _witness_text(entry: Optional[Dict[str, Any]]) -> str:
        if entry is None:
            return "not launched on this platform"
        if "error" in entry:
            if entry.get("launched"):
                return f"launched, then not read ({entry['error']})"
            return f"not launched ({entry['error']})"
        if entry.get("timed_out"):
            return f"did not end within {WITNESS_TIMEOUT_S} s (killed with its children)"
        return f"ended in {entry['elapsed_s']:.2f} s (return code {entry['returncode']})"

    def _stop_witnesses(self, job: ExecutionJob) -> Optional[Dict[str, Any]]:
        """Deux témoins chronométrés, dans le contexte du job arrêté (#5490).

        Quatre jobs de deux sièges se sont arrêtés avant leur première ligne
        (``not-up``) : un seul processus, 0 s de CPU, pendant 120 à 600 s,
        alors qu'à la main, depuis un shell, le même interpréteur démarre en
        0,1 s. Ce qui manquait : une mesure prise **dans le contexte du
        job** -- son dossier de travail, l'environnement même passé à
        ``Popen`` (variables conda, ``PYTHONPATH``, ``PATH`` reconstruit) --
        au moment de l'arrêt. Chaque témoin a la borne ``WITNESS_TIMEOUT_S`` :

        - ``shell`` : ``cmd /d /c exit`` -- créer un processus ici, rien d'autre ;
        - ``interpreter`` : l'interpréteur résolu du job, ``-c pass`` -- son
          démarrage jusqu'à sa première instruction (site, ``.pth``,
          ``PYTHONPATH``), qui est exactement ce que le pilote n'a pas fait.

        Les deux finissent en une fraction de seconde sur un siège sain. Un
        shell qui ne finit pas : ce n'est pas papermill. Un shell qui finit
        et un interpréteur qui ne finit pas : le démarrage de l'interpréteur
        dans cet environnement est à regarder, avant papermill. Les témoins
        tournent après l'arrêt du processus du job (ses descendants sont tués
        au mieux ; le texte ne promet pas qu'ils ont disparu), sans lire son
        entrée standard, fermée pour eux comme pour le job (#5490). Un
        témoin qui dépasse sa borne est
        tué avec ses descendants (``_kill_witness``). ``None`` quand le job
        n'a pas de contexte de lancement (construit à la main, antérieur) :
        rien n'est inventé.
        """
        launch = job.launch
        cwd = launch.get("cwd")
        interpreter = launch.get("interpreter")
        if not cwd or not interpreter or job.launch_env is None:
            return None
        result: Dict[str, Any] = {}
        shell = self._witness_shell()
        if shell is not None:
            result["shell"] = self._run_witness(shell, cwd, job.launch_env)
        result["interpreter"] = self._run_witness(
            [interpreter, "-c", "pass"], cwd, job.launch_env
        )
        result["reading"] = self._witness_reading(result)
        return result

    def _witness_reading(self, result: Dict[str, Any]) -> str:
        shell = result.get("shell")
        interpreter = result.get("interpreter")
        text = "measured after the stop, in the job's folder and environment: "
        if shell is not None:
            text += f"the shell command {self._witness_text(shell)}; "
        text += f"the job's interpreter running pass {self._witness_text(interpreter)}"
        if interpreter is not None and interpreter.get("timed_out"):
            text += (
                " -- look at the interpreter's own start, before papermill, "
                "for this job's empty log"
            )
        elif shell is not None and shell.get("timed_out"):
            text += " -- the seat was not ending even a shell command here"
        return text

    def _record_stop_witnesses(self, job: ExecutionJob) -> None:
        """Range les témoins d'arrêt dans le relevé du job ; ne lève jamais."""
        try:
            witnesses = self._stop_witnesses(job)
        except Exception as e:  # pragma: no cover - plateforme
            logger.warning(f"Cannot run the stop witnesses of job {job.job_id}: {e}")
            return
        if witnesses is None:
            return
        if job.stop_snapshot is None:
            # Le processus ne se lisait pas (psutil absent, accès refusé) :
            # le relevé porte ce qui a été mesuré, et rien d'autre.
            job.stop_snapshot = {}
        job.stop_snapshot["witnesses"] = witnesses

    def get_execution_status(self, job_id: str) -> Dict[str, Any]:
        """
        Récupère le statut d'exécution d'un job.

        Args:
            job_id: ID du job

        Returns:
            Dictionary avec statut complet du job
        """
        with self.lock:
            if job_id not in self.jobs:
                return {
                    "success": False,
                    "error": f"Job {job_id} not found",
                    "job_id": job_id,
                }

            job = self.jobs[job_id]

            return {
                "success": True,
                "job_id": job_id,
                "status": job.status.value,
                "started_at": job.started_at.isoformat() if job.started_at else None,
                "updated_at": job.updated_at.isoformat() if job.updated_at else None,
                "ended_at": job.ended_at.isoformat() if job.ended_at else None,
                "duration_seconds": job.duration_seconds,
                "return_code": job.return_code,
                "output_path": job.output_path,
                "error_summary": job.error_message,
                "timeout_seconds": job.timeout_seconds,
                "progress_hint": self._get_progress_hint(job),
            }

    def get_job_logs(self, job_id: str, since_line: int = 0) -> Dict[str, Any]:
        """
        Récupère les logs d'un job avec pagination.

        Args:
            job_id: ID du job
            since_line: Ligne de départ pour la pagination — numéro de ligne
                absolu dans le flux (le ``next_line`` d'une réponse
                précédente). La borne de journal (#5376) fait glisser le
                tampon, pas le curseur.

        Returns:
            Dictionary avec chunks de logs ; ``stdout_skipped_lines`` /
            ``stderr_skipped_lines`` comptent les lignes postérieures au
            curseur déjà écartées par la borne (un curseur trop ancien se
            voit, il ne se devine pas).
        """
        with self.lock:
            if job_id not in self.jobs:
                return {
                    "success": False,
                    "error": f"Job {job_id} not found",
                    "job_id": job_id,
                }

            job = self.jobs[job_id]

            def from_cursor(buffer: List[str], dropped: int) -> Tuple[List[str], int]:
                # buffer[0] est la ligne absolue `dropped` du flux.
                start = max(since_line - dropped, 0)
                return buffer[start:], max(dropped - since_line, 0)

            stdout_chunk, stdout_skipped = from_cursor(
                job.stdout_buffer, job.stdout_dropped_lines
            )
            stderr_chunk, stderr_skipped = from_cursor(
                job.stderr_buffer, job.stderr_dropped_lines
            )

            return {
                "success": True,
                "job_id": job_id,
                "stdout_chunk": stdout_chunk,
                "stderr_chunk": stderr_chunk,
                "stdout_skipped_lines": stdout_skipped,
                "stderr_skipped_lines": stderr_skipped,
                "next_line": max(
                    job.stdout_dropped_lines + len(job.stdout_buffer),
                    job.stderr_dropped_lines + len(job.stderr_buffer),
                ),
                "stdout_eof": job.status
                in [
                    JobStatus.SUCCEEDED,
                    JobStatus.FAILED,
                    JobStatus.CANCELED,
                    JobStatus.TIMEOUT,
                ],
                "stderr_eof": job.status
                in [
                    JobStatus.SUCCEEDED,
                    JobStatus.FAILED,
                    JobStatus.CANCELED,
                    JobStatus.TIMEOUT,
                ],
                "job_status": job.status.value,
            }

    def cancel_job(self, job_id: str) -> Dict[str, Any]:
        """
        Annule un job en cours d'exécution.

        Args:
            job_id: ID du job à annuler

        Returns:
            Dictionary avec résultat de l'annulation
        """
        with self.lock:
            if job_id not in self.jobs:
                return {
                    "success": False,
                    "error": f"Job {job_id} not found",
                    "job_id": job_id,
                }

            job = self.jobs[job_id]

            if job.status not in [JobStatus.PENDING, JobStatus.RUNNING]:
                return {
                    "success": False,
                    "error": f"Job {job_id} is not cancelable (status: {job.status.value})",
                    "job_id": job_id,
                    "status": job.status.value,
                }

            if job.terminating:
                # #5490 : l'expiration arrête déjà ce job (témoins en cours) ;
                # son statut va être publié. Un « annulé » rendu ici serait
                # démenti par ce statut.
                return {
                    "success": False,
                    "error": f"Job {job_id} is already being stopped "
                    "(timeout or cancellation in progress)",
                    "job_id": job_id,
                    "status": job.status.value,
                }

            # Terminer le job
            self._terminate_job(job, JobStatus.CANCELED, "Job canceled by user request")

            return {
                "success": True,
                "job_id": job_id,
                "canceled": True,
                "status_after": job.status.value,
                "canceled_at": job.ended_at.isoformat() if job.ended_at else None,
            }

    def list_jobs(self) -> Dict[str, Any]:
        """
        Liste tous les jobs avec statuts raccourcis.

        Returns:
            Dictionary avec liste des jobs
        """
        with self.lock:
            jobs_list = []
            for job in self.jobs.values():
                jobs_list.append(
                    {
                        "job_id": job.job_id,
                        "status": job.status.value,
                        "input_path": job.input_path,
                        "started_at": job.started_at.isoformat()
                        if job.started_at
                        else None,
                        "duration_seconds": job.duration_seconds,
                        "timeout_seconds": job.timeout_seconds,
                    }
                )

            return {
                "success": True,
                "total_jobs": len(jobs_list),
                "running_jobs": self._count_running_jobs(),
                "jobs": jobs_list,
            }

    def _get_progress_hint(self, job: ExecutionJob) -> Optional[str]:
        """
        Génère un indice de progression basé sur les logs récents.

        Args:
            job: Job pour lequel générer l'indice

        Returns:
            Indice de progression ou None
        """
        if not job.stdout_buffer:
            return None

        # Rechercher les patterns de progression dans les logs récents
        recent_logs = job.stdout_buffer[-5:]  # 5 dernières lignes

        for log_line in reversed(recent_logs):
            if "%" in log_line and any(
                word in log_line.lower() for word in ["executing", "progress", "cell"]
            ):
                return (
                    log_line.split("]", 1)[-1].strip() if "]" in log_line else log_line
                )

        # Fallback: dernière ligne non vide
        for log_line in reversed(recent_logs):
            if log_line.strip():
                return (
                    log_line.split("]", 1)[-1].strip()
                    if "]" in log_line
                    else log_line[:100]
                )

        return None

    def _calculate_optimal_timeout(self, notebook_path: Path) -> int:
        """
        Calcule le timeout optimal (réutilise la logique existante).
        """
        try:
            notebook_name = notebook_path.name.lower()

            # Analyse du contenu pour déterminer la complexité
            try:
                with open(notebook_path, "r", encoding="utf-8") as f:
                    content = f.read().lower()
            except Exception:
                # Si lecture échoue, assumer basique
                content = ""

            # Timeout de base
            base_timeout = 120  # 2 minutes base pour job async

            # Extensions basées sur les patterns détectés
            if "semantickernel" in notebook_name or "semantic_kernel" in content:
                if any(
                    pattern in notebook_name for pattern in ["04", "clr", "building"]
                ):
                    return max(
                        base_timeout, 1200
                    )  # 20 minutes pour CLR/building notebooks
                elif any(
                    pattern in notebook_name
                    for pattern in ["05", "notebookmaker", "widget"]
                ):
                    return max(base_timeout, 600)  # 10 minutes pour widget notebooks
                else:
                    return max(
                        base_timeout, 300
                    )  # 5 minutes pour autres SemanticKernel

            # .NET notebooks avec NuGet packages
            if any(
                pattern in content
                for pattern in [".net", "nuget", "microsoft.ml", "dotnet"]
            ):
                return max(base_timeout, 300)  # 5 minutes pour .NET

            # Python notebooks avec ML/AI libraries
            if any(
                pattern in content
                for pattern in ["tensorflow", "pytorch", "sklearn", "pandas", "numpy"]
            ):
                return max(base_timeout, 180)  # 3 minutes pour ML

            # Notebooks simples
            return base_timeout

        except Exception as e:
            logger.warning(
                f"Failed to calculate optimal timeout for {notebook_path}: {e}"
            )
            return 120  # Default fallback

    def _resolve_interpreter(self) -> str:
        """
        Résout l'interpréteur Python pour l'exécution asynchrone des notebooks.

        Priorité : variable d'environnement `MCP_JUPYTER_PYTHON` (si le chemin
        existe) > `sys.executable` (l'interpréteur qui fait tourner ce serveur
        MCP — par construction il peut importer papermill, ce que
        `python -m papermill` exige).

        Remplace le chemin utilisateur hardcodé (`C:/Users/jsboi/.conda/envs/
        mcp-jupyter-py310/python.exe`) qui cassait `execute_notebook(mode=async)`
        sur tout siège où cet utilisateur/env n'existe pas (WinError 2 en ~0,01 s,
        rapport po-2028 2026-11-09). Le chemin synchrone utilise déjà
        `sys.executable` (`papermill_executor.py`).
        """
        override = os.getenv("MCP_JUPYTER_PYTHON")
        if override:
            if Path(override).exists():
                return str(Path(override).resolve())
            logger.warning(
                "MCP_JUPYTER_PYTHON=%r does not exist, falling back to sys.executable",
                override,
            )
        return str(Path(sys.executable).resolve())

    def _build_complete_environment(self) -> Dict[str, str]:
        """
        Construit un environnement complet dérivé de l'interpréteur résolu.

        Toutes les variables liées à l'env Python/conda (CONDA_*, entrées PATH,
        PYTHONPATH) sont reconstruites depuis le préfixe de l'interpréteur
        résolu par `_resolve_interpreter()` et depuis l'arbre source — plus
        aucun chemin utilisateur ou machine hardcodé.

        JUPYTER_DATA_DIR / JUPYTER_CONFIG_DIR ne sont volontairement PAS posés
        (#1939) : dans jupyter_core, JUPYTER_DATA_DIR *remplace* le répertoire
        utilisateur (%APPDATA%/jupyter) au lieu de s'y ajouter, tandis que le
        préfixe de l'interpréteur est déjà sur jupyter_path() via sys.prefix.
        Les épingler cachait à l'enfant async tous les kernelspecs utilisateur
        — 21 → 1 visibles, mesurés.
        """
        env = os.environ.copy()

        # Préfixe de l'environnement Python résolu (plus de chemin hardcodé)
        python_exe = Path(self._resolve_interpreter())
        env_prefix = python_exe.parent
        env_prefix_posix = env_prefix.as_posix()
        env_name = env_prefix.name

        # Variables critiques pour conda (dérivées du préfixe résolu)
        conda_vars = {
            "CONDA_DEFAULT_ENV": env_name,
            "CONDA_PREFIX": env_prefix_posix,
            "CONDA_PROMPT_MODIFIER": f"({env_name}) ",
            "CONDA_PYTHON_EXE": python_exe.as_posix(),
            "CONDA_SHLVL": "1",
        }
        # CONDA_EXE : candidat local du préfixe, sinon la valeur héritée de
        # os.environ fait foi (rien n'appelle conda ici — ne jamais poser un
        # chemin mort par-dessus une valeur héritée valide)
        conda_exe = env_prefix / "Scripts" / "conda.exe"
        if conda_exe.exists():
            conda_vars["CONDA_EXE"] = conda_exe.as_posix()

        # Variables critiques pour .NET
        # ms#2517 : les trois chemins MSBuild ne sont plus ecrits en dur. Une
        # version de SDK ecrite en dur pointe un dossier absent sur les sieges
        # qui ne l'ont pas (SDK installes ici : 8.0.428, 9.0.321, 10.0.116) —
        # la construction .NET echouait alors en cellule 1 ("OutputPath"
        # manquant). Le SDK installe est deduit par le detecteur existant
        # (utils/dotnet_environment) et ces variables ne sont posees que si
        # leur dossier existe.
        # GRAIN SUIVANT (hors périmètre de ce correctif, review ai-01 ms#1716) :
        # NUGET_PACKAGES / MSBuildUserExtensionsPath restent des littéraux
        # machine — grain « papermill-dotnet-env » à livrer séparément.
        dotnet_vars = {
            "DOTNET_ROOT": "C:\\Program Files\\dotnet",
            "DOTNET_HOST_PATH": "C:\\Program Files\\dotnet\\dotnet.exe",
            "NUGET_PACKAGES": "C:\\Users\\jsboi\\.nuget\\packages",
            "MSBuildUserExtensionsPath": "C:\\Users\\jsboi\\AppData\\Local\\Microsoft\\MSBuild",
            "DOTNET_CLI_TELEMETRY_OPTOUT": "1",
            "DOTNET_NOLOGO": "1",
            "DOTNET_SKIP_FIRST_TIME_EXPERIENCE": "1",
        }
        # Le detecteur prime sur les litteraux : il ne renvoie que des chemins
        # qui existent (racine, SDK, cache NuGet).
        dotnet_vars.update(get_dotnet_injector().detect_paths())

        # Variables pour Jupyter et Python (chemins dérivés, plus de littéral machine)
        # JUPYTER_DATA_DIR / JUPYTER_CONFIG_DIR : jamais épinglés ici (#1939) —
        # la valeur héritée de os.environ fait foi, sinon jupyter_core retombe
        # sur ses défauts (voir la docstring : l'épinglage cachait les kernels).
        server_root = Path(__file__).resolve().parents[2]
        python_vars = {
            "PYTHONPATH": server_root.as_posix(),
            "PYTHONUNBUFFERED": "1",
            "PYTHONDONTWRITEBYTECODE": "1",
        }

        # Variables spécifiques Roo
        workspace_dir = os.getenv("ROO_WORKSPACE_DIR", "d:/dev/CoursIA")
        roo_vars = {"ROO_WORKSPACE_DIR": workspace_dir}

        # Construire le PATH complet (entrées env Python dérivées du préfixe)
        # Hypothèse Windows-only (conda layout Scripts/ + Library/*/bin) : non
        # fatale car la commande exécutée est « <python> -m papermill » en chemin
        # absolu ; ces entrées PATH sont un confort pour les kernels enfants.
        # POSIX (bin/) non dérivé — review ai-01 ms#1716, suivi si un siège POSIX
        # est provisionné un jour.
        path_components = [
            (env_prefix / "Scripts").as_posix(),
            (env_prefix / "Library" / "mingw-w64" / "bin").as_posix(),
            (env_prefix / "Library" / "usr" / "bin").as_posix(),
            (env_prefix / "Library" / "bin").as_posix(),
            env_prefix_posix,
            "C:\\Program Files\\dotnet",
            env.get("PATH", ""),
        ]

        # Mettre à jour l'environnement
        env.update(conda_vars)
        env.update(dotnet_vars)
        env.update(python_vars)
        env.update(roo_vars)
        env["PATH"] = ";".join(path_components)

        return env

    def cleanup_old_jobs(self, max_age_hours: int = 24) -> Dict[str, Any]:
        """
        Nettoie les anciens jobs terminés.

        Args:
            max_age_hours: Age maximum en heures pour conserver les jobs

        Returns:
            Dictionary avec résultat du nettoyage
        """
        cutoff_time = datetime.now(timezone.utc) - timedelta(hours=max_age_hours)
        cleaned_count = 0

        with self.lock:
            jobs_to_remove = []
            for job_id, job in self.jobs.items():
                if (
                    job.status
                    in [
                        JobStatus.SUCCEEDED,
                        JobStatus.FAILED,
                        JobStatus.CANCELED,
                        JobStatus.TIMEOUT,
                    ]
                    and job.ended_at
                    and _as_utc(job.ended_at) < cutoff_time
                ):
                    jobs_to_remove.append(job_id)

            for job_id in jobs_to_remove:
                del self.jobs[job_id]
                cleaned_count += 1

        logger.info(f"Cleaned up {cleaned_count} old jobs")
        return {
            "success": True,
            "cleaned_jobs": cleaned_count,
            "remaining_jobs": len(self.jobs),
        }

    # ========================================================================
    # PHASE 4: CONSOLIDATED ASYNC JOB MANAGEMENT
    # ========================================================================

    def _map_job_status(self, status: JobStatus) -> str:
        """
        Mappe JobStatus enum vers format string Brief Phase 4.

        Args:
            status: JobStatus enum value

        Returns:
            Status string in Phase 4 format
        """
        mapping = {
            # The process has not started: the job is queued, not "running"
            # (#5364).
            JobStatus.PENDING: "queued",
            JobStatus.RUNNING: "running",
            JobStatus.SUCCEEDED: "completed",
            JobStatus.FAILED: "failed",
            JobStatus.CANCELED: "cancelled",
            JobStatus.TIMEOUT: "failed",  # Timeout considéré comme failed
        }
        return mapping.get(status, "unknown")

    def _parse_progress_from_logs(self, job: ExecutionJob) -> Optional[Dict[str, Any]]:
        """
        Last progress measured by papermill itself, or None.

        Only papermill's own bar counts: tqdm created with
        ``unit="cell", desc="Executing"`` (papermill/engines.py), rendered as
        ``Executing[ <cell>]:  NN%|...| n/N [.., x.xxcell/s]``. A bar the
        notebook printed — its own tqdm loop relayed by --log-output, a line
        of text carrying ``NN%|`` — does not have that signature and is never
        reported as a measurement (#5364). stderr is read first; within a
        stream the newest line wins; in a line joined by carriage returns the
        last state wins.
        """
        for line in reversed(job.stderr_buffer[-20:]):
            progress = self._parse_papermill_bar(line)
            if progress is not None:
                return progress
        for line in reversed(job.stdout_buffer[-20:]):
            progress = self._parse_papermill_bar(line)
            if progress is not None:
                return progress
        return None

    @staticmethod
    def _parse_papermill_bar(line: str) -> Optional[Dict[str, Any]]:
        """Last papermill bar state in one captured line, or None."""
        # Captured lines are prefixed "[timestamp] message": never parse the
        # date (2026-12-13T18:00:00.123456 contains "00:00").
        message = line.split("]", 1)[-1] if line.startswith("[") else line
        for segment in reversed(message.split("\r")):
            match = _PAPERMILL_BAR_RE.search(segment)
            if match:
                return {
                    "cells_total": int(match.group(3)),
                    "cells_executed": int(match.group(2)),
                    "percent": float(match.group(1)),
                    "known": True,
                }
        return None

    def _calculate_progress(self, job: ExecutionJob) -> Dict[str, Any]:
        """
        Progress of a job, honest (#5364): ``None`` when it is not measured.

        Before: a flat 50 % while running, 100 % even on failure or timeout —
        invented values that proved no cell had run.

        - process not started (queued): nothing has been measured.
        - ``RUNNING``: what papermill's own bar says, otherwise unknown.
        - ``SUCCEEDED``: papermill finished (code 0, output produced): 100 %.
        - ``FAILED`` / ``TIMEOUT`` / ``CANCELED``: unknown — the notebook did
          not run to the end.

        ``known`` says whether ``percent`` is a measurement; ``cells_*`` stay
        ``None`` until a log line gives them.

        Args:
            job: ExecutionJob to compute the progress for

        Returns:
            Dictionary with cells_total, cells_executed, percent, known
        """
        unknown = {
            "cells_total": None,
            "cells_executed": None,
            "percent": None,
            "known": False,
        }
        if job.process is None and job.status in (JobStatus.PENDING, JobStatus.RUNNING):
            # Popen never returned: the job is queued, not "0 % done". A job
            # whose process has not started has no measurement (#5364).
            return unknown
        if job.status == JobStatus.RUNNING:
            return self._parse_progress_from_logs(job) or unknown
        if job.status == JobStatus.SUCCEEDED:
            return {
                "cells_total": None,
                "cells_executed": None,
                "percent": 100.0,
                "known": True,
            }
        return unknown

    def _merged_logs(self, job: ExecutionJob) -> List[str]:
        """
        Journaux d'un job dans l'ordre d'arrivée des deux flux (#5364).

        ``log_entries`` fait foi ; un job sans ce relevé (construit à la main,
        ancien état) garde l'ancienne fusion : tout stdout puis tout stderr.
        """
        if job.log_entries:
            return [line for _stream, line in job.log_entries]
        return list(job.stdout_buffer) + list(job.stderr_buffer)

    def _describe_log_state(self, job: ExecutionJob) -> Dict[str, Any]:
        """
        État de capture d'un job ; explique un journal vide (#5364).

        Une liste vide peut vouloir dire « le job n'a pas démarré » ou
        « rien de lisible n'est arrivé » — le statut seul ne les distingue pas.
        """
        stdout_lines = len(job.stdout_buffer)
        stderr_lines = len(job.stderr_buffer)
        threads = list(job.capture_threads)
        alive = sum(1 for thread in threads if thread.is_alive())
        empty_reason = None
        if not stdout_lines and not stderr_lines:
            if job.process is None:
                # Popen never returned: nothing ran, so nothing could be
                # captured. Say so — do not blame the carriage-return progress
                # updates (#5364).
                if job.status in (JobStatus.PENDING, JobStatus.RUNNING):
                    empty_reason = (
                        "job queued: the papermill process has not started yet, "
                        "so no output has been produced"
                    )
                else:
                    empty_reason = (
                        "the papermill process never started "
                        f"(job {job.status.value.lower()}), "
                        "so no output was produced"
                    )
            else:
                # Un job démarré dont les tampons sont vides : mesuré faux que
                # readline() taise les mises à jour à retour chariot — avec
                # text=True elles arrivent comme des fins de ligne et les
                # lignes de barre sont capturées (#5376). On ne blâme donc
                # plus un mécanisme qui fonctionne : on dit ce qui est mesuré.
                # Le pilote écrit une ligne de démarrage avant d'importer
                # papermill (#5490) : sans même cette ligne, ce n'est pas
                # l'import qui bloque.
                empty_reason = (
                    "no line captured: the papermill process started but no "
                    "output line reached the capture buffers; the driver's own "
                    "start lines (written before it imports papermill) have "
                    "not arrived either"
                )
                if not job.log_output:
                    # Only a started job that had the option off can be told
                    # to turn it on (#5364).
                    empty_reason += (
                        "; log_output=True (--log-output) relays notebook cell "
                        "output as newline-terminated log records"
                    )
                if not alive:
                    empty_reason += "; the capture threads have ended"
        capture_note = None
        if (stdout_lines or stderr_lines) and not alive and job.status in (
            JobStatus.PENDING,
            JobStatus.RUNNING,
            JobStatus.TIMEOUT,
        ):
            # Lines captured while the job is still going, yet no capture
            # thread is alive: the capture stopped (a line the parent could
            # not decode ends its thread).  "A start line and nothing after
            # it" then means the capture stopped, not that the import hangs.
            capture_note = (
                "lines were captured but no capture thread is alive: "
                "the capture stopped before the job ended, so the log may "
                "be incomplete"
            )
        return {
            "stdout_lines": stdout_lines,
            "stderr_lines": stderr_lines,
            "dropped_lines": job.dropped_log_lines,
            "capture_threads": len(threads),
            "capture_threads_alive": alive,
            "process_started": job.process is not None,
            # #5490 : où le pilote s'est arrêté (marques « up » / « started »)
            "driver_phase": self._driver_phase(job),
            # #5490 : le dernier battement d'import du pilote (None sans battement)
            "driver_import": self._last_import_beat(job),
            "empty_reason": empty_reason,
            "capture_note": capture_note,
        }

    async def manage_async_job_consolidated(
        self,
        action: str,
        job_id: Optional[str] = None,
        include_logs: bool = False,
        log_tail: Optional[int] = None,
        filter_status: Optional[str] = None,
        cleanup_older_than: Optional[int] = None,
    ) -> Dict[str, Any]:
        """
        🆕 PHASE 4 - Gestion consolidée des jobs d'exécution asynchrone.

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
            Dictionary avec résultat selon l'action (voir docstring tool MCP)

        Raises:
            ValueError: Si paramètres invalides ou manquants
        """
        # Validation des paramètres
        if action in ["status", "logs", "cancel"]:
            if job_id is None:
                raise ValueError(
                    f"Parameter 'job_id' is required for action='{action}'"
                )

        if log_tail is not None and log_tail <= 0:
            raise ValueError("Parameter 'log_tail' must be positive")

        if cleanup_older_than is not None and cleanup_older_than <= 0:
            raise ValueError("Parameter 'cleanup_older_than' must be positive")

        # Dispatcher selon l'action
        if action == "status":
            return await self._get_job_status_consolidated(job_id, include_logs)
        elif action == "logs":
            return await self._get_job_logs_consolidated(job_id, log_tail)
        elif action == "cancel":
            return await self._cancel_job_consolidated(job_id)
        elif action == "list":
            return await self._list_jobs_consolidated(filter_status)
        elif action == "cleanup":
            return await self._cleanup_jobs_consolidated(cleanup_older_than)
        else:
            raise ValueError(
                f"Invalid action: {action}. Must be 'status', 'logs', 'cancel', 'list', or 'cleanup'"
            )

    async def _get_job_status_consolidated(
        self, job_id: str, include_logs: bool
    ) -> Dict[str, Any]:
        """
        Obtenir le statut complet d'un job (action="status").

        Args:
            job_id: ID du job
            include_logs: Inclure les logs dans la réponse

        Returns:
            Dictionary au format Phase 4
        """
        with self.lock:
            if job_id not in self.jobs:
                raise ValueError(f"Job '{job_id}' not found")

            job = self.jobs[job_id]

            # Construire réponse format Phase 4
            result = {
                "action": "status",
                "job_id": job_id,
                "status": self._map_job_status(job.status),
                "progress": self._calculate_progress(job),
                "started_at": job.started_at.isoformat() if job.started_at else None,
                "completed_at": job.ended_at.isoformat() if job.ended_at else None,
                "execution_time": job.duration_seconds,
                "input_path": job.input_path,
                "output_path": job.output_path,
                "parameters": job.parameters,
                # #5364 : résultat partiel (run interrompu avec input == output)
                # et état de capture — un journal vide y trouve son explication.
                "partial_output_path": self._existing_partial_output(job),
                # #5376 (suivi 2) : partiels abandonnés archivés au démarrage.
                "archived_partials": list(job.archived_partials),
                # #5490 : contexte de lancement et relevé du processus à
                # l'arrêt (None : job antérieur, construit à la main, ou
                # processus jamais démarré).
                "launch": dict(job.launch),
                "stop_snapshot": job.stop_snapshot,
                "log_state": self._describe_log_state(job),
            }

            # Ajouter résultat si completed
            if job.status == JobStatus.SUCCEEDED:
                result["result"] = {
                    "success": True,
                    "output_path": job.output_path,
                    "return_code": job.return_code,
                }

            # Ajouter erreur si failed
            elif job.status in [JobStatus.FAILED, JobStatus.TIMEOUT]:
                result["error"] = {
                    "message": job.error_message or f"Job {job.status.value.lower()}",
                    "return_code": job.return_code,
                    "status": job.status.value,
                }

            # Ajouter logs si demandé
            if include_logs:
                result["logs"] = self._merged_logs(job)

            return result

    def _existing_partial_output(self, job: ExecutionJob) -> Optional[str]:
        """Chemin du résultat partiel s'il existe sur disque, sinon None."""
        partial = job.partial_output_path
        return partial if partial and Path(partial).exists() else None

    async def _get_job_logs_consolidated(
        self, job_id: str, log_tail: Optional[int]
    ) -> Dict[str, Any]:
        """
        Obtenir les logs d'un job (action="logs").

        Args:
            job_id: ID du job
            log_tail: Nombre de lignes à retourner (None = toutes)

        Returns:
            Dictionary au format Phase 4. ``total_lines`` compte les lignes
            RETENUES après la borne de journal (#5376) ; le total réel est
            ``total_lines + log_state.dropped_lines``. Le nom précède la
            borne, gardé pour les clients (suivi 5 de la revue ms#2176).
        """
        with self.lock:
            if job_id not in self.jobs:
                raise ValueError(f"Job '{job_id}' not found")

            job = self.jobs[job_id]

            # Les deux flux dans l'ordre d'arrivée (#5364)
            all_logs = self._merged_logs(job)

            total_lines = len(all_logs)

            # Appliquer tail si spécifié : la fin chronologique
            if log_tail:
                all_logs = all_logs[-log_tail:]

            return {
                "action": "logs",
                "job_id": job_id,
                "logs": all_logs,
                "total_lines": total_lines,
                "returned_lines": len(all_logs),
                "tail": log_tail,
                "log_state": self._describe_log_state(job),
            }

    async def _cancel_job_consolidated(self, job_id: str) -> Dict[str, Any]:
        """
        Annuler un job en cours (action="cancel").

        Args:
            job_id: ID du job à annuler

        Returns:
            Dictionary au format Phase 4
        """
        with self.lock:
            if job_id not in self.jobs:
                raise ValueError(f"Job '{job_id}' not found")

            job = self.jobs[job_id]

            # Vérifier que le job est annulable
            if job.status not in [JobStatus.PENDING, JobStatus.RUNNING]:
                raise ValueError(
                    f"Cannot cancel job '{job_id}' with status '{job.status.value}'"
                )

            if job.terminating:
                # #5490 : un arrêt est déjà en cours (expiration) ; il publiera
                # son propre statut.
                raise ValueError(
                    f"Cannot cancel job '{job_id}': a stop is already in progress"
                )

            # Terminer le job
            self._terminate_job(job, JobStatus.CANCELED, "Job canceled by user request")

            return {
                "action": "cancel",
                "job_id": job_id,
                "status": "cancelled",
                "message": f"Job '{job_id}' cancelled successfully",
                "cancelled_at": job.ended_at.isoformat()
                if job.ended_at
                else datetime.now().isoformat(),
            }

    async def _list_jobs_consolidated(
        self, filter_status: Optional[str]
    ) -> Dict[str, Any]:
        """
        Lister tous les jobs (action="list").

        Args:
            filter_status: Filter by status ("queued", "running", "completed",
                "failed", "cancelled")

        Returns:
            Dictionary au format Phase 4
        """
        with self.lock:
            jobs = []

            for job_id, job in self.jobs.items():
                mapped_status = self._map_job_status(job.status)

                # Appliquer filtre si spécifié
                if filter_status and mapped_status != filter_status:
                    continue

                progress = self._calculate_progress(job)

                jobs.append(
                    {
                        "job_id": job_id,
                        "status": mapped_status,
                        "started_at": job.started_at.isoformat()
                        if job.started_at
                        else None,
                        "input_path": job.input_path,
                        "progress_percent": progress["percent"],
                    }
                )

            return {
                "action": "list",
                "jobs": jobs,
                "total": len(jobs),
                "filter_status": filter_status,
            }

    async def _cleanup_jobs_consolidated(
        self, cleanup_older_than: Optional[int]
    ) -> Dict[str, Any]:
        """
        Nettoyer les jobs terminés (action="cleanup").

        Args:
            cleanup_older_than: Supprimer jobs terminés il y a plus de N heures

        Returns:
            Dictionary au format Phase 4
        """
        removed_job_ids = []
        now = datetime.now(timezone.utc)

        with self.lock:
            jobs_to_remove = []

            for job_id, job in self.jobs.items():
                # Ne supprimer que les jobs terminés
                if job.status not in [
                    JobStatus.SUCCEEDED,
                    JobStatus.FAILED,
                    JobStatus.CANCELED,
                    JobStatus.TIMEOUT,
                ]:
                    continue

                # Appliquer filtre temporel si spécifié
                if cleanup_older_than:
                    if job.ended_at is None:
                        continue
                    age_hours = (now - _as_utc(job.ended_at)).total_seconds() / 3600
                    if age_hours < cleanup_older_than:
                        continue

                jobs_to_remove.append(job_id)

            # Supprimer les jobs identifiés
            for job_id in jobs_to_remove:
                del self.jobs[job_id]
                removed_job_ids.append(job_id)

        logger.info(
            f"Cleaned up {len(removed_job_ids)} jobs (older_than={cleanup_older_than}h)"
        )

        return {
            "action": "cleanup",
            "jobs_removed": len(removed_job_ids),
            "jobs_kept": len(self.jobs),
            "older_than_hours": cleanup_older_than,
            "removed_job_ids": removed_job_ids,
        }


# Instance globale du gestionnaire d'exécution (Singleton)
_async_job_service: Optional[AsyncJobService] = None


def get_async_job_service() -> AsyncJobService:
    """Récupère l'instance globale du service de jobs asynchrones."""
    global _async_job_service
    if _async_job_service is None:
        _async_job_service = AsyncJobService()
    return _async_job_service
