"""
Tests unitaires pour papermill_executor.py
Niveau 1 SDDD : Tests avec mocks, sans dependances externes
"""

import json
import os
import tempfile
import pytest
from datetime import datetime
from pathlib import Path
from unittest.mock import Mock, patch, MagicMock, mock_open

from papermill_mcp.core.papermill_executor import (
    PapermillExecutor,
    ExecutionMetrics,
    ExecutionResult,
    get_papermill_executor,
    close_papermill_executor,
)
from papermill_mcp.config import MCPConfig
from papermill.exceptions import PapermillExecutionError


@pytest.fixture(autouse=True)
def _stub_path_mkdir(monkeypatch):
    """Neutralise Path.mkdir pour tout ce module.

    Les configs mockees portent un output_dir "/test" : ce chemin se cree sur
    Windows (D:\\test resolu par le lecteur courant) mais leve EACCES a la
    racine d'un runner CI Linux. Le mkdir du constructeur n'est pas ce que
    ces tests exercent -- test_executor_initialization le mocke deja
    separerment par son decorateur.
    """
    monkeypatch.setattr("pathlib.Path.mkdir", lambda self, *args, **kwargs: None)


class TestExecutionMetrics:
    """Tests unitaires pour la classe ExecutionMetrics"""

    def test_metrics_initialization(self):
        """Test l'initialisation des metriques"""
        metrics = ExecutionMetrics()
        assert metrics.total_cells == 0
        assert metrics.executed_cells == 0
        assert metrics.failed_cells == 0
        assert metrics.execution_time_seconds == 0.0
        assert metrics.kernel_used is None
        assert not metrics.is_complete

    def test_metrics_completion(self):
        """Test la detection de completion"""
        metrics = ExecutionMetrics()
        assert not metrics.is_complete

        metrics.end_time = datetime.now()
        assert metrics.is_complete

    def test_success_rate_calculation(self):
        """Test le calcul du taux de succes"""
        metrics = ExecutionMetrics()

        # Cas de base - aucune cellule executee
        assert metrics.success_rate == 0.0

        # Cas normal - 10 cellules, 2 echecs
        metrics.executed_cells = 10
        metrics.failed_cells = 2
        assert metrics.success_rate == 80.0

        # Cas parfait - aucun echec
        metrics.failed_cells = 0
        assert metrics.success_rate == 100.0


class TestExecutionResult:
    """Tests unitaires pour la classe ExecutionResult"""

    def test_result_to_dict(self):
        """Test la serialisation en dictionnaire"""
        metrics = ExecutionMetrics()
        metrics.execution_time_seconds = 5.5
        metrics.cells_per_second = 2.0
        metrics.kernel_used = "python3"
        metrics.total_cells = 10
        metrics.executed_cells = 10
        metrics.failed_cells = 1

        result = ExecutionResult(
            success=True,
            input_path="/test/input.ipynb",
            output_path="/test/output.ipynb",
            metrics=metrics,
            errors=["warning1"],
            warnings=["warn1"],
        )

        result_dict = result.to_dict()
        assert result_dict["success"] is True
        assert result_dict["input_path"] == "/test/input.ipynb"
        assert result_dict["output_path"] == "/test/output.ipynb"
        assert result_dict["metrics"]["execution_time"] == 5.5
        assert result_dict["metrics"]["cells_per_second"] == 2.0
        assert result_dict["metrics"]["kernel"] == "python3"
        assert result_dict["metrics"]["success_rate"] == 90.0
        assert len(result_dict["errors"]) == 1
        assert len(result_dict["warnings"]) == 1


class TestPapermillExecutor:
    """Tests unitaires pour la classe PapermillExecutor"""

    @pytest.mark.unit
    @patch("papermill_mcp.core.papermill_executor.get_config")
    @patch("pathlib.Path.mkdir")
    def test_executor_initialization(self, mock_mkdir, mock_get_config):
        """Test l'initialisation du PapermillExecutor"""
        # Creer des mocks appropries pour les sous-objets Pydantic
        mock_papermill = Mock()
        mock_papermill.output_dir = "/test/output"
        mock_papermill.timeout = 300

        mock_config = Mock()
        mock_config.papermill = mock_papermill
        mock_get_config.return_value = mock_config

        executor = PapermillExecutor()

        assert executor.config == mock_config
        mock_mkdir.assert_called_once()
        assert executor._available_kernels is None

    @pytest.mark.unit
    @patch("subprocess.run")
    def test_get_available_kernels_success(self, mock_subprocess):
        """Test la detection des kernels disponibles (source en memoire)"""
        with patch(
            "jupyter_client.kernelspec.KernelSpecManager"
        ) as mock_ksm, patch(
            "papermill_mcp.core.papermill_executor.get_config"
        ) as mock_get_config:
            mock_ksm.return_value.get_all_specs.return_value = {
                "python3": {"spec": {"display_name": "Python 3"}},
                "dotnet": {"spec": {"display_name": ".NET"}},
            }
            mock_papermill = Mock()
            mock_papermill.output_dir = "/test"
            mock_config = Mock()
            mock_config.papermill = mock_papermill
            mock_get_config.return_value = mock_config

            executor = PapermillExecutor()
            kernels = executor._get_available_kernels()

            assert "python3" in kernels
            assert "dotnet" in kernels
            # Source primaire en memoire : le sous-process ne doit JAMAIS partir
            mock_subprocess.assert_not_called()

    @pytest.mark.unit
    @patch("subprocess.run")
    def test_get_available_kernels_in_memory_result_is_cached(self, mock_subprocess):
        """Le resultat en memoire est cache : le 2e appel ne re-detecte rien"""
        with patch(
            "jupyter_client.kernelspec.KernelSpecManager"
        ) as mock_ksm, patch(
            "papermill_mcp.core.papermill_executor.get_config"
        ) as mock_get_config:
            mock_ksm.return_value.get_all_specs.return_value = {
                "python3": {"spec": {"display_name": "Python 3"}}
            }
            mock_papermill = Mock()
            mock_papermill.output_dir = "/test"
            mock_config = Mock()
            mock_config.papermill = mock_papermill
            mock_get_config.return_value = mock_config

            executor = PapermillExecutor()
            first = executor._get_available_kernels()
            second = executor._get_available_kernels()

            assert first is second
            mock_ksm.return_value.get_all_specs.assert_called_once()

    @pytest.mark.unit
    @patch("subprocess.run")
    def test_get_available_kernels_empty_discovery_no_subprocess_recall(
        self, mock_subprocess
    ):
        """Decouverte VIDE en memoire : pas de sous-process, et le vide est
        cache — un execute_notebook sans kernel ne doit plus empiler 3 x 60s
        de detection (les 3 sites d'appel partagent le meme cache)."""
        with patch(
            "jupyter_client.kernelspec.KernelSpecManager"
        ) as mock_ksm, patch(
            "papermill_mcp.core.papermill_executor.get_config"
        ) as mock_get_config:
            mock_ksm.return_value.get_all_specs.return_value = {}
            mock_papermill = Mock()
            mock_papermill.output_dir = "/test"
            mock_config = Mock()
            mock_config.papermill = mock_papermill
            mock_get_config.return_value = mock_config

            executor = PapermillExecutor()
            for _ in range(3):  # les 3 sites d'appel d'un meme flow
                assert executor._get_available_kernels() == {}

            # Aucun nouvel appel au sous-process, meme apres une decouverte vide
            mock_subprocess.assert_not_called()
            assert executor._available_kernels == {}

    @pytest.mark.unit
    @patch("subprocess.run")
    def test_get_available_kernels_subprocess_fallback(self, mock_subprocess):
        """KernalSpecManager en echec -> repli sous-process, resultat resolu"""
        mock_result = Mock()
        mock_result.returncode = 0
        mock_result.stdout = '{"kernelspecs": {"python3": {"spec": {"display_name": "Python 3"}}, "dotnet": {"spec": {"display_name": ".NET"}}}}'
        mock_subprocess.return_value = mock_result

        with patch(
            "jupyter_client.kernelspec.KernelSpecManager",
            side_effect=Exception("ksm unavailable"),
        ), patch(
            "papermill_mcp.core.papermill_executor.get_config"
        ) as mock_get_config:
            mock_papermill = Mock()
            mock_papermill.output_dir = "/test"
            mock_papermill.kernel_detection_timeout = 5
            mock_config = Mock()
            mock_config.papermill = mock_papermill
            mock_get_config.return_value = mock_config

            executor = PapermillExecutor()
            kernels = executor._get_available_kernels()

            assert "python3" in kernels
            assert "dotnet" in kernels
            mock_subprocess.assert_called_once()

    @pytest.mark.unit
    @patch("subprocess.run")
    def test_get_available_kernels_failure(self, mock_subprocess):
        """Echec du repli sous-process : vide RENVOYE et surtout CACHE —
        l'ancien comportement ne cachait pas l'echec et relançait la
        detection a chaque site d'appel."""
        mock_result = Mock()
        mock_result.returncode = 1
        mock_result.stderr = "Command failed"
        mock_subprocess.return_value = mock_result

        with patch(
            "jupyter_client.kernelspec.KernelSpecManager",
            side_effect=Exception("ksm unavailable"),
        ), patch(
            "papermill_mcp.core.papermill_executor.get_config"
        ) as mock_get_config:
            mock_papermill = Mock()
            mock_papermill.output_dir = "/test"
            mock_config = Mock()
            mock_config.papermill = mock_papermill
            mock_get_config.return_value = mock_config

            executor = PapermillExecutor()
            assert executor._get_available_kernels() == {}
            assert executor._available_kernels == {}

            # 2e appel : le vide echoue est servi depuis le cache, le
            # sous-process ne repart pas
            assert executor._get_available_kernels() == {}
            mock_subprocess.assert_called_once()

    @pytest.mark.unit
    @patch(
        "builtins.open",
        new_callable=mock_open,
        read_data='{"metadata": {"kernelspec": {"name": "python3"}}}',
    )
    def test_auto_detect_kernel_from_metadata(self, mock_file):
        """Test la detection automatique de kernel depuis les metadonnees"""
        with patch(
            "papermill_mcp.core.papermill_executor.get_config"
        ) as mock_get_config:
            mock_papermill = Mock()
            mock_papermill.output_dir = "/test"
            mock_config = Mock()
            mock_config.papermill = mock_papermill
            mock_get_config.return_value = mock_config

            executor = PapermillExecutor()
            executor._available_kernels = {"python3": {}, "dotnet": {}}

            kernel = executor._auto_detect_kernel("/test/notebook.ipynb")
            assert kernel == "python3"

    @pytest.mark.unit
    @pytest.mark.parametrize(
        "metadata, expected",
        [
            # Another language: running it on python3 fails cell after cell.
            ({"kernelspec": {"name": "lean4-wsl", "language": "lean4"}}, None),
            (
                {
                    "kernelspec": {"name": "rust", "language": "rust"},
                    "language_info": {"name": "Rust"},
                },
                None,
            ),
            # A Python environment under another name here: python3 still runs it.
            (
                {"kernelspec": {"name": "my-env", "language": "python"}},
                "python3",
            ),
            (
                {
                    "kernelspec": {"name": "my-env", "language": "my-env"},
                    "language_info": {"name": "python"},
                },
                "python3",
            ),
            ({"kernelspec": {"name": "my-env"}}, "python3"),
            ({}, "python3"),
        ],
    )
    def test_auto_detect_never_runs_another_language_on_python(
        self, metadata, expected
    ):
        with patch(
            "papermill_mcp.core.papermill_executor.get_config"
        ) as mock_get_config:
            mock_get_config.return_value = Mock(papermill=Mock(output_dir="/test"))
            executor = PapermillExecutor()
            executor._available_kernels = {"python3": {}, "lean4": {}}
            notebook = json.dumps({"cells": [], "metadata": metadata})

            with patch("builtins.open", mock_open(read_data=notebook)):
                assert executor._auto_detect_kernel("/test/nb.ipynb") == expected

    @pytest.mark.unit
    def test_generate_output_path(self):
        """Test la generation de chemin de sortie"""
        with patch(
            "papermill_mcp.core.papermill_executor.get_config"
        ) as mock_get_config:
            mock_papermill = Mock()
            mock_papermill.output_dir = "/test/output"
            mock_config = Mock()
            mock_config.papermill = mock_papermill
            mock_get_config.return_value = mock_config

            executor = PapermillExecutor()

            with patch(
                "papermill_mcp.core.papermill_executor.datetime"
            ) as mock_datetime:
                mock_datetime.now.return_value.strftime.return_value = "20231201_120000"
                output_path = executor._generate_output_path(
                    "/input/test.ipynb", "-executed"
                )

                assert "test-executed_20231201_120000.ipynb" in output_path
                assert "/test/output" in output_path.replace("\\", "/")

    @pytest.mark.unit
    @patch("os.path.exists")
    @pytest.mark.asyncio
    async def test_execute_notebook_file_not_found(self, mock_exists):
        """Test l'execution avec fichier introuvable"""
        mock_exists.return_value = False

        with patch(
            "papermill_mcp.core.papermill_executor.get_config"
        ) as mock_get_config:
            mock_papermill = Mock()
            mock_papermill.output_dir = "/test"
            mock_papermill.timeout = 300
            mock_config = Mock()
            mock_config.papermill = mock_papermill
            mock_get_config.return_value = mock_config

            executor = PapermillExecutor()
            result = await executor.execute_notebook("/non/existent.ipynb")

            assert result.success is False
            assert len(result.errors) == 1
            assert "not found" in result.errors[0]

    @pytest.mark.unit
    def test_extract_error_context(self):
        """Test l'extraction de contexte d'erreur"""
        with patch(
            "papermill_mcp.core.papermill_executor.get_config"
        ) as mock_get_config:
            mock_papermill = Mock()
            mock_papermill.output_dir = "/test"
            mock_config = Mock()
            mock_config.papermill = mock_papermill
            mock_get_config.return_value = mock_config

            executor = PapermillExecutor()

            # Test ModuleNotFoundError
            error = PapermillExecutionError(
                exec_count=1,
                source="import pandas",
                ename="ModuleNotFoundError",
                evalue="No module named 'pandas'",
                traceback=["ModuleNotFoundError: No module named 'pandas'"],
                cell_index=0,
            )
            context = executor._extract_error_context(error)
            assert any("packages are installed" in msg for msg in context)

            # Test TimeoutError
            error = PapermillExecutionError(
                exec_count=2,
                source="long_running_code()",
                ename="TimeoutError",
                evalue="Timeout occurred during execution",
                traceback=["TimeoutError: Timeout occurred during execution"],
                cell_index=1,
            )
            context = executor._extract_error_context(error)
            assert any("timeout" in msg for msg in context)

            # Test FileNotFoundError
            error = PapermillExecutionError(
                exec_count=3,
                source="pd.read_csv('data.csv')",
                ename="FileNotFoundError",
                evalue="data.csv not found",
                traceback=["FileNotFoundError: data.csv not found"],
                cell_index=2,
            )
            context = executor._extract_error_context(error)
            assert any("file paths" in msg for msg in context)


class TestSingletonFunctions:
    """Tests pour les fonctions singleton du module"""

    def teardown_method(self):
        """Nettoyage apres chaque test"""
        close_papermill_executor()

    @pytest.mark.unit
    @patch("papermill_mcp.core.papermill_executor.PapermillExecutor")
    def test_get_papermill_executor_singleton(self, mock_executor_class):
        """Test le pattern singleton de get_papermill_executor"""
        mock_instance = Mock()
        mock_executor_class.return_value = mock_instance

        # Premier appel - cree l'instance
        executor1 = get_papermill_executor()
        assert executor1 == mock_instance

        # Deuxieme appel - retourne la meme instance
        executor2 = get_papermill_executor()
        assert executor2 == mock_instance
        assert executor1 is executor2

        # Verifier qu'une seule instance a ete creee
        mock_executor_class.assert_called_once()

    @pytest.mark.unit
    def test_close_papermill_executor(self):
        """Test la fermeture du singleton"""
        with patch(
            "papermill_mcp.core.papermill_executor.PapermillExecutor"
        ) as mock_executor_class:
            mock_instance = Mock()
            mock_executor_class.return_value = mock_instance

            # Creer l'instance
            executor = get_papermill_executor()
            assert executor == mock_instance

            # Fermer
            close_papermill_executor()
            mock_instance.close.assert_called_once()

            # Verifier qu'une nouvelle instance sera creee
            new_executor = get_papermill_executor()
            assert mock_executor_class.call_count == 2


@pytest.fixture
def mock_config():
    """Fixture pour la configuration mock"""
    mock_papermill = Mock()
    mock_papermill.output_dir = "/test/output"
    mock_papermill.timeout = 300
    config = Mock()
    config.papermill = mock_papermill
    return config


@pytest.fixture
def executor(mock_config):
    """Fixture pour PapermillExecutor mocke"""
    with patch(
        "papermill_mcp.core.papermill_executor.get_config", return_value=mock_config
    ):
        return PapermillExecutor(mock_config)


class TestIntegrationScenarios:
    """Tests d'integration des scenarios complets avec mocks"""

    @pytest.mark.unit
    @pytest.mark.asyncio
    @patch("papermill_mcp.core.papermill_executor.pm.execute_notebook")
    @patch("os.path.exists")
    @patch("os.chdir")
    @patch("os.getcwd")
    async def test_successful_execution_flow(
        self, mock_getcwd, mock_chdir, mock_exists, mock_pm_execute, executor
    ):
        """Test d'un flux d'execution complet reussi"""
        # Configuration des mocks
        mock_exists.return_value = True
        mock_getcwd.return_value = "/original/dir"

        mock_notebook = Mock()
        mock_notebook.cells = [
            Mock(cell_type="code", execution_count=1, outputs=[]),
            Mock(cell_type="markdown"),
            Mock(cell_type="code", execution_count=2, outputs=[]),
        ]
        mock_pm_execute.return_value = mock_notebook

        executor._available_kernels = {"python3": {}}

        # Mocker le fichier pour qu'il soit detecte comme existant
        with patch(
            "builtins.open",
            mock_open(read_data='{"metadata": {"kernelspec": {"name": "python3"}}}'),
        ):
            # Execution
            result = await executor.execute_notebook(
                input_path="/test/input.ipynb", parameters={"param1": "value1"}
            )

        # Verifications
        assert result.success is True
        assert result.input_path == "/test/input.ipynb"
        assert result.metrics.total_cells == 3
        assert result.metrics.executed_cells == 2
        mock_pm_execute.assert_called_once()

        # Verifier que les parametres ont ete passes
        call_args = mock_pm_execute.call_args
        assert call_args[1]["parameters"] == {"param1": "value1"}
        assert call_args[1]["kernel_name"] == "python3"


class TestExecutedNotebookLineEndings:
    """The executed notebook is written by papermill, not by our own writer.

    papermill's LocalHandler.write opens output_path in text mode without
    newline=, so on Windows every line of the executed notebook -- the one
    that carries the cell outputs -- comes back with a CR. The byte-level
    fix of FileUtils.write_notebook never reaches that path (measured by
    myia-po-2024, 04/12: 45 CRLF / 45 LF / 798 bytes).
    """

    CRLF_NOTEBOOK = b'{\r\n "cells": [],\r\n "nbformat": 4\r\n}\r\n'

    @pytest.fixture
    def paths(self):
        # Not pytest's tmp_path: the module-wide fixture stubs Path.mkdir, and
        # tmp_path creates its directory through it.
        with tempfile.TemporaryDirectory() as temp_dir:
            input_path = Path(temp_dir) / "in.ipynb"
            input_path.write_text(
                '{"cells": [], "metadata": {}, "nbformat": 4, "nbformat_minor": 5}',
                encoding="utf-8",
            )
            yield input_path, Path(temp_dir) / "out.ipynb"

    def _write_like_papermill(self, monkeypatch, raise_after_write=False, raise_plain=None):
        """Replace pm.execute_notebook with papermill's write behaviour.

        CRLF is forced rather than produced: LocalHandler.write only translates
        on Windows, and this test must discriminate on the ubuntu CI too.

        raise_plain models the exception papermill does NOT wrap: a timeout
        (nbclient's CellTimeoutError) propagates after the engine saved the
        partial notebook.
        """

        def fake_execute_notebook(**kwargs):
            Path(kwargs["output_path"]).write_bytes(self.CRLF_NOTEBOOK)
            if raise_plain is not None:
                raise raise_plain
            if raise_after_write:
                # papermill's exception takes six positional arguments, no
                # defaults: cell_index, exec_count, source, ename, evalue, traceback.
                raise PapermillExecutionError(
                    0, 1, "print(1)", "Boom", "boom", ["traceback"]
                )
            return Mock(cells=[])

        monkeypatch.setattr(
            "papermill_mcp.core.papermill_executor.pm.execute_notebook",
            fake_execute_notebook,
        )

    @pytest.mark.unit
    def test_successful_execution_returns_an_lf_notebook(
        self, executor, paths, monkeypatch
    ):
        input_path, output_path = paths
        self._write_like_papermill(monkeypatch)

        result = executor._execute_papermill_sync(
            str(input_path), str(output_path), None, "python3", 30, ExecutionMetrics()
        )

        assert result.success is True
        assert b"\r" not in output_path.read_bytes()

    @pytest.mark.unit
    def test_failed_execution_also_returns_an_lf_notebook(
        self, executor, paths, monkeypatch
    ):
        """papermill writes output_path before it raises, partial run included."""
        input_path, output_path = paths
        self._write_like_papermill(monkeypatch, raise_after_write=True)

        result = executor._execute_papermill_sync(
            str(input_path), str(output_path), None, "python3", 30, ExecutionMetrics()
        )

        assert result.success is False
        assert b"\r" not in output_path.read_bytes()

    @pytest.mark.unit
    def test_an_unwrapped_exception_still_leaves_an_lf_notebook(
        self, executor, paths, monkeypatch
    ):
        """A timeout is not a PapermillExecutionError, and it writes too.

        nbclient raises CellTimeoutError through papermill's engine, which
        saves the partial notebook in its own finally before the exception
        propagates. The two original call sites covered success and
        PapermillExecutionError only, so this path reached the outer
        ``except Exception`` of ``execute_notebook`` with a CRLF file.
        """
        input_path, output_path = paths
        self._write_like_papermill(monkeypatch, raise_plain=RuntimeError("timeout"))

        with pytest.raises(RuntimeError):
            executor._execute_papermill_sync(
                str(input_path), str(output_path), None, "python3", 30, ExecutionMetrics()
            )

        assert b"\r" not in output_path.read_bytes()

    @pytest.mark.unit
    def test_a_relative_output_path_lands_where_the_normalization_looks(
        self, executor, monkeypatch
    ):
        """papermill runs under notebook_dir, the read-back under the cwd.

        A relative output_path used to be written under notebook_dir while the
        normalization looked under the server cwd: a silent no-op, or -- when a
        file of that name existed there -- the rewrite of an unrelated file.
        """
        with tempfile.TemporaryDirectory() as work_dir:
            work = Path(work_dir)
            # mkdtemp, not Path.mkdir: the module fixture stubs Path.mkdir.
            notebook_dir = Path(tempfile.mkdtemp(dir=work))
            input_path = notebook_dir / "in.ipynb"
            input_path.write_text('{"cells": []}', encoding="utf-8")
            self._write_like_papermill(monkeypatch)
            # Windows cannot delete the cwd: leave work/ before the TemporaryDirectory does.
            original_cwd = os.getcwd()
            monkeypatch.chdir(work)
            try:
                result = executor._execute_papermill_sync(
                    str(input_path), "out.ipynb", None, "python3", 30, ExecutionMetrics()
                )
            finally:
                os.chdir(original_cwd)

            assert result.success is True
            assert Path(result.output_path) == work / "out.ipynb"
            assert b"\r" not in (work / "out.ipynb").read_bytes()
            assert not (notebook_dir / "out.ipynb").exists()
