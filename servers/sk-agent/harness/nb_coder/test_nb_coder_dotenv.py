"""nb_coder_driver: the seat .env beside SK_CONFIG fills the environment (#5673).

A migrated seat names its keys (api_key_env) and holds the values in the .env
beside sk_agent_config.json. The driver fills them at launch, from the helper
in its OWN tree (never from SK_DIR, which may be a seat checkout or a tmp dir
in these tests): the credential preflight sees the vars and the sk-agent /
verifier children inherit them. An exported variable keeps priority; without
a .env nothing changes.
"""

import json
import os
import sys
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parent))
import nb_coder_driver as D  # noqa: E402

VAR = "NBC_DOTENV_TEST_KEY"


def _seat(tmp_path, monkeypatch, dotenv=None):
    seat = tmp_path / "seat"
    seat.mkdir(parents=True, exist_ok=True)
    cfg = {
        "config_version": 2,
        "agents": [{"id": "notebook-coder-sol", "model": "nb-sol"}],
        "models": [
            {
                "id": "nb-sol",
                "model_id": "gpt-6.1-sol",
                "base_url": "http://127.0.0.1:3000/v1",
                "api_key_env": VAR,
                "api_key": "no-key",
            }
        ],
    }
    (seat / "sk_agent_config.json").write_text(json.dumps(cfg), encoding="utf-8")
    if dotenv is not None:
        (seat / ".env").write_text(dotenv, encoding="utf-8")
    monkeypatch.setattr(D, "SK_DIR", seat)
    monkeypatch.setattr(D, "SK_CONFIG", seat / "sk_agent_config.json")
    monkeypatch.delenv(VAR, raising=False)
    return seat


def _args():
    return SimpleNamespace(
        agent="notebook-coder-sol", coder_model=None,
        verifier_agent="critic-terra", verifier_model=None,
        max_stage=5, spec_mode="skip", spec_model=None,
    )


def test_seat_dotenv_fills_the_var_and_clears_the_credential_gap(tmp_path, monkeypatch):
    _seat(tmp_path, monkeypatch, dotenv=f"{VAR}=sk-seat-value\n")
    assert D._seat_credential_gaps(_args()), "gap exists before the .env is read"
    loaded = D.load_seat_dotenv()
    assert loaded == [VAR]
    assert os.environ[VAR] == "sk-seat-value"
    assert D._seat_credential_gaps(_args()) == []
    assert D.sk_child_env()[VAR] == "sk-seat-value", "the child inherits the value"


def test_exported_variable_keeps_priority(tmp_path, monkeypatch):
    _seat(tmp_path, monkeypatch, dotenv=f"{VAR}=sk-from-file\n")
    monkeypatch.setenv(VAR, "sk-exported")
    assert D.load_seat_dotenv() == []
    assert os.environ[VAR] == "sk-exported"


def test_without_dotenv_nothing_changes(tmp_path, monkeypatch):
    _seat(tmp_path, monkeypatch, dotenv=None)
    assert D.load_seat_dotenv() == []
    # Named first: a failing assert on os.environ itself prints every value (#5047).
    names = set(os.environ)
    assert VAR not in names
    gaps = D._seat_credential_gaps(_args())
    assert gaps and VAR in gaps[0]
    assert "sk-" not in gaps[0], "the refusal names the variable, never a value"
