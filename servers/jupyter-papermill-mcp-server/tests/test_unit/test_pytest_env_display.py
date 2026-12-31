"""Check assertion explanations for one async environment test (without --showlocals)."""

import ast
import os
from pathlib import Path
import subprocess
import sys


def test_environment_membership_failures_do_not_display_values(tmp_path):
    source = (Path(__file__).parent / "test_async_job_service.py").read_text(encoding="utf-8")
    tree = ast.parse(source)
    method = next(
        node for cls in tree.body if isinstance(cls, ast.ClassDef)
        for node in cls.body if isinstance(node, ast.FunctionDef)
        and node.name == "test_build_complete_environment"
    )
    checks = [
        node for node in ast.walk(method)
        if isinstance(node, ast.Assert) and isinstance(node.test, ast.Compare)
        and isinstance(node.test.ops[0], (ast.In, ast.NotIn))
        and isinstance(node.test.comparators[0], ast.Name)
        and node.test.comparators[0].id in ("env", "env_names")
    ]
    assert {ast.literal_eval(node.test.left) for node in checks} >= {
        "CONDA_DEFAULT_ENV", "PYTHONPATH", "ROO_WORKSPACE_DIR", "PATH",
        "JUPYTER_DATA_DIR", "JUPYTER_CONFIG_DIR",
    }
    config = tmp_path / "pytest.ini"
    config.write_text("[pytest]\n", encoding="utf-8")
    env = {key: os.environ[key] for key in (
        "SYSTEMROOT", "WINDIR", "PATH", "TEMP", "TMP", "USERPROFILE",
        "APPDATA", "LOCALAPPDATA",
    ) if key in os.environ}
    env["PYTEST_DISABLE_PLUGIN_AUTOLOAD"] = "1"
    control = tmp_path / "test_control.py"
    control.write_text(
        "def test_control():\n    env = {'PRIVATE': 'synthetic_witness_7142'}\n"
        "    assert 'MISSING' in env\n", encoding="utf-8"
    )
    result = subprocess.run(
        [sys.executable, "-m", "pytest", str(control), "-q", "--tb=short", "-c", str(config)],
        cwd=tmp_path, env=env, capture_output=True, text=True, timeout=30,
    )
    assert result.returncode == 1
    assert "synthetic_witness_7142" in result.stdout + result.stderr
    for index, node in enumerate(checks):
        key = ast.literal_eval(node.test.left)
        present = f"    env[{key!r}] = 'present'\n" if isinstance(node.test.ops[0], ast.NotIn) else ""
        witness = tmp_path / f"test_witness_{index}.py"
        witness.write_text(
            "def test_witness():\n    env = {'PRIVATE': 'synthetic_witness_7142'}\n"
            + present + "    env_names = set(env)\n    "
            + ast.get_source_segment(source, node) + "\n", encoding="utf-8"
        )
        result = subprocess.run(
            [sys.executable, "-m", "pytest", str(witness), "-q", "--tb=short", "-c", str(config)],
            cwd=tmp_path, env=env, capture_output=True, text=True, timeout=30,
        )
        output = result.stdout + result.stderr
        assert result.returncode == 1
        assert "FAILED" in output
        assert "synthetic_witness_7142" not in output
