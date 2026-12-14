# --- provenance (roo-extensions #4781 harness mutualisation) -----------------
# NEW in this tree (30/11): no jsboige/vllm original. It pins the ledger source Hermes chose
# on 29/11 23:44Z. This tree is the source of truth; the vllm copy of the sibling scripts
# stays frozen at 7a09e1caec22441d9402ab25a222206c8905bfe1 -- never re-copy it over this tree.
# -----------------------------------------------------------------------------
"""Ledger source of the pre-audit producer (runner --ledger, deliverer re-read).

Hermes chose (29/11 23:44Z) to be fed from its own ledger under its rule (b): a notebook
marked "non-audité", a C#/Rust/Lean twin, whose "-Python.ipynb" sibling is "audité".
"""
from __future__ import annotations

import json
import os
import subprocess
import sys
import unicodedata
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import nb_audit_deliver as deliver  # noqa: E402
import nb_audit_runner as runner  # noqa: E402

R = "MyIA.AI.Notebooks/"


def write_ledger(tmp_path: Path, entries: dict) -> Path:
    p = tmp_path / "ledger.json"
    p.write_text(json.dumps(entries, ensure_ascii=False), encoding="utf-8")
    return p


def test_rule_b_keeps_twins_whose_python_is_audited(tmp_path):
    L = write_ledger(tmp_path, {
        R + "A/X-Python.ipynb": {"status": "audité"},
        R + "A/X-CSharp.ipynb": {"status": "non-audité"},       # kept
        R + "A/X-Rust.ipynb": {"status": "non-audité"},         # kept
        R + "A/X-Lean.ipynb": {"status": "non-audité"},         # kept
        R + "A/Y-Python.ipynb": {"status": "non-audité"},       # a Python itself: out of the rule
        R + "A/Y-CSharp.ipynb": {"status": "non-audité"},       # its Python is not audited: out
        R + "A/Z-CSharp.ipynb": {"status": "non-audité"},       # no Python sibling at all: out
        R + "A/W-Python.ipynb": {"status": "audité"},
        R + "A/W-CSharp.ipynb": {"status": "audité"},           # already audited: out
        R + "A/V-Python.ipynb": {"status": "audité"},
        R + "A/V-CSharp.ipynb": {"status": "skip-pr"},          # other status: out
        R + "B/X-CSharp.ipynb": {"status": "non-audité"},       # same stem, other folder: out
        "note": "not a record",                                 # non-dict entry ignored
    })
    assert runner.ledger_todo(L) == [R + "A/X-CSharp.ipynb", R + "A/X-Lean.ipynb", R + "A/X-Rust.ipynb"]


def test_rule_b_normalises_nfd_status(tmp_path):
    nfd = unicodedata.normalize("NFD", "non-audité")
    assert nfd != "non-audité"
    L = write_ledger(tmp_path, {
        R + "A/X-Python.ipynb": {"status": unicodedata.normalize("NFD", "audité")},
        R + "A/X-CSharp.ipynb": {"status": nfd},
    })
    assert runner.ledger_todo(L) == [R + "A/X-CSharp.ipynb"]


def test_unreadable_ledger_raises_for_the_caller_to_isolate(tmp_path):
    with pytest.raises(OSError):
        runner.ledger_todo(tmp_path / "absent.json")
    bad = tmp_path / "bad.json"
    bad.write_text("{not json", encoding="utf-8")
    with pytest.raises(ValueError):
        runner.ledger_todo(bad)


def make_repo(tmp_path: Path, rels: list[str]) -> Path:
    repo = tmp_path / "repo"
    for rel in rels:
        f = repo / rel
        f.parent.mkdir(parents=True, exist_ok=True)
        f.write_text(json.dumps({"cells": [], "rel": rel}), encoding="utf-8")
    subprocess.run(["git", "init", "-q", str(repo)], check=True)
    subprocess.run(["git", "-C", str(repo), "add", "-A"], check=True)
    subprocess.run(["git", "-C", str(repo), "-c", "user.name=t", "-c", "user.email=t@t",
                    "commit", "-qm", "init"], check=True)
    return repo


def test_pick_caps_skips_and_counts_fresh(tmp_path):
    rels = [R + f"A/N{i}-CSharp.ipynb" for i in range(5)]
    repo = make_repo(tmp_path, rels)
    index = {rels[0]: {"sha256": runner.sha256(repo / rels[0])}}  # fresh record already published
    pr = {rels[1]: [42]}
    items = rels + [R + "A/Gone-CSharp.ipynb"]
    picked, ahead, unresolved, waved, pr_skip, at_rest = runner.pick(
        items, rels, index, repo, pr, None, per_source=2, lookahead=6)
    assert [r for r, _ in picked] == [rels[2], rels[3]]
    assert ahead == 1 and pr_skip == [(rels[1], [42])] and waved == 0 and at_rest == 0
    assert unresolved == []  # the cap stopped the walk before the missing notebook
    picked, ahead, *_ = runner.pick(items, rels, index, repo, {}, None, per_source=5, lookahead=2)
    assert ahead == 1 and len(picked) == 1  # lookahead counts fresh records ahead of the bot


# --- a notebook that fails is stepped over, not retried forever (07/12) ------------------
# Measured 06-07/12: two ICT C# twins sat at the head of the Hermes ledger and failed five
# consecutive passes (0-1 of 3 published each), so the producer spent its whole budget on the
# same two failures. The rest rests --fail-cooldown hours, then the walk offers it again.

def attempt(repo: Path, rel: str, hours_ago: float = 0) -> dict:
    """A failure entry as main writes it, for the file as it sits in the repo now."""
    ts = datetime.now(timezone.utc) - timedelta(hours=hours_ago)
    return {"ts": ts.isoformat(timespec="seconds"), "sha256": runner.sha256(repo / rel),
            "reason": "parsed=False, call_agent timed out"}


def test_a_resting_notebook_is_stepped_over_and_the_walk_goes_on(tmp_path):
    rels = [R + f"A/N{i}-CSharp.ipynb" for i in range(3)]
    repo = make_repo(tmp_path, rels)
    picked, ahead, unresolved, waved, pr_skip, at_rest = runner.pick(
        rels, rels, {}, repo, {}, None, per_source=3, lookahead=6,
        failed={rels[0]: attempt(repo, rels[0])}, fail_cooldown_h=24, transport_cooldown_h=24)
    assert [r for r, _ in picked] == [rels[1], rels[2]]
    assert at_rest == 1


def test_a_rest_notebook_is_offered_again_once_the_cooldown_has_passed(tmp_path):
    rels = [R + "A/N0-CSharp.ipynb"]
    repo = make_repo(tmp_path, rels)
    picked, *_, at_rest = runner.pick(
        rels, rels, {}, repo, {}, None, per_source=3, lookahead=6,
        failed={rels[0]: attempt(repo, rels[0], hours_ago=25)}, fail_cooldown_h=24, transport_cooldown_h=24)
    assert [r for r, _ in picked] == rels and at_rest == 0


def test_a_corrective_push_ends_the_rest(tmp_path):
    rels = [R + "A/N0-CSharp.ipynb"]
    repo = make_repo(tmp_path, rels)
    failed = {rels[0]: attempt(repo, rels[0])}
    (repo / rels[0]).write_text(json.dumps({"cells": [], "rel": rels[0], "fixed": True}),
                                encoding="utf-8")
    picked, *_, at_rest = runner.pick(
        rels, rels, {}, repo, {}, None, per_source=3, lookahead=6,
        failed=failed, fail_cooldown_h=24, transport_cooldown_h=24)
    assert [r for r, _ in picked] == rels and at_rest == 0


def test_a_zero_cooldown_keeps_the_old_behaviour(tmp_path):
    rels = [R + "A/N0-CSharp.ipynb"]
    repo = make_repo(tmp_path, rels)
    picked, *_, at_rest = runner.pick(
        rels, rels, {}, repo, {}, None, per_source=3, lookahead=6,
        failed={rels[0]: attempt(repo, rels[0])}, fail_cooldown_h=0, transport_cooldown_h=0)
    assert [r for r, _ in picked] == rels and at_rest == 0


# --- ms#2112 review (12/12): the transport rest is pinned by no test with DISTINCT
# cooldowns -- every test above passes 24/24 or 0/0, so a resting() that handed
# fail_cooldown_h where transport_cooldown_h belongs would stay green.
def test_a_transport_failure_rests_transport_cooldown_not_fail_cooldown(tmp_path):
    """3 h old, 24/2: a transport reason rests only 2 h (offered again), a content
    reason still rests 24 h. The two arguments of resting() are NOT interchangeable."""
    rels = [R + f"A/N{i}-CSharp.ipynb" for i in range(2)]
    repo = make_repo(tmp_path, rels)
    transport = attempt(repo, rels[0], hours_ago=3)          # "call_agent timed out"
    content = attempt(repo, rels[1], hours_ago=3)
    content["reason"] = "parsed=False, verdict=bad"           # not a transport mark
    failed = {rels[0]: transport, rels[1]: content}
    picked, *_, at_rest = runner.pick(
        rels, rels, {}, repo, {}, None, per_source=3, lookahead=6,
        failed=failed, fail_cooldown_h=24, transport_cooldown_h=2)
    assert [r for r, _ in picked] == [rels[0]] and at_rest == 1   # N0 re-offered, N1 resting
    # same entry, swamped cooldowns: both rest -- the reading holds from the other side
    picked, *_, at_rest = runner.pick(
        rels, rels, {}, repo, {}, None, per_source=3, lookahead=6,
        failed=failed, fail_cooldown_h=24, transport_cooldown_h=24)
    assert picked == [] and at_rest == 2


@pytest.mark.parametrize("entry", [{"ts": "not a date"}, {"ts": "2026-12-07T03:00:00+00:00"}, None])
def test_an_unreadable_failure_entry_never_rests_a_notebook(tmp_path, entry):
    rels = [R + "A/N0-CSharp.ipynb"]
    repo = make_repo(tmp_path, rels)
    picked, *_, at_rest = runner.pick(
        rels, rels, {}, repo, {}, None, per_source=3, lookahead=6,
        failed={rels[0]: entry}, fail_cooldown_h=24, transport_cooldown_h=24)
    assert [r for r, _ in picked] == rels and at_rest == 0


def test_read_record_separates_publishable_from_resting(tmp_path):
    digest = "a" * 64
    good = tmp_path / "good.json"
    good.write_text(json.dumps({"parsed": True, "fingerprint": {"sha256": digest}}), encoding="utf-8")
    rec, why = runner.read_record(good, digest)
    assert why is None and rec["parsed"] is True

    bad = tmp_path / "bad.json"
    bad.write_text(json.dumps({"parsed": False, "error": "timeout"}), encoding="utf-8")
    rec, why = runner.read_record(bad, digest)
    assert rec is None and "timeout" in why

    rec, why = runner.read_record(tmp_path / "absent.json", digest)
    assert rec is None and why == "no record"

    broken = tmp_path / "broken.json"
    broken.write_text("{not json", encoding="utf-8")
    rec, why = runner.read_record(broken, digest)
    assert rec is None and "unreadable record" in why

    secret = tmp_path / "secret.json"
    secret.write_text(json.dumps({"parsed": True, "api_key": "sk-" + "A" * 30}), encoding="utf-8")
    rec, why = runner.read_record(secret, digest)
    assert rec is None and "secret-like" in why


def run_runner(monkeypatch, argv: list[str]) -> int:
    monkeypatch.setattr(sys, "argv", ["nb_audit_runner.py", *argv])
    return runner.main()


def test_runner_dry_run_from_a_ledger_only(tmp_path, monkeypatch, capsys):
    twin, py = R + "A/X-CSharp.ipynb", R + "A/X-Python.ipynb"
    repo = make_repo(tmp_path, [twin, py])
    L = write_ledger(tmp_path, {py: {"status": "audité"}, twin: {"status": "non-audité"}})

    def no_github(*a):  # the open-PR scan fails open; no series means no checklist call
        raise RuntimeError("offline")
    monkeypatch.setattr(runner, "gh_api", no_github)
    rc = run_runner(monkeypatch, ["--ledger", f"Hermes={L}", "--repo", str(repo),
                                  "--landing", str(tmp_path / "landing"),
                                  "--work-dir", str(tmp_path / "work"), "--dry-run"])
    out = capsys.readouterr().out
    assert rc == 0
    assert "ledger Hermes: 1 to audit under its rule, 0 fresh ahead, 1 picked" in out
    assert f"plan ledger Hermes {twin}" in out and "DRY-RUN: 1 notebooks" in out
    assert not (tmp_path / "landing").exists()  # dry-run writes nothing


def test_runner_unreadable_ledger_marks_the_pass_unclean(tmp_path, monkeypatch, capsys):
    repo = make_repo(tmp_path, [R + "A/X-Python.ipynb"])
    monkeypatch.setattr(runner, "gh_api", lambda *a: "[]")
    rc = run_runner(monkeypatch, ["--ledger", f"Hermes={tmp_path / 'absent.json'}", "--repo", str(repo),
                                  "--landing", str(tmp_path / "landing"),
                                  "--work-dir", str(tmp_path / "work"), "--dry-run"])
    assert rc == 1
    assert "ledger Hermes: unreadable" in capsys.readouterr().out


@pytest.mark.parametrize("argv", [["--repo", "x"], ["--repo", "x", "--ledger", "Hermes"],
                                  ["--repo", "x", "--ledger", "=path"]])
def test_runner_rejects_missing_or_malformed_sources(monkeypatch, argv):
    with pytest.raises(SystemExit):
        run_runner(monkeypatch, argv)


def two_twins(tmp_path: Path) -> tuple[Path, Path, str, str]:
    """(repo, Hermes ledger, C# twin a, C# twin b): two twins to audit, their Python twins done."""
    a, py_a = R + "A/X-CSharp.ipynb", R + "A/X-Python.ipynb"
    b, py_b = R + "A/Y-CSharp.ipynb", R + "A/Y-Python.ipynb"
    repo = make_repo(tmp_path, [a, py_a, b, py_b])
    L = write_ledger(tmp_path, {py_a: {"status": "audité"}, py_b: {"status": "audité"},
                                a: {"status": "non-audité"}, b: {"status": "non-audité"}})
    return repo, L, a, b


def offline_pass(monkeypatch, repo: Path, failing: set[str], missing: set[str] = frozenset()) -> None:
    """Run the runner without GitHub or the driver: the driver answers 0 and writes one record per
    notebook, parsed unless it is in `failing`. A notebook in `missing` gets NO record at all --
    the driver died before reaching it (`reason: "no record"`)."""
    real_run = subprocess.run

    def fake_driver(cmd, cwd=None, **_):
        if cmd[0] == "git":  # the module is shared: the runner's own git calls go through
            return real_run(cmd, cwd=cwd, **_)
        out = Path(cmd[cmd.index("--out-dir") + 1])
        out.mkdir(parents=True, exist_ok=True)
        for rel in cmd[cmd.index("--concurrency") + 2:]:
            if rel in missing:
                continue
            rec = {"notebook": rel, "fingerprint": {"sha256": runner.sha256(repo / rel)},
                   "findings": [], "verifs": [], "started": "2026-12-07T03:00:00+00:00"}
            if rel in failing:
                rec.update(parsed=False, error="APITimeoutError('Request timed out.')")
            else:
                rec.update(parsed=True, verdict="RAS", error=None)
            (out / f"{runner.slug(rel)}.json").write_text(json.dumps(rec), encoding="utf-8")
        return subprocess.CompletedProcess(cmd, 0)

    def no_github(*a):  # the open-PR scan fails open; no series means no checklist call
        raise RuntimeError("offline")
    monkeypatch.setattr(runner.subprocess, "run", fake_driver)
    monkeypatch.setattr(runner, "gh_api", no_github)
    monkeypatch.setattr(runner, "refresh_clone", lambda r: runner.git(r, "rev-parse", "HEAD").strip())


def ledger_argv(tmp_path: Path, repo: Path, L: Path) -> list[str]:
    # --pass-state is ALWAYS pinned into tmp_path: the runner's default is the LIVE
    # %LOCALAPPDATA%\nbaudit\last-pass.json, and a test that writes there pollutes the seat's
    # own producer state (measured 10/12: a test run stamped the live file).
    return ["--ledger", f"Hermes={L}", "--repo", str(repo),
            "--landing", str(tmp_path / "landing"), "--work-dir", str(tmp_path / "work"),
            "--pass-state", str(tmp_path / "last-pass.json")]


def landing_index(tmp_path: Path) -> dict:
    return json.loads((tmp_path / "landing" / "ledger-Hermes" / "index.json")
                      .read_text(encoding="utf-8"))


def test_an_unpublished_attempt_rests_and_the_next_pass_steps_over_it(tmp_path, monkeypatch, capsys):
    """A notebook the driver fails to parse is parked in the landing index, with the reason and
    the audited file's sha256, and the next pass steps over it (the measured case: the same
    failures every pass)."""
    repo, L, a, b = two_twins(tmp_path)
    offline_pass(monkeypatch, repo, failing={a})
    argv = ledger_argv(tmp_path, repo, L)
    assert run_runner(monkeypatch, argv) == 0  # 1 of 2 published: a partial yield is a pass
    out = capsys.readouterr().out
    assert "published 1/2 records" in out and f"not published {a}: parsed=False" in out
    idx = landing_index(tmp_path)
    assert b in idx["records"] and a not in idx["records"]
    assert "APITimeoutError" in idx["failed"][a]["reason"]
    assert idx["failed"][a]["sha256"] == runner.sha256(repo / a)

    assert run_runner(monkeypatch, argv + ["--dry-run"]) == 0  # next pass: a rests, b is fresh ahead
    out = capsys.readouterr().out
    assert "ledger Hermes: 2 to audit under its rule, 1 fresh ahead, 0 picked, 1 resting" in out
    assert "nothing to do" in out

    run_runner(monkeypatch, argv + ["--dry-run", "--fail-cooldown", "0"])
    out = capsys.readouterr().out
    assert "1 fresh ahead, 1 picked" in out and "resting" not in out  # 0 = retry every pass


def test_a_source_without_failures_carries_no_empty_key(tmp_path, monkeypatch, capsys):
    repo, L, a, b = two_twins(tmp_path)
    offline_pass(monkeypatch, repo, failing=set())
    assert run_runner(monkeypatch, ledger_argv(tmp_path, repo, L)) == 0
    assert "published 2/2 records" in capsys.readouterr().out
    idx = landing_index(tmp_path)
    assert set(idx["records"]) == {a, b} and "failed" not in idx

def landing_with_ledger_records(tmp_path: Path, ledger: Path, rels: list[str]) -> Path:
    landing = tmp_path / "landing"
    d = landing / "ledger-Hermes"
    d.mkdir(parents=True)
    records = {}
    for i, rel in enumerate(rels):
        name = runner.slug(rel) + ".json"
        (d / name).write_text(json.dumps({"parsed": True, "rel": rel}), encoding="utf-8")
        records[rel] = {"file": name, "owner": "Hermes", "issue": None, "sha256": f"{i:064x}",
                        "verdict": "ok", "ledger": str(ledger)}
    (d / "index.json").write_text(json.dumps({"records": records}), encoding="utf-8")
    return landing


def test_deliverer_rereads_the_ledger_and_keys_messages_by_source(tmp_path, monkeypatch, capsys):
    a, b = R + "A/X-CSharp.ipynb", R + "A/Y-Rust.ipynb"
    L = write_ledger(tmp_path, {
        R + "A/X-Python.ipynb": {"status": "audité"}, a: {"status": "non-audité"},
        R + "A/Y-Python.ipynb": {"status": "audité"}, b: {"status": "audité"},  # audited meanwhile
    })
    landing = landing_with_ledger_records(tmp_path, L, [a, b])
    work = tmp_path / "work"

    def no_checklist(*a):
        raise AssertionError("a ledger source must not read a series checklist")
    monkeypatch.setattr(deliver, "series_checklist", no_checklist)
    monkeypatch.setattr(sys, "argv", ["nb_audit_deliver.py", "--landing", str(landing),
                                      "--work-dir", str(work)])
    assert deliver.main() == 0
    out = capsys.readouterr().out
    assert "1 record(s) superseded, already audited by the bot: Y-Rust.ipynb" in out
    sent = sorted(work.glob("*.txt"))
    assert [p.name for p in sent] == [p.name for p in sent if p.name.startswith("nbpre-ledger-Hermes-")]
    assert len(sent) == 1
    body = sent[0].read_text(encoding="utf-8")
    assert "Subject: [nb-preaudit] ledger ledger-Hermes : 1 dossier(s) (1/1)" in body
    assert "(ledger) : 1 dossier(s)" in body and "#None" not in body
    assert not (landing / "delivered.json").exists()  # dry-run records nothing as sent


def test_deliverer_unreadable_ledger_holds_the_records(tmp_path, monkeypatch, capsys):
    bad = tmp_path / "bad.json"
    bad.write_text("{half a ledger", encoding="utf-8")  # a write caught mid-flight
    landing = landing_with_ledger_records(tmp_path, bad, [R + "A/X-CSharp.ipynb"])
    monkeypatch.setattr(sys, "argv", ["nb_audit_deliver.py", "--landing", str(landing),
                                      "--work-dir", str(tmp_path / "work")])
    assert deliver.main() == 1
    out = capsys.readouterr().out
    assert f"ledger {bad} unreadable" in out and "1 record(s) NOT delivered this pass" in out


# ---- follow-up of the ms#2026 review (myia-ai-01:roo-extensions, Hermes, 30/11) -------------
def test_rule_b_matches_the_twin_and_its_sibling_without_case(tmp_path):
    """19 keys of the real ledger carried "-Csharp" on 30/11; an exact test skipped them."""
    L = write_ledger(tmp_path, {
        R + "A/X-Python.ipynb": {"status": "audité"},
        R + "A/X-Csharp.ipynb": {"status": "non-audité"},       # case variant of the twin: kept
        R + "A/Y-python.ipynb": {"status": "audité"},           # case variant of the sibling
        R + "A/Y-RUST.ipynb": {"status": "non-audité"},         # kept
        R + "A/Z-csharp.ipynb": {"status": "rename → A/Z-CSharp.ipynb"},  # the measured status: out
    })
    assert runner.ledger_todo(L) == [R + "A/X-Csharp.ipynb", R + "A/Y-RUST.ipynb"]


@pytest.mark.parametrize("root", [[], ["a"], "text", 3])
def test_a_ledger_whose_root_is_not_an_object_is_unreadable(tmp_path, root):
    """Was an AttributeError, which no caller's except caught."""
    p = tmp_path / "ledger.json"
    p.write_text(json.dumps(root), encoding="utf-8")
    with pytest.raises(ValueError, match="not an object"):
        runner.ledger_todo(p)


def two_ledger_landing(tmp_path: Path, groups: list[tuple[Path, list[str]]]) -> Path:
    """One `ledger-Hermes` series whose records name DIFFERENT ledgers (a restarted bot)."""
    landing = tmp_path / "landing"
    d = landing / "ledger-Hermes"
    d.mkdir(parents=True)
    records, i = {}, 0
    for ledger, rels in groups:
        for rel in rels:
            name = runner.slug(rel) + ".json"
            (d / name).write_text(json.dumps({"parsed": True, "rel": rel}), encoding="utf-8")
            records[rel] = {"file": name, "owner": "Hermes", "issue": None, "sha256": f"{i:064x}",
                            "verdict": "ok", "ledger": str(ledger)}
            i += 1
    (d / "index.json").write_text(json.dumps({"records": records}), encoding="utf-8")
    return landing


def test_a_restarted_bot_still_gets_the_records_of_its_new_ledger(tmp_path, monkeypatch, capsys):
    """The review's scenario: the oldest record names a ledger that is gone. ms#2026 read the
    first record's path for the whole series and stopped every delivery; now the gone ledger
    orphans its own records and the live one delivers."""
    old_rel, new_rel = R + "A/Old-CSharp.ipynb", R + "A/New-CSharp.ipynb"
    live = tmp_path / "audit-2" / "ledger.json"
    live.parent.mkdir()
    live.write_text(json.dumps({R + "A/New-Python.ipynb": {"status": "audité"},
                                new_rel: {"status": "non-audité"}}), encoding="utf-8")
    gone = tmp_path / "audit-1" / "ledger.json"           # never created: the old process dir
    landing = two_ledger_landing(tmp_path, [(gone, [old_rel]), (live, [new_rel])])
    work = tmp_path / "work"
    monkeypatch.setattr(sys, "argv", ["nb_audit_deliver.py", "--landing", str(landing),
                                      "--work-dir", str(work)])
    assert deliver.main() == 0                            # an orphan is not an error
    out = capsys.readouterr().out
    assert f"ledger {gone} no longer exists -- 1 orphaned record(s) dropped this pass: Old-CSharp.ipynb" in out
    sent = list(work.glob("*.txt"))
    assert len(sent) == 1
    body = sent[0].read_text(encoding="utf-8")
    assert "New-CSharp.ipynb" in body and "Old-CSharp.ipynb" not in body


def test_an_unreadable_ledger_holds_only_its_own_records(tmp_path, monkeypatch, capsys):
    a, b = R + "A/X-CSharp.ipynb", R + "A/Y-Rust.ipynb"
    good = write_ledger(tmp_path, {R + "A/Y-Python.ipynb": {"status": "audité"}, b: {"status": "non-audité"}})
    listed = tmp_path / "list.json"
    listed.write_text("[]", encoding="utf-8")             # root is a list: unreadable, not a crash
    landing = two_ledger_landing(tmp_path, [(listed, [a]), (good, [b])])
    work = tmp_path / "work"
    monkeypatch.setattr(sys, "argv", ["nb_audit_deliver.py", "--landing", str(landing),
                                      "--work-dir", str(work)])
    deliver.main()
    out = capsys.readouterr().out
    assert f"ledger {listed} unreadable (ledger root is a list, not an object)" in out
    body = next(work.glob("*.txt")).read_text(encoding="utf-8")
    assert "Y-Rust.ipynb" in body and "X-CSharp.ipynb" not in body


def test_ledger_filter_returns_kept_superseded_and_failures(tmp_path):
    a, b = R + "A/X-CSharp.ipynb", R + "A/Y-Rust.ipynb"
    L = write_ledger(tmp_path, {R + "A/X-Python.ipynb": {"status": "audité"}, a: {"status": "non-audité"},
                                R + "A/Y-Python.ipynb": {"status": "audité"}, b: {"status": "audité"}})
    recs = [(a, {"ledger": str(L)}), (b, {"ledger": str(L)}), (R + "A/Z-Lean.ipynb", {})]
    keep, stale, failed = deliver.ledger_filter("ledger-Hermes", recs)
    assert [rel for rel, _ in keep] == [a] and stale == [b]
    assert failed == 1                                    # the record with no ledger path


def test_series_message_ids_are_unchanged():
    assert deliver.source_ref(17239) == "#17239"
    assert deliver.source_ref(None) == deliver.source_ref("?") == "ledger"


# --- the pass verdict (07/12): a plan with nothing published is a FAILURE ---------------
# Measured 06-07/12: four consecutive passes picked the same three ICT C# notebooks, ran
# 20-25 min each, published 0/3, and the state file still read `ok:true,
# consecutive_failures:0` because the driver answers 0 for a notebook it failed to parse.
# The producer was dead for 12 h with nothing saying so.

@pytest.mark.parametrize("published,planned,rc,errors,want", [
    (0, 3, 0, 0, 1),   # the measured case: a plan, nothing out, driver happy -> failure
    (0, 0, 0, 0, 0),   # nothing to do is a legitimate idle, not a failure
    (0, 0, 1, 0, 1),   # driver failed before planning anything
    (1, 3, 0, 0, 0),   # partial yield is a pass: the wave advances
    (2, 3, 1, 0, 0),   # published records beat a failing driver (unchanged behaviour)
    (1, 3, 0, 1, 1),   # an unreadable series still makes the pass unclean
])
def test_publish_verdict(published, planned, rc, errors, want):
    assert runner.publish_verdict(published, planned, rc, errors) == want


# --- ms#2112 review (09/12): the resting logic was cancelling the verdict fix -------------
# The coordinator measured two blocking defects on the 09/12 review:
#   (1) a green idle right after a red pass -- pass 1 published 0/2 and returned 1, passes 2 and 3
#       then logged "0 picked, 2 resting" / "nothing to do" and returned 0, which reset
#       `consecutive_failures` and turned a multi-hour outage into a green idle;
#   (2) a notebook the driver NEVER reached (`reason: "no record"`) was parked for a full day,
#       when the pre-PR behaviour retried it at the next pass.

@pytest.mark.parametrize("errors,at_rest,ahead,want", [
    (0, 0, 0, 0),    # nothing left at all: the legitimate idle
    (0, 0, 6, 0),    # fresh records ahead of the bot: the documented `--lookahead` idle
    (0, 2, 0, 1),    # every candidate rests and none is fresh ahead: a FAMINE -> failure
    (0, 2, 6, 0),    # records ahead: the bot is reading, an empty plan is the documented idle
    (1, 0, 0, 1),    # an unreadable source: a failure (as before)
    (1, 2, 6, 1),    # an unreadable source stays a failure even with records ahead
])
def test_idle_verdict(errors, at_rest, ahead, want):
    assert runner.idle_verdict(errors, at_rest, ahead) == want


def test_a_famine_after_a_red_pass_stays_red(tmp_path, monkeypatch, capsys):
    """The measured sequence: pass 1 publishes nothing (rc=1), the next passes must NOT go green.

    Both notebooks fail with a transport error, so they rest; with no fresh record ahead, the
    following passes are a famine (rc=1), not an idle (rc=0)."""
    repo, L, a, b = two_twins(tmp_path)
    offline_pass(monkeypatch, repo, failing={a, b})
    argv = ledger_argv(tmp_path, repo, L)
    assert run_runner(monkeypatch, argv) == 1          # pass 1: a plan, nothing published
    out = capsys.readouterr().out
    assert "published 0/2 records" in out
    for _ in range(2):                                 # passes 2 and 3: famine, never green
        assert run_runner(monkeypatch, argv + ["--dry-run"]) == 1
        out = capsys.readouterr().out
        assert "2 resting" in out and "a famine, not an idle" in out


def test_a_transport_failure_rests_two_hours_not_a_day(tmp_path, monkeypatch, capsys):
    """A link failure is transient: it rests --transport-cooldown hours, not --fail-cooldown."""
    repo, L, a, b = two_twins(tmp_path)
    offline_pass(monkeypatch, repo, failing={a})
    assert run_runner(monkeypatch, ledger_argv(tmp_path, repo, L)) == 0
    idx = landing_index(tmp_path)
    assert idx["failed"][a]["hours"] == 2               # the transport class, not 24
    assert "APITimeoutError" in idx["failed"][a]["reason"]
    assert b not in idx.get("failed", {})                # b was published: nothing to rest


def test_a_never_reached_notebook_is_retried_at_the_next_pass(tmp_path, monkeypatch, capsys):
    """`no record` = the driver never reached the notebook: it must NOT rest a day.

    The review's scenario: the driver dies with rc=1 and one notebook gets no record. Pass 1 is a
    partial yield (1 of 2 published) and returns 0; before the fix, pass 2 logged "1 resting"
    then "nothing to do" and parked that notebook for 24 h. Before the PR it was retried at the
    next pass, and it must be again."""
    repo, L, a, b = two_twins(tmp_path)
    offline_pass(monkeypatch, repo, failing=set(), missing={b})
    assert run_runner(monkeypatch, ledger_argv(tmp_path, repo, L)) == 0  # 1 of 2 published
    idx = landing_index(tmp_path)
    assert idx["failed"][b]["reason"] == "no record"
    assert idx["failed"][b]["hours"] == 0                # retried at the next pass

    # next pass: b is offered again (it never got a verdict).
    assert run_runner(monkeypatch, ledger_argv(tmp_path, repo, L) + ["--dry-run"]) == 0
    out = capsys.readouterr().out
    assert "1 fresh ahead, 1 picked" in out and "resting" not in out
    assert f"plan ledger Hermes {b}" in out


@pytest.mark.parametrize("reason,cooldown,transport,want", [
    ("no record", 24, 2, 0),                          # never attempted: retried at once
    ("parsed=False, APITimeoutError('Request timed out.')", 24, 2, 2),   # the link died
    ("parsed=False, call_agent timed out", 24, 2, 2),  # the measured 07/12 reason
    ("parsed=False, McpError: connection closed", 24, 2, 2),
    ("withheld, secret-like pattern [...]", 24, 2, 24),  # a content failure: the full rest
    ("unreadable record (Expecting value)", 24, 2, 24),
    ("sha256 changed during the audit", 24, 2, 24),
    ("no record", 24, 0, 0),                          # --transport-cooldown 0 = retry always
    ("parsed=False, APITimeoutError", 24, 8, 8),       # the transport rest is capped by it
    ("parsed=False, APITimeoutError", 0, 2, 0),        # --fail-cooldown 0 = retry every pass
])
def test_rest_hours(reason, cooldown, transport, want):
    assert runner.rest_hours(reason, cooldown, transport) == want


def test_the_pass_state_is_written_with_the_counts(tmp_path, monkeypatch):
    """The counts must survive outside the log: the wrapper copies them into last-result.json."""
    repo, L, a, b = two_twins(tmp_path)
    offline_pass(monkeypatch, repo, failing={a})
    state = tmp_path / "last-pass.json"
    argv = ledger_argv(tmp_path, repo, L)
    assert run_runner(monkeypatch, argv) == 0
    data = json.loads(state.read_text(encoding="utf-8"))
    assert data["planned"] == 2 and data["published"] == 1
    assert data["errors"] == 0 and data["rc"] == 0
    assert data["at_rest"] == 0 and data["fresh_ahead"] == 0
    assert data["ts"].endswith("+00:00")


def test_the_suite_never_writes_the_live_pass_state(tmp_path, monkeypatch):
    """The runner's default pass-state path is the LIVE %LOCALAPPDATA% one. A test that does
    not pin it stamps the seat's own producer state (measured 10/12: a test run wrote the
    live last-pass.json at 01:00:15Z, read as a real pass). Every argv in this suite pins it."""
    repo, L, a, b = two_twins(tmp_path)
    offline_pass(monkeypatch, repo, failing=set())
    argv = ledger_argv(tmp_path, repo, L)
    assert "--pass-state" in argv
    assert argv[argv.index("--pass-state") + 1].startswith(str(tmp_path))
    run_runner(monkeypatch, argv)
    live = Path(os.environ.get("LOCALAPPDATA", "")) / "nbaudit" / "last-pass.json"
    assert str(live) not in argv  # never the live path


def test_the_pass_state_of_an_empty_plan_records_the_famine(tmp_path, monkeypatch):
    repo, L, a, b = two_twins(tmp_path)
    offline_pass(monkeypatch, repo, failing={a, b})
    state = tmp_path / "last-pass.json"
    argv = ledger_argv(tmp_path, repo, L)
    assert run_runner(monkeypatch, argv) == 1
    data = json.loads(state.read_text(encoding="utf-8"))
    assert data["planned"] == 2 and data["published"] == 0 and data["rc"] == 1

    # the next pass finds nothing to do: every candidate rests, no fresh record ahead -> famine.
    # A dry run writes nothing (the wrapper drops the file before each real pass), so the state
    # of the empty plan is read on a real pass.
    assert run_runner(monkeypatch, argv + ["--dry-run"]) == 1
    data = json.loads(state.read_text(encoding="utf-8"))
    assert data["planned"] == 2 and data["published"] == 0 and data["rc"] == 1  # untouched
    assert run_runner(monkeypatch, argv) == 1
    data = json.loads(state.read_text(encoding="utf-8"))
    assert data["planned"] == 0 and data["at_rest"] == 2 and data["rc"] == 1
