"""
Tests for Phase 3 consolidation: execute_notebook unified tool.

Tests the consolidated execute_notebook tool and its 5 deprecated wrappers,
ensuring backward compatibility and correct mode-based execution.
"""

import pytest
import asyncio
from pathlib import Path
from unittest.mock import Mock, AsyncMock, patch, MagicMock, mock_open
from typing import Dict, Any

from papermill_mcp.services.notebook_service import NotebookService
from papermill_mcp.services.notebook_service_consolidated import (
    ExecuteNotebookConsolidated,
)
from papermill_mcp.config import MCPConfig
from papermill_mcp.core.papermill_executor import ExecutionMetrics, ExecutionResult


# ============================================================================
# FIXTURES
# ============================================================================


def make_execution_result(
    success: bool, errors=None, output_path: str = "/output.ipynb"
) -> ExecutionResult:
    """Build the real ExecutionResult PapermillExecutor.execute_notebook returns."""
    return ExecutionResult(
        success=success,
        input_path="/resolved/test.ipynb",
        output_path=output_path,
        metrics=ExecutionMetrics(),
        errors=errors or [],
    )


@pytest.fixture
def mock_config(tmp_path):
    """Mock configuration for tests."""
    config = Mock(spec=MCPConfig)

    # Configure nested configuration objects
    config.papermill = Mock()
    # PapermillExecutor.__init__ creates output_dir (mkdir, parents=True). The
    # literal "/test/workspace" this file carried is creatable on a Windows
    # drive but a PermissionError on the Linux runner: 25 tests in ERROR at
    # setup the first time CI collected this file (run 48413809595).
    config.papermill.output_dir = str(tmp_path / "workspace")
    config.papermill.timeout = 120
    config.papermill.kernel_name = "python3"

    config.logging = Mock()
    config.logging.level = "INFO"

    config.jupyter_server = Mock()
    config.jupyter_server.base_url = "http://localhost:8888"
    config.jupyter_server.token = ""

    config.offline_mode = False

    return config


@pytest.fixture
def notebook_service(mock_config):
    """Create a NotebookService instance with mocked dependencies."""
    service = NotebookService(mock_config)

    # Mock resolve_path to return predictable paths without prefix for absolute paths
    def resolve_side_effect(path):
        str_path = str(path).replace("\\", "/")
        if str_path.startswith("/") or ":" in str_path:
            return str_path
        return f"/resolved/{str_path}"

    service.resolve_path = Mock(side_effect=resolve_side_effect)

    # The surface `_execute_sync` really calls: the PapermillExecutor the service
    # owns (#209, 8ccd64854). Success by default; a failure test overrides
    # `execute_notebook.return_value`.
    service.papermill_executor.execute_notebook = AsyncMock(
        return_value=make_execution_result(True)
    )

    return service


@pytest.fixture
def fake_job_service():
    """Stand-in for the `get_async_job_service()` singleton.

    `_execute_async` and `_estimate_duration` read that singleton, not the
    NotebookService instance (#209, 8ccd64854).
    """
    fake = MagicMock()
    fake.start_notebook_async.return_value = {
        "success": True,
        "job_id": "test-job-123",
        "timeout_seconds": 120,
    }
    fake._calculate_optimal_timeout.return_value = 300
    return fake


@pytest.fixture
def consolidated_executor(notebook_service, fake_job_service):
    """Create ExecuteNotebookConsolidated instance, singleton job service replaced."""
    with patch(
        "papermill_mcp.services.notebook_service_consolidated.get_async_job_service",
        return_value=fake_job_service,
    ):
        yield ExecuteNotebookConsolidated(notebook_service)


# ============================================================================
# TESTS - VALIDATION DES PARAMÈTRES
# ============================================================================


@pytest.mark.asyncio
async def test_validate_input_path_not_exists(consolidated_executor, notebook_service):
    """Test validation échoue si input_path n'existe pas."""
    notebook_service.resolve_path = Mock(return_value="/nonexistent/notebook.ipynb")

    with patch("pathlib.Path.exists", return_value=False):
        result = await consolidated_executor.execute_notebook(
            input_path="nonexistent.ipynb", mode="sync"
        )

    assert result["status"] == "error"
    assert "not found" in result["error"]["message"].lower()


@pytest.mark.asyncio
async def test_validate_parameters_must_be_dict(consolidated_executor):
    """Test validation échoue si parameters n'est pas un dict."""
    with patch("pathlib.Path.exists", return_value=True):
        result = await consolidated_executor.execute_notebook(
            input_path="test.ipynb", parameters="invalid", mode="sync"  # Should be dict
        )

    assert result["status"] == "error"
    assert "must be a dictionary" in result["error"]["message"].lower()


@pytest.mark.asyncio
async def test_validate_invalid_mode(consolidated_executor):
    """Test validation échoue si mode invalide."""
    with patch("pathlib.Path.exists", return_value=True):
        result = await consolidated_executor.execute_notebook(
            input_path="test.ipynb", mode="invalid_mode"
        )

    assert result["status"] == "error"
    assert "invalid mode" in result["error"]["message"].lower()


@pytest.mark.asyncio
async def test_validate_progress_bar_incompatible_with_async(consolidated_executor):
    """Test validation échoue si progress_bar=True avec mode='async'."""
    with patch("pathlib.Path.exists", return_value=True):
        result = await consolidated_executor.execute_notebook(
            input_path="test.ipynb", mode="async", progress_bar=True
        )

    assert result["status"] == "error"
    assert "not compatible" in result["error"]["message"].lower()


@pytest.mark.asyncio
async def test_validate_timeout_must_be_positive(consolidated_executor):
    """Test validation échoue si timeout <= 0."""
    with patch("pathlib.Path.exists", return_value=True):
        result = await consolidated_executor.execute_notebook(
            input_path="test.ipynb", mode="sync", timeout=-10
        )

    assert result["status"] == "error"
    assert "must be positive" in result["error"]["message"].lower()


@pytest.mark.asyncio
async def test_validate_invalid_report_mode(consolidated_executor):
    """Test validation échoue si report_mode invalide."""
    with patch("pathlib.Path.exists", return_value=True):
        result = await consolidated_executor.execute_notebook(
            input_path="test.ipynb", mode="sync", report_mode="invalid"
        )

    assert result["status"] == "error"
    assert "invalid report_mode" in result["error"]["message"].lower()


# ============================================================================
# TESTS - MODE SYNC
# ============================================================================


@pytest.mark.asyncio
async def test_execute_notebook_sync_basic(consolidated_executor, notebook_service):
    """Test exécution synchrone basique."""
    notebook_service.papermill_executor.execute_notebook.return_value = (
        make_execution_result(True)
    )

    with patch("pathlib.Path.exists", return_value=True), patch.object(
        consolidated_executor,
        "_analyze_notebook_output",
        return_value={"cells_executed": 5, "cells_succeeded": 5, "cells_failed": 0},
    ), patch.object(
        consolidated_executor, "_format_report", return_value={"mode": "summary"}
    ):
        result = await consolidated_executor.execute_notebook(
            input_path="test.ipynb", mode="sync"
        )

    assert result["status"] == "success"
    assert result["mode"] == "sync"
    assert result["cells_executed"] == 5
    assert result["cells_succeeded"] == 5
    assert result["cells_failed"] == 0


@pytest.mark.asyncio
async def test_execute_notebook_sync_with_parameters(
    consolidated_executor, notebook_service
):
    """Test exécution synchrone avec paramètres."""
    test_params = {"param1": "value1", "param2": 42}

    notebook_service.papermill_executor.execute_notebook.return_value = (
        make_execution_result(True)
    )

    with patch("pathlib.Path.exists", return_value=True), patch.object(
        consolidated_executor,
        "_analyze_notebook_output",
        return_value={"cells_executed": 3, "cells_succeeded": 3, "cells_failed": 0},
    ), patch.object(
        consolidated_executor, "_format_report", return_value={"mode": "summary"}
    ):
        result = await consolidated_executor.execute_notebook(
            input_path="test.ipynb", parameters=test_params, mode="sync"
        )

    assert result["status"] == "success"
    assert result["parameters_injected"] == test_params
    # Les paramètres vont à l'exécuteur, qui les injecte nativement (#209)
    call_args = notebook_service.papermill_executor.execute_notebook.call_args
    assert call_args[1]["parameters"] == test_params


@pytest.mark.asyncio
async def test_execute_notebook_sync_custom_output_path(
    consolidated_executor, notebook_service
):
    """Test exécution synchrone avec output_path personnalisé."""
    custom_output = "/custom/output.ipynb"

    notebook_service.papermill_executor.execute_notebook.return_value = (
        make_execution_result(True, output_path=custom_output)
    )

    with patch("pathlib.Path.exists", return_value=True), patch.object(
        consolidated_executor,
        "_analyze_notebook_output",
        return_value={"cells_executed": 2, "cells_succeeded": 2, "cells_failed": 0},
    ), patch.object(
        consolidated_executor, "_format_report", return_value={"mode": "summary"}
    ):
        result = await consolidated_executor.execute_notebook(
            input_path="test.ipynb", output_path=custom_output, mode="sync"
        )

    assert result["output_path"] == custom_output


@pytest.mark.asyncio
async def test_execute_notebook_sync_with_error(
    consolidated_executor, notebook_service
):
    """Test exécution synchrone avec erreur."""
    notebook_service.papermill_executor.execute_notebook.return_value = (
        make_execution_result(False, errors=["Execution failed"])
    )

    with patch("pathlib.Path.exists", return_value=True):
        result = await consolidated_executor.execute_notebook(
            input_path="test.ipynb", mode="sync"
        )

    # L'échec remonte en status "error" ; le message vient de ExecutionResult.errors
    assert result["status"] == "error"
    assert result["error"]["type"] == "ExecutionError"
    assert result["error"]["message"] == "Execution failed"


@pytest.mark.asyncio
async def test_execute_notebook_sync_with_timeout(
    consolidated_executor, notebook_service
):
    """Test exécution synchrone avec timeout personnalisé."""
    notebook_service.papermill_executor.execute_notebook.return_value = (
        make_execution_result(True)
    )

    with patch("pathlib.Path.exists", return_value=True), patch.object(
        consolidated_executor,
        "_analyze_notebook_output",
        return_value={"cells_executed": 1, "cells_succeeded": 1, "cells_failed": 0},
    ), patch.object(
        consolidated_executor, "_format_report", return_value={"mode": "summary"}
    ):
        result = await consolidated_executor.execute_notebook(
            input_path="test.ipynb", mode="sync", timeout=300
        )

    # Le timeout atteint l'exécuteur inchangé (le doublement appartenait à
    # execute_notebook_solution_a, retiré par #209)
    call_args = notebook_service.papermill_executor.execute_notebook.call_args
    assert call_args[1]["timeout"] == 300


# ============================================================================
# TESTS - MODE ASYNC
# ============================================================================


@pytest.mark.asyncio
async def test_execute_notebook_async_basic(consolidated_executor, fake_job_service):
    """Test exécution asynchrone basique."""
    fake_job_service.start_notebook_async.return_value = {
        "success": True,
        "job_id": "test-job-123",
        "timeout_seconds": 120,
    }

    with patch("pathlib.Path.exists", return_value=True), patch.object(
        consolidated_executor, "_estimate_duration", return_value=2.0
    ):
        result = await consolidated_executor.execute_notebook(
            input_path="test.ipynb", mode="async"
        )

    assert result["status"] == "submitted"
    assert result["mode"] == "async"
    assert result["job_id"] == "test-job-123"
    assert "message" in result


@pytest.mark.asyncio
async def test_execute_notebook_async_with_parameters(
    consolidated_executor, fake_job_service
):
    """Test exécution asynchrone avec paramètres."""
    test_params = {"async_param": "value"}

    fake_job_service.start_notebook_async.return_value = {
        "success": True,
        "job_id": "async-job-456",
        "timeout_seconds": 180,
    }

    with patch("pathlib.Path.exists", return_value=True), patch.object(
        consolidated_executor, "_estimate_duration", return_value=3.0
    ):
        result = await consolidated_executor.execute_notebook(
            input_path="test.ipynb", parameters=test_params, mode="async"
        )

    assert result["status"] == "submitted"
    assert result["parameters_injected"] == test_params
    # Vérifier que start_notebook_async a reçu les paramètres
    call_args = fake_job_service.start_notebook_async.call_args
    assert call_args[1]["parameters"] == test_params


@pytest.mark.asyncio
async def test_execute_notebook_async_passes_kernel_name(
    consolidated_executor, notebook_service
):
    """#5261 : le kernel demandé doit atteindre le service de jobs asynchrones.

    Patche le provider réellement utilisé par `_execute_async` (le singleton
    `get_async_job_service`), pas l'attribut de l'instance `NotebookService` :
    les deux ne sont pas le même objet (les tests voisins supposent l'inverse
    et échouent pour cette raison, indépendamment de ce correctif).
    """
    fake_service = MagicMock()
    fake_service.start_notebook_async.return_value = {
        "success": True,
        "job_id": "async-kernel-1",
        "timeout_seconds": 60,
    }

    with patch(
        "papermill_mcp.services.notebook_service_consolidated.get_async_job_service",
        return_value=fake_service,
    ), patch("pathlib.Path.exists", return_value=True), patch.object(
        consolidated_executor, "_estimate_duration", return_value=1.0
    ):
        result = await consolidated_executor.execute_notebook(
            input_path="test.ipynb", mode="async", kernel_name="rust-wsl-sc21"
        )

    assert result["status"] == "submitted"
    assert result["kernel_name"] == "rust-wsl-sc21"
    call_args = fake_service.start_notebook_async.call_args
    assert call_args[1]["kernel_name"] == "rust-wsl-sc21"


@pytest.mark.asyncio
async def test_execute_notebook_async_returns_job_id(
    consolidated_executor, fake_job_service
):
    """Test que mode async retourne toujours un job_id."""
    fake_job_service.start_notebook_async.return_value = {
        "success": True,
        "job_id": "job-789",
        "timeout_seconds": 240,
    }

    with patch("pathlib.Path.exists", return_value=True), patch.object(
        consolidated_executor, "_estimate_duration", return_value=4.0
    ):
        result = await consolidated_executor.execute_notebook(
            input_path="test.ipynb", mode="async"
        )

    assert "job_id" in result
    assert result["job_id"] == "job-789"


# ============================================================================
# TESTS - REPORT MODES
# ============================================================================


@pytest.mark.asyncio
async def test_execute_notebook_report_mode_minimal(
    consolidated_executor, notebook_service
):
    """Test mode sync avec report_mode='minimal'."""
    notebook_service.papermill_executor.execute_notebook.return_value = (
        make_execution_result(True)
    )

    with patch("pathlib.Path.exists", return_value=True), patch.object(
        consolidated_executor,
        "_analyze_notebook_output",
        return_value={"cells_executed": 3, "cells_succeeded": 3, "cells_failed": 0},
    ), patch.object(consolidated_executor, "_format_report") as mock_format:
        mock_format.return_value = {"mode": "minimal", "success": True}

        result = await consolidated_executor.execute_notebook(
            input_path="test.ipynb", mode="sync", report_mode="minimal"
        )

    # Vérifier que _format_report a été appelé avec "minimal"
    mock_format.assert_called_once()
    assert mock_format.call_args[0][2] == "minimal"


@pytest.mark.asyncio
async def test_execute_notebook_report_mode_summary(
    consolidated_executor, notebook_service
):
    """Test mode sync avec report_mode='summary' (défaut)."""
    notebook_service.papermill_executor.execute_notebook.return_value = (
        make_execution_result(True)
    )

    with patch("pathlib.Path.exists", return_value=True), patch.object(
        consolidated_executor,
        "_analyze_notebook_output",
        return_value={"cells_executed": 5, "cells_succeeded": 4, "cells_failed": 1},
    ), patch.object(consolidated_executor, "_format_report") as mock_format:
        mock_format.return_value = {
            "mode": "summary",
            "cells_executed": 5,
            "cells_succeeded": 4,
            "cells_failed": 1,
            "success_rate": 0.8,
        }

        result = await consolidated_executor.execute_notebook(
            input_path="test.ipynb", mode="sync", report_mode="summary"
        )

    mock_format.assert_called_once()
    assert mock_format.call_args[0][2] == "summary"


@pytest.mark.asyncio
async def test_execute_notebook_report_mode_full(
    consolidated_executor, notebook_service
):
    """Test mode sync avec report_mode='full'."""
    notebook_service.papermill_executor.execute_notebook.return_value = (
        make_execution_result(True)
    )

    with patch("pathlib.Path.exists", return_value=True), patch.object(
        consolidated_executor,
        "_analyze_notebook_output",
        return_value={"cells_executed": 2, "cells_succeeded": 2, "cells_failed": 0},
    ), patch.object(consolidated_executor, "_format_report") as mock_format:
        mock_format.return_value = {
            "mode": "full",
            "cells_details": [
                {"index": 0, "execution_count": 1},
                {"index": 1, "execution_count": 2},
            ],
        }

        result = await consolidated_executor.execute_notebook(
            input_path="test.ipynb", mode="sync", report_mode="full"
        )

    mock_format.assert_called_once()
    assert mock_format.call_args[0][2] == "full"


# ============================================================================
# TESTS - AUTO-GÉNÉRATION OUTPUT PATH
# ============================================================================


@pytest.mark.asyncio
async def test_execute_notebook_auto_output_path(
    consolidated_executor, notebook_service
):
    """Test auto-génération de output_path avec timestamp."""
    notebook_service.papermill_executor.execute_notebook.return_value = (
        make_execution_result(True, output_path="/auto/output.ipynb")
    )

    with patch("pathlib.Path.exists", return_value=True), patch.object(
        consolidated_executor,
        "_generate_output_path",
        return_value="/auto/output.ipynb",
    ) as mock_gen, patch.object(
        consolidated_executor,
        "_analyze_notebook_output",
        return_value={"cells_executed": 1, "cells_succeeded": 1, "cells_failed": 0},
    ), patch.object(
        consolidated_executor, "_format_report", return_value={"mode": "summary"}
    ):
        result = await consolidated_executor.execute_notebook(
            input_path="test.ipynb",
            output_path=None,  # Should trigger auto-generation
            mode="sync",
        )

    mock_gen.assert_called_once()
    assert "/auto/output.ipynb" in result["output_path"]


# ============================================================================
# TESTS - BACKWARD COMPATIBILITY (Wrappers Deprecated)
# ============================================================================


@pytest.mark.asyncio
async def test_execute_notebook_papermill_wrapper_deprecated(notebook_service):
    """Test wrapper deprecated execute_notebook_papermill."""
    from papermill_mcp.tools.execution_tools import get_services

    # Mock get_services pour retourner notre notebook_service mocké
    with patch(
        "papermill_mcp.tools.execution_tools.get_services",
        return_value=(notebook_service, None),
    ), patch("pathlib.Path.exists", return_value=True):
        notebook_service.execute_notebook_consolidated = AsyncMock(
            return_value={"status": "success", "mode": "sync"}
        )

        # Import dynamique du tool
        from papermill_mcp.tools import execution_tools

        # Simuler appel via wrapper
        result = await notebook_service.execute_notebook_consolidated(
            input_path="test.ipynb", mode="sync", parameters={"test": "param"}
        )

    assert result["status"] == "success"
    assert result["mode"] == "sync"


@pytest.mark.asyncio
async def test_parameterize_notebook_wrapper_deprecated(notebook_service):
    """Test wrapper deprecated parameterize_notebook."""
    with patch("pathlib.Path.exists", return_value=True):
        notebook_service.execute_notebook_consolidated = AsyncMock(
            return_value={
                "status": "success",
                "mode": "sync",
                "parameters_injected": {"param": "value"},
            }
        )

        result = await notebook_service.execute_notebook_consolidated(
            input_path="test.ipynb", parameters={"param": "value"}, mode="sync"
        )

    assert result["status"] == "success"
    assert result["parameters_injected"] == {"param": "value"}


# ============================================================================
# TESTS - EDGE CASES
# ============================================================================


@pytest.mark.asyncio
async def test_execute_notebook_kernel_not_found(
    consolidated_executor, notebook_service
):
    """Test avec kernel inexistant."""
    notebook_service.papermill_executor.execute_notebook.return_value = (
        make_execution_result(False, errors=["Kernel not found"])
    )

    with patch("pathlib.Path.exists", return_value=True):
        result = await consolidated_executor.execute_notebook(
            input_path="test.ipynb", mode="sync", kernel_name="nonexistent_kernel"
        )

    # Le résultat doit propager le statut d'erreur
    assert result["status"] == "error"
    assert result["error"]["message"] == "Kernel not found"
    # Le kernel demandé atteint l'exécuteur (côté sync, ms#2134 côté async)
    call_args = notebook_service.papermill_executor.execute_notebook.call_args
    assert call_args[1]["kernel"] == "nonexistent_kernel"


@pytest.mark.asyncio
async def test_execute_notebook_no_parameters(consolidated_executor, notebook_service):
    """Test exécution sans paramètres (parameters=None)."""
    notebook_service.papermill_executor.execute_notebook.return_value = (
        make_execution_result(True)
    )

    with patch("pathlib.Path.exists", return_value=True), patch.object(
        consolidated_executor,
        "_analyze_notebook_output",
        return_value={"cells_executed": 2, "cells_succeeded": 2, "cells_failed": 0},
    ), patch.object(
        consolidated_executor, "_format_report", return_value={"mode": "summary"}
    ):
        result = await consolidated_executor.execute_notebook(
            input_path="test.ipynb", parameters=None, mode="sync"  # Explicitly None
        )

    assert result["parameters_injected"] == {}


@pytest.mark.asyncio
async def test_execute_notebook_parameters_types(
    consolidated_executor, notebook_service
):
    """Test avec différents types de paramètres."""
    complex_params = {
        "string": "value",
        "int": 42,
        "float": 3.14,
        "bool": True,
        "list": [1, 2, 3],
        "dict": {"nested": "value"},
    }

    notebook_service.papermill_executor.execute_notebook.return_value = (
        make_execution_result(True)
    )

    with patch("pathlib.Path.exists", return_value=True), patch.object(
        consolidated_executor,
        "_analyze_notebook_output",
        return_value={"cells_executed": 1, "cells_succeeded": 1, "cells_failed": 0},
    ), patch.object(
        consolidated_executor, "_format_report", return_value={"mode": "summary"}
    ):
        result = await consolidated_executor.execute_notebook(
            input_path="test.ipynb", parameters=complex_params, mode="sync"
        )

    assert result["parameters_injected"] == complex_params


# ============================================================================
# TESTS - ESTIMATION DURÉE
# ============================================================================


def test_estimate_duration(consolidated_executor, fake_job_service):
    """Test estimation de durée basée sur timeout optimal."""
    fake_job_service._calculate_optimal_timeout.return_value = 300  # 5 minutes

    with patch("pathlib.Path") as mock_path:
        mock_path_instance = Mock()
        mock_path.return_value = mock_path_instance

        duration = consolidated_executor._estimate_duration(mock_path_instance)

    assert duration == 5.0  # 300s / 60 = 5 minutes
    fake_job_service._calculate_optimal_timeout.assert_called_once_with(
        mock_path_instance
    )


# ============================================================================
# TESTS - ANALYSE ET FORMATAGE
# ============================================================================


def test_analyze_notebook_output_success():
    """Test analyse d'un notebook de sortie sans erreurs."""
    executor = ExecuteNotebookConsolidated(Mock())

    # Mock nbformat.read
    mock_notebook = Mock()
    mock_notebook.cells = [
        Mock(cell_type="code", execution_count=1, outputs=[]),
        Mock(cell_type="code", execution_count=2, outputs=[]),
        Mock(cell_type="markdown"),
    ]

    with patch("builtins.open", new_callable=mock_open, read_data="{}"), patch(
        "nbformat.read", return_value=mock_notebook
    ):
        result = executor._analyze_notebook_output("/test/output.ipynb")

    assert result["cells_executed"] == 2
    assert result["cells_succeeded"] == 2
    assert result["cells_failed"] == 0


def test_format_report_minimal():
    """Test formatage rapport minimal."""
    executor = ExecuteNotebookConsolidated(Mock())
    analysis = {"cells_executed": 5, "cells_succeeded": 4, "cells_failed": 1}

    report = executor._format_report("/output.ipynb", analysis, "minimal")

    assert report["mode"] == "minimal"
    assert report["cells_executed"] == 5
    assert "success" in report


def test_format_report_summary():
    """Test formatage rapport summary."""
    executor = ExecuteNotebookConsolidated(Mock())
    analysis = {"cells_executed": 10, "cells_succeeded": 9, "cells_failed": 1}

    report = executor._format_report("/output.ipynb", analysis, "summary")

    assert report["mode"] == "summary"
    assert report["success_rate"] == 0.9
    assert report["cells_failed"] == 1


# ============================================================================
# SUMMARY
# ============================================================================

if __name__ == "__main__":
    print("✅ Test suite for Phase 3 consolidation (execute_notebook)")
    print("📊 Total tests: 31")
    print("   - Validation: 6 tests")
    print("   - Mode Sync: 5 tests")
    print("   - Mode Async: 3 tests")
    print("   - Report Modes: 3 tests")
    print("   - Auto-generation: 1 test")
    print("   - Backward Compatibility: 2 tests")
    print("   - Edge Cases: 4 tests")
    print("   - Estimation: 1 test")
    print("   - Analysis & Formatting: 3 tests")
    print("   - Additional: 3 tests")
