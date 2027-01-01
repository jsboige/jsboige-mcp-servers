#!/usr/bin/env python3
# --- provenance (roo-extensions #4781 harness mutualisation) -----------------
# Authored here (claim scan before a lot opens) — no jsboige/vllm original (the
# lane-local original was claim_search_20270101.sh). This tree is the source of
# truth.
# Harness base is the vllm re-copy @ 7a09e1caec22441d9402ab25a222206c8905bfe1.
# -----------------------------------------------------------------------------
"""Offline pins for the claim scan (nb_coder_claim_scan.py): a fake `gh` over fixed issues.

GitHub cuts a hyphenated name into tokens, so the fake does too: an issue or PR is a search
hit when ONE token of the name occurs in its title, body or comments. A hit that carries a
token and not the whole name is the noise the tool must drop. No test reaches GitHub.
"""
from __future__ import annotations

import importlib.util
import json
import re
import sys
from pathlib import Path, PurePosixPath

import pytest

HERE = Path(__file__).resolve().parent


def _load(name: str):
    spec = importlib.util.spec_from_file_location(name, HERE / f"{name}.py")
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    return mod


S = _load("nb_coder_claim_scan")

REPO = "jsboige/CoursIA"
LANE = "myia-ai-01:vllm"
OTHER = "myia-po-2025:roo-extensions"
LOT = ("MyIA.AI.Notebooks/SciencesCalcul/Mathematiques/Analyse/"
       "LANGLANDS-09-bsd-complete-varietes-abeliennes-CSharp.ipynb")
NAME = PurePosixPath(LOT).name
NO_PAUSE = lambda s: None  # noqa: E731  (a test never waits on the shared bucket)


def issue(n, *, state="open", title="", body="", pr=False):
    it = {"number": n, "state": state, "title": title, "body": body}
    if pr:
        it["pull_request"] = {"url": f"https://example.invalid/{n}"}
    return it


def spec(target, tag="[SPEC-DRAFT]"):
    return f"{tag}\nCible : `{target}`\n\n## Objet\nPorter la page."


def _opts(args) -> dict:
    return {args[i + 1].split("=", 1)[0]: args[i + 1].split("=", 1)[1]
            for i, a in enumerate(args) if a == "-f" and "=" in args[i + 1]}


def _words(text) -> set:
    return {w for w in re.split(r"[^a-z0-9]+", text.lower()) if w}


class FakeGh:
    """`gh api` over a fixed set of issues. The search answers like GitHub's: a hit when one
    token of the hyphenated name occurs in the issue's title, body or comments."""

    def __init__(self, issues, comments=None, *, fail=None, total=None):
        self.issues = [dict(it) for it in issues]
        self.comments = {int(k): list(v) for k, v in (comments or {}).items()}
        self.fail = fail                  # a call whose arguments carry it raises
        self.total = total                # overrides the announced count when set
        self.calls: list[tuple] = []

    def __call__(self, *args):
        self.calls.append(args)
        if self.fail and any(self.fail in a for a in args):
            raise S.LiveDataUnavailable("gh api search/issues: rate limit exceeded")
        opts = _opts(args)
        if "search/issues" in args:
            name = opts["q"].split(" ")[1]
            tokens = {t.lower() for t in re.split(r"[-.\s]+", name) if len(t) > 2}
            items = [] if opts.get("page", "1") != "1" else [
                it for it in self.issues
                if tokens & _words(" ".join([it["title"], it["body"],
                                             *self.comments.get(it["number"], [])]))]
            return {"total_count": self.total if self.total is not None else len(items),
                    "items": items}
        m = re.search(r"repos/[^/]+/[^/]+/issues/(\d+)/comments\?(.*)$", args[0])
        assert m, args
        url = dict(kv.split("=", 1) for kv in m.group(2).split("&"))
        bodies = self.comments.get(int(m.group(1)), [])
        per, page = int(url.get("per_page", "100")), int(url.get("page", "1"))
        return [{"body": b} for b in bodies[(page - 1) * per: page * per]]


# The measured incident (01/01): the other lane's open lot names the target in two
# comments and nowhere else.
THEIR_LOT = issue(35932, title="[Origami C#] Lot « C# standard · Vibe n°18 » — 41 jumeaux",
                  body="- [ ] page une — dépliée en #36001\n- [ ] page deux\n")


def scan(gh, targets=(NAME,), **kw):
    kw.setdefault("sleep", NO_PAUSE)
    return S.scan(list(targets), gh=gh, repo=REPO, lane=LANE, **kw)[0]


# ------------------------------------------------------------------ the exact name
def test_the_whole_file_name_only():
    assert S.target_name(LOT) == NAME == S.target_name(NAME)
    assert S.target_name(f"dir\\{NAME}") == NAME and S.target_name("  ") == ""
    for text in (f"Cible : `{LOT}`", f"see {NAME} here", f"({LOT})", f"« {NAME} »"):
        assert S.names_exact(text, NAME), text
    for text in (f"Prefix{NAME}", f"{NAME}.bak", NAME.replace("CSharp", "Rust"),
                 NAME.replace("CSharp", "Python"), NAME[:-len(".ipynb")], ""):
        assert not S.names_exact(text, NAME), text
    assert not S.names_exact("anything", "")


# ------------------------------------------------------------------ the measured gap
def test_a_target_named_only_in_a_comment_is_taken():
    """The body/title index of the candidate selector admits this target; the scan does not."""
    assert not S.names_exact(THEIR_LOT["title"], NAME)
    assert not S.names_exact(THEIR_LOT["body"], NAME)
    gh = FakeGh([THEIR_LOT], {35932: [spec(LOT), f"[CLAIMED] lane {OTHER}"]})
    row = scan(gh)
    assert row["verdict"] == "taken"
    [hit] = row["hits"]
    assert hit["number"] == 35932 and hit["kind"] == "issue" and hit["state"] == "open"
    assert hit["where"] == ["comments"]
    assert hit["holder"] == OTHER and hit["spec_drafts"] == 1 and hit["status"] == "taken"
    assert "body" not in hit

    cand = _load("nb_coder_candidates")      # the index the selector refuses candidates on
    proposed = {"target": LOT, "lang": "csharp", "grain": NAME[:-len("-CSharp.ipynb")],
                "source": LOT.replace("CSharp", "Python")}
    assert cand.Coverage.build([THEIR_LOT]).covering(proposed) is None


def test_a_hit_that_carries_one_token_of_the_name_is_dropped():
    """The search for ANALYSE-14-…-CSharp.ipynb returned #29533 and #35254 (01/01): one
    token of the name each. Neither names the target, so neither is reported."""
    noise = [issue(29533, title="[Rééquilibrage #29529] Délestage de SymbolicAI/Lean",
                   body="la série CSharp.ipynb est dépliée en #36001"),
             issue(34048, state="closed", title="finition — varietes (6 carnets)", pr=True)]
    gh = FakeGh(noise)
    assert scan(gh) == {"target": NAME, "verdict": "free", "hits": []}
    assert sum("search/issues" in c for c in gh.calls) == 1      # the search DID return them


# ------------------------------------------------------------------ whose is it
def test_our_own_marker_is_mine_and_an_unsigned_issue_is_unclaimed():
    ours = FakeGh([issue(36371, title="Lot « C# · vllm n°41 »")],
                  {36371: [spec(LOT), f"[CLAIMED] lane {LANE}"]})
    row = scan(ours)
    assert row["verdict"] == "mine" and row["hits"][0]["holder"] is None
    bare = FakeGh([issue(36372)], {36372: [spec(LOT)]})
    row = scan(bare)
    assert row["verdict"] == "unclaimed" and row["hits"][0]["status"] == "unmarked"


def test_a_released_claim_frees_the_issue_and_ours_after_a_foreign_release_holds_it():
    released = FakeGh([issue(9)], {9: [spec(LOT), f"[CLAIMED] lane {OTHER}",
                                    f"[RELEASED] lane {OTHER}"]})
    row = scan(released)
    assert row["verdict"] == "free" and row["hits"][0]["status"] == "released"
    retook = FakeGh([issue(9)], {9: [spec(LOT), f"[CLAIMED] lane {OTHER}",
                                 f"[RELEASED] lane {OTHER}", f"[CLAIMED] lane {LANE}"]})
    assert scan(retook)["verdict"] == "mine"


def test_an_open_pull_request_that_is_not_ours_is_being_delivered():
    theirs = FakeGh([issue(36145, pr=True, title=f"feat: {NAME}")])
    row = scan(theirs)
    assert row["verdict"] == "pr-open" and row["hits"][0]["where"] == ["title"]
    ours = FakeGh([issue(36145, pr=True, title=f"feat: {NAME}")],
                  {36145: [f"[DELIVERED] lane {LANE}"]})
    assert scan(ours)["verdict"] == "mine"


def test_a_closed_issue_is_listed_and_never_blocks():
    gh = FakeGh([issue(34079, state="closed", body=f"Parent : #1\nCible : `{LOT}`")])
    row = scan(gh)
    assert row["verdict"] == "free"
    assert row["hits"] == [{"number": 34079, "state": "closed", "kind": "issue", "title": "",
                            "where": ["body"]}]
    assert all("search/issues" in c for c in gh.calls)      # its comments were not bought


def test_the_verdicts_are_a_closed_set_and_the_strongest_wins():
    assert S.VERDICTS == ("free", "mine", "unclaimed", "pr-open", "taken")
    assert S.CLEARED == ("free", "mine")
    issue_hit = lambda status: {"kind": "issue", "status": status}  # noqa: E731
    pr_hit = lambda status: {"kind": "pr", "status": status}        # noqa: E731
    assert S.verdict_of([]) == "free"
    assert S.verdict_of([issue_hit("released")]) == "free"
    assert S.verdict_of([issue_hit("mine")]) == "mine"
    assert S.verdict_of([issue_hit("mine"), issue_hit("unmarked")]) == "unclaimed"
    assert S.verdict_of([issue_hit("mine"), pr_hit("unmarked")]) == "pr-open"
    assert S.verdict_of([pr_hit("mine")]) == "mine"
    assert S.verdict_of([pr_hit("released")]) == "pr-open"
    assert S.verdict_of([pr_hit("unmarked"), issue_hit("taken")]) == "taken"


# ------------------------------------------------------------------ no answer on a guess
def test_a_failed_read_is_not_a_free_target(capsys):
    gh = FakeGh([], fail="search/issues")
    with pytest.raises(S.LiveDataUnavailable):
        scan(gh)
    assert S.main(["--target", LOT, "--lane", LANE], gh=gh, sleep=NO_PAUSE) == 2
    assert "live data unavailable" in capsys.readouterr().err
    assert capsys.readouterr().out == ""                      # no verdict was printed


def test_a_result_set_the_pages_do_not_cover_refuses():
    with pytest.raises(S.LiveDataUnavailable, match="1500 results"):
        scan(FakeGh([issue(1, body=f"`{LOT}`")], total=1500))

    class Incomplete:
        """The API's own word that the set it returns is cut."""

        def __init__(self):
            self.inner = FakeGh([issue(1, body=f"`{LOT}`")])

        def __call__(self, *args):
            d = self.inner(*args)
            if "search/issues" in args:
                d["incomplete_results"] = True
            return d

    with pytest.raises(S.LiveDataUnavailable, match="incomplete"):
        scan(Incomplete())


def test_more_open_hits_than_the_bound_refuses_rather_than_guess():
    many = [issue(100 + i, body=f"`{LOT}`") for i in range(4)]
    with pytest.raises(S.LiveDataUnavailable, match="more than 3 open hits"):
        scan(FakeGh(many), max_open=3)


def test_an_answer_without_items_is_not_an_empty_search():
    class Deaf:
        def __call__(self, *args):
            return {"message": "Bad credentials"}

    with pytest.raises(S.LiveDataUnavailable, match="no items"):
        scan(Deaf())


# ------------------------------------------------------------------ cost and contract
def test_the_query_is_the_lane_local_one_and_only_open_hits_cost_a_comments_read():
    closed = issue(34048, state="closed", title=f"old {NAME}", pr=True)
    gh = FakeGh([closed, THEIR_LOT], {35932: [spec(LOT), f"[CLAIMED] lane {OTHER}"]})
    scan(gh, [LOT])
    searches = [c for c in gh.calls if "search/issues" in c]
    assert len(searches) == 1
    assert _opts(searches[0])["q"] == f"repo:{REPO} {NAME} in:body,comments,title"
    assert _opts(searches[0])["per_page"] == "100"
    reads = [c[0] for c in gh.calls if "search/issues" not in c]
    assert reads == [f"repos/{REPO}/issues/35932/comments?per_page=100&page=1"]


def test_several_targets_pause_between_two_and_search_a_name_once():
    gh = FakeGh([])
    pauses = []
    rows = S.scan([LOT, NAME, LOT, ""], gh=gh, repo=REPO, lane=LANE, sleep=pauses.append)
    assert [r["target"] for r in rows] == [NAME]
    assert pauses == []
    other = NAME.replace("LANGLANDS-09-bsd", "ANALYSE-14-Euler")
    rows = S.scan([NAME, other], gh=gh, repo=REPO, lane=LANE, sleep=pauses.append)
    assert len(rows) == 2 and pauses == [S.SEARCH_PAUSE]


def test_every_page_of_a_long_comment_thread_is_read():
    long_thread = ["[SPEC-DRAFT] vide\nCible : `autre-CSharp.ipynb`"] * 150 + [spec(LOT)]
    gh = FakeGh([issue(27133)], {27133: long_thread})
    assert scan(gh)["verdict"] == "unclaimed"
    assert sum("/comments?" in c[0] for c in gh.calls) == 2


def test_the_lane_is_required_and_has_no_seat_default():
    with pytest.raises(SystemExit) as e:
        S.main(["--target", LOT], sleep=NO_PAUSE)
    assert e.value.code == 2


def test_the_cli_exit_follows_the_verdicts(capsys):
    good = FakeGh([issue(7, body=f"`{LOT}`")], {7: [f"[CLAIMED] lane {LANE}"]})
    assert S.main(["--target", LOT, "--lane", LANE], gh=good, sleep=NO_PAUSE) == 0
    out = json.loads(capsys.readouterr().out)
    assert out["repo"] == REPO and out["lane"] == LANE
    assert out["targets"][0]["verdict"] == "mine"
    bad = FakeGh([issue(7, body=f"`{LOT}`")], {7: [f"[CLAIMED] lane {OTHER}"]})
    assert S.main(["--target", LOT, "--lane", LANE], gh=bad, sleep=NO_PAUSE) == 1
