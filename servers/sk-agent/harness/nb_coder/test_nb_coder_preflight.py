#!/usr/bin/env python3
# --- provenance ---------------------------------------------------------------
# Canonical home is sk-agent: new harness fixes belong here, not in vllm.
# Authored here (#1914 preflight refusals) — no vllm counterpart.
# Harness base is the vllm re-copy @ 7a09e1caec22441d9402ab25a222206c8905bfe1.
# -----------------------------------------------------------------------------
"""Offline pins for the two preflight refusals added 24/11 (o34, o34b).

Both were measured on CoursIA#28079 within one evening, on po-2028:claudish. A creation
grain queued without its twin (`--source-nb`) built a worktree, ran the claim pre-check
and read the issue before answering `notebook-not-found` at stage 0 -- 95 s and nothing on
the issue naming what was missing. A launch whose model credential variable (`ZAI_API_KEY`,
named by the seat config's `api_key_env`) was unset at every scope paid stage 0, opened the
two MCP sessions, and its first model call answered `401 invalid proxy authentication` --
125 s, one call, verdict `stage1-auth-failed`. Each question was answerable before any of
it was paid: the target against the `origin/main` the worktree is cut from, the credential
against the environment sk-agent will inherit.

Pinned here: what each refusal names (and never a value), the exact case it refuses, the
fail-open cases it must leave alone (unreadable config, unknown preset, literal key,
resume, --from-spec, a git tree it cannot read, a path spelled with another case), the
shared trace/ledger contract (24/11, o33: a refusal never destroys the record it resumes),
and the kill switch. Only a local bare repo is contacted; no engine, no MCP session.

28/11 adds a third refusal, `refused-server-drift`: the launches of o66b (CoursIA#28976)
and o69c (CoursIA#29058) took the driver from an origin/main worktree but the sk-agent
SERVER from a seat checkout without #1978, and both died on the MiniMax 400 (2013) that
fix prevents. Pinned: what is compared (the modules the server loads, line endings
ignored), when it is asked (the override is set, a sibling server exists, the two differ),
its place in the order (after the wiring, before the credential) and its kill switch.

29/11 adds a fifth refusal, `refused-agent-unknown` (port of vllm b402fadca7 / vllm#455, on
the premise re-measured here): every nb_coder call sends its agent id as
`agent_spec.extends`, and the server looks that id up exactly as written -- a non-empty
unknown id is refused by name on the FIRST call, after the worktree and the claim; an EMPTY
id is served by the config's default agent, with no refusal anywhere. Pinned: the typo and
the `id[model]` suffix, the empty id, the two roles and the stage the verifier joins at, what
cannot accuse (an unreadable config, a config that defines no agent at all, a version-1
config read as the server migrates it),
its place in the order (after the target) and the shared trace/ledger/stdout contract.

The argument boundary (29/11, port of vllm 0045cbce69): `--out-dir` is made absolute once,
right after parse_args, so its first reader never meets a relative spelling.
"""
import json
import subprocess
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent))
import nb_coder_driver as D  # noqa: E402


# ---------------------------------------------------------------- fixtures
def _seat(monkeypatch, tmp_path, agents=(), models=()):
    """A seat whose five wired paths resolve, and whose config carries the given entries."""
    seat = tmp_path / "seat"
    monkeypatch.delenv("NBCODER_SK_DIR", raising=False)   # the server-drift check reads it
    (seat / "venv/Scripts").mkdir(parents=True)
    (seat / "sk_agent.py").write_text("# stub\n", encoding="utf-8")
    (seat / "venv/Scripts/python.exe").write_text("", encoding="utf-8")
    (seat / "no-python.exe").write_text("", encoding="utf-8")
    (seat / "no-papermill").mkdir()
    (seat / "sk_agent_config.json").write_text(
        json.dumps({"agents": list(agents), "models": list(models)}), encoding="utf-8")
    monkeypatch.setattr(D, "SK_DIR", seat)
    monkeypatch.setattr(D, "SK_PY", seat / "venv/Scripts/python.exe")
    monkeypatch.setattr(D, "SK_CONFIG", seat / "sk_agent_config.json")
    monkeypatch.setattr(D, "PM_PY", seat / "no-python.exe")
    monkeypatch.setattr(D, "PM_CWD", seat / "no-papermill")
    return seat


def _args(tmp_path, **kw):
    base = dict(issue=28079, notebook="S/N.ipynb", source_nb=None, from_spec=False,
                meta_from=None, repo=str(tmp_path / "repo"), out_dir=str(tmp_path / "out"),
                lane="myia-po-2028:claudish", verify_from=None, revise_from=None,
                max_stage=5, agent="notebook-coder-sol", verifier_agent="critic-terra",
                coder_model=None, verifier_model=None, spec_mode="skip", spec_model=None)
    base.update(kw)
    return SimpleNamespace(**base)


def _argv(tmp_path, *extra):
    return ["nb_coder_driver.py", "--issue", "28079", "--notebook", "S/N.ipynb",
            "--repo", str(tmp_path / "repo"), "--max-stage", "5",
            "--out-dir", str(tmp_path / "out"), "--worktree", str(tmp_path / "wt"),
            "--lane", "myia-po-2028:claudish",
            "--agent", "notebook-coder-sol", "--verifier-agent", "critic-terra", *extra]


def _git(*argv):
    p = subprocess.run(["git", *argv], capture_output=True, text=True,
                       encoding="utf-8", errors="replace")
    assert p.returncode == 0, p.stderr
    return p.stdout


def _repo_with(tmp_path, files=("S/Present.ipynb",), contents=None):
    """A work repo whose origin/main holds exactly `files`."""
    origin = tmp_path / "origin.git"
    _git("init", "--bare", "-q", str(origin))
    seed = tmp_path / "seed"
    _git("init", "-q", str(seed))
    _git("-C", str(seed), "config", "user.email", "preflight@test")
    _git("-C", str(seed), "config", "user.name", "preflight")
    for rel in files:
        p = seed / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text((contents or {}).get(rel, "{}\n"), encoding="utf-8")
    _git("-C", str(seed), "add", "-A")
    _git("-C", str(seed), "commit", "-q", "-m", "seed")
    _git("-C", str(seed), "branch", "-M", "main")
    _git("-C", str(seed), "remote", "add", "origin", str(origin))
    _git("-C", str(seed), "push", "-q", "origin", "main")
    repo = tmp_path / "repo"
    _git("init", "-q", str(repo))
    _git("-C", str(repo), "remote", "add", "origin", str(origin))
    return repo


_GAPPED_MODELS = [{"id": "nb-sol", "model_id": "gpt-6.1-sol",
                   "base_url": "http://127.0.0.1:3000/v1",
                   "api_key_env": "NBC_PF_CODER_KEY", "api_key": "no-key"},
                  {"id": "nb-terra", "model_id": "gpt-6.1-terra",
                   "base_url": "http://127.0.0.1:3000/v1",
                   "api_key_env": "NBC_PF_VERIFIER_KEY", "api_key": "no-key"}]
_GAPPED_AGENTS = [{"id": "notebook-coder-sol", "model": "nb-sol"},
                  {"id": "critic-terra", "model": "nb-terra"}]


# ---------------------------------------------------------------- credential (o34b)
def test_an_unset_api_key_env_is_refused_by_name_and_before_any_worktree(monkeypatch, tmp_path):
    """Measured o34b: the variable sk-agent resolves was unset; the 401 arrived at stage 1."""
    monkeypatch.delenv("NBC_PF_CODER_KEY", raising=False)
    monkeypatch.delenv("NBC_PF_VERIFIER_KEY", raising=False)
    _seat(monkeypatch, tmp_path, agents=_GAPPED_AGENTS, models=_GAPPED_MODELS)
    monkeypatch.setattr(sys, "argv", _argv(tmp_path))
    with pytest.raises(SystemExit) as e:
        D.main()
    assert e.value.code == 2
    rec = json.loads((tmp_path / "out" / "issue-28079.json").read_text(encoding="utf-8"))
    assert rec["verdict"] == "refused-credential-unresolved"
    assert rec["credential_missing"], "the refusal must name what it found"
    joined = "\n".join(rec["credential_missing"])
    assert "coder" in joined and "notebook-coder-sol" in joined and "nb-sol" in joined
    assert "$NBC_PF_CODER_KEY" in joined and "not set" in joined
    assert not (tmp_path / "wt").exists(), "no worktree may be built before this refusal"
    led = json.loads((tmp_path / "out" / "ledger.jsonl").read_text(encoding="utf-8").splitlines()[-1])
    assert led["verdict"] == "refused-credential-unresolved"
    assert "$NBC_PF_CODER_KEY" in led["refusal"], "the journal line carries the remedy"


def test_the_credential_refusal_never_carries_a_value(monkeypatch, tmp_path, capsys):
    monkeypatch.setenv("NBC_PF_VERIFIER_KEY", "sk-value-that-must-never-be-printed")
    monkeypatch.delenv("NBC_PF_CODER_KEY", raising=False)
    _seat(monkeypatch, tmp_path, agents=_GAPPED_AGENTS, models=_GAPPED_MODELS)
    monkeypatch.setattr(sys, "argv", _argv(tmp_path))
    with pytest.raises(SystemExit):
        D.main()
    printed = capsys.readouterr().err
    trace = (tmp_path / "out" / "issue-28079.json").read_text(encoding="utf-8")
    ledger = (tmp_path / "out" / "ledger.jsonl").read_text(encoding="utf-8")
    for blob in (printed, trace, ledger):
        assert "sk-value-that-must-never-be-printed" not in blob
        assert "$NBC_PF_CODER_KEY" in blob


def test_a_literal_key_is_a_fallback_and_refuses_nothing(monkeypatch, tmp_path):
    """sk-agent's resolve_api_key() falls back to the literal: the launch would authenticate."""
    monkeypatch.delenv("NBC_PF_CODER_KEY", raising=False)
    models = [{"id": "nb-sol", "api_key_env": "NBC_PF_CODER_KEY", "api_key": "a-real-literal"}]
    _seat(monkeypatch, tmp_path, agents=[{"id": "notebook-coder-sol", "model": "nb-sol"}],
          models=models)
    assert D._seat_credential_gaps(_args(tmp_path, max_stage=1)) == []


def test_the_verifier_is_asked_only_from_stage_4(monkeypatch, tmp_path):
    """Stage 3 never calls the verifier: its credential is nobody's question before stage 4."""
    monkeypatch.setenv("NBC_PF_CODER_KEY", "set")
    monkeypatch.delenv("NBC_PF_VERIFIER_KEY", raising=False)
    _seat(monkeypatch, tmp_path, agents=_GAPPED_AGENTS, models=_GAPPED_MODELS)
    assert D._seat_credential_gaps(_args(tmp_path, max_stage=3)) == []
    gaps = D._seat_credential_gaps(_args(tmp_path, max_stage=4))
    assert len(gaps) == 1 and gaps[0].startswith("verifier:")


def test_the_spec_turn_is_asked_when_spec_mode_runs(monkeypatch, tmp_path):
    monkeypatch.setenv("NBC_PF_CODER_KEY", "set")
    monkeypatch.delenv("NBC_PF_VERIFIER_KEY", raising=False)
    models = _GAPPED_MODELS + [{"id": "gpt-spec", "api_key_env": "NBC_PF_SPEC_KEY"}]
    _seat(monkeypatch, tmp_path, agents=_GAPPED_AGENTS, models=models)
    monkeypatch.delenv("NBC_PF_SPEC_KEY", raising=False)
    args = _args(tmp_path, max_stage=1, spec_mode="run", spec_model="gpt-spec")
    gaps = D._seat_credential_gaps(args)
    assert len(gaps) == 1 and gaps[0].startswith("spec:") and "$NBC_PF_SPEC_KEY" in gaps[0]


def test_what_the_check_cannot_read_is_left_to_sk_agent(monkeypatch, tmp_path):
    seat = _seat(monkeypatch, tmp_path)
    (seat / "sk_agent_config.json").write_text("{not json", encoding="utf-8")
    assert D._seat_credential_gaps(_args(tmp_path)) == []
    (seat / "sk_agent_config.json").write_text(json.dumps(
        {"agents": [{"id": "unknown-preset"}], "models": []}), encoding="utf-8")
    assert D._seat_credential_gaps(_args(tmp_path)) == []


def test_the_kill_switch_disables_the_credential_check(monkeypatch, tmp_path):
    monkeypatch.delenv("NBC_PF_CODER_KEY", raising=False)
    monkeypatch.setenv("NBCODER_PREFLIGHT_CREDENTIALS", "0")
    _seat(monkeypatch, tmp_path, agents=_GAPPED_AGENTS, models=_GAPPED_MODELS)
    assert D._seat_credential_gaps(_args(tmp_path)) == []


# ---------------------------------------------------------------- target (o34)
def test_a_creation_grain_without_a_twin_is_refused_before_the_worktree(monkeypatch, tmp_path):
    """Measured o34: the target was absent from origin/main and the queue line named no twin."""
    monkeypatch.delenv("NBC_PF_CODER_KEY", raising=False)
    _repo_with(tmp_path)                       # origin/main holds S/Present.ipynb, not S/N.ipynb
    _seat(monkeypatch, tmp_path)
    monkeypatch.setattr(sys, "argv", _argv(tmp_path))
    with pytest.raises(SystemExit) as e:
        D.main()
    assert e.value.code == 2
    rec = json.loads((tmp_path / "out" / "issue-28079.json").read_text(encoding="utf-8"))
    assert rec["verdict"] == "refused-target-unresolved"
    assert rec["target_gap"]["reason"] == "creation-grain-without-twin"
    assert rec["target_gap"]["target"] == "S/N.ipynb"
    assert len(rec["target_gap"]["origin_main"]) == 10
    assert "--source-nb" in rec["refusal"] and "--from-spec" in rec["refusal"]
    assert not (tmp_path / "wt").exists(), "no worktree may be built before this refusal"
    led = json.loads((tmp_path / "out" / "ledger.jsonl").read_text(encoding="utf-8").splitlines()[-1])
    assert led["verdict"] == "refused-target-unresolved"


def test_the_refusal_prints_its_verdict_line_on_stdout(monkeypatch, tmp_path, capsys):
    """28/11, CoursIA#29058: a detached driver reaps with an unknown return code, so the
    scheduler reads the verdict from stdout alone. ap.error printed none: the refusal read
    as '' (a run failure) and the scheduler released the grain's claim."""
    _repo_with(tmp_path)
    _seat(monkeypatch, tmp_path)
    monkeypatch.setattr(sys, "argv", _argv(tmp_path))
    with pytest.raises(SystemExit):
        D.main()
    lines = [l for l in capsys.readouterr().out.splitlines() if l.strip()]
    assert json.loads(lines[-1]) == {"issue": 28079, "verdict": "refused-target-unresolved",
                                     "calls": 0}


def test_a_named_twin_absent_from_origin_main_is_refused_too(monkeypatch, tmp_path):
    _repo_with(tmp_path)
    _seat(monkeypatch, tmp_path)
    monkeypatch.setattr(sys, "argv", _argv(tmp_path, "--source-nb", "S/Missing.ipynb"))
    with pytest.raises(SystemExit):
        D.main()
    rec = json.loads((tmp_path / "out" / "issue-28079.json").read_text(encoding="utf-8"))
    assert rec["verdict"] == "refused-target-unresolved"
    assert rec["target_gap"]["reason"] == "source-nb-absent"
    assert rec["target_gap"]["source_nb"] == "S/Missing.ipynb"


def test_a_resolvable_launch_refuses_nothing(monkeypatch, tmp_path):
    """origin/main holds S/Present.ipynb; S/N.ipynb is a creation target."""
    _repo_with(tmp_path)
    _seat(monkeypatch, tmp_path)
    assert D._launch_target_gap(_args(tmp_path, notebook="S/Present.ipynb")) is None, \
        "a target on origin/main is a correction"
    assert D._launch_target_gap(_args(tmp_path, source_nb="S/Present.ipynb")) is None, \
        "an absent target with a present twin is a creation"


def test_a_resume_and_from_spec_carry_their_creation_mode_elsewhere(monkeypatch, tmp_path):
    _repo_with(tmp_path)
    _seat(monkeypatch, tmp_path)
    assert D._launch_target_gap(_args(tmp_path, revise_from=str(tmp_path / "t.json"))) is None
    assert D._launch_target_gap(_args(tmp_path, verify_from=str(tmp_path / "t.json"))) is None
    assert D._launch_target_gap(_args(tmp_path, from_spec=True,
                                       meta_from="S/Present.ipynb")) is None


def test_the_other_three_answers_of_run_s_target_resolution_are_asked_too(monkeypatch, tmp_path):
    """`run()` draws four verdicts from the same ref alone; one spend per answer is one too many."""
    _repo_with(tmp_path)
    _seat(monkeypatch, tmp_path)
    already = D._launch_target_gap(_args(tmp_path, notebook="S/Present.ipynb",
                                         source_nb="S/Present.ipynb"))
    assert already["reason"] == "target-already-exists", \
        "a creation flag on a target that exists is refused by run() after the worktree"
    spec = D._launch_target_gap(_args(tmp_path, notebook="S/Present.ipynb", from_spec=True,
                                      meta_from="S/Present.ipynb"))
    assert spec["reason"] == "target-already-exists"
    meta = D._launch_target_gap(_args(tmp_path, source_nb="S/Present.ipynb",
                                      meta_from="S/Missing.ipynb"))
    assert meta["reason"] == "meta-from-not-found" and meta["meta_from"] == "S/Missing.ipynb"
    first = D._launch_target_gap(_args(tmp_path, notebook="S/Present.ipynb",
                                       source_nb="S/Present.ipynb", meta_from="S/Missing.ipynb"))
    assert first["reason"] == "target-already-exists", "run()'s own order: target before meta"


def test_a_repo_git_cannot_read_is_never_an_absence(tmp_path):
    """The existing suite's `--repo D:/repo`: fetch fails, nothing is answered, nothing refused."""
    assert D._launch_target_gap(_args(tmp_path, repo=str(tmp_path / "no-such-repo"))) is None


def test_a_path_git_says_exists_on_disk_is_never_an_absence(monkeypatch, tmp_path):
    """A case-mismatched or untracked spelling is found by the Windows worktree: stay out."""
    repo = _repo_with(tmp_path)
    (repo / "S").mkdir()
    (repo / "S/N.ipynb").write_text("{}\n", encoding="utf-8")
    _seat(monkeypatch, tmp_path)
    assert D._launch_target_gap(_args(tmp_path)) is None


# ---------------------------------------------------------------- server (28/11)
def _driver_tree(monkeypatch, tmp_path, files):
    """A sk-agent root holding `files`, with the driver placed at its harness/nb_coder/."""
    tree = tmp_path / "tree"
    (tree / "harness/nb_coder").mkdir(parents=True)
    for rel, text in files.items():
        (tree / rel).write_bytes(text.encode("utf-8"))
    monkeypatch.setattr(D, "HERE", tree / "harness/nb_coder")
    return tree


_SERVER = {"sk_agent.py": "import os\nimport sk_agent_turns\nfrom sk_conv import Runner\n",
           "sk_agent_turns.py": "def repair():\n    return 1978\n",
           "sk_conv.py": "def Runner():\n    import sk_lazy\n",
           "sk_lazy.py": "LAZY = 1\n",
           "bench.py": "import sk_agent\n"}


def _server_seat(monkeypatch, tmp_path, files):
    seat = _seat(monkeypatch, tmp_path)
    for rel, text in files.items():
        (seat / rel).write_bytes(text.encode("utf-8"))
    monkeypatch.setenv("NBCODER_SK_DIR", str(seat))
    return seat


def test_a_server_from_another_checkout_is_refused_before_any_worktree(monkeypatch, tmp_path,
                                                                      capsys):
    """Measured o66b/o69c: driver on origin/main, server on a checkout without #1978."""
    _driver_tree(monkeypatch, tmp_path, _SERVER)
    stale = dict(_SERVER, **{"sk_agent_turns.py": "def repair():\n    return 0\n"})
    stale.pop("sk_lazy.py")
    _server_seat(monkeypatch, tmp_path, stale)
    monkeypatch.setattr(sys, "argv", _argv(tmp_path))
    with pytest.raises(SystemExit) as e:
        D.main()
    assert e.value.code == 2
    rec = json.loads((tmp_path / "out" / "issue-28079.json").read_text(encoding="utf-8"))
    assert rec["verdict"] == "refused-server-drift"
    assert rec["server_drift"]["drifted"] == ["sk_agent_turns.py", "sk_lazy.py (absent)"]
    assert rec["server_drift"]["driver_tree"] == str((tmp_path / "tree").resolve())
    assert "NBCODER_SK_DIR" in rec["refusal"]
    assert "NBCODER_PREFLIGHT_SERVER_DRIFT=0" in rec["refusal"]
    assert not (tmp_path / "wt").exists(), "no worktree may be built before this refusal"
    led = json.loads((tmp_path / "out" / "ledger.jsonl").read_text(encoding="utf-8").splitlines()[-1])
    assert led["verdict"] == "refused-server-drift" and "sk_agent_turns.py" in led["refusal"]
    out = [l for l in capsys.readouterr().out.splitlines() if l.strip()]
    assert json.loads(out[-1]) == {"issue": 28079, "verdict": "refused-server-drift", "calls": 0}


def test_the_same_server_with_other_line_endings_refuses_nothing(monkeypatch, tmp_path):
    """A CRLF checkout of the same commit is the same server."""
    _driver_tree(monkeypatch, tmp_path, _SERVER)
    _server_seat(monkeypatch, tmp_path,
                 {k: v.replace("\n", "\r\n") for k, v in _SERVER.items()})
    assert D._server_drift() is None


def test_only_what_the_server_loads_is_compared(monkeypatch, tmp_path):
    """A script beside the server that it never imports is not the server; a module it
    imports inside a function is."""
    tree = _driver_tree(monkeypatch, tmp_path, _SERVER)
    assert D._server_modules(tree) == ["sk_agent.py", "sk_agent_turns.py", "sk_conv.py",
                                       "sk_lazy.py"]
    _server_seat(monkeypatch, tmp_path, dict(_SERVER, **{"bench.py": "# another bench\n",
                                                          "local_extra.py": "X = 1\n"}))
    assert D._server_drift() is None
    (tmp_path / "seat" / "sk_lazy.py").write_text("LAZY = 2\n", encoding="utf-8")
    assert D._server_drift()["drifted"] == ["sk_lazy.py"]


def test_the_real_tree_compares_the_modules_of_the_founding_incident():
    """#1978 changed sk_agent.py and sk_agent_turns.py: both must be in the compared set."""
    root = (Path(D.__file__).resolve().parent / "../..").resolve()
    mods = D._server_modules(root)
    assert {"sk_agent.py", "sk_agent_turns.py", "sk_context_condensation.py"} <= set(mods)
    assert not any(m.startswith("test_") for m in mods)


def test_what_the_check_cannot_be_sure_of_refuses_nothing(monkeypatch, tmp_path):
    tree = _driver_tree(monkeypatch, tmp_path, _SERVER)
    seat = _server_seat(monkeypatch, tmp_path, {"sk_agent.py": "# stale\n"})
    monkeypatch.delenv("NBCODER_SK_DIR")
    assert D._server_drift() is None, "without the override, SK_DIR is the sibling or legacy"
    monkeypatch.setenv("NBCODER_SK_DIR", str(tree))
    monkeypatch.setattr(D, "SK_DIR", tree)
    assert D._server_drift() is None, "the override names the driver's own tree"
    monkeypatch.setenv("NBCODER_SK_DIR", str(seat))
    monkeypatch.setattr(D, "SK_DIR", seat)
    monkeypatch.setattr(D, "HERE", tmp_path / "lone/harness/nb_coder")
    assert D._server_drift() is None, "a driver with no sibling server has nothing to compare"


def test_the_kill_switch_disables_the_server_check(monkeypatch, tmp_path):
    _driver_tree(monkeypatch, tmp_path, _SERVER)
    _server_seat(monkeypatch, tmp_path, {"sk_agent.py": "# stale\n"})
    assert D._server_drift() is not None
    monkeypatch.setenv("NBCODER_PREFLIGHT_SERVER_DRIFT", "0")
    assert D._server_drift() is None


def test_the_server_is_asked_after_the_wiring_and_before_the_credential(monkeypatch, tmp_path):
    _driver_tree(monkeypatch, tmp_path, _SERVER)
    seat = _server_seat(monkeypatch, tmp_path, {"sk_agent.py": "# stale\n"})
    (seat / "sk_agent_config.json").write_text(
        json.dumps({"agents": _GAPPED_AGENTS, "models": _GAPPED_MODELS}), encoding="utf-8")
    monkeypatch.delenv("NBC_PF_CODER_KEY", raising=False)
    monkeypatch.setattr(sys, "argv", _argv(tmp_path))
    with pytest.raises(SystemExit):
        D.main()
    rec = json.loads((tmp_path / "out" / "issue-28079.json").read_text(encoding="utf-8"))
    assert rec["verdict"] == "refused-server-drift" and "credential_missing" not in rec
    monkeypatch.setattr(D, "PM_CWD", tmp_path / "no-such-dir")
    with pytest.raises(SystemExit):
        D.main()
    rec = json.loads((tmp_path / "out" / "issue-28079.json").read_text(encoding="utf-8"))
    assert rec["verdict"] == "refused-wiring-unresolved" and "server_drift" not in rec


# ---------------------------------------------------------------- agent (29/11)
_AGENTS = [{"id": "notebook-coder-sol", "model": "nb-sol"},
           {"id": "critic-terra", "model": "nb-terra"},
           {"id": "seat-default", "model": "nb-sol"}]


def _agents_seat(monkeypatch, tmp_path, agents=_AGENTS):
    """A seat whose config is version 2 and defines `agents`."""
    seat = _seat(monkeypatch, tmp_path)
    (seat / "sk_agent_config.json").write_text(
        json.dumps({"config_version": 2, "agents": list(agents), "models": []}), encoding="utf-8")
    return seat


def test_a_typo_in_the_agent_id_is_refused_before_any_worktree(monkeypatch, tmp_path, capsys):
    """Measured 29/11: the server answers `agent_spec.extends '<id>' not found` -- on the
    first model call, so after stage 0 and the claim. The same answer costs zero here."""
    _repo_with(tmp_path)                       # origin/main holds S/Present.ipynb: a correction
    _agents_seat(monkeypatch, tmp_path)
    monkeypatch.setattr(sys, "argv", _argv(tmp_path, "--notebook", "S/Present.ipynb",
                                           "--agent", "notebook-coder-minmax"))
    with pytest.raises(SystemExit) as e:
        D.main()
    assert e.value.code == 2
    rec = json.loads((tmp_path / "out" / "issue-28079.json").read_text(encoding="utf-8"))
    assert rec["verdict"] == "refused-agent-unknown"
    (found,) = rec["agent_unknown"]
    assert found.startswith("coder:") and "'notebook-coder-minmax'" in found
    for known in ("critic-terra", "notebook-coder-sol", "seat-default"):
        assert known in found, "the refusal lists what the config does define"
    assert "target_gap" not in rec and "credential_missing" not in rec
    assert not (tmp_path / "wt").exists(), "no worktree may be built before this refusal"
    led = json.loads((tmp_path / "out" / "ledger.jsonl").read_text(encoding="utf-8").splitlines()[-1])
    assert led["verdict"] == "refused-agent-unknown" and "notebook-coder-minmax" in led["refusal"]
    out = [l for l in capsys.readouterr().out.splitlines() if l.strip()]
    assert json.loads(out[-1]) == {"issue": 28079, "verdict": "refused-agent-unknown", "calls": 0}
    assert "--coder-model" in led["refusal"], "the remedy names the per-step model flags"


def test_a_model_suffix_on_the_agent_id_is_refused_like_a_typo(monkeypatch, tmp_path):
    """Measured 29/11: `agent_spec.extends 'notebook-coder-sol[fake-local]' not found` -- the
    server strips an `id[model]` suffix on its legacy resolution, not on the spec path every
    nb_coder call takes. vllm#455 pinned the opposite; this tree measures this."""
    _agents_seat(monkeypatch, tmp_path)
    (found,) = D._unknown_agents(_args(tmp_path, agent="notebook-coder-sol[fake-local]",
                                       max_stage=1))
    assert "'notebook-coder-sol[fake-local]'" in found and "exactly as written" in found


def test_an_empty_agent_id_is_refused_naming_the_default_agent(monkeypatch, tmp_path):
    """Measured 29/11: `--agent ""` leaves `extends` falsy, the server creates the config's
    DEFAULT agent and calls its model -- the 16/11 substitution, through the empty id."""
    _agents_seat(monkeypatch, tmp_path)
    (found,) = D._unknown_agents(_args(tmp_path, agent="", max_stage=1))
    assert "names no agent" in found and "DEFAULT agent" in found


def test_a_configured_agent_refuses_nothing_and_the_verifier_joins_at_stage_4(monkeypatch, tmp_path):
    """The same roles the credential check reads: stage 3 never calls the verifier."""
    _agents_seat(monkeypatch, tmp_path)
    assert D._unknown_agents(_args(tmp_path)) == []
    assert D._unknown_agents(_args(tmp_path, max_stage=1, spec_mode="run")) == []
    assert D._unknown_agents(_args(tmp_path, max_stage=3, verifier_agent="critic-terrra")) == []
    (found,) = D._unknown_agents(_args(tmp_path, max_stage=4, verifier_agent="critic-terrra"))
    assert found.startswith("verifier:") and "--verifier-agent" in found


def test_a_model_override_does_not_exempt_the_agent_id(monkeypatch, tmp_path):
    """`--coder-model` rides beside the id; the id is still sent as `agent_spec.extends`."""
    _agents_seat(monkeypatch, tmp_path)
    (found,) = D._unknown_agents(_args(tmp_path, agent="notebook-coder-minmax",
                                       coder_model="nb-sol", max_stage=1))
    assert "'notebook-coder-minmax'" in found


def test_one_unknown_id_shared_by_both_roles_is_named_once(monkeypatch, tmp_path):
    _agents_seat(monkeypatch, tmp_path)
    found = D._unknown_agents(_args(tmp_path, agent="ghost", verifier_agent="ghost"))
    assert len(found) == 1 and found[0].startswith("coder:")


def test_a_resume_is_asked_too(monkeypatch, tmp_path):
    """The target check stays out of a resume (it reads its creation mode from the trace);
    the agent id a resume passes is still read by the first call it makes."""
    _agents_seat(monkeypatch, tmp_path)
    assert D._unknown_agents(_args(tmp_path, verify_from=str(tmp_path / "t.json"),
                                   verifier_agent="ghost")) != []
    assert D._unknown_agents(_args(tmp_path, revise_from=str(tmp_path / "t.json"),
                                   agent="ghost")) != []


def test_what_the_check_cannot_read_accuses_nobody(monkeypatch, tmp_path):
    """An unreadable config is the path check's question; so is a config that defines no
    agent at all (`{}` is a stub, not a seat -- three other modules run main() against one,
    and a check that accused there would refuse a launch that has nothing to do with it);
    a version-1 config is read as the server migrates it -- one agent per ENABLED model,
    named after the model."""
    seat = _seat(monkeypatch, tmp_path)
    (seat / "sk_agent_config.json").write_text("{not json", encoding="utf-8")
    assert D._unknown_agents(_args(tmp_path, agent="whatever")) == []
    (seat / "sk_agent_config.json").write_text("{}\n", encoding="utf-8")
    assert D._unknown_agents(_args(tmp_path)) == []
    assert D._unknown_agents(_args(tmp_path, max_stage=4, verifier_agent="ghost")) == []
    (seat / "sk_agent_config.json").write_text(json.dumps(
        {"models": [{"id": "nb-sol"}, {"id": "nb-off", "enabled": False}]}), encoding="utf-8")
    assert D._unknown_agents(_args(tmp_path, agent="nb-sol", max_stage=1)) == []
    (found,) = D._unknown_agents(_args(tmp_path, agent="nb-sol[glm-5.3]", max_stage=1))
    assert "'nb-sol[glm-5.3]'" in found and "nb-off" not in found
    (found,) = D._unknown_agents(_args(tmp_path, agent="notebook-coder-sol", max_stage=1))
    assert "(none)" not in found and "nb-sol" in found


def test_the_credential_check_and_the_agent_check_are_complementary(monkeypatch, tmp_path):
    """An agent the config does not define has no credential to judge: one check skips it,
    the other refuses it. Neither answers the other's question."""
    seat = _seat(monkeypatch, tmp_path)
    (seat / "sk_agent_config.json").write_text(json.dumps(
        {"config_version": 2, "agents": [{"id": "unknown-preset"}], "models": []}),
        encoding="utf-8")
    assert D._seat_credential_gaps(_args(tmp_path)) == []
    assert D._unknown_agents(_args(tmp_path))
    (seat / "sk_agent_config.json").write_text(json.dumps(
        {"config_version": 2, "agents": _GAPPED_AGENTS, "models": _GAPPED_MODELS}),
        encoding="utf-8")
    monkeypatch.delenv("NBC_PF_CODER_KEY", raising=False)
    assert D._unknown_agents(_args(tmp_path)) == []
    assert len(D._seat_credential_gaps(_args(tmp_path, max_stage=1))) == 1


def test_the_agent_is_asked_after_the_target(monkeypatch, tmp_path):
    """The launch meets its target before the worktree is cut, its agent id at the first
    model call: a queue line wrong on both is refused for the target, and the agent check
    is not asked (`_launch_target_gap` fetches; nothing is fetched for a refused launch)."""
    _repo_with(tmp_path)                       # S/N.ipynb is a creation target without its twin
    _agents_seat(monkeypatch, tmp_path)
    monkeypatch.setattr(sys, "argv", _argv(tmp_path, "--agent", "notebook-coder-minmax"))
    asked = []
    monkeypatch.setattr(D, "_unknown_agents",
                        lambda args: asked.append(1) or ["coder: --agent 'x'"])
    with pytest.raises(SystemExit):
        D.main()
    rec = json.loads((tmp_path / "out" / "issue-28079.json").read_text(encoding="utf-8"))
    assert rec["verdict"] == "refused-target-unresolved" and "agent_unknown" not in rec
    assert asked == [], "the agent check is asked only once the target is clean"


# --- the argument boundary (29/11) ------------------------------------------------------

@pytest.mark.parametrize("spelled", ["relative", "absolute"])
def test_the_out_dir_is_absolute_before_its_first_reader(monkeypatch, tmp_path, spelled):
    """Port of vllm 0045cbce69 (vllm#453 review): the build hands the papermill server the
    built notebook's path, and that server stands in PM_CWD -- a RELATIVE --out-dir made
    stage 2 execute a file it could not see (16/11, CoursIA#26804: the build was produced,
    then 11 of 11 cells "Notebook file not found"). Normalised once, right after
    parse_args, so no reader meets the relative spelling; an absolute one is left as it
    is. `_preflight` is the first reader a launch meets (the refusal it writes is the
    first write under this directory), and it is the one read here: the seat is empty,
    so the wiring check refuses before any fetch, worktree or model call."""
    seat = tmp_path / "empty-seat"               # nothing wired resolves under it
    for name in ("SK_DIR", "SK_PY", "SK_CONFIG", "PM_PY", "PM_CWD"):
        monkeypatch.setattr(D, name, seat / name.lower())
    monkeypatch.chdir(tmp_path)
    seen = {}
    real = D._preflight

    def spy(ap, args):
        seen["out_dir"] = args.out_dir
        return real(ap, args)

    monkeypatch.setattr(D, "_preflight", spy)
    out = "out" if spelled == "relative" else str(tmp_path / "out")
    monkeypatch.setattr(sys, "argv", ["nb_coder_driver.py", "--issue", "28079",
                                      "--notebook", "S/N.ipynb", "--repo", str(tmp_path / "repo"),
                                      "--max-stage", "1", "--out-dir", out,
                                      "--worktree", "wt", "--agent", "notebook-coder-sol"])
    with pytest.raises(SystemExit) as e:
        D.main()
    assert e.value.code == 2
    assert Path(seen["out_dir"]).is_absolute(), seen
    assert seen["out_dir"] == str((tmp_path / "out").resolve())
    rec = json.loads((tmp_path / "out" / "issue-28079.json").read_text(encoding="utf-8"))
    assert rec["verdict"] == "refused-wiring-unresolved"


# ---------------------------------------------------------------- --operator-notebook (ms#2208)
def _nb_text(types=("markdown", "code", "markdown"), outputs=False):
    cells = []
    for i, t in enumerate(types):
        if t == "code":
            cells.append({"cell_type": "code", "metadata": {},
                          "execution_count": 1 if outputs else None,
                          "source": [f"x = {i}"],
                          "outputs": [{"output_type": "stream", "name": "stdout",
                                       "text": ["1\n"]}] if outputs else []})
        else:
            cells.append({"cell_type": "markdown", "metadata": {},
                          "source": [f"texte {i}"]})
    return json.dumps({"cells": cells, "metadata": {}, "nbformat": 4, "nbformat_minor": 5})


def _nb_repo(tmp_path, twin=None):
    twin = twin or _nb_text()
    _repo_with(tmp_path, files=("S/Present.ipynb", "S/Twin.ipynb"),
               contents={"S/Twin.ipynb": twin})
    return twin


@pytest.mark.parametrize("built_kernel,built_version,admitted", [
    ("python3", "3.13.7", True), ("other", "3.13.7", False),
    ("python3", "3.12", False), ("python3", None, False),
])
def test_operator_admission_checks_canonical_metadata(tmp_path, built_kernel, built_version, admitted):
    twin = json.loads(_nb_text())
    twin["metadata"] = {"kernelspec": {"name": "python3"},
                        "language_info": {"version": "3.13.7"}}
    _nb_repo(tmp_path, json.dumps(twin))
    built = json.loads(_nb_text())
    built["metadata"] = {"kernelspec": {"name": built_kernel},
                         "language_info": {"version": built_version}}
    op = tmp_path / "op.ipynb"
    op.write_text(json.dumps(built), encoding="utf-8")
    args = _args(tmp_path, source_nb="S/Twin.ipynb", meta_from="S/Twin.ipynb",
                 operator_notebook=str(op))
    gap = D._operator_notebook_gap(args)
    assert (gap is None) is admitted
    if not admitted:
        assert gap["reason"] == "metadata-mismatch"


_FRONT_MATTER_CELL = {"cell_type": "raw", "metadata": {}, "source": ["---\ntitle: x\n---"]}


def _twin_with_front_matter():
    twin = json.loads(_nb_text())
    twin["metadata"] = {"kernelspec": {"name": "python3"},
                        "language_info": {"version": "3.13.7"}}
    twin["cells"].insert(0, dict(_FRONT_MATTER_CELL))
    return twin


def test_a_source_with_a_front_matter_cell_is_admitted_the_way_the_run_counts_it(tmp_path):
    """The RUN reads its source through `source_view`: the Quarto front-matter cell a
    Python notebook may open with is not a cell of the port (22/12, CoursIA#33150). The
    ADMISSION read the same source RAW, from origin/main, and counted that cell: the two
    gates then asked for structures that cannot both hold -- the operator's notebook had
    to carry N cells to be admitted and N-1 to be accepted (29/12, measured on CoursIA:
    56 of the 1612 `-Python.ipynb` pages carry that cell, and the campaign puts it there
    series by series). Here the twin opens with that cell and the operator's notebook
    does not: the admission must admit it, because that is what the run will ask."""
    twin = _twin_with_front_matter()
    _nb_repo(tmp_path, json.dumps(twin))
    built = json.loads(_nb_text())
    built["metadata"] = {"kernelspec": {"name": "python3"},
                         "language_info": {"version": "3.13.7"}}
    op = tmp_path / "op.ipynb"
    op.write_text(json.dumps(built), encoding="utf-8")
    args = _args(tmp_path, source_nb="S/Twin.ipynb", meta_from="S/Twin.ipynb",
                 operator_notebook=str(op))
    gap = D._operator_notebook_gap(args)
    assert gap is None, gap


def test_an_operator_notebook_that_carries_the_front_matter_cell_is_refused(tmp_path):
    """The other side of the same rule: a notebook that ports the front-matter cell has
    one cell too many for the run, so the admission must not admit it either."""
    twin = _twin_with_front_matter()
    _nb_repo(tmp_path, json.dumps(twin))
    built = json.loads(_nb_text())
    built["metadata"] = {"kernelspec": {"name": "python3"},
                         "language_info": {"version": "3.13.7"}}
    built["cells"].insert(0, dict(_FRONT_MATTER_CELL))
    op = tmp_path / "op.ipynb"
    op.write_text(json.dumps(built), encoding="utf-8")
    args = _args(tmp_path, source_nb="S/Twin.ipynb", meta_from="S/Twin.ipynb",
                 operator_notebook=str(op))
    gap = D._operator_notebook_gap(args)
    assert gap is not None and gap["reason"] == "structure-mismatch", gap


@pytest.mark.parametrize("made, reason", [
    (lambda: _nb_text(("markdown", "code", "code", "markdown")), "structure-mismatch"),
    (lambda: _nb_text(outputs=True), "structure-mismatch"),
])
def test_an_unadmitted_operator_notebook_is_refused_before_any_reservation(
        monkeypatch, tmp_path, made, reason):
    _nb_repo(tmp_path)
    _seat(monkeypatch, tmp_path)
    op = tmp_path / "op.ipynb"
    op.write_text(made(), encoding="utf-8")
    monkeypatch.setattr(sys, "argv", _argv(tmp_path, "--source-nb", "S/Twin.ipynb",
                                           "--operator-notebook", str(op)))
    with pytest.raises(SystemExit) as e:
        D.main()
    assert e.value.code == 2
    rec = json.loads((tmp_path / "out" / "issue-28079.json").read_text(encoding="utf-8"))
    assert rec["verdict"] == "refused-operator-notebook-structure"
    gap = rec["operator_notebook_gap"]
    assert gap["reason"] == reason and gap["structure"]["ok"] is False
    assert gap["origin_main"] and gap["source_nb"] == "S/Twin.ipynb"
    assert not (tmp_path / "wt").exists(), "no worktree may be built before this refusal"
    led = json.loads((tmp_path / "out" / "ledger.jsonl").read_text(encoding="utf-8").splitlines()[-1])
    assert led["verdict"] == "refused-operator-notebook-structure"


def test_a_stale_output_on_the_operator_notebook_is_named(tmp_path):
    _nb_repo(tmp_path)
    op = tmp_path / "op.ipynb"
    op.write_text(_nb_text(outputs=True), encoding="utf-8")
    gap = D._operator_notebook_gap(_args(tmp_path, source_nb="S/Twin.ipynb",
                                         operator_notebook=str(op)))
    assert gap["structure"]["stale_outputs"] == [1]


def test_a_missing_operator_notebook_is_refused(tmp_path):
    _nb_repo(tmp_path)
    gap = D._operator_notebook_gap(_args(tmp_path, source_nb="S/Twin.ipynb",
                                         operator_notebook=str(tmp_path / "absent.ipynb")))
    assert gap["reason"] == "operator-notebook-missing"


def test_operator_metadata_uses_target_language_sibling_at_origin(tmp_path):
    source = json.loads(_nb_text())
    source["metadata"] = {"kernelspec": {"name": "python3"},
                          "language_info": {"version": "3.13"}}
    donor = json.loads(_nb_text())
    donor["metadata"] = {"kernelspec": {"name": ".net-csharp"},
                         "language_info": {"version": "1.0"}}
    _repo_with(tmp_path, files=("S/Twin.ipynb", "S/Other-CSharp.ipynb"),
               contents={"S/Twin.ipynb": json.dumps(source),
                         "S/Other-CSharp.ipynb": json.dumps(donor)})
    op = tmp_path / "op.ipynb"
    op.write_text(json.dumps(donor), encoding="utf-8")
    args = _args(tmp_path, notebook="S/New-CSharp.ipynb", source_nb="S/Twin.ipynb",
                 operator_notebook=str(op))
    assert D._operator_notebook_gap(args) is None
    donor["metadata"]["language_info"]["version"] = "2.0"
    op.write_text(json.dumps(donor), encoding="utf-8")
    assert D._operator_notebook_gap(args)["reason"] == "metadata-mismatch"


def test_operator_metadata_refusal_precedes_reservation(monkeypatch, tmp_path):
    twin = json.loads(_nb_text())
    twin["metadata"] = {"kernelspec": {"name": "python3"},
                        "language_info": {"version": "3.13.7"}}
    _nb_repo(tmp_path, json.dumps(twin))
    _seat(monkeypatch, tmp_path)
    op = tmp_path / "op.ipynb"
    op.write_text(_nb_text(), encoding="utf-8")
    monkeypatch.setattr(sys, "argv", _argv(tmp_path, "--source-nb", "S/Twin.ipynb",
                                           "--meta-from", "S/Twin.ipynb",
                                           "--operator-notebook", str(op)))
    with pytest.raises(SystemExit) as exc:
        D.main()
    assert exc.value.code == 2
    rec = json.loads((tmp_path / "out" / "issue-28079.json").read_text(encoding="utf-8"))
    assert rec["operator_notebook_gap"]["reason"] == "metadata-mismatch"
    assert not (tmp_path / "wt").exists()


def test_operator_notebook_rejects_stage_one(monkeypatch, tmp_path, capsys):
    _seat(monkeypatch, tmp_path)
    monkeypatch.setattr(sys, "argv", _argv(tmp_path, "--source-nb", "S/Twin.ipynb",
                                           "--operator-notebook", "op.ipynb", "--max-stage", "1"))
    with pytest.raises(SystemExit) as exc:
        D.main()
    assert exc.value.code == 2
    assert "--max-stage >= 2" in capsys.readouterr().err


def test_operator_notebook_requires_a_source_twin(monkeypatch, tmp_path, capsys):
    _seat(monkeypatch, tmp_path)
    monkeypatch.setattr(sys, "argv", _argv(tmp_path, "--operator-notebook",
                                           str(tmp_path / "op.ipynb")))
    with pytest.raises(SystemExit) as e:
        D.main()
    assert e.value.code == 2
    assert "--source-nb" in capsys.readouterr().err


def test_operator_notebook_is_refused_on_a_resume(monkeypatch, tmp_path, capsys):
    _seat(monkeypatch, tmp_path)
    monkeypatch.setattr(sys, "argv", _argv(tmp_path,
                                           "--operator-notebook", str(tmp_path / "op.ipynb"),
                                           "--revise-from", str(tmp_path / "issue-1.json"),
                                           "--revise-rounds", "2"))
    with pytest.raises(SystemExit) as e:
        D.main()
    assert e.value.code == 2
    assert "fresh creation run only" in capsys.readouterr().err