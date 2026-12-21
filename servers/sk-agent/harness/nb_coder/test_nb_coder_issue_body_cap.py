#!/usr/bin/env python3
# --- provenance (roo-extensions #4781 harness mutualisation) -----------------
# NEW in this tree (19/12): no jsboige/vllm original. Pins ISSUE_BODY_CAP, the
# issue-body cap of every model prompt (driver + verifier). This tree is the
# source of truth; the vllm copy of the sibling tests stays frozen at
# 7a09e1caec22441d9402ab25a222206c8905bfe1 -- never re-copy it over this tree.
# -----------------------------------------------------------------------------
"""The model prompts show a whole GitHub issue body (19/12).

Measured on the 16 station-4 Rust specs (45 784-63 839 chars): with the former
30 000 cut, the producer and the verifier saw 49-100 % of the reference kernel
and none of the sections after it (Attendus, Tolerances, Ecueils, Interdits,
Livraison). A spec's LAST section must now reach the plan, spec, creation,
spec-creation, revision and verify prompts, WHOLE (the full body verbatim in
each prompt, not a head/tail marker); a body over the cap is still cut with a
declared marker.

Review po-2028:claudish (19/12) addressed: spec_prompt and spec_creation_prompt
are covered directly on a near-cap body (50 847 chars = CoursIA#32274's), the
whole body is compared in each of the six builders, and the two limits that
remain are measured: a lot issue's spec comment appended by select_target_spec
can push the combined body over the cap (cut declared), and the thread stays
bounded to the last 8 000 characters.
"""
import asyncio
import sys
from types import SimpleNamespace
from pathlib import Path

import pytest

pytest.importorskip("mcp")

sys.path.insert(0, str(Path(__file__).resolve().parent))
import nb_coder_driver as D  # noqa: E402
import nb_coder_verify as V  # noqa: E402

TAIL = "## Livraison\n\nLIGNE-FINALE-DE-LA-SPEC-7f3a"


def _issue(n_chars: int) -> dict:
    pad = "x" * (n_chars - len(TAIL) - 1)
    return {"title": "Spec portage Rust -- T", "body": pad + "\n" + TAIL,
            "comments": "", "labels": []}


KERNEL = {"kernel_name": "rust", "canonical_version": "rust", "neighbour_versions": []}
REL = "SemanticWeb/SW-04-SPARQL-Rust.ipynb"
NEAR_CAP = 50_847   # CoursIA#32274's body (review po-2028:claudish, 19/12)
BODY_CUT = "corps de l issue TRONQUÉ"
THREAD_CUT = "fil de l issue TRONQUÉ"


def _spec_body(n_chars: int, tail: str = TAIL) -> str:
    """A spec-shaped body of EXACTLY n_chars characters: numbered French lines (accents,
    backticks) ending on `tail` — the LAST section the 30 000 cut used to drop."""
    lines, size, i = [], 0, 0
    while True:
        ln = (f"L{i:04d} — critère {i} : la tolérance déclarée « 1e-9 » tient sur "
              f"`assert!` (valeur {i * 7 % 97}).")
        new_size = size + len(ln) + 1
        if new_size + 1 + len(tail) + 1 > n_chars:
            break
        lines.append(ln)
        size = new_size
        i += 1
    pad_n = n_chars - size - 1 - len(tail)
    assert pad_n >= 1, (n_chars, pad_n)
    body = "\n".join(lines + ["§" + "." * (pad_n - 1)]) + "\n" + tail
    assert len(body) == n_chars, len(body)
    return body


def _issue_of(body: str, comments: str = "") -> dict:
    return {"title": "Spec portage Rust -- T", "body": body, "comments": comments, "labels": []}


def _six_prompts(issue: dict) -> dict[str, str]:
    """One prompt per builder that carries the issue-body cap: the driver's five (plan,
    spec, creation, spec creation, revision) and the verifier's, in its two modes."""
    return {
        "plan_prompt": D.plan_prompt(33025, issue, REL, KERNEL, "ctx", "vue"),
        "spec_prompt": D.spec_prompt(33025, issue, REL, KERNEL, "ctx", "vue"),
        "creation_prompt": D.creation_prompt(33025, issue, REL, "a/T-Python.ipynb",
                                             KERNEL, "ctx", "vue"),
        "spec_creation_prompt": D.spec_creation_prompt(33025, issue, REL, KERNEL, "ctx", "vue"),
        "revision_prompt": D.revision_prompt(issue, "vue", [], spec=True),
        "verify_prompt(source)": V.verify_prompt(issue, "src", "built", {}, ""),
        "verify_prompt(spec)": V.verify_prompt(issue, "src", "built", {}, "", mode="spec"),
    }


def test_cap_covers_the_github_issue_body_limit():
    assert D.ISSUE_BODY_CAP >= 65_536
    assert D.SPEC_BODY_CAP == D.ISSUE_BODY_CAP


@pytest.mark.parametrize("n", [45_784, 63_839, 65_536])
def test_last_spec_section_reaches_every_prompt(n):
    issue = _issue(n)
    prompts = {
        "plan": D.plan_prompt(33025, issue, "a/T-Rust.ipynb", KERNEL, "ctx", "view"),
        "creation": D.creation_prompt(33025, issue, "a/T-Rust.ipynb", "a/T-Python.ipynb",
                                      KERNEL, "ctx", "view"),
        "revision": D.revision_prompt(issue, "view", [], spec=True),
        "verify": V.verify_prompt(issue, "src", "built", {}, ""),
    }
    for name, p in prompts.items():
        assert TAIL in p, name
        assert "corps de l issue TRONQUÉ" not in p, name


def test_body_over_the_cap_is_cut_with_a_declared_marker():
    issue = _issue(D.ISSUE_BODY_CAP + 5_000)
    p = D.creation_prompt(1, issue, "a/T-Rust.ipynb", "a/T-Python.ipynb", KERNEL, "ctx", "view")
    assert TAIL not in p
    assert "corps de l issue TRONQUÉ" in p


@pytest.mark.parametrize("n", [NEAR_CAP, 63_839, 65_536])
def test_whole_body_reaches_every_prompt_builder(n):
    """Review po-2028:claudish (19/12): compare the WHOLE body, not a head/tail marker, in
    each of the six builders that carry the cap."""
    body = _spec_body(n)
    for name, p in _six_prompts(_issue_of(body)).items():
        assert f"CORPS :\n{body}\n\n" in p, name
        assert p.count(body) == 1, name
        assert BODY_CUT not in p, name


@pytest.mark.parametrize("builder", ["spec_prompt", "spec_creation_prompt"])
def test_spec_prompts_print_the_whole_near_cap_body(builder):
    """Review po-2028:claudish (19/12): spec_prompt and spec_creation_prompt were not
    covered directly; 50 847 chars is CoursIA#32274's body size."""
    body = _spec_body(NEAR_CAP)
    assert len(body) == NEAR_CAP and body.endswith(TAIL)
    p = _six_prompts(_issue_of(body))[builder]
    assert f"CORPS :\n{body}\n\n" in p
    assert p.count(body) == 1
    assert BODY_CUT not in p


@pytest.mark.parametrize("n", [65_536, 65_537, 70_536])
def test_body_cap_boundary_is_exact(n):
    """The boundary is exact and written in literals (review NanoClaw P3-2, 20/12): 65 536 chars
    -- GitHub's own issue-body limit -- is shown whole, 65 537 is cut, with the total length
    and the shown prefix declared in the marker. A cap moved by one char fails here."""
    assert D.ISSUE_BODY_CAP == 65_536
    body = _spec_body(n)
    for name, p in _six_prompts(_issue_of(body)).items():
        if n == 65_536:
            assert f"CORPS :\n{body}\n\n" in p and BODY_CUT not in p, name
            continue
        marker = (f"[ATTENTION — {BODY_CUT} : {n} caractères au total, "
                  "les 65536 premiers seulement sont affichés.]")
        assert f"CORPS :\n{body[:65_536]}\n\n{marker}" in p, name
        assert TAIL not in p, name


def _spec_comment(spec: str, cid: int = 9001) -> dict:
    """A `[SPEC-DRAFT]` comment naming its target, as the lot workflow posts them."""
    return {"id": cid, "created_at": "2026-12-19T10:00:00Z", "login": "myia-ai-01:vllm[bot]",
            "body": f"[SPEC-DRAFT] lane myia-ai-01:vllm -- brouillon\n\n---\n\n## Objet\n\n"
                    f"- Cible : `{REL}` (à créer)\n\n{spec}"}


def test_lot_spec_comment_appended_to_the_body_is_whole_under_the_cap():
    """select_target_spec APPENDS the target's spec comment to the lot issue body; under the
    cap the whole combined body is shown -- lot whole, spec whole, no cut (review
    po-2028:claudish, 19/12)."""
    spec_tail = "## Livraison\n\nSPEC-COMMENT-TAIL-4d2e"
    spec = _spec_body(NEAR_CAP, tail=spec_tail)
    lot = _spec_body(5_000)
    issue = _issue_of(lot)
    info = D.select_target_spec(issue, [_spec_comment(spec)], REL, voices="non-bot")
    assert info["status"] == "selected" and info["comment_id"] == 9001
    combined = issue["body"]
    assert combined.startswith(lot) and combined.endswith(spec)
    assert len(combined) <= D.ISSUE_BODY_CAP
    assert "TRONQUÉ" not in combined
    for name, p in _six_prompts(issue).items():
        assert f"CORPS :\n{combined}\n\n" in p, name
        assert p.count(combined) == 1, name
        assert BODY_CUT not in p, name
        assert "fil de l issue" not in p    # and the spec comment is not in the thread


@pytest.mark.parametrize("lot_chars", [20_000, 70_000])
def test_lot_body_is_cut_to_keep_the_whole_spec_under_the_cap(lot_chars):
    """Review NanoClaw P3-3 (20/12): over the cap, what used to be lost was the END of the
    spec (the lot body came first and the cap kept the head). The spec comment now goes
    WHOLE, as its thread entry announces (« reportée en entier dans le corps ci-dessus »);
    the LOT body is what is cut, with the declared marker, and the combined body fits the
    cap: no prompt cuts it. A lot body longer than the whole cap shrinks to nothing."""
    spec_tail = "## Livraison\n\nSPEC-COMMENT-TAIL-4d2e"
    spec = _spec_body(NEAR_CAP, tail=spec_tail)
    lot = _spec_body(lot_chars)
    issue = _issue_of(lot)
    info = D.select_target_spec(issue, [_spec_comment(spec)], REL, voices="non-bot")
    assert info["status"] == "selected" and info["chars"] > NEAR_CAP   # the comment wraps the spec
    combined = issue["body"]
    assert len(combined) <= D.ISSUE_BODY_CAP, len(combined)
    assert combined.endswith(spec)                        # the spec comment is WHOLE
    head = combined[:len(combined) - len(spec)]
    assert head.startswith(lot[:1_000])                   # the lot body, cut ...
    assert "corps du lot TRONQUÉ" in head                 # ... with the declared marker
    assert f"{len(lot)} caractères au total" in head
    assert not head.startswith(lot)
    for name, p in _six_prompts(issue).items():
        assert f"CORPS :\n{combined}\n\n" in p, name
        assert p.count(combined) == 1, name
        assert spec_tail in p, name                       # the END of the spec reaches the model
        assert BODY_CUT not in p, name                    # nothing is cut by the prompt cap
        assert "fil de l issue" not in p


def test_spec_comment_filling_the_cap_leaves_a_shrunk_lot_body():
    """A 65 200-char spec comment fills the cap: the lot body shrinks to the few chars its
    declared marker still fits beside, and the spec still reaches the model WHOLE."""
    spec = _spec_body(65_200, tail="## Livraison\n\nSPEC-COMMENT-TAIL-4d2e")
    lot = _spec_body(70_000)
    issue = _issue_of(lot)
    info = D.select_target_spec(issue, [_spec_comment(spec)], REL, voices="non-bot")
    assert info["status"] == "selected"
    combined = issue["body"]
    assert len(combined) <= D.ISSUE_BODY_CAP, len(combined)
    assert combined.endswith(spec)
    assert combined.startswith(lot[:10]) and not combined.startswith(lot[:1_000])
    assert "corps du lot TRONQUÉ" in combined
    for name, p in _six_prompts(issue).items():
        assert f"CORPS :\n{combined}\n\n" in p, name
        assert "SPEC-COMMENT-TAIL-4d2e" in p and BODY_CUT not in p, name


def test_cut_to_fit_holds_its_whole_result_in_the_room():
    for text_len, room in ((20_000, 1_000), (20_000, 12), (20_000, 10_000), (5_000, 5_000)):
        text = _spec_body(text_len)
        out = D._cut_to_fit(text, room, "corps du lot")
        assert len(out) <= room, (text_len, room, len(out))
        if len(text) <= room:
            assert out == text
        elif room > 200:
            assert out.startswith(text[:room - 200]) and "TRONQUÉ" in out
        else:
            assert out == ""


def test_spec_file_and_stage1_body_carry_a_whole_near_cap_spec(monkeypatch, tmp_path):
    """Review NanoClaw P3-1 (20/12): the USE site of SPEC_BODY_CAP -- the spec-<issue>.md
    file and the issue body stage 1 then reads -- is pinned with a spec of 63 839 chars
    (the longest station-4 spec measured); the old 30 000 cut lost its last section."""
    body = _spec_body(63_839)
    seen = {}

    async def fake(sk, args, rec, stage, prompt, conv, max_tokens=None, model=None):
        seen.update(stage=stage, model=model)
        return {"response": body, "conversation_id": "c-spec"}

    monkeypatch.setattr(D, "sk_call_retry", fake)
    args = SimpleNamespace(issue=7, notebook=REL, spec_mode="run", spec_model="m")
    rec = {"calls": []}
    out = asyncio.run(D.spec_stage(None, args, rec, _issue_of("port it"), KERNEL, "ctx", "view", "",
                                   tmp_path))
    assert seen == {"stage": "spec", "model": "m"}
    assert out["body"] == body and out["body"].endswith(TAIL)
    written = (tmp_path / "spec-7.md").read_text(encoding="utf-8")
    assert written == body and "TRONQUÉ" not in written
    assert rec["spec"]["chars"] == 63_839 and rec["spec"]["path"].endswith("spec-7.md")


def test_thread_stays_bounded_to_the_last_8000_characters_in_every_prompt_builder():
    """The thread cap does not change (PR body): every prompt that carries the thread shows
    its last 8 000 characters, and the cut is declared."""
    head, tail = "THREAD-HEAD-0a0a\n", "\nTHREAD-TAIL-9c1b"
    thread = head + "t" * (20_000 - len(head) - len(tail)) + tail
    assert len(thread) == 20_000
    issue = _issue_of(_spec_body(1_000), comments=thread)
    marker = (f"[ATTENTION — {THREAD_CUT} : 20000 caractères au total, "
              "les 8000 derniers seulement sont affichés.]")
    for name, p in _six_prompts(issue).items():
        assert thread[-8000:] in p, name
        assert marker in p, name
        assert "THREAD-HEAD-0a0a" not in p, name
