# --- provenance (roo-extensions #4781 harness mutualisation) -----------------
# Copied verbatim from jsboige/vllm @ 7a09e1caec22441d9402ab25a222206c8905bfe1
# original path: myia_vllm/scripts/adoption/nb_coder/test_nb_coder_gh_pin.py
# Source of truth is THIS tree since the 22/11 cutover (#4781): fix bugs here. The
# jsboige/vllm copy is frozen at the SHA above: never re-copy it over this tree.
# -----------------------------------------------------------------------------
"""Pinned gh identity (21/11, CoursIA#27781: PR create 422 "must be a collaborator" after the
active gh account drifted mid-run)."""
import json
from types import SimpleNamespace

import pytest

import nb_coder_driver as d

STATUS = {"hosts": {"github.com": [
    {"login": "drifted", "active": True, "state": "success"},
    {"login": "lane", "active": False, "state": "success"},
    {"login": "broken", "active": False, "state": "error"},
]}}


@pytest.fixture(autouse=True)
def fresh(monkeypatch):
    d.GH_IDENTITY.clear()
    d.TOKEN_MINT.clear()
    for k in ("NBCODER_GH_USER", "GH_TOKEN", "GITHUB_TOKEN", "NBCODER_GH_APP_ID", "NBCODER_GH_KEY"):
        monkeypatch.delenv(k, raising=False)
    yield
    d.GH_IDENTITY.clear()
    d.TOKEN_MINT.clear()


def fake_gh_out(calls, push_ok=("tok-lane",)):
    def run(argv, timeout=20, token=None):
        calls.append((tuple(argv), token))
        if argv[:2] == ["auth", "status"]:
            return json.dumps(STATUS)
        if argv[:3] == ["auth", "token", "-u"]:
            return f"tok-{argv[3]}"
        if argv[0] == "api" and argv[1].startswith("repos/"):
            return "true" if token in push_ok else "false"
        return None
    return run


def test_skips_active_account_without_push(monkeypatch):
    calls = []
    monkeypatch.setattr(d, "_gh_out", fake_gh_out(calls))
    assert d.app_token(d.Path(".")) == "tok-lane"
    rec = d.gh_identity_record()
    assert rec["login"] == "lane" and rec["source"] == "push-probe"
    assert rec["tried"] == ["drifted", "lane"]          # active first, errored account never tried
    assert "_token" not in rec                          # the token never reaches the record


def test_pin_is_taken_once_per_process(monkeypatch):
    calls = []
    monkeypatch.setattr(d, "_gh_out", fake_gh_out(calls))
    d.pinned_gh_token()
    n = len(calls)
    assert d.pinned_gh_token() == "tok-lane"
    assert len(calls) == n                              # a later switch cannot move the pin


def test_explicit_user_is_never_second_guessed(monkeypatch):
    calls = []
    monkeypatch.setenv("NBCODER_GH_USER", "drifted")
    monkeypatch.setattr(d, "_gh_out", fake_gh_out(calls))
    assert d.pinned_gh_token() == "tok-drifted"
    assert d.gh_identity_record()["source"] == "NBCODER_GH_USER"
    assert not any(a[0] == "api" for a, _ in calls)     # no push probe for an explicit pin


def test_no_account_can_push_falls_back_to_active(monkeypatch):
    monkeypatch.setattr(d, "_gh_out", fake_gh_out([], push_ok=()))
    assert d.pinned_gh_token() is None
    assert d.gh_identity_record()["source"] == "no-account-can-push"


def test_operator_token_is_respected(monkeypatch):
    calls = []
    monkeypatch.setenv("GH_TOKEN", "operator")
    monkeypatch.setattr(d, "_gh_out", fake_gh_out(calls))
    assert d.pinned_gh_token() is None
    assert calls == [] and d.gh_identity_record()["source"] == "env-token"


def test_gh_logins_tolerates_garbage(monkeypatch):
    monkeypatch.setattr(d, "_gh_out", lambda argv, timeout=20, token=None: "not json")
    assert d.gh_logins() == []


# --- 03/12 (roo-extensions #5098): the mint's own outcome, journalled -----------------
# o135's third verify died 13:41:50Z on "Bad credentials (401)" and its trace carried
# only the 401: a dead credential (rc=1 DEFECT), a quota wall (rc=2 UNREACHABLE) and a
# hung forge (timeout) were indistinguishable. The journal names the return code and the
# stderr tail -- never the token, the key, nor stdout.


def _mint_script(monkeypatch, tmp_path):
    """A configured App whose forge script exists on disk: app_token runs it."""
    script = tmp_path / "scripts" / "secrets" / "github_app_token.py"
    script.parent.mkdir(parents=True, exist_ok=True)
    script.write_text("# mint\n", encoding="utf-8")
    monkeypatch.setenv("NBCODER_GH_APP_ID", "123")
    monkeypatch.setenv("NBCODER_GH_KEY", str(tmp_path / "key.pem"))


def _fake_mint(monkeypatch, rc, stdout="", stderr=""):
    monkeypatch.setattr(d.subprocess, "run",
                        lambda argv, **kw: SimpleNamespace(returncode=rc, stdout=stdout,
                                                           stderr=stderr))


def test_a_failed_mint_is_journalled_with_its_code_and_its_stderr(monkeypatch, tmp_path):
    _mint_script(monkeypatch, tmp_path)
    _fake_mint(monkeypatch, 1, stderr="DEFECT: GET repos/... -> HTTP 401")
    assert d.app_token(tmp_path) is None
    rec = d.token_mint_record()
    assert rec["ok"] is False and rec["rc"] == 1
    assert "DEFECT" in rec["stderr_tail"] and "HTTP 401" in rec["stderr_tail"]
    assert rec["token_source"] == "github-app" and rec["fallback"] is None


def test_a_successful_mint_never_journals_the_token(monkeypatch, tmp_path):
    _mint_script(monkeypatch, tmp_path)
    _fake_mint(monkeypatch, 0, stdout="ghs_supersecret\n")
    assert d.app_token(tmp_path) == "ghs_supersecret"
    rec = d.token_mint_record()
    assert rec["ok"] is True and rec["rc"] == 0
    assert "ghs_supersecret" not in json.dumps(rec)


def test_a_token_shaped_stderr_is_redacted(monkeypatch, tmp_path):
    _mint_script(monkeypatch, tmp_path)
    _fake_mint(monkeypatch, 1, stderr="DEFECT: bad ghp_abcdefghijklmnopqrstuvwxyz012345")
    d.app_token(tmp_path)
    rec = d.token_mint_record()
    assert "ghp_" not in rec["stderr_tail"] and "[redacted]" in rec["stderr_tail"]


def test_a_hung_mint_is_journalled_before_it_raises(monkeypatch, tmp_path):
    _mint_script(monkeypatch, tmp_path)

    def hung(argv, **kw):
        raise d.subprocess.TimeoutExpired(cmd=argv, timeout=60)

    monkeypatch.setattr(d.subprocess, "run", hung)
    with pytest.raises(d.subprocess.TimeoutExpired):
        d.app_token(tmp_path)
    rec = d.token_mint_record()
    assert rec["ok"] is False and rec["rc"] is None and "timed out" in rec["stderr_tail"]


def test_a_success_code_with_no_token_is_a_journalled_failure(monkeypatch, tmp_path):
    # rc=0 with an empty stdout used to raise IndexError before the journal was written,
    # leaving the previous mint's `ok: true` in the record
    _mint_script(monkeypatch, tmp_path)
    d.TOKEN_MINT.update(ok=True, rc=0)
    _fake_mint(monkeypatch, 0, stdout="", stderr="")
    assert d.app_token(tmp_path) is None
    rec = d.token_mint_record()
    assert rec["ok"] is False and rec["rc"] == 0


def test_a_missing_forge_script_journals_the_fallback(monkeypatch, tmp_path):
    monkeypatch.setenv("NBCODER_GH_APP_ID", "123")
    monkeypatch.setenv("NBCODER_GH_KEY", str(tmp_path / "key.pem"))
    monkeypatch.setattr(d, "pinned_gh_token", lambda *a, **kw: "tok-lane")
    assert d.app_token(tmp_path) == "tok-lane"
    rec = d.token_mint_record()
    assert rec["fallback"] == "mint-script-missing" and rec["token_source"] == "pinned"


def test_no_app_configured_journals_the_fallback(monkeypatch, tmp_path):
    monkeypatch.setattr(d, "pinned_gh_token", lambda *a, **kw: "tok-lane")
    assert d.app_token(tmp_path) == "tok-lane"
    rec = d.token_mint_record()
    assert rec["fallback"] == "app-unconfigured" and rec["token_source"] == "pinned"
    assert rec["ok"] is None and rec["rc"] is None
