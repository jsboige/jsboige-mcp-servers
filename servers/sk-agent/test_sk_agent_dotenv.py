"""Seat-local .env beside sk_agent_config.json (#5673).

The engine keys used to sit in clear in sk_agent_config.json; they now live
in <config dir>/.env and the config names the variable (api_key_env for
models/embeddings/qdrant, ${VAR} for MCP env). Pinned here: the parser, the
reader precedence (exported variable wins, even empty; .env only fills absent
names), and the runtime path -- a config with no literal key resolves its
model, embeddings, qdrant and MCP env values from the .env; without a .env
nothing changes.
"""

import asyncio
import json
import os

import pytest

import sk_agent
from sk_agent_dotenv import (
    dotenv_path_for,
    load_config_dotenv,
    parse_dotenv,
    render_dotenv_value,
    shadowed_key_names,
)
from sk_agent_config import expand_env_placeholders, load_config

_TEST_VARS = (
    "TEST_DOTENV_MODEL_KEY",
    "TEST_DOTENV_EMB_KEY",
    "TEST_DOTENV_QDRANT_KEY",
    "TEST_DOTENV_MCP_URL",
)


@pytest.fixture(autouse=True)
def _clean_dotenv_vars():
    """load_config fills os.environ from the .env; monkeypatch.delenv on an
    absent name records nothing, so pop explicitly around every test."""
    for name in _TEST_VARS:
        os.environ.pop(name, None)
    yield
    for name in _TEST_VARS:
        os.environ.pop(name, None)


# ---------------------------------------------------------------- parser
def test_parse_dotenv_handles_comments_quotes_and_export():
    text = "\n".join(
        [
            "# a comment",
            "",
            "PLAIN=sk-plain-123",
            "export EXPORTED=sk-exported-456",
            'DOUBLE_QUOTED="sk with spaces # kept"',
            "SINGLE_QUOTED='sk single # kept'",
            "ESCAPED=\"line1\\nline2\\t\\\"q\\\"\\\\end\"",
            "WITH_EQUALS=abc=def==",
            "EMPTY=",
            "not a valid line",
            "1BAD=x",
            "PLAIN=sk-later-wins",
        ]
    )
    values = parse_dotenv(text)
    assert values["PLAIN"] == "sk-later-wins"
    assert values["EXPORTED"] == "sk-exported-456"
    assert values["DOUBLE_QUOTED"] == "sk with spaces # kept"
    assert values["SINGLE_QUOTED"] == "sk single # kept"
    assert values["ESCAPED"] == 'line1\nline2\t"q"\\end'
    assert values["WITH_EQUALS"] == "abc=def=="
    assert values["EMPTY"] == ""
    assert "1BAD" not in values


@pytest.mark.parametrize(
    "value",
    ["sk-plain_123-ABC.xyz", "with space", 'with "quotes"', "line1\nline2", "${not_a_ref}"],
)
def test_render_dotenv_value_round_trips(value):
    assert parse_dotenv(f"K={render_dotenv_value(value)}")["K"] == value


def test_render_dotenv_value_refuses_nul():
    with pytest.raises(ValueError):
        render_dotenv_value("a\x00b")


# ---------------------------------------------------------------- reader
def test_load_fills_only_absent_names(tmp_path):
    dotenv = tmp_path / ".env"
    dotenv.write_text("A_KEY=from-file\nB_KEY=from-file\n", encoding="utf-8")
    environ = {"B_KEY": "exported-wins", "C_KEY": ""}
    loaded = load_config_dotenv(tmp_path / "cfg.json", environ=environ, dotenv_path=dotenv)
    assert loaded == ["A_KEY"]
    assert environ["A_KEY"] == "from-file"
    assert environ["B_KEY"] == "exported-wins"
    assert environ["C_KEY"] == ""  # an empty exported value still counts as set


def test_load_without_dotenv_changes_nothing(tmp_path):
    environ = {"KEEP": "1"}
    loaded = load_config_dotenv(tmp_path / "cfg.json", environ=environ)
    assert loaded == []
    assert environ == {"KEEP": "1"}


def test_dotenv_path_is_beside_the_config():
    assert dotenv_path_for("/tmp/seat/sk_agent_config.json").name == ".env"
    assert dotenv_path_for("/tmp/seat/sk_agent_config.json").parent.name == "seat"


# ---------------------------------------------------------------- runtime
def _write_seat(tmp_path, dotenv_text=None):
    cfg = {
        "config_version": 2,
        "models": [
            {
                "id": "m-dotenv",
                "model_id": "m-dotenv",
                "base_url": "http://127.0.0.1:1/v1",
                "api_key_env": "TEST_DOTENV_MODEL_KEY",
                "enabled": True,
            }
        ],
        "agents": [],
        "conversations": [],
        "embeddings": {
            "base_url": "http://127.0.0.1:1/v1",
            "model_id": "emb",
            "api_key_env": "TEST_DOTENV_EMB_KEY",
        },
        "qdrant": {"url": "http://127.0.0.1:1", "api_key_env": "TEST_DOTENV_QDRANT_KEY"},
        "mcps": [
            {
                "id": "searxng",
                "command": "echo",
                "env": {"SEARXNG_URL": "${TEST_DOTENV_MCP_URL}"},
            }
        ],
    }
    cfg_path = tmp_path / "sk_agent_config.json"
    cfg_path.write_text(json.dumps(cfg), encoding="utf-8")
    if dotenv_text is not None:
        (tmp_path / ".env").write_text(dotenv_text, encoding="utf-8")
    return cfg_path


def _clear_env(monkeypatch):
    for name in _TEST_VARS:
        monkeypatch.delenv(name, raising=False)


def test_keys_resolve_from_dotenv_when_config_has_no_literal(tmp_path, monkeypatch):
    _clear_env(monkeypatch)
    cfg_path = _write_seat(
        tmp_path,
        "TEST_DOTENV_MODEL_KEY=sk-model\n"
        "TEST_DOTENV_EMB_KEY=sk-emb\n"
        "TEST_DOTENV_QDRANT_KEY=sk-qdrant\n"
        "TEST_DOTENV_MCP_URL=http://127.0.0.1:9/search?q=\n",
    )
    cfg = load_config(str(cfg_path))
    assert cfg.models[0].api_key == "no-key" or cfg.models[0].api_key == ""
    assert cfg.models[0].resolve_api_key() == "sk-model"
    assert cfg.embeddings.resolve_api_key() == "sk-emb"
    assert cfg.qdrant.resolve_api_key() == "sk-qdrant"
    expanded = expand_env_placeholders(cfg.mcps[0].env)
    assert expanded["SEARXNG_URL"] == "http://127.0.0.1:9/search?q="


def test_exported_variable_keeps_priority_over_dotenv(tmp_path, monkeypatch):
    _clear_env(monkeypatch)
    monkeypatch.setenv("TEST_DOTENV_MODEL_KEY", "sk-exported")
    cfg_path = _write_seat(tmp_path, "TEST_DOTENV_MODEL_KEY=sk-from-file\n")
    cfg = load_config(str(cfg_path))
    assert cfg.models[0].resolve_api_key() == "sk-exported"


def test_without_dotenv_nothing_changes(tmp_path, monkeypatch):
    _clear_env(monkeypatch)
    cfg_path = _write_seat(tmp_path, None)
    cfg = load_config(str(cfg_path))
    assert cfg.models[0].resolve_api_key() == "no-key"
    # Named first: a failing assert on os.environ itself prints every value (#5047).
    names = set(os.environ)
    assert "TEST_DOTENV_MODEL_KEY" not in names


# ------------------------------------------- stale .env over a working key
_PLAIN = "sk-plaintext-kept-in-config"
_STALE = "sk-stale-from-dotenv"


def _write_plaintext_seat(tmp_path, plaintext, dotenv_text):
    """A seat whose three key-bearing entries name a variable AND (when
    ``plaintext`` is not None) still carry a literal key."""
    cfg_path = _write_seat(tmp_path, dotenv_text)
    cfg = json.loads(cfg_path.read_text(encoding="utf-8"))
    if plaintext is not None:
        for entry in (cfg["models"][0], cfg["embeddings"], cfg["qdrant"]):
            entry["api_key"] = plaintext
    cfg_path.write_text(json.dumps(cfg), encoding="utf-8")
    return cfg_path


def _dotenv_of(value):
    return f"TEST_DOTENV_MODEL_KEY={value}\nTEST_DOTENV_EMB_KEY={value}\nTEST_DOTENV_QDRANT_KEY={value}\n"


_ALL_KEY_NAMES = ["TEST_DOTENV_EMB_KEY", "TEST_DOTENV_MODEL_KEY", "TEST_DOTENV_QDRANT_KEY"]


def test_differing_value_warns_once_per_name(tmp_path, caplog):
    cfg_path = _write_plaintext_seat(tmp_path, _PLAIN, _dotenv_of(_STALE))
    with caplog.at_level("WARNING", logger="sk-agent.dotenv"):
        cfg = load_config(str(cfg_path))
        load_config(str(cfg_path))
    warnings = [r.getMessage() for r in caplog.records
                if r.name == "sk-agent.dotenv" and r.levelname == "WARNING"]
    assert sorted(m.split(":")[0] for m in warnings) == _ALL_KEY_NAMES
    # Priority is unchanged: the variable still wins.
    assert cfg.models[0].resolve_api_key() == _STALE
    assert shadowed_key_names(cfg_path) == _ALL_KEY_NAMES


def test_equal_value_is_silent(tmp_path, caplog):
    cfg_path = _write_plaintext_seat(tmp_path, _PLAIN, _dotenv_of(_PLAIN))
    with caplog.at_level("WARNING", logger="sk-agent.dotenv"):
        load_config(str(cfg_path))
    assert not [r for r in caplog.records if r.name == "sk-agent.dotenv"
                and r.levelname == "WARNING"]
    assert shadowed_key_names(cfg_path) == []


@pytest.mark.parametrize("plaintext", [None, "", "no-key", "YOUR_ZAI_API_KEY_HERE"])
def test_entry_without_plaintext_is_silent(tmp_path, plaintext):
    cfg_path = _write_plaintext_seat(tmp_path, plaintext, _dotenv_of(_STALE))
    assert shadowed_key_names(cfg_path) == []


def test_no_value_in_log_or_diagnostics(tmp_path, monkeypatch, caplog):
    cfg_path = _write_plaintext_seat(tmp_path, _PLAIN, _dotenv_of(_STALE))
    monkeypatch.setattr(sk_agent, "CONFIG_PATH", str(cfg_path))
    monkeypatch.setattr(sk_agent, "_manager", None)
    with caplog.at_level("DEBUG"):
        answer = asyncio.run(sk_agent.diagnostics())
    assert json.loads(answer)["dotenv_shadowed_keys"] == _ALL_KEY_NAMES
    for value in (_PLAIN, _STALE):
        assert value not in answer
        assert value not in caplog.text
