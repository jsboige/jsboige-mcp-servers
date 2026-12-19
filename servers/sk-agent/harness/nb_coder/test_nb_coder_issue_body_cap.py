#!/usr/bin/env python3
# --- provenance (roo-extensions #4781 harness mutualisation) -----------------
# NEW in this tree (19/12): no jsboige/vllm original. Pins ISSUE_BODY_CAP, the
# issue-body cap of every model prompt (driver + verifier).
# -----------------------------------------------------------------------------
"""The model prompts show a whole GitHub issue body (19/12).

Measured on the 16 station-4 Rust specs (45 784-63 839 chars): with the former
30 000 cut, the producer and the verifier saw 49-100 % of the reference kernel
and none of the sections after it (Attendus, Tolerances, Ecueils, Interdits,
Livraison). A spec's LAST section must now reach the plan, creation, revision
and verify prompts; a body over the cap is still cut with a declared marker.
"""
import sys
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
