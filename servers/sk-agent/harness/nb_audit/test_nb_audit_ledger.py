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
import subprocess
import sys
import unicodedata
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
    picked, ahead, unresolved, waved, pr_skip = runner.pick(
        items, rels, index, repo, pr, None, per_source=2, lookahead=6)
    assert [r for r, _ in picked] == [rels[2], rels[3]]
    assert ahead == 1 and pr_skip == [(rels[1], [42])] and waved == 0
    assert unresolved == []  # the cap stopped the walk before the missing notebook
    picked, ahead, *_ = runner.pick(items, rels, index, repo, {}, None, per_source=5, lookahead=2)
    assert ahead == 1 and len(picked) == 1  # lookahead counts fresh records ahead of the bot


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
