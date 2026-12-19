"""Strip d'un bloc ``metadata.papermill`` perime, partage par executeurs (#12722).

VENDORED from jsboige/CoursIA ``scripts/notebook_tools/_papermill_meta.py``
(blob 84752d20f16eb464e23994af3564409038cd2e34), verbatim -- this server is a
non-Papermill executor that rewrites notebooks, which is exactly the class the
organ was extracted for (CoursIA #12722, defect #11155). The organ is the
source of truth for the semantics: if it changes upstream, re-vendor it here
rather than diverging locally (see also CoursIA #18305 for the per-cell part).

One documented local divergence, since roo-extensions#5503:
``normalize_papermill_metadata_paths`` writes through the byte-preserving
``FileUtils.normalize_papermill_paths`` instead of ``nbformat.write`` (the
note above its body says why). A re-vendor must keep that routing: upstream
still writes with nbformat, and a verbatim copy would undo #5503 --
``tests/test_issue_5337_papermill_form.py`` fails on it.

Le raisonnement ne doit rien a .NET : il vaut pour TOUT executeur non-Papermill
qui reecrit un notebook. Papermill reecrit son propre bloc a chaque passage ; un
executeur de kernel (nbclient, jupyter-client, websocket QC) reecrit les sorties
mais laisse le bloc de la passe Papermill ANTERIEURE — qui date alors les sorties
fraises au mauvais run. C'est le defaut STALE_BLOCK du ratchet (#11155) : 11 PRs
bloquees au 2026-08-24 pour cette ligne manquante.

Historique : fonction introduite dans ``dotnet_executor.py`` (#11146), extraite
ici pour etre cablee dans chaque executeur qui reecrit un notebook sans passer
par Papermill (cf #12722). Ne pas retirer le bloc dans les PRs a la main comme
politique : le correctif durable est ce cablage, afin que le bloc perime ne
revienne pas a l'execution suivante.
"""

from __future__ import annotations


def strip_stale_papermill_metadata(nb):
    """Remove a pre-existing Papermill block from a notebook the executor is
    about to rewrite.

    The outputs and ``execution_count`` just written describe THIS run; a
    ``metadata.papermill`` left over from an earlier Papermill pass would still
    describe that pass (old dates, old duration) and would let a reviewer date
    the fresh outputs to the wrong run. An absent metadata is missing
    information; a stale one is misleading information (#11146).

    The same rationale applies per cell (#18305, suite #11146) : un executeur
    qui reecrit un carnet touche les sorties de chaque cellule code mais laisse
    les blocs ``cells[i].metadata.execution`` (``iopub.status.busy``,
    ``iopub.status.idle``, ``iopub.execute_input``, ``shell.execute_reply``) et
    ``cells[i].metadata.papermill`` (``start_time``, ``duration``) dater des
    executions precedentes. On retire le wrapper ``execution`` ENTIER (et non
    seulement sa cle ``papermill``) : chaque cle qu'il porte date une passe
    anterieure, et les separateurs par cle laisseraient passer une nouvelle
    cle ``iopub.quelque_chose`` au prochain ajout de la spec Jupyter, sans
    gate. C'est le defaut STALE_IOPUB mesure sur MGS-02 (cf. #18305, instance
    du 2026-08-20 preservee par la passe anterieure alors que le notebook etait
    re-execute en 09/2026).
    """
    metadata = nb.get("metadata")
    if metadata:
        metadata.pop("papermill", None)
        metadata.pop("execution", None)
    for cell in nb.get("cells", []) or []:
        cell_meta = cell.get("metadata")
        if not cell_meta:
            continue
        cell_meta.pop("papermill", None)
        cell_meta.pop("execution", None)


def normalize_papermill_metadata_paths(
    notebook_path, relative_paths=True, final_output_name=None, strict=False
):
    """Rewrite the absolute paths Papermill stamps in ``metadata.papermill``
    to portable file names (#5337).

    Papermill always writes ``metadata.papermill.input_path`` and
    ``metadata.papermill.output_path`` as the absolute paths of the machine
    that ran it. An in-place execution (``input_path == output_path``) of a
    committed notebook therefore carries the workstation path into the repo,
    and every run needs a cleanup pass before the commit (two paths per run,
    measured on CoursIA 2026-12-12). With ``relative_paths=True`` both values
    become the file name only -- portable across checkouts and machines;
    ``relative_paths=False`` leaves Papermill's absolute values untouched.

    Only those two keys change; the rest of the block (``duration``,
    ``start_time``, ``end_time``, ``exception``) is kept as Papermill wrote
    it. The file is rewritten only when at least one value actually changes.

    ``final_output_name`` (#5337 over #5364): the async service runs Papermill
    into a partial file when ``input_path == output_path``, then atomically
    replaces the target with it. Normalising before that replace would stamp
    the partial's own name (``<nom>.partial-<job>.ipynb``) into the committed
    notebook. Pass the target's file name so ``output_path`` names the file
    the reader will actually find.

    Returns True when the file was rewritten, False otherwise (relative_paths
    disabled, no Papermill block, no path string, already file names, or an
    unreadable/invalid notebook). Best effort: never raises -- unless
    ``strict=True`` (used by the async job, #5337 review): any failure of
    the writer then re-raises, because the async caller refuses to let a
    partial whose rewrite failed replace the target. Since #5503 the writer
    is the byte-preserving atomic splice of
    ``FileUtils.normalize_papermill_paths`` (a failed swap leaves the
    target intact, no truncated partial) -- the re-raise still matters: a
    swallowed failure would replace the target with a stale or
    non-normalised partial (True/False is not enough).
    """
    if not relative_paths:
        return False
    # #5503 (issue point 3, decided): ONE writer for the automatic path
    # normalisation. The write goes through FileUtils.normalize_papermill_paths
    # -- the byte-preserving splice (only the two string literals change;
    # cells, outputs, formatting and line endings are written back as they
    # were read; atomic sibling-temp + rename) -- instead of nbformat.write,
    # which re-serialised the whole notebook next to the byte-preserving
    # writer of #5433. LOCAL divergence from the vendored organ (upstream
    # CoursIA still writes with nbformat): a re-vendor must keep this
    # routing. strict=True keeps its meaning: any failure of the writer
    # (read, splice refusal or swap) re-raises so the async caller refuses
    # to replace the target with a partial whose normalisation failed.
    from .file_utils import FileUtils

    try:
        result = FileUtils.normalize_papermill_paths(
            notebook_path, final_output_name=final_output_name
        )
    except Exception:
        if strict:
            raise
        return False
    return bool(result.get("changed"))
