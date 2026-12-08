<!-- provenance (roo-extensions #4781 harness mutualisation)
     Reference pieces of jsboige-mcp-servers #1927, deposited by grain 2 (`classify`).
     Frozen evidence: the harness never imports or executes these files. The vllm copy
     of sibling tests stays frozen at 7a09e1caec22441d9402ab25a222206c8905bfe1. -->

# Provenance pieces — `nb_coder_spec.py`

The issue's figures came from scripts kept on seats, not in a repository. Both
implementations of the U0/U2 enumeration are deposited here, below a provenance header,
so no local script remains a source of truth (jsboige-mcp-servers #1927, acceptance
criterion). The body of each file is the author's file, byte for byte.

| File | Author (lane, 2026-11-25) | Body bytes | Body SHA-256 |
|---|---|---|---|
| `reconcile.py` | `myia-po-2028:claudish` | 4 638 | `7175f13055b7cac84af3a8227d2d1163f397ced0df7f842475fed92b5fff585f` |
| `vllm-reconcile_po2028_recompute.py` | `myia-ai-01:vllm` (received by inter-machine message) | 6 355 | `2ab9b871ae71480f252a136a3dab81b7a96289e6a53b354ab10122fdbd59746c` |

The two agreed on U2 = 462 and U0 = 1 106 at `jsboige/CoursIA` `5b0c4b98dc`, with zero
difference in either direction (`comm`, 2026-11-25); the issue's measurement table says
so. The `classify` command's reference pins were measured again on that commit with the
module itself on 2026-12-07 (Python 3.13.16), for both readings it carries.

## What the pieces are, and are not

- **Frozen evidence, not entry points.** `reconcile.py` reads text lists that sat next to
  it on the seat; `vllm-reconcile_po2028_recompute.py` holds the author's checkout and
  peer-list paths as constants and writes output files. Neither is run by the harness,
  by its tests or by CI, and nothing here imports them. The module `nb_coder_spec.py`
  is the tool; these files show where the definitions and figures came from.
- **Untouched below the header.** The paths and habits of the original seat stay visible
  in them on purpose: editing the evidence would make the comparison unrepeatable. The
  hashes above are computed on the body only (the whole deposited file is the header plus
  the body, so its own hash differs).
- **Coverage of the reference list in the issue.** `audit_unknown_imports.py`,
  `classify_vs_unknown.py`, `diff_classes.py` (vllm) are the pieces that measured the
  fail-closed split and corrected `urllib`; `extract.py`, `make_specs.py`, `orphans.py`
  are the spec-composition method for grain 3 (`draft`). None of those six files had
  reached this seat when grain 2 was written, so they are not deposited here: the pieces
  actually held are the two above, and the fail-closed figures they published are
  reproduced by `classify` itself at the pinned commit.

Grain 3 (2026-12-08): the historical `extract.py`, `make_specs.py` and `orphans.py` remain undeposited. They are absent on both po-2028 and ai-01:vllm; vllm could not locate or reconstruct them. The piece received as `review2-extract.py` (SHA-256 prefix `7d8f8768e7b4`) extracts benchmark review folders (FrogNano/SenseNova), not notebooks, and is therefore not deposited. `draft` follows the issue's written method; fidelity to those absent scripts remains an open arbitration, recorded at https://github.com/jsboige/jsboige-mcp-servers/issues/1927#issuecomment-7509650624.
