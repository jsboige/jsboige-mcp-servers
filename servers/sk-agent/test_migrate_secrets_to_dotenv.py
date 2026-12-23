"""migrate_secrets_to_dotenv.py -- dry-run first, names never values (#5673).

Pinned contract: the default run writes NOTHING and its output carries variable
names and counts only, never a secret value; --apply writes the .env and
rewrites the config so the runtime still resolves every key (now from the
.env); identical values share one variable; placeholders are left alone;
re-running is a no-op; an existing .env holding another value for a planned
name stops the run without writing and without printing either value.
"""

import json

from migrate_secrets_to_dotenv import main, plan_migration
from sk_agent_config import load_config

SECRET_A = "sk-secret-alpha-0001"
SECRET_B = "sk-secret-beta-0002"
SECRET_C = "sk-secret-gamma-0003"

CONFIG = {
    "config_version": 2,
    "models": [
        {
            "id": "glm-5.3",
            "model_id": "glm-5.3",
            "base_url": "http://127.0.0.1:1/v1",
            "api_key_env": "ZAI_API_KEY",
            "api_key": SECRET_A,
            "enabled": True,
        },
        {
            "id": "glm-5.3-flash",
            "model_id": "glm-5.3-flash",
            "base_url": "http://127.0.0.1:1/v1",
            "api_key_env": "ZAI_API_KEY",
            "api_key": SECRET_A,
            "enabled": True,
        },
        {
            "id": "swift-1.5-27b",
            "model_id": "swift-1.5-27b",
            "base_url": "http://127.0.0.1:1/v1",
            "api_key": SECRET_B,
            "enabled": True,
        },
        {
            "id": "placeholder-model",
            "model_id": "placeholder-model",
            "base_url": "http://127.0.0.1:1/v1",
            "api_key": "YOUR_KEY_HERE",
            "enabled": False,
        },
    ],
    "agents": [],
    "conversations": [],
    "embeddings": {"base_url": "http://127.0.0.1:1/v1", "model_id": "emb", "api_key": SECRET_C},
    "qdrant": {"url": "http://127.0.0.1:1", "api_key": SECRET_C},
    "mcps": [
        {
            "id": "searxng",
            "command": "echo",
            "env": {
                "SEARXNG_URL": "http://127.0.0.1:9",
                "PYTHONPATH": "C:/only/this/mcp",
                "AUTH_PASSWORD": "pw-secret-0004",
                "KEEP_PLACEHOLDER": "${KEEP_PLACEHOLDER:-default}",
            },
        }
    ],
}


def _write_config(tmp_path, cfg=None):
    path = tmp_path / "sk_agent_config.json"
    path.write_text(json.dumps(cfg or CONFIG, indent=2), encoding="utf-8")
    return path


def _no_secret_in(captured, *secrets):
    joined = captured.out + captured.err
    for secret in secrets:
        assert secret not in joined, "a secret value leaked to the output"


def test_dry_run_is_default_writes_nothing_and_prints_names_only(tmp_path, capsys):
    cfg_path = _write_config(tmp_path)
    before = cfg_path.read_bytes()
    code = main(["--config", str(cfg_path)])
    cap = capsys.readouterr()
    assert code == 0
    _no_secret_in(cap, SECRET_A, SECRET_B, SECRET_C, "pw-secret-0004")
    assert not (tmp_path / ".env").exists(), "dry-run must not create the .env"
    assert cfg_path.read_bytes() == before, "dry-run must not touch the config"
    assert "ZAI_API_KEY" in cap.out
    assert "SWIFT_1_5_27B_API_KEY" in cap.out
    assert "EMBEDDINGS_API_KEY" in cap.out
    assert "qdrant" in cap.out          # qdrant shares SECRET_C: same variable
    assert "QDRANT_API_KEY" not in cap.out
    assert "variables to create in the .env: 4" in cap.out
    assert "AUTH_PASSWORD" in cap.out
    assert "settings left in the config (no secret): " \
           "mcp searxng env SEARXNG_URL, mcp searxng env PYTHONPATH" in cap.out
    assert "DRY RUN" in cap.out


def test_plan_groups_identical_values_and_skips_placeholders():
    plan = plan_migration(CONFIG)
    by_value = {e.value: e for e in plan.entries}
    # ZAI key shared by two models with a declared name -> one variable.
    assert by_value[SECRET_A].name == "ZAI_API_KEY"
    assert len(by_value[SECRET_A].targets) == 2
    # Medium-less derived name for the model without api_key_env.
    assert by_value[SECRET_B].name == "SWIFT_1_5_27B_API_KEY"
    # embeddings and qdrant share the same value -> one variable, both bound.
    assert by_value[SECRET_C].name == "EMBEDDINGS_API_KEY"
    assert len(by_value[SECRET_C].targets) == 2
    names = {e.name for e in plan.entries}
    assert "KEEP_PLACEHOLDER" not in names, "a ${VAR} placeholder is not a secret"
    assert not any(t[0] == "model" and t[1] == 3 for e in plan.entries for t in e.targets)


def test_apply_moves_keys_to_dotenv_and_runtime_still_resolves(tmp_path, monkeypatch, capsys):
    for var in ("ZAI_API_KEY", "SWIFT_1_5_27B_API_KEY", "EMBEDDINGS_API_KEY", "SEARXNG_URL", "AUTH_PASSWORD"):
        monkeypatch.delenv(var, raising=False)
    cfg_path = _write_config(tmp_path)
    code = main(["--config", str(cfg_path), "--apply"])
    cap = capsys.readouterr()
    assert code == 0, cap.err
    _no_secret_in(cap, SECRET_A, SECRET_B, SECRET_C, "pw-secret-0004")

    written = json.loads(cfg_path.read_text(encoding="utf-8"))
    by_id = {m["id"]: m for m in written["models"]}
    assert "api_key" not in by_id["glm-5.3"]
    assert by_id["glm-5.3"]["api_key_env"] == "ZAI_API_KEY"
    assert "api_key" not in by_id["swift-1.5-27b"]
    assert by_id["swift-1.5-27b"]["api_key_env"] == "SWIFT_1_5_27B_API_KEY"
    assert by_id["placeholder-model"]["api_key"] == "YOUR_KEY_HERE"
    assert "api_key" not in written["embeddings"]
    assert written["embeddings"]["api_key_env"] == "EMBEDDINGS_API_KEY"
    assert "api_key" not in written["qdrant"]
    assert written["qdrant"]["api_key_env"] == "EMBEDDINGS_API_KEY"
    env = written["mcps"][0]["env"]
    assert env["SEARXNG_URL"] == "http://127.0.0.1:9", "a setting stays in its entry"
    assert env["PYTHONPATH"] == "C:/only/this/mcp"
    assert env["AUTH_PASSWORD"] == "${AUTH_PASSWORD}"
    assert env["KEEP_PLACEHOLDER"] == "${KEEP_PLACEHOLDER:-default}"
    # Only the source config is rewritten: no backup carrying the old keys.
    assert sorted(p.name for p in tmp_path.iterdir()) == [".env", "sk_agent_config.json"]

    dotenv_text = (tmp_path / ".env").read_text(encoding="utf-8")
    assert dotenv_text.count(SECRET_A) == 1, "identical values are written once"
    assert dotenv_text.count(SECRET_C) == 1
    # The .env fills the environment of the whole process and of its children.
    assert "PYTHONPATH" not in dotenv_text and "SEARXNG_URL" not in dotenv_text

    # Runtime path: the migrated config + .env resolve the original values.
    try:
        cfg = load_config(str(cfg_path))
        models = {m.id: m for m in cfg.models}
        assert models["glm-5.3"].resolve_api_key() == SECRET_A
        assert models["swift-1.5-27b"].resolve_api_key() == SECRET_B
        assert cfg.embeddings.resolve_api_key() == SECRET_C
        assert cfg.qdrant.resolve_api_key() == SECRET_C
    finally:
        # load_config fills os.environ from the .env; monkeypatch.delenv on an
        # absent name records nothing, so the process would keep the values.
        for var in ("ZAI_API_KEY", "SWIFT_1_5_27B_API_KEY", "EMBEDDINGS_API_KEY",
                    "SEARXNG_URL", "AUTH_PASSWORD"):
            import os
            os.environ.pop(var, None)


def test_apply_is_idempotent(tmp_path, capsys):
    cfg_path = _write_config(tmp_path)
    assert main(["--config", str(cfg_path), "--apply"]) == 0
    capsys.readouterr()
    dotenv_before = (tmp_path / ".env").read_bytes()
    cfg_before = cfg_path.read_bytes()
    code = main(["--config", str(cfg_path), "--apply"])
    cap = capsys.readouterr()
    assert code == 0
    assert "nothing to migrate" in cap.out
    assert (tmp_path / ".env").read_bytes() == dotenv_before
    assert cfg_path.read_bytes() == cfg_before


def test_nothing_to_migrate_creates_no_dotenv(tmp_path, capsys):
    cfg = {
        "config_version": 2,
        "models": [{"id": "m", "api_key_env": "M_KEY", "api_key": "no-key"}],
        "agents": [],
        "mcps": [{"id": "x", "env": {"URL": "${URL}"}}],
    }
    cfg_path = _write_config(tmp_path, cfg)
    code = main(["--config", str(cfg_path), "--apply"])
    capsys.readouterr()
    assert code == 0
    assert not (tmp_path / ".env").exists()


def test_existing_dotenv_with_another_value_refuses_without_printing(tmp_path, capsys):
    cfg_path = _write_config(tmp_path)
    (tmp_path / ".env").write_text("ZAI_API_KEY=sk-someone-elses-key\n", encoding="utf-8")
    cfg_before = cfg_path.read_bytes()
    code = main(["--config", str(cfg_path), "--apply"])
    cap = capsys.readouterr()
    assert code == 1
    assert "ZAI_API_KEY" in cap.err
    _no_secret_in(cap, SECRET_A, SECRET_B, SECRET_C, "sk-someone-elses-key")
    assert cfg_path.read_bytes() == cfg_before, "nothing written on conflict"
    assert "sk-someone-elses-key" in (tmp_path / ".env").read_text(encoding="utf-8")
    assert SECRET_A not in (tmp_path / ".env").read_text(encoding="utf-8")


def test_existing_dotenv_same_value_is_not_rewritten(tmp_path, capsys):
    cfg_path = _write_config(tmp_path)
    existing = f"# keep me\nOTHER=1\nZAI_API_KEY={SECRET_A}\n"
    (tmp_path / ".env").write_text(existing, encoding="utf-8")
    code = main(["--config", str(cfg_path), "--apply"])
    capsys.readouterr()
    assert code == 0
    text = (tmp_path / ".env").read_text(encoding="utf-8")
    assert text.startswith(existing)
    assert text.count(SECRET_A) == 1


def test_env_key_collision_across_mcps_gets_a_suffix(tmp_path, capsys):
    cfg = {
        "config_version": 2,
        "models": [],
        "agents": [],
        "mcps": [
            {"id": "a", "env": {"API_TOKEN": "tok-a"}},
            {"id": "b", "env": {"API_TOKEN": "tok-b"}},
            {"id": "c", "env": {"URL": "http://user:pw@c"}},
        ],
    }
    cfg_path = _write_config(tmp_path, cfg)
    assert main(["--config", str(cfg_path), "--apply"]) == 0
    capsys.readouterr()
    written = json.loads(cfg_path.read_text(encoding="utf-8"))
    envs = [m["env"]["API_TOKEN"] for m in written["mcps"][:2]]
    assert envs[0] == "${API_TOKEN}"
    assert envs[1] == "${API_TOKEN_2}"
    assert written["mcps"][2]["env"]["URL"] == "${URL}", "a URL that carries a password"
    dotenv = (tmp_path / ".env").read_text(encoding="utf-8")
    assert "API_TOKEN=tok-a" in dotenv and "API_TOKEN_2=tok-b" in dotenv
