#!/usr/bin/env python3
# --- provenance (roo-extensions #4781 harness mutualisation) -----------------
# Authored here (#1913 feeder port) — no jsboige/vllm original (the lane-local
# original was feeder/check_leaf.py). This tree is the source of truth.
# Harness base is the vllm re-copy @ 7a09e1caec22441d9402ab25a222206c8905bfe1.
# -----------------------------------------------------------------------------
"""Offline pins for the pre-feed leaf validation (nb_coder_leaf_check.py, trap 5).

The verdict is the live picture of one leaf; reject_reason turns it into the closed set of
DROP reasons (trap 4). GitHub is a fake, origin/main is a set of paths.
"""
import importlib.util
from pathlib import Path

import pytest

HERE = Path(__file__).resolve().parent
_spec = importlib.util.spec_from_file_location("nb_coder_leaf_check", HERE / "nb_coder_leaf_check.py")
L = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(L)

RUST = "MyIA.AI.Notebooks/Sudoku/S-01-Rust.ipynb"
PY = "MyIA.AI.Notebooks/Sudoku/S-01-Python.ipynb"


def gh_factory(issue, comments=()):
    def gh(path, *a):
        if "/comments" in path:
            return [{"body": b} for b in comments]
        return issue
    return gh


def issue(state="open", body=f"Cible : {RUST}"):
    return {"number": 1, "title": "Sudoku port", "state": state, "body": body, "comments": 1}


def test_a_reopen_comment_names_the_lane_that_reopened_the_leaf():
    # The unfold's idempotency mark (review 28/11, defect B): read on the live leaf, it says
    # whether an open leaf is OUR reopen (to resume) or another lane's (never to take).
    body = ("**Redépliée (c0021)** — le lot #5 est repassé sous 2 feuilles ouvertes non livrées "
            "(mesure REST : aucune). La page et son script de rejeu ci-dessus restent valables ; "
            "prise par le tapis nb_coder de la lane me:lane.")
    v = L.leaf_verdict(1, gh=gh_factory(issue(), [body]), tree={PY}, lane="me:lane")
    assert v["reopened_by"] == "me:lane" and L.reject_reason(v) is None
    v = L.leaf_verdict(1, gh=gh_factory(issue(), [body.replace("me:lane", "other:lane")]),
                       tree={PY}, lane="me:lane")
    assert v["reopened_by"] == "other:lane"          # another lane's reopen: not ours
    v = L.leaf_verdict(1, gh=gh_factory(issue(), ["[CLAIMED] lane other"]), tree={PY},
                       lane="me:lane")
    assert v["reopened_by"] is None                  # a claim marker is not a reopen


def test_a_free_leaf_is_feedable():
    v = L.leaf_verdict(1, gh=gh_factory(issue()), tree={PY}, lane="me:lane")
    assert v["feedable"] is True and v["target"] == RUST and v["source_on_main"] is True
    assert L.reject_reason(v) is None


def test_a_delivered_marker_rejects():
    v = L.leaf_verdict(1, gh=gh_factory(issue(), ["[DELIVERED] lane other"]), tree={PY},
                       lane="me:lane")
    assert L.reject_reason(v) == "delivered"


def test_a_foreign_claim_rejects():
    v = L.leaf_verdict(1, gh=gh_factory(issue(), ["[CLAIMED] lane other"]), tree={PY},
                       lane="me:lane")
    assert v["held_by"] == "other" and L.reject_reason(v) == "held-by-another-lane"


def test_a_released_marker_frees_the_leaf():
    v = L.leaf_verdict(1, gh=gh_factory(issue(), ["[CLAIMED] lane other", "[RELEASED] lane other"]),
                       tree={PY}, lane="me:lane")
    assert v["held_by"] is None and L.reject_reason(v) is None


def test_our_own_claim_never_blocks_us():
    v = L.leaf_verdict(1, gh=gh_factory(issue(), ["[CLAIMED] lane me:lane"]), tree={PY},
                       lane="me:lane")
    assert v["held_by"] is None


def test_the_target_already_on_main_rejects():
    v = L.leaf_verdict(1, gh=gh_factory(issue()), tree={PY, RUST}, lane="me:lane")
    assert v["rust_on_main"] is True and L.reject_reason(v) == "target-on-main"


CS = "MyIA.AI.Notebooks/Sudoku/S-01-CSharp.ipynb"


def test_a_csharp_target_is_a_target():
    # 01/12: a C#-target leaf (lot #29786-#29810) was dropped `no-target`: the regex read Rust only.
    v = L.leaf_verdict(1, gh=gh_factory(issue(body=f"Cible : {CS}")), tree={PY}, lane="me:lane")
    assert v["target"] == CS and v["source_on_main"] is True and v["target_on_main"] is False
    assert v["feedable"] is True and L.reject_reason(v) is None


def test_a_csharp_target_already_on_main_rejects_on_its_own_language():
    v = L.leaf_verdict(1, gh=gh_factory(issue(body=f"Cible : {CS}")), tree={PY, CS, RUST},
                       lane="me:lane")
    assert v["target_on_main"] is True and L.reject_reason(v) == "target-on-main"


def test_a_rust_twin_mentioned_in_a_csharp_body_does_not_override_the_target():
    v = L.leaf_verdict(1, gh=gh_factory(issue(body=f"Cible : {CS}\n(jumeau lu : {RUST})")),
                       tree={PY, RUST}, lane="me:lane")
    assert v["target"] == CS and v["target_on_main"] is False and v["feedable"] is True


def test_a_csharp_twin_cited_before_the_target_does_not_override_it():
    # 01/12: 12 open Rust leaves cite their C# twin on a « Voir : » line, before « - Cible : ».
    # Read on the first port path, 4 leaves still to port were rejected `target-on-main` because
    # the twin is on main (#28880, #29181, #29186, #29188).
    body = f"Voir : jumeau C# `{CS}` (lot #29786).\n\n- Source Python : `{PY}`\n- Cible : `{RUST}`"
    v = L.leaf_verdict(1, gh=gh_factory(issue(body=body)), tree={PY, CS}, lane="me:lane")
    assert v["target"] == RUST and v["rust_on_main"] is False and v["csharp_on_main"] is True
    assert v["target_on_main"] is False and v["feedable"] is True and L.reject_reason(v) is None
    # The declared line is read in the three real shapes of the lot specs.
    for head in ("- Cible : ", "- **Cible** : "):
        assert L.target_path(f"{head}`{CS}`\n(jumeau lu : {RUST})") == CS
    assert L.target_path(f"- Cible C# : `{CS}`") == CS


def test_a_body_with_no_declared_target_is_read_on_its_first_port_path():
    # #28542 cites Rust notebooks already on main and declares no target: same verdict as before.
    body = f"Les carnets Rust déjà sur `main` : `{RUST}`."
    v = L.leaf_verdict(1, gh=gh_factory(issue(body=body)), tree={PY, RUST}, lane="me:lane")
    assert v["target"] == RUST and L.reject_reason(v) == "target-on-main"


def test_a_missing_source_twin_rejects_a_port_grain():
    v = L.leaf_verdict(1, gh=gh_factory(issue()), tree=set(), lane="me:lane")
    assert v["source_on_main"] is False and L.reject_reason(v) == "source-absent"


def test_a_declared_source_without_the_python_suffix_is_read_from_the_body():
    # blank_spec body of a C# grain whose source carries no suffix: deriving `-Python` from the
    # target named a file that does not exist and dropped the leaf as source-absent.
    src = "MyIA.AI.Notebooks/IT/IT-01-Entropie.ipynb"
    cs = "MyIA.AI.Notebooks/IT/IT-01-Entropie-CSharp.ipynb"
    body = f"- Source Python : `{src}` (28 cellules, 8 code)\n- Cible C# : `{cs}` (à créer)"
    v = L.leaf_verdict(1, gh=gh_factory(issue(body=body)), tree={src}, lane="me:lane")
    assert v["source"] == src and v["source_on_main"] is True and v["feedable"]
    assert L.reject_reason(v) is None
    v = L.leaf_verdict(1, gh=gh_factory(issue(body=body)), tree=set(), lane="me:lane")
    assert L.reject_reason(v) == "source-absent"


def test_a_body_without_a_source_line_falls_back_on_the_python_twin():
    v = L.leaf_verdict(1, gh=gh_factory(issue()), tree={PY}, lane="me:lane")
    assert v["source"] == PY and v["source_on_main"] is True


def test_a_from_spec_grain_needs_no_source_twin():
    v = L.leaf_verdict(1, gh=gh_factory(issue()), tree=set(), lane="me:lane")
    assert L.reject_reason(v, {"from_spec": True}) is None


def test_a_closed_issue_rejects():
    v = L.leaf_verdict(1, gh=gh_factory(issue(state="closed")), tree={PY}, lane="me:lane")
    assert L.reject_reason(v) == "closed"


def test_a_body_without_a_rust_target_rejects():
    v = L.leaf_verdict(1, gh=gh_factory(issue(body="no path here")), tree={PY}, lane="me:lane")
    assert v["target"] is None and L.reject_reason(v) == "no-target"


def test_the_last_marker_wins():
    marks = L.parse_marks(["[CLAIMED] lane a", "[RELEASED] lane a", "[CLAIMED] lane b"])
    assert L.holder_of(marks, "me:lane") == "b"
    assert L.delivered_of(L.parse_marks(["[DELIVERED] lane a"])) is True


def test_an_unreadable_gh_raises_live_data_unavailable():
    def gh(path, *a):
        raise L.LiveDataUnavailable("boom")

    with pytest.raises(L.LiveDataUnavailable):
        L.leaf_verdict(1, gh=gh, tree={PY}, lane="me:lane")


# ---------------------------------------------------------------- every page (review 27/11)
def gh_paged(issue, comments=()):
    """GitHub's own paging: ``per_page`` and ``page`` are read from the path."""
    def gh(path, *a):
        if "/comments" in path:
            q = dict(p.split("=", 1) for p in path.split("?", 1)[1].split("&"))
            size, page = int(q["per_page"]), int(q["page"])
            return [{"body": b} for b in comments[(page - 1) * size: page * size]]
        return issue
    return gh


def test_a_delivered_marker_past_the_first_page_is_seen():
    # The single-page read answered "not delivered" from the 101st comment on.
    comments = [f"grain {i} done" for i in range(150)]
    comments[120] = "[DELIVERED] lane other"
    bodies = L.comment_bodies(1, gh=gh_paged(issue(), comments))
    assert len(bodies) == 150 and bodies[120].startswith("[DELIVERED]")
    assert L.delivered_of(L.parse_marks(bodies)) is True
    v = L.leaf_verdict(1, gh=gh_paged(issue(), comments), tree={PY}, lane="me:lane")
    assert v["delivered_marker"] is True and L.reject_reason(v) == "delivered"


def test_a_full_last_page_stops_at_the_cap_and_a_short_thread_costs_one_call():
    calls, full = [], [{"body": f"c{i}"} for i in range(100)]

    def gh(path, *a):                                    # every page is full: only the cap ends it
        calls.append(path)
        return full
    assert len(L.comment_bodies(1, gh=gh, max_pages=3)) == 300
    assert len(calls) == 3 and all(f"&page={i}" in c for i, c in enumerate(calls, 1))
    short = [{"body": f"s{i}"} for i in range(7)]
    assert L.comment_bodies(1, gh=lambda *a: short) == [f"s{i}" for i in range(7)]
