#!/usr/bin/env python3
# --- provenance (roo-extensions #4781 harness mutualisation) -----------------
# Authored here (#2094 candidate selection). Replaces the hand-kept ISSUE lists the
# lane fed by hand (feed_*_2026120*.py); this tree is the source of truth.
# Harness base is the vllm re-copy @ 7a09e1caec22441d9402ab25a222206c8905bfe1.
# -----------------------------------------------------------------------------
"""Tests of the candidate selector: every refusal and every tier is measured, never asserted.

A fake tree (`paths` + a blob reader) drives the pure `select()`; one end-to-end test builds a
throwaway git repository in tmp_path to exercise the real reader and the CLI.
"""
from __future__ import annotations

import importlib.util
import json
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

HERE = Path(__file__).resolve().parent


def _load(name: str):
    spec = importlib.util.spec_from_file_location(name, HERE / f"{name}.py")
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    return mod


bs = _load("nb_coder_blank_spec")
cand = _load("nb_coder_candidates")

FOLDER = "MyIA.AI.Notebooks/Search/Part1"
SRC = f"{FOLDER}/Search-07-Demo-Python.ipynb"
CS = f"{FOLDER}/Search-07-Demo-CSharp.ipynb"
RS = f"{FOLDER}/Search-07-Demo-Rust.ipynb"
BARE = f"{FOLDER}/Search-08-Native.ipynb"          # no language suffix at all


def code(src: str) -> dict:
    return {"cell_type": "code", "source": src, "outputs": [], "metadata": {}, "execution_count": 1}


def md(src: str) -> dict:
    return {"cell_type": "markdown", "source": src, "metadata": {}}


def nb_json(*cells) -> str:
    return json.dumps({"cells": list(cells), "metadata": {}, "nbformat": 4})


def run(paths, blobs, **kw):
    limits = cand.Limits(**kw.pop("limits", {}))
    return cand.select(paths, lambda p: blobs[p], limits, **kw)


def fake_gh(*issues, calls=None):
    """A `gh` stand-in: every search query answers `issues` (no network in the tests)."""
    def gh(*args):
        if calls is not None:
            calls.append(args)
        return {"items": list(issues), "total_count": len(issues)}
    return gh


def coverage(*issues):
    return cand.Coverage.build(list(issues), cand.LANGS)


def issue(number: int, title: str, body: str = "", state: str = "open",
          created_at: str = "2025-01-01T00:00:00Z") -> dict:
    return {"number": number, "state": state, "title": title, "body": body,
            "created_at": created_at}


# ---- eligibility is blank_spec's own rule, not a copy -----------------------------------------

def test_a_python_source_without_a_csharp_twin_is_a_tier_a_candidate():
    r = run([SRC], {SRC: nb_json(md("# Démo"), code("x = 1"))})
    e = r["entries"][0]
    assert (e["source"], e["target"], e["lang"]) == (SRC, CS, "csharp")
    assert (e["tier"], e["code_cells"], e["grain"]) == ("a", 1, "Search-07-Demo")
    assert e["title"] == "Parité C# : Search-07-Demo"
    assert r["counts"]["sources"] == 1 and r["eligible"] == 1


def test_the_twins_are_outputs_never_sources():
    other_cs = f"{FOLDER}/Search-01-Other-CSharp.ipynb"
    r = run([SRC, other_cs], {SRC: nb_json(code("x = 1"))})
    assert [e["source"] for e in r["entries"]] == [SRC]
    assert r["counts"]["sources"] == 1


def test_a_source_whose_target_is_on_the_ref_is_refused_by_blank_specs_own_rule():
    r = run([SRC, CS], {SRC: nb_json(code("x = 1"))})
    assert r["entries"] == []
    assert r["excluded"] == [{"source": SRC, "reason": "target-exists"}]
    # the authority, pinned both ways: the selector drops exactly what check_refusals raises on
    m = bs.Measure(sha="", nb={"cells": []}, target_on_ref=True, rust_on_ref=False, csharp_on_ref=True)
    with pytest.raises(bs.SpecError):
        bs.check_refusals({"file": "f", "target": CS}, m, bs.LANGS["csharp"])


def test_a_rust_request_needs_the_csharp_prerequisite():
    r = run([SRC], {SRC: nb_json(code("x = 1"))}, limits={"langs": ("rust",)})
    assert r["entries"] == []
    assert r["excluded"] == [{"source": SRC, "reason": "no-csharp-prerequisite"}]
    r2 = run([SRC, CS], {SRC: nb_json(code("x = 1"))}, limits={"langs": ("rust",)})
    assert (r2["entries"][0]["target"], r2["entries"][0]["lang"]) == (RS, "rust")


def test_a_csharp_request_is_refused_when_the_rust_twin_claims_it_first():
    r = run([SRC, RS], {SRC: nb_json(code("x = 1"))})
    assert r["entries"] == []
    assert r["excluded"] == [{"source": SRC, "reason": "rust-twin-exists"}]


def test_a_bare_notebook_is_paired_like_a_python_one():
    r = run([BARE], {BARE: nb_json(code("x = 1"))})
    assert r["entries"][0]["target"] == f"{FOLDER}/Search-08-Native-CSharp.ipynb"
    assert r["entries"][0]["grain"] == "Search-08-Native"


# ---- what blank_spec does not judge: is this a GOOD grain --------------------------------

def test_a_notebook_without_a_code_cell_is_not_a_grain():
    r = run([SRC], {SRC: nb_json(md("# seulement du texte"))})
    assert r["excluded"] == [{"source": SRC, "reason": "no-code-cell"}]


def test_a_broken_or_non_notebook_blob_is_dropped_not_ranked():
    bad = {SRC: "{not json", BARE: json.dumps(["a list"])}
    r = run([SRC, BARE], bad)
    assert [x["reason"] for x in r["excluded"]] == ["not-notebook", "not-notebook"]


def test_a_source_too_large_for_one_grain_is_dropped_with_its_own_reason():
    big = nb_json(*[code(f"v{i} = {i}") for i in range(5)])
    r = run([SRC], {SRC: big}, limits={"max_cells": 4})
    assert r["excluded"] == [{"source": SRC, "reason": "too-many-cells"}]
    r2 = run([SRC], {SRC: nb_json(code("x = 1"))}, limits={"max_bytes": 10})
    assert r2["excluded"] == [{"source": SRC, "reason": "too-large"}]


def test_network_and_missing_libraries_penalise_the_tier_in_that_order():
    clean = nb_json(code("print(1)"))
    net = nb_json(code("!pip install foo"), code("print(1)"))
    gap = nb_json(code("import networkx as nx"))
    both = nb_json(code("!wget http://x/y.csv"), code("from scipy import stats"))
    r = run([SRC, BARE, f"{FOLDER}/A.ipynb", f"{FOLDER}/B.ipynb"],
            {SRC: clean, BARE: net,
             f"{FOLDER}/A.ipynb": gap, f"{FOLDER}/B.ipynb": both})
    tiers = {e["source"]: e["tier"] for e in r["entries"]}
    assert tiers == {SRC: "a", BARE: "b", f"{FOLDER}/A.ipynb": "b", f"{FOLDER}/B.ipynb": "c"}
    by = {e["source"]: e for e in r["entries"]}
    assert by[f"{FOLDER}/A.ipynb"]["no_equivalent"] == ["networkx"]    # the family, not a flag
    assert by[BARE]["network_cells"] == [0]                             # the cell index, not a flag
    assert by[f"{FOLDER}/B.ipynb"]["no_equivalent"] == ["scipy `stats`"]
    assert r["entries"][0]["source"] == SRC           # tier a first
    assert [e["tier"] for e in r["entries"]] == ["a", "b", "b", "c"]


def test_within_a_tier_more_cells_win_then_the_path():
    a = f"{FOLDER}/A.ipynb"
    b = f"{FOLDER}/B.ipynb"
    r = run([b, a, SRC], {SRC: nb_json(code("x = 1")),
                          a: nb_json(*[code("y = 1") for _ in range(3)]),
                          b: nb_json(code("z = 1"))})
    assert [e["source"] for e in r["entries"]] == [a, b, SRC]


def test_a_magic_or_comment_line_is_not_network_an_install_is():
    """`%matplotlib` and MiniZinc `%` comments were 41 false positives of the census."""
    quiet = nb_json(code("%matplotlib inline\nimport math"), code("% MiniZinc: var int: x;"))
    loud = [nb_json(code(src)) for src in
            ("%pip install foo", "!!git clone https://x/y", "  !conda install -y z")]
    paths = [SRC] + [f"{FOLDER}/L{i}.ipynb" for i in range(len(loud))]
    r = run(paths, dict(zip(paths, [quiet, *loud])))
    tiers = {e["source"]: e["tier"] for e in r["entries"]}
    assert tiers == {SRC: "a", **{p: "b" for p in paths[1:]}}


def test_exclude_network_drops_instead_of_penalising():
    net = nb_json(code("!pip install foo"))
    r = run([SRC], {SRC: net}, limits={"exclude_network": True})
    assert r["excluded"] == [{"source": SRC, "reason": "network-dependency"}]
    r2 = run([SRC], {SRC: net})
    assert r2["entries"][0]["tier"] == "b"


# ---- idempotence and bounds -------------------------------------------------------------

def test_a_known_source_is_skipped_so_a_cycle_stays_idempotent():
    r = run([SRC, BARE], {SRC: nb_json(code("x = 1")), BARE: nb_json(code("y = 1"))},
            known=frozenset({SRC}))
    assert [e["source"] for e in r["entries"]] == [BARE]
    assert {"source": SRC, "reason": "known"} in r["excluded"]


def test_the_limit_keeps_the_best_first_and_zero_keeps_everything():
    paths = [f"{FOLDER}/N{i}.ipynb" for i in range(3)]
    blobs = {p: nb_json(*[code("q = 1") for _ in range(i + 1)]) for i, p in enumerate(paths)}
    assert [e["source"] for e in run(paths, blobs, limits={"limit": 2})["entries"]] == \
        [paths[2], paths[1]]
    assert len(run(paths, blobs, limits={"limit": 0})["entries"]) == 3


def test_both_languages_are_requested_but_one_is_eligible_at_a_time():
    """The C# grain comes first: once its twin exists the Rust one opens, never both."""
    reads = []

    def read(p):
        reads.append(p)
        return nb_json(code("x = 1"))

    r = cand.select([SRC, BARE], read, cand.Limits(langs=("csharp", "rust")))
    assert [(e["source"], e["lang"]) for e in r["entries"]] == [(SRC, "csharp"), (BARE, "csharp")]
    assert reads == [SRC, BARE]                        # one blob read per source, whatever the langs
    r2 = cand.select([SRC, CS], read, cand.Limits(langs=("csharp", "rust")))
    assert [(e["source"], e["lang"]) for e in r2["entries"]] == [(SRC, "rust")]
    assert r2["excluded"] == []                    # a Rust candidate, not an exclusion beside it
    both_twins = cand.select([SRC, CS, RS], read, cand.Limits(langs=("csharp", "rust")))
    assert both_twins["entries"] == []
    assert [x["reason"] for x in both_twins["excluded"]] == ["target-exists"]   # once per source


def test_a_notebook_whose_kernel_is_not_python_is_never_a_source():
    """The kernelspec shapes of the measured census (CoursIA origin/main 67e80de5ec)."""
    def kernel(language, name):
        return {"cells": [code("x = 1")], "metadata": {"kernelspec": {"language": language, "name": name}}}

    lean = f"{FOLDER}/SymbolicAI/Lean-05-Tactics.ipynb"
    net = f"{FOLDER}/SymbolicAI/RDF.Net.ipynb"
    bridged = f"{FOLDER}/Lean-02-Python.ipynb"       # `python3-lean`: Python's, kept
    bare = f"{FOLDER}/Legacy-NoKernelspec.ipynb"
    env = f"{FOLDER}/Audio-03-Python.ipynb"          # kernel named after its environment
    r = run([lean, net, bridged, bare, env],
            {lean: json.dumps(kernel("lean4", "lean4-wsl")),
             net: json.dumps(kernel("C#", ".net-csharp")),
             bridged: json.dumps(kernel("python", "python3-lean")),
             bare: nb_json(code("x = 1")),
             env: json.dumps(kernel("coursia-genai-audio", "coursia-genai-audio"))})
    assert [x["reason"] for x in r["excluded"]] == ["not-python", "not-python"]
    assert {x["source"] for x in r["excluded"]} == {lean, net}
    assert {e["source"] for e in r["entries"]} == {bridged, bare, env}
    assert not cand.is_python(kernel(None, "lean4-wsl"))     # language absent, name says Lean


# ---- the real reader and the CLI -------------------------------------------------------

needs_git = pytest.mark.skipif(shutil.which("git") is None, reason="git absent")


def git_repo(root: Path, files: dict[str, str]) -> Path:
    for rel, text in files.items():
        (root / rel).parent.mkdir(parents=True, exist_ok=True)
        (root / rel).write_text(text, encoding="utf-8")
    for cmd in (["init", "-q"], ["add", "-A"],
                ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "x"]):
        subprocess.run(["git", "-C", str(root), *cmd], check=True)
    return root


@needs_git
def test_the_batch_reader_reads_in_order_and_survives_a_missing_path(tmp_path):
    repo = git_repo(tmp_path / "repo", {name: nb_json(code(name)) for name in ("A.ipynb", "B.ipynb")})
    tree = bs.GitTree(str(repo), "HEAD")
    got = list(tree.iter_blobs(["A.ipynb", "absent.ipynb", "B.ipynb"]))
    assert [p for p, _ in got] == ["A.ipynb", "absent.ipynb", "B.ipynb"]
    assert got[1][1] is None                            # missing: reported, stream continues
    assert json.loads(got[2][1])["cells"][0]["source"] == "B.ipynb"


def test_a_batch_reader_drops_one_unreadable_source_and_keeps_the_rest():
    pairs = [(SRC, None), (BARE, nb_json(code("x = 1")))]   # one unreadable, one fine
    r = cand.select([SRC, BARE], cand.BatchReader(pairs), cand.Limits())
    assert [e["source"] for e in r["entries"]] == [BARE]
    assert {"source": SRC, "reason": "not-notebook"} in r["excluded"]


@needs_git
def test_a_non_ascii_path_is_listed_and_read_not_c_quoted(tmp_path):
    accented = f"{FOLDER}/Créateur de mail personnalisé.ipynb"
    repo = git_repo(tmp_path / "repo", {accented: nb_json(code("x = 1"))})
    tree = bs.GitTree(str(repo), "HEAD")
    assert tree.list_tree("MyIA.AI.Notebooks") == [accented]
    assert tree.list_dir(FOLDER) == [accented]
    [(path, text)] = tree.iter_blobs([accented])
    assert path == accented and text is not None


@needs_git
def test_an_unknown_ref_or_repo_fails_closed_with_exit_1(tmp_path, capsys):
    repo = git_repo(tmp_path / "repo", {SRC: nb_json(code("x = 1"))})
    assert cand.main(["--repo", str(repo), "--ref", "origin/does-not-exist"], gh=fake_gh()) == 1
    assert cand.main(["--repo", str(tmp_path / "absent"), "--ref", "HEAD"], gh=fake_gh()) == 1
    captured = capsys.readouterr()
    assert captured.out == ""                       # no report, never an empty selection
    assert captured.err.count("live read failed") == 2


@needs_git
def test_end_to_end_on_a_throwaway_repository(tmp_path):
    other = f"{FOLDER}/Search-09-Other-Python.ipynb"
    other_cs = f"{FOLDER}/Search-09-Other-CSharp.ipynb"
    repo = git_repo(tmp_path / "repo", {rel: nb_json(code("x = 1")) for rel in (SRC, CS, other)})
    report = tmp_path / "report.json"
    specs = tmp_path / "specs.json"
    known = tmp_path / "known.txt"
    known.write_text("# fed on 04/12\n" + other + "\n", encoding="utf-8")
    assert cand.main(["--repo", str(repo), "--ref", "HEAD", "--known", str(known),
                      "--report", str(report), "--specs", str(specs), "--parent", "30321"],
                     gh=fake_gh()) == 2
    data = json.loads(report.read_text(encoding="utf-8"))
    assert {"source": other, "reason": "known"} in data["excluded"]
    assert {"source": SRC, "reason": "target-exists"} in data["excluded"]

    assert cand.main(["--repo", str(repo), "--ref", "HEAD", "--report", str(report),
                      "--specs", str(specs), "--parent", "30321"], gh=fake_gh()) == 0
    data = json.loads(report.read_text(encoding="utf-8"))
    assert [e["source"] for e in data["entries"]] == [other]
    written = json.loads(specs.read_text(encoding="utf-8"))
    assert written["defaults"] == {"parent": 30321}
    assert written["specs"] == [{"file": "Search-09-Other-Python.ipynb",
                                 "title": "Parité C# : Search-09-Other", "grain": "Search-09-Other",
                                 "parent": 30321, "source": other, "target": other_cs, "lang": "csharp"}]
    assert cand.main(["--repo", str(repo), "--ref", "HEAD", "--specs", str(specs)],
                     gh=fake_gh()) == 2


# ---- the parity issue set: one bulk read, and the refusal it drives -------------------

def test_an_open_issue_naming_the_target_refuses_the_candidate():
    """The duplicate of 06/12 (#30875 against #30765): the target path is already named."""
    open_issue = issue(30765, "Parité C# : Search-07-Demo",
                       f"- Source Python : `{SRC}`\n- Cible C# : `{CS}` (à créer)")
    r = run([SRC], {SRC: nb_json(code("x = 1"))}, coverage=coverage(open_issue))
    assert r["entries"] == []
    assert r["excluded"] == [{"source": SRC, "reason": "issue-exists #30765"}]
    assert r["counts"]["issue-exists"] == 1          # the count key stays the stable code


def test_a_closed_issue_naming_the_stem_in_its_body_refuses_the_candidate():
    """A different title format (the other lane's), the stem named in the body: still a dupe."""
    closed = issue(30877, "Couverture du carnet Search-07-Demo — portage C#",
                   "Le jumeau C# de Search-07-Demo est déjà couvert par #30765.",
                   state="closed")
    r = run([SRC], {SRC: nb_json(code("x = 1"))}, coverage=coverage(closed))
    assert r["entries"] == []
    assert r["excluded"] == [{"source": SRC, "reason": "issue-exists #30877"}]


def test_a_candidate_no_issue_names_is_kept():
    elsewhere = issue(31000, "Parité Rust : Search-42-Autre", "Sans rapport.")
    r = run([SRC], {SRC: nb_json(code("x = 1"))}, coverage=coverage(elsewhere))
    assert [e["source"] for e in r["entries"]] == [SRC]
    assert r["excluded"] == []


def test_a_stem_several_notebooks_share_does_not_silence_them():
    """56 notebooks of the tree are called « research »: such a stem names none of them."""
    a = "MyIA.AI.Notebooks/Alpha/Research-Python.ipynb"
    b = "MyIA.AI.Notebooks/Beta/Research-Python.ipynb"
    named = issue(31100, "Parité C# : Research", "Le carnet Research (C#) est déjà couvert.")
    r = run([a, b], {a: nb_json(code("x = 1")), b: nb_json(code("y = 1"))},
            coverage=coverage(named))
    assert [e["source"] for e in r["entries"]] == [a, b]


def test_the_issue_set_is_read_once_not_once_per_candidate():
    """The read is one page per query: it does not grow with the number of candidates."""
    calls = []
    gh = fake_gh(issue(31200, "Parité C# : Search-07-Demo", f"- Cible C# : `{CS}`"), calls=calls)
    issues = cand.fetch_parity_issues(gh=gh, repo=cand.ISSUE_REPO, langs=cand.LANGS,
                                      sleep=lambda s: None)
    assert len(issues) == 1
    one = len([c for c in calls if "search/issues" in c])
    assert one == len(cand.parity_queries(cand.ISSUE_REPO, cand.LANGS))
    # fifty issues instead of one: the same number of calls
    calls2 = []
    many = [issue(31300 + i, f"Parité C# : N{i}", "x") for i in range(50)]
    cand.fetch_parity_issues(gh=fake_gh(*many, calls=calls2), repo=cand.ISSUE_REPO,
                             langs=cand.LANGS, sleep=lambda s: None)
    assert len([c for c in calls2 if "search/issues" in c]) == one


def _fake_search(items: list[dict]):
    """A search stand-in that honours the `created:` window the bisection adds."""
    def gh(*args):
        query = args[4]
        since = query.split("created:>=")[1].split(" ")[0] if "created:>=" in query else None
        until = query.split("created:<")[1].split(" ")[0] if "created:<" in query else None
        picked = [it for it in items
                  if (since is None or it["created_at"][:10] >= since)
                  and (until is None or it["created_at"][:10] < until)]
        page = int(args[-1].split("=")[1])
        return {"items": picked[(page - 1) * 100:page * 100], "total_count": len(picked)}
    return gh


def test_a_query_above_the_search_cap_is_split_by_date():
    """GitHub caps a result set at 1000 items and says nothing about the rest."""
    items = [issue(40000 + i, f"Parité C# : N{i}", "x") for i in range(600)]
    items += [issue(41000 + i, f"Parité C# : M{i}", "x", created_at="2026-01-01T00:00:00Z")
              for i in range(600)]
    got = cand.fetch_parity_issues(gh=_fake_search(items), repo=cand.ISSUE_REPO,
                                   langs=cand.LANGS, sleep=lambda s: None)
    assert len(got) == 1200                       # nothing lost to the cap


def test_a_query_that_cannot_be_split_fails_closed():
    def gh(*args):
        return {"items": [issue(42000, "Parité C# : X", "x")], "total_count": 5000}
    with pytest.raises(cand.IssueSetUnavailable):
        cand.fetch_parity_issues(gh=gh, repo=cand.ISSUE_REPO, langs=cand.LANGS,
                                 sleep=lambda s: None)


def test_incomplete_results_never_passes_as_a_complete_set():
    """Coordinator review 07/12: GitHub sets incomplete_results when the search times out
    server-side, and the page can then be short or empty while total_count still stands.
    Returning it as complete lets a parity issue that WAS opened escape the check, which
    is exactly the duplicate this selector exists to refuse."""
    def gh(*args):
        return {"items": [issue(43000, "Parité C# : X", "x")], "total_count": 400,
                "incomplete_results": True}
    with pytest.raises(cand.IssueSetUnavailable):
        cand.fetch_parity_issues(gh=gh, repo=cand.ISSUE_REPO, langs=cand.LANGS,
                                 sleep=lambda s: None)


def test_an_empty_page_below_the_announced_total_fails_closed():
    """A short page is the same lie as incomplete_results: total_count says there is more.
    """
    def gh(*args):
        return {"items": [], "total_count": 250}
    with pytest.raises(cand.IssueSetUnavailable):
        cand.fetch_parity_issues(gh=gh, repo=cand.ISSUE_REPO, langs=cand.LANGS,
                                 sleep=lambda s: None)


def test_the_queries_cover_a_target_path_and_a_stem_but_never_a_title_format():
    queries = cand.parity_queries("jsboige/CoursIA", cand.LANGS)
    assert any('"CSharp.ipynb"' in q for q in queries)
    assert any('"Rust.ipynb"' in q for q in queries)
    assert any('"parité"' in q for q in queries)
    assert all("is:issue" in q for q in queries)      # never a pull request


@needs_git
def test_the_issue_listing_failure_fails_closed(tmp_path, capsys):
    """A rate limit must not pass for a check: no report, exit 1, the reason on stderr."""
    repo = git_repo(tmp_path / "repo", {SRC: nb_json(code("x = 1"))})
    report = tmp_path / "report.json"

    def boom(*args):
        raise cand.leaf.LiveDataUnavailable("gh api search/issues: API rate limit exceeded")

    assert cand.main(["--repo", str(repo), "--ref", "HEAD", "--report", str(report)], gh=boom) == 1
    captured = capsys.readouterr()
    assert captured.err.count("live read failed") == 1
    assert not report.exists()          # never a selection "as if the set had been checked"


@needs_git
def test_the_report_says_whether_the_issue_check_ran(tmp_path):
    repo = git_repo(tmp_path / "repo", {SRC: nb_json(code("x = 1"))})
    report = tmp_path / "report.json"
    assert cand.main(["--repo", str(repo), "--ref", "HEAD", "--report", str(report)],
                     gh=fake_gh(issue(31300, "Parité C# : Search-07-Demo",
                                      f"- Cible C# : `{CS}`"))) == 2
    data = json.loads(report.read_text(encoding="utf-8"))
    assert data["issue_check"] == {"repo": cand.ISSUE_REPO, "ran": True, "issues": 1}
    assert {"source": SRC, "reason": "issue-exists #31300"} in data["excluded"]

    assert cand.main(["--repo", str(repo), "--ref", "HEAD", "--report", str(report),
                      "--skip-issue-check"], gh=fake_gh()) == 0
    data = json.loads(report.read_text(encoding="utf-8"))
    assert data["issue_check"]["ran"] is False
    assert data["issue_check"]["reason"] == "skipped"
    assert [e["source"] for e in data["entries"]] == [SRC]
