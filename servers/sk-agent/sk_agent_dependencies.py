#!/usr/bin/env python3
"""The dependency state of a seat's sk-agent environment (roo-extensions#5689).

Standalone on purpose: the deploy script has to read this state with a bare
interpreter, without importing the server — whose module level pulls
semantic-kernel, mcp, openai and pydantic, so a missing library would crash
the very check that is meant to name it. The server imports this module too,
so the rule "requirements.txt is the list, the environment is what is
installed" has exactly one implementation.

Measured on ai-01 on 2026-12-23: requirements.txt asked for PyMuPDF since
February, the seat's environment never had it, and every PDF failed while
diagnostics() answered healthy. The list used to be five names written by
hand, and the missing one was not among them.
"""

from __future__ import annotations

import argparse
import json
import sys
from importlib import metadata
from pathlib import Path

# What diagnostics() reports when requirements.txt is not beside the server.
CORE_DISTRIBUTIONS = ("semantic-kernel", "mcp", "openai", "httpx", "qdrant-client")


def _requirement_class():
    """The PEP 508 parser, from packaging or from the pip that ships with the
    interpreter. A seat whose environment lacks packaging still has pip, and
    pip vendors it — without this fallback the state would read "unknown"
    exactly where the check is needed."""
    try:
        from packaging.requirements import Requirement

        return Requirement
    except ImportError:
        pass
    try:
        from pip._vendor.packaging.requirements import Requirement

        return Requirement
    except ImportError:
        return None


def dependency_state(
    path: str | Path | None = None,
) -> tuple[dict[str, str], list[dict[str, str]] | None]:
    """Installed version of each library requirements.txt declares, and the
    ones this environment does not satisfy (roo-extensions#5689).

    The second value is None when the file could not be read or parsed:
    unknown, which is not the same as "nothing missing".
    """

    def installed(name: str) -> str:
        # A half-installed library (its folder without its METADATA) answers None
        # with the standard finder and raises TypeError with importlib_metadata's,
        # which a dependency installs in this process: both are UNREADABLE.
        try:
            return metadata.version(name) or "UNREADABLE"
        except metadata.PackageNotFoundError:
            return "NOT INSTALLED"
        except Exception:
            return "UNREADABLE"

    Requirement = _requirement_class()
    try:
        if Requirement is None:
            raise ImportError("no PEP 508 parser available")
        # utf-8-sig: a requirements file edited on Windows may carry a BOM, and
        # a BOM would make the first requirement unparsable — the state would
        # read "unknown" where it is known.
        text = Path(path or Path(__file__).with_name("requirements.txt")).read_text(
            encoding="utf-8-sig"
        )
        declared = [
            Requirement(line)
            for line in (raw.split("#", 1)[0].strip() for raw in text.splitlines())
            if line
        ]
    except (ImportError, OSError, ValueError):
        return {name: installed(name) for name in CORE_DISTRIBUTIONS}, None

    versions: dict[str, str] = {}
    unmet: list[dict[str, str]] = []
    for req in declared:
        if req.marker is not None and not req.marker.evaluate():
            continue
        found = versions[req.name] = installed(req.name)
        if found in ("NOT INSTALLED", "UNREADABLE") or not req.specifier.contains(
            found, prereleases=True
        ):
            unmet.append(
                {"name": req.name, "required": str(req.specifier) or "any", "installed": found}
            )
    return versions, unmet


def main(argv: list[str] | None = None) -> int:
    """Print the state as JSON; exit 1 when a library is unmet, 2 when unknown.

    The exit code is the contract the deploy script relies on: 0 means the
    environment satisfies the file, anything else means the seat is not ready.
    """
    parser = argparse.ArgumentParser(description="dependency state of this sk-agent environment")
    parser.add_argument(
        "--requirements",
        default=None,
        help="requirements file to read (default: the one beside this module)",
    )
    args = parser.parse_args(argv)

    versions, unmet = dependency_state(args.requirements)
    print(json.dumps({"dependencies": versions, "dependencies_unmet": unmet}))
    if unmet is None:
        print(
            "requirements.txt could not be read or parsed: the state is unknown, "
            "which is not the same as nothing missing",
            file=sys.stderr,
        )
        return 2
    if unmet:
        for entry in unmet:
            print(
                f"UNMET {entry['name']} (required {entry['required']}, "
                f"installed {entry['installed']})",
                file=sys.stderr,
            )
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
