# --- provenance (roo-extensions #4781 harness mutualisation) -----------------
# NEW in this tree: the open-PR collision scan of the pre-audit producer. The scan used
# to read the 50 most-recently-updated open PRs and one page of files each, so a PR that
# was quiet or wide was invisible to it: on 06/12, PR #30191 (491 files) was truncated at
# 100 at 18:12Z and had left the top 50 at 21:14Z, and the runner picked two notebooks it
# changes. Every open PR and every page of its file list must be read, and the file list
# of an unchanged PR must come from the cache, because the REST quota is shared.
# The vllm copy of the sibling scripts stays frozen at 7a09e1caec22441d9402ab25a222206c8905bfe1
# -- never re-copy it over this tree.
# ----------------------------------------------------------------------------- #
"""The open-PR collision scan: full coverage, and a cache that makes it affordable."""
from __future__ import annotations

import json
import re
import subprocess
import sys
from pathlib import Path
from urllib.parse import parse_qsl

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import nb_audit_deliver as deliver  # noqa: E402
import nb_audit_runner as runner  # noqa: E402

R = "MyIA.AI.Notebooks/"


class FakeGitHub:
    """A `gh_api` stand-in serving paginated PR and file lists."""

    def __init__(self, pulls: dict[int, list], files: dict[tuple[int, int], list]):
        self.pulls = pulls          # page -> [PR dicts]
        self.files = files          # (PR number, page) -> [file dicts]
        self.calls: list[str] = []

    def __call__(self, *path: str) -> str:
        url = path[0]
        self.calls.append(url)
        base, _, query = url.partition("?")
        q = dict(parse_qsl(query))
        page = int(q.get("page", 1))
        m = re.match(r"repos/[^/]+/[^/]+/pulls$", base)
        if m:
            return json.dumps(self.pulls.get(page, []))
        m = re.match(r"repos/[^/]+/[^/]+/pulls/(\d+)/files$", base)
        if m:
            return json.dumps(self.files.get((int(m.group(1)), page), []))
        raise AssertionError(f"unexpected gh call: {url}")

    def file_calls(self) -> list[str]:
        return [c for c in self.calls if "/files?" in c]


def pr(number: int, sha: str = "sha1") -> dict:
    return {"number": number, "head": {"sha": sha}}


def nb(name: str) -> dict:
    return {"filename": R + name}


def test_every_open_pr_is_listed_across_pages(tmp_path, monkeypatch):
    """The 50-PR cap missed PRs: CoursIA carries 100+ open PRs, and the ones it dropped
    from the top 50 were exactly the ones about to collide."""
    gh = FakeGitHub(
        pulls={1: [pr(i) for i in range(1, 101)], 2: [pr(i) for i in range(101, 104)]},
        files={(i, 1): [] for i in range(1, 104)},
    )
    monkeypatch.setattr(runner, "gh_api", gh)
    touched, n_prs = runner.open_pr_notebooks(tmp_path / "work")
    assert n_prs == 103
    assert touched == {}
    assert len(gh.file_calls()) == 103  # every PR's file list was read
    assert any("page=2" in c and "/pulls?" in c for c in gh.calls)


def test_a_wide_pr_is_read_past_the_first_page(tmp_path, monkeypatch):
    """PR #30191 carried 491 files: one page of 100 truncated it at 18:12Z."""
    names = [f"W{i}-Python.ipynb" for i in range(250)]
    files = {(7, p): [nb(n) for n in names[(p - 1) * 100:(p) * 100]] for p in (1, 2, 3)}
    gh = FakeGitHub(pulls={1: [pr(7)]}, files=files)
    monkeypatch.setattr(runner, "gh_api", gh)
    touched, n_prs = runner.open_pr_notebooks(tmp_path / "work")
    assert n_prs == 1
    assert len(touched) == 250
    assert all(v == [7] for v in touched.values())
    assert len(gh.file_calls()) == 3  # the list was paginated, not cut at 100


def test_the_github_file_cap_is_never_silent(tmp_path, monkeypatch, capsys):
    """3,000 files is GitHub's cap on one PR: past it the scan cannot know, and says so."""
    files = {(9, p): [nb(f"C{i}.ipynb") for i in range(100)] for p in range(1, 31)}
    gh = FakeGitHub(pulls={1: [pr(9)]}, files=files)
    monkeypatch.setattr(runner, "gh_api", gh)
    stats: dict = {}
    runner.open_pr_notebooks(tmp_path / "work", stats)
    out = capsys.readouterr().out
    assert "truncated at the GitHub cap" in out and "#9" in out
    assert stats["truncated"] == 1


def test_a_pr_seen_on_two_pages_is_counted_once(tmp_path, monkeypatch):
    """The list can move between two calls: the same PR on two pages must not list its
    notebooks twice (the runner would then skip a notebook for a PR that is not there)."""
    gh = FakeGitHub(pulls={1: [pr(i) for i in range(1, 101)], 2: [pr(100), pr(101)]},
                    files={(i, 1): ([nb("A/X-Python.ipynb")] if i == 100 else []) for i in range(1, 102)})
    monkeypatch.setattr(runner, "gh_api", gh)
    touched, n_prs = runner.open_pr_notebooks(tmp_path / "work")
    assert n_prs == 101
    assert touched == {R + "A/X-Python.ipynb": [100]}


def test_an_unchanged_head_is_served_from_the_cache(tmp_path, monkeypatch):
    """The REST quota is shared fleet-wide (5,000/h) and the runner fires hourly: a PR
    whose head did not move must not cost a files call."""
    gh = FakeGitHub(pulls={1: [pr(3, "shaA")]}, files={(3, 1): [nb("A/X-Python.ipynb")]})
    monkeypatch.setattr(runner, "gh_api", gh)
    work = tmp_path / "work"
    first, n_prs = runner.open_pr_notebooks(work)
    assert first == {R + "A/X-Python.ipynb": [3]}
    assert len(gh.file_calls()) == 1
    gh.calls.clear()
    second, n_prs2 = runner.open_pr_notebooks(work)
    assert second == first and n_prs2 == n_prs
    assert gh.file_calls() == []  # served from the cache


def test_a_moved_head_is_refetched(tmp_path, monkeypatch):
    gh = FakeGitHub(pulls={1: [pr(3, "shaA")]}, files={(3, 1): [nb("A/X-Python.ipynb")]})
    monkeypatch.setattr(runner, "gh_api", gh)
    work = tmp_path / "work"
    runner.open_pr_notebooks(work)
    gh.calls.clear()
    gh.pulls = {1: [pr(3, "shaB")]}
    gh.files = {(3, 1): [nb("A/Y-Python.ipynb")]}
    touched, _ = runner.open_pr_notebooks(work)
    assert touched == {R + "A/Y-Python.ipynb": [3]}
    assert len(gh.file_calls()) == 1


def test_a_closed_pr_leaves_the_cache(tmp_path, monkeypatch):
    """A PR that closed must not keep its entry: a reopened PR carries the same number."""
    gh = FakeGitHub(pulls={1: [pr(3, "shaA"), pr(4, "shaB")]},
                    files={(3, 1): [], (4, 1): []})
    monkeypatch.setattr(runner, "gh_api", gh)
    work = tmp_path / "work"
    runner.open_pr_notebooks(work)
    cache = json.loads((work / runner.PR_COLLISION_CACHE).read_text(encoding="utf-8"))
    assert set(cache["prs"]) == {"3", "4"}
    gh.pulls = {1: [pr(3, "shaA")]}
    stats: dict = {}
    runner.open_pr_notebooks(work, stats)
    cache = json.loads((work / runner.PR_COLLISION_CACHE).read_text(encoding="utf-8"))
    assert set(cache["prs"]) == {"3"}
    assert stats["evicted"] == 1 and stats["cached"] == 1


def test_the_scan_counts_what_it_scanned_and_what_it_refreshed(tmp_path, monkeypatch):
    gh = FakeGitHub(pulls={1: [pr(3, "shaA"), pr(4, "shaB")]},
                    files={(3, 1): [nb("A/X-Python.ipynb")], (4, 1): []})
    monkeypatch.setattr(runner, "gh_api", gh)
    work = tmp_path / "work"
    runner.open_pr_notebooks(work)
    stats: dict = {}
    runner.open_pr_notebooks(work, stats)
    assert stats["scanned"] == 2 and stats["cached"] == 2 and stats["refreshed"] == 0
    gh.pulls = {1: [pr(3, "shaC"), pr(4, "shaB")]}
    stats = {}
    runner.open_pr_notebooks(work, stats)
    assert stats["refreshed"] == 1 and stats["cached"] == 1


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


def test_the_caller_logs_the_scope_of_the_scan(tmp_path, monkeypatch, capsys):
    """The cut must never be silent: the log says how many PRs were scanned and how many
    were refreshed vs served from the cache."""
    rel = R + "A/X-Python.ipynb"
    repo = make_repo(tmp_path, [rel])
    ledger = tmp_path / "ledger.json"
    ledger.write_text(json.dumps({rel: {"status": "non-audité"}}), encoding="utf-8")
    gh = FakeGitHub(pulls={1: [pr(3, "shaA")]}, files={(3, 1): []})
    monkeypatch.setattr(runner, "gh_api", gh)
    monkeypatch.setattr(sys, "argv", ["nb_audit_runner.py", "--ledger", f"Hermes={ledger}",
                                      "--repo", str(repo), "--landing", str(tmp_path / "landing"),
                                      "--work-dir", str(tmp_path / "work"), "--dry-run"])
    runner.main()
    out = capsys.readouterr().out
    assert "open-PR collision scan:" in out and "1 open PR(s)" in out
    assert "1 refreshed" in out and "0 served from cache" in out


def test_the_deliverer_announces_the_exact_notebook_path():
    """Hermes asked for the repo-relative path of each notebook, not its basename."""
    rel = R + "A/X-CSharp.ipynb"
    body = deliver.header("ledger-Hermes", None, [(rel, {"sha256": "a" * 64, "verdict": "ok"})],
                          "", "how")
    assert f"| `{rel}` |" in body
    assert "| `X-CSharp.ipynb` |" not in body


def test_the_b64_block_keeps_the_dossier_file_name(tmp_path):
    """The block heading is the decode contract (the consumer names what it decodes by it);
    the notebook path is announced in the header table, never in the heading."""
    rel = R + "A/X-CSharp.ipynb"
    landing = tmp_path / "landing"
    d = landing / "ledger-Hermes"
    d.mkdir(parents=True)
    name = "A_X-CSharp.ipynb.json"
    (d / name).write_text(json.dumps({"notebook": rel, "parsed": True}), encoding="utf-8")
    (d / "index.json").write_text(json.dumps({"records": {rel: {
        "file": name, "owner": "Hermes", "issue": None, "sha256": "a" * 64, "verdict": "ok"}}}),
        encoding="utf-8")
    msgs = deliver.build_messages("ledger-Hermes", {}, [(rel, {"file": name, "sha256": "a" * 64,
                                                               "owner": "Hermes", "issue": None})],
                                  landing, "b64body", 48000, False)
    body = msgs[0]["body"]
    assert f"#### {name}" in body
    assert f"#### {rel}" not in body
    assert f"| `{rel}` |" in body
