"""ms#2517 : le SDK .NET n'est plus ecrit en dur dans l'environnement async.

Les trois chemins MSBuild pointaient une version de SDK ecrite en dur, absente
sur les sieges qui n'ont pas ce SDK : MSBuild echouait alors en cellule 1
("OutputPath" manquant). Le SDK installe est desormais deduit, et ces variables
ne sont posees que si leur dossier existe.
"""

import inspect
from pathlib import Path

import pytest

from papermill_mcp.services.async_job_service import AsyncJobService
from papermill_mcp.utils.dotnet_environment import DotNetEnvironmentInjector

SDK_VARS = ("MSBuildExtensionsPath", "MSBuildSDKsPath", "MSBuildToolsPath")


@pytest.fixture(autouse=True)
def _clean_dotnet_env(monkeypatch):
    """L'env herite peut porter ces variables : on part d'un etat neutre."""
    for name in SDK_VARS + ("DOTNET_ROOT", "DOTNET_HOST_PATH"):
        monkeypatch.delenv(name, raising=False)


def test_source_carries_no_hardcoded_sdk_path():
    """Garde de non-regression : plus aucune version de SDK en dur, plus aucun
    chemin MSBuild litteral dans le module."""
    source = Path(inspect.getfile(AsyncJobService)).read_text(encoding="utf-8")
    assert "sdk\\9." not in source
    assert "sdk/9." not in source
    for name in SDK_VARS:
        assert f'"{name}": "C:' not in source
        assert f'"{name}": "c:' not in source


def test_env_sdk_paths_come_from_the_detected_sdk(tmp_path, monkeypatch):
    """Les trois chemins MSBuild pointent le SDK detecte — un dossier reel."""
    sdk = tmp_path / "sdk" / "10.0.116"
    sdk.mkdir(parents=True)
    # Un SDK reel contient son dossier Sdks (MSBuildSDKsPath y pointe).
    (sdk / "Sdks").mkdir()
    monkeypatch.setattr(
        DotNetEnvironmentInjector,
        "detect_paths",
        lambda self: {
            "DOTNET_ROOT": str(tmp_path),
            "MSBuildExtensionsPath": str(sdk),
            "MSBuildSDKsPath": str(sdk / "Sdks"),
            "MSBuildToolsPath": str(sdk),
        },
    )

    env = AsyncJobService()._build_complete_environment()

    assert env["MSBuildExtensionsPath"] == str(sdk)
    assert env["MSBuildSDKsPath"] == str(sdk / "Sdks")
    assert env["MSBuildToolsPath"] == str(sdk)
    for name in SDK_VARS:
        assert Path(env[name]).exists()


def test_env_has_no_sdk_path_when_none_is_detected(monkeypatch):
    """Aucun SDK detecte -> aucune variable MSBuild (jamais un chemin mort)."""
    monkeypatch.setattr(DotNetEnvironmentInjector, "detect_paths", lambda self: {})

    env = AsyncJobService()._build_complete_environment()

    for name in SDK_VARS:
        assert name not in env


def test_resolve_installed_sdk_path_prefers_the_active_version(tmp_path):
    """La version active prime, et son dossier doit exister."""
    for version in ("9.0.321", "10.0.116"):
        (tmp_path / "sdk" / version).mkdir(parents=True)

    injector = DotNetEnvironmentInjector()
    injector._detect_current_sdk_version = lambda: "9.0.321"

    assert injector._resolve_installed_sdk_path(str(tmp_path)) == tmp_path / "sdk" / "9.0.321"


def test_resolve_installed_sdk_path_falls_back_to_the_highest_installed(tmp_path):
    """Sans version active, la plus haute version installee est choisie."""
    for version in ("8.0.428", "9.0.321", "10.0.116"):
        (tmp_path / "sdk" / version).mkdir(parents=True)

    injector = DotNetEnvironmentInjector()
    injector._detect_current_sdk_version = lambda: None

    assert injector._resolve_installed_sdk_path(str(tmp_path)) == tmp_path / "sdk" / "10.0.116"


def test_resolve_installed_sdk_path_never_returns_a_missing_folder(tmp_path):
    """Une version annoncee mais absente du disque ne doit pas etre retenue."""
    injector = DotNetEnvironmentInjector()
    injector._detect_current_sdk_version = lambda: "9.0.305"

    assert injector._resolve_installed_sdk_path(str(tmp_path)) is None
    assert injector._resolve_installed_sdk_path(None) is None
