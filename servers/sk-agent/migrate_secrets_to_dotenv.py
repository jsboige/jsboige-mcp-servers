#!/usr/bin/env python3
"""Move the clear-text secrets of sk_agent_config.json into a seat .env (#5673).

Usage:
    python migrate_secrets_to_dotenv.py [--config PATH] [--dotenv PATH] [--apply]

Dry-run by default: prints the variables that WOULD be created and the fields
each one feeds -- names and counts only, never a value -- and writes nothing.
``--apply`` writes the .env (``<config dir>/.env`` unless ``--dotenv``), then
rewrites the config atomically:

- models / embeddings / qdrant: the literal ``api_key`` is removed and the
  entry keeps / gains ``api_key_env`` (an already declared variable name is
  kept; otherwise ``<ID>_API_KEY``, e.g. ``EMBEDDINGS_API_KEY``);
- mcps[].env: a literal secret becomes the ``${VAR}`` placeholder named after
  the env key (``AUTH_PASSWORD`` -> ``${AUTH_PASSWORD}``). A setting that is no
  secret (``PYTHONPATH``, an endpoint) stays in the entry, and is listed: the
  .env fills the environment of the whole sk-agent process, so a value written
  for one MCP would reach every child it starts.

Identical values are grouped: one variable for every field sharing a value.
A name already taken by a different value in the .env is suffixed (``_2``,
``_3``) and never overwritten; an existing .env entry holding another value
for a planned name stops the run (exit 1) without writing anything and without
printing either value.

The runtime reads the .env through ``sk_agent_dotenv.load_config_dotenv``
(sk_agent_config.load_config, sk_agent.main, run_benchmark, sync_from_template,
nb_coder_driver). An exported environment variable keeps priority over the
file. Re-running is a no-op: only literal secrets are candidates, so a
migrated config plans nothing.

No backup of the config is written on purpose: the ``.bak`` copies left by
sync_from_template are exactly the duplicates that kept the keys in clear.
"""

from __future__ import annotations

import argparse
import copy
import json
import os
import re
import sys
from dataclasses import dataclass, field
from pathlib import Path

from sk_agent_dotenv import dotenv_path_for, parse_dotenv, render_dotenv_value

SCRIPT_DIR = Path(__file__).parent
DEFAULT_CONFIG = SCRIPT_DIR / "sk_agent_config.json"

_ID_RE = re.compile(r"[^A-Za-z0-9]+")
_ENV_NAME_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
_NON_SECRET_VALUES = ("", "no-key", "REPLACE_ME")
# An MCP env entry is moved when its NAME says credential, or its value is a URL
# that carries one (``https://user:password@host``).
_SECRET_NAME_RE = re.compile(r"KEY|TOKEN|SECRET|PASS|CREDENTIAL|AUTH", re.IGNORECASE)
_URL_CREDENTIAL_RE = re.compile(r"://[^/@\s]+@")


def is_literal_secret(value) -> bool:
    """True for a clear-text secret this script may move to the .env.

    A placeholder (``YOUR_*``, ``REPLACE_ME``, ``no-key``, empty) or a
    ``${VAR}`` reference is not a secret and is left alone.
    """
    if not isinstance(value, str):
        return False
    stripped = value.strip()
    return (
        stripped not in _NON_SECRET_VALUES
        and not stripped.startswith("YOUR_")
        and "${" not in value
    )


def is_secret_env(key: str, value: str) -> bool:
    """True when an MCP env literal is a credential, by its name or in its URL."""
    return bool(_SECRET_NAME_RE.search(key) or _URL_CREDENTIAL_RE.search(value))


def _derive_model_env(model_id: str) -> str:
    base = _ID_RE.sub("_", model_id.upper()).strip("_")
    return f"{base}_API_KEY" if base else "MODEL_API_KEY"


def _declared_name(value) -> str:
    name = str(value or "").strip()
    return name if _ENV_NAME_RE.match(name) else ""


@dataclass
class _Candidate:
    value: str
    hint: str
    declared: bool
    ref: str
    target: tuple


@dataclass
class EnvEntry:
    """One variable to create: its name, its value, the fields it feeds."""

    name: str
    value: str
    refs: list[str] = field(default_factory=list)
    targets: list[tuple] = field(default_factory=list)


@dataclass
class MigrationPlan:
    entries: list[EnvEntry] = field(default_factory=list)
    kept: list[str] = field(default_factory=list)  # MCP env settings left in the config

    @property
    def field_count(self) -> int:
        return sum(len(e.targets) for e in self.entries)


def _collect_candidates(config: dict) -> tuple[list[_Candidate], list[str]]:
    """(literal secrets to move, MCP env settings left in place)."""
    candidates: list[_Candidate] = []
    kept: list[str] = []
    for i, model in enumerate(config.get("models") or []):
        if not isinstance(model, dict):
            continue
        value = model.get("api_key")
        if not is_literal_secret(value):
            continue
        mid = str(model.get("id") or f"model-{i}")
        declared = _declared_name(model.get("api_key_env"))
        candidates.append(
            _Candidate(
                value=value,
                hint=declared or _derive_model_env(mid),
                declared=bool(declared),
                ref=f"model {mid}",
                target=("model", i, mid),
            )
        )
    for section, default_name in (
        ("embeddings", "EMBEDDINGS_API_KEY"),
        ("qdrant", "QDRANT_API_KEY"),
    ):
        sec = config.get(section)
        if not isinstance(sec, dict):
            continue
        value = sec.get("api_key")
        if not is_literal_secret(value):
            continue
        declared = _declared_name(sec.get("api_key_env"))
        candidates.append(
            _Candidate(
                value=value,
                hint=declared or default_name,
                declared=bool(declared),
                ref=section,
                target=(section, None, section),
            )
        )
    for mi, mcp in enumerate(config.get("mcps") or []):
        if not isinstance(mcp, dict):
            continue
        env = mcp.get("env")
        if not isinstance(env, dict):
            continue
        mid = str(mcp.get("id") or f"mcp-{mi}")
        for env_key, value in env.items():
            if not is_literal_secret(value):
                continue
            key = str(env_key)
            if not is_secret_env(key, value):
                kept.append(f"mcp {mid} env {key}")
                continue
            if _ENV_NAME_RE.match(key):
                hint, declared = key, True
            else:
                hint = f"{_ID_RE.sub('_', mid.upper())}_{_ID_RE.sub('_', key.upper())}"
                declared = False
            candidates.append(
                _Candidate(
                    value=value,
                    hint=hint,
                    declared=declared,
                    ref=f"mcp {mid} env {key}",
                    target=("mcp", mi, mid, key),
                )
            )
    return candidates, kept


def plan_migration(config: dict) -> MigrationPlan:
    """Group the literal secrets by value and choose one variable name per group.

    A declared name (``api_key_env`` on the entry, or the MCP env key itself)
    wins over a derived one; on a collision with another group's name the
    candidate falls to its next hint, then to a numeric suffix.
    """
    groups: dict[str, list[_Candidate]] = {}
    candidates, kept = _collect_candidates(config)
    for cand in candidates:
        groups.setdefault(cand.value, []).append(cand)
    used: set[str] = set()
    entries: list[EnvEntry] = []
    for value, cands in groups.items():
        hints = [c.hint for c in cands if c.declared] + [
            c.hint for c in cands if not c.declared
        ]
        name = next((h for h in hints if h not in used), None)
        if name is None:
            base = hints[0]
            n = 2
            while f"{base}_{n}" in used:
                n += 1
            name = f"{base}_{n}"
        used.add(name)
        entries.append(
            EnvEntry(
                name=name,
                value=value,
                refs=[c.ref for c in cands],
                targets=[c.target for c in cands],
            )
        )
    return MigrationPlan(entries=entries, kept=kept)


def apply_plan_to_config(config: dict, plan: MigrationPlan) -> dict:
    """Return a copy of ``config`` whose planned fields name their variable."""
    new = copy.deepcopy(config)
    for entry in plan.entries:
        for target in entry.targets:
            kind = target[0]
            if kind in ("model", "embeddings", "qdrant"):
                section = (
                    new["models"][target[1]]
                    if kind == "model"
                    else new[kind]
                )
                section.pop("api_key", None)
                section["api_key_env"] = entry.name
            elif kind == "mcp":
                _, mi, _mid, env_key = target
                env = (new["mcps"][mi].get("env") or {})
                env[env_key] = "${" + entry.name + "}"
    return new


def _print_plan(plan: MigrationPlan, out) -> None:
    print(f"clear-text secret fields to bind: {plan.field_count}", file=out)
    print(f"variables to create in the .env: {len(plan.entries)}", file=out)
    for entry in plan.entries:
        print(
            f"  - {entry.name} ({len(entry.targets)} field(s): "
            f"{', '.join(entry.refs)})",
            file=out,
        )
    if plan.kept:
        print(f"settings left in the config (no secret): {', '.join(plan.kept)}", file=out)


def _write_atomic(path: Path, text: str, *, restrict: bool = False) -> None:
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(text, encoding="utf-8", newline="\n")
    os.replace(tmp, path)
    if restrict:
        try:
            os.chmod(path, 0o600)
        except OSError:
            pass


def apply_migration(
    plan: MigrationPlan, config: dict, config_path: Path, dotenv_path: Path
) -> tuple[int, list[str]]:
    """Write the .env then the config. Returns (exit_code, messages).

    Messages carry names and counts only, never a value. Nothing is written
    when a planned name already holds a different value in the existing .env.
    """
    messages: list[str] = []
    exists = dotenv_path.exists()
    existing_text = dotenv_path.read_text(encoding="utf-8-sig") if exists else ""
    existing = parse_dotenv(existing_text) if exists else {}

    conflicts = [
        e.name for e in plan.entries if e.name in existing and existing[e.name] != e.value
    ]
    if conflicts:
        for name in conflicts:
            messages.append(
                f"REFUSED: {dotenv_path.name} already defines {name} with another value"
            )
        messages.append("Nothing written. Resolve the conflict by hand (values not shown).")
        return 1, messages

    new_lines = [
        f"{e.name}={render_dotenv_value(e.value)}"
        for e in plan.entries
        if e.name not in existing
    ]
    for e in plan.entries:
        if e.name not in existing and e.name in os.environ and os.environ[e.name] != e.value:
            messages.append(
                f"note: {e.name} is also set in the environment; the exported value "
                "keeps priority at runtime"
            )
    if new_lines:
        text = existing_text
        if text and not text.endswith("\n"):
            text += "\n"
        if not text:
            text = (
                "# sk-agent seat secrets (#5673) - read by sk_agent_dotenv.py, "
                "never committed\n"
            )
        text += "\n".join(new_lines) + "\n"
        _write_atomic(dotenv_path, text, restrict=True)
    messages.append(
        f"{dotenv_path.name}: {len(new_lines)} variable(s) written, "
        f"{len(plan.entries) - len(new_lines)} already present"
    )

    new_config = apply_plan_to_config(config, plan)
    _write_atomic(
        config_path, json.dumps(new_config, indent=2, ensure_ascii=False) + "\n"
    )
    messages.append(
        f"{config_path.name}: {plan.field_count} field(s) now bound to "
        f"{len(plan.entries)} variable(s); literal api_key removed"
    )
    return 0, messages


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Move sk_agent_config.json clear-text secrets to a seat .env (#5673)"
    )
    parser.add_argument(
        "--config", default=str(DEFAULT_CONFIG), help="sk_agent_config.json path"
    )
    parser.add_argument(
        "--dotenv",
        default="",
        help="target .env (default: <config directory>/.env)",
    )
    parser.add_argument(
        "--apply",
        action="store_true",
        help="write the .env and rewrite the config (default: dry-run)",
    )
    parser.add_argument(
        "--dry-run", action="store_true", help="print the plan and write nothing (default)"
    )
    args = parser.parse_args(argv)
    if args.apply and args.dry_run:
        parser.error("--apply and --dry-run are exclusive")

    config_path = Path(args.config).expanduser().resolve()
    dotenv_path = (
        Path(args.dotenv).expanduser().resolve()
        if args.dotenv
        else dotenv_path_for(config_path)
    )
    try:
        config = json.loads(config_path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        print(f"ERROR: config not found: {config_path}", file=sys.stderr)
        return 1
    except (OSError, ValueError) as exc:
        print(f"ERROR: cannot read {config_path} ({type(exc).__name__})", file=sys.stderr)
        return 1
    if not isinstance(config, dict):
        print(f"ERROR: {config_path} is not a JSON object", file=sys.stderr)
        return 1

    plan = plan_migration(config)
    if not plan.entries:
        print("nothing to migrate: no clear-text secret field found")
        return 0

    _print_plan(plan, sys.stdout)
    if not args.apply:
        print("[DRY RUN] nothing written; re-run with --apply to write the .env and the config")
        return 0

    try:
        code, messages = apply_migration(plan, config, config_path, dotenv_path)
    except OSError as exc:
        print(f"ERROR: write failed ({type(exc).__name__})", file=sys.stderr)
        return 1
    for message in messages:
        print(message, file=sys.stderr if code else sys.stdout)
    if code == 0:
        print("[APPLIED] restart any sk-agent server so it reads the new .env")
    return code


if __name__ == "__main__":
    sys.exit(main())
