"""Seat-local ``.env`` beside the sk-agent configuration (#5673).

``sk_agent_config.json`` used to carry the engine keys in clear text: any agent
that displayed the file sent them into its conversation (hub captures, week of
16-23/12; exposure internal only, no rotation). The keys now live in
``<directory of the configuration>/.env`` and the configuration only NAMES
them: ``api_key_env`` for models, embeddings and qdrant, ``${VAR}``
placeholders for MCP ``env`` values.

This module is the single reader of that file:

- ``sk_agent_config.load_config`` (hence ``sk_agent`` at startup, and every
  consumer of the loaded config);
- ``run_benchmark.py`` and ``sync_from_template.py`` (same directory);
- ``harness/nb_coder/nb_coder_driver.py`` (loaded from its own tree, anchored
  on the driver file, because ``SK_DIR`` may point at the seat).

Rules (issue #5673):

- only variables ABSENT from the environment are filled: a value already
  exported wins, even when it is an empty string;
- no ``.env`` beside the configuration: nothing changes;
- names are logged, a value is never logged, printed or returned.

The file format is the conventional ``KEY=VALUE`` subset: blank lines and
``#`` comment lines are ignored, an ``export `` prefix is accepted, quotes are
removed when they match (a double-quoted value understands ``\\n \\r \\t \\" \\\\``),
and nothing is unquoted past the first ``=`` (a secret may contain ``#`` or
spaces: no inline comment is stripped).
"""

from __future__ import annotations

import json
import logging
import os
import re
from pathlib import Path
from typing import MutableMapping

log = logging.getLogger("sk-agent.dotenv")

DOTENV_NAME = ".env"
_NAME_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
_UNQUOTED_SAFE_RE = re.compile(r"^[A-Za-z0-9_@%+=:,./\-]{1,}$")
# Values that are not a key: the dataclass default and the template
# placeholders (same pattern as sk_agent_schemas, not imported so that this
# module stays loadable on its own).
_NOT_A_KEY = ("", "no-key")
_PLACEHOLDER_RE = re.compile(r"^YOUR_[A-Z][A-Z0-9_]+_HERE$")
# (config path, name) already warned about by this process.
_warned: set[tuple[str, str]] = set()


def _unescape_double(inner: str) -> str:
    """Backslash escapes of a double-quoted value (unknown escapes kept)."""
    out: list[str] = []
    i = 0
    while i < len(inner):
        c = inner[i]
        if c == "\\" and i + 1 < len(inner):
            nxt = inner[i + 1]
            mapped = {"n": "\n", "r": "\r", "t": "\t", '"': '"', "\\": "\\"}.get(nxt)
            out.append(mapped if mapped is not None else "\\" + nxt)
            i += 2
        else:
            out.append(c)
            i += 1
    return "".join(out)


def _unquote(raw: str) -> str:
    value = raw.strip()
    if len(value) >= 2 and value[0] == value[-1] and value[0] in ("'", '"'):
        inner = value[1:-1]
        return _unescape_double(inner) if value[0] == '"' else inner
    return value


def parse_dotenv(text: str) -> dict[str, str]:
    """Parse the ``KEY=VALUE`` lines of a ``.env`` text into a dict.

    A later line wins over an earlier one of the same name. A malformed line
    (no ``=``, or a name that is not a variable name) is skipped.
    """
    values: dict[str, str] = {}
    for line in text.splitlines():
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        if stripped.startswith("export "):
            stripped = stripped[len("export "):].lstrip()
        if "=" not in stripped:
            continue
        name, _, raw = stripped.partition("=")
        name = name.strip()
        if not _NAME_RE.match(name):
            continue
        values[name] = _unquote(raw)
    return values


def render_dotenv_value(value: str) -> str:
    """Render one value for a ``.env`` line, quoting it only when needed.

    A plain value (letters, digits and ``_@%+=:,./-``) is written as-is; any
    other value is double-quoted with its backslash, quote and control
    characters escaped, so ``parse_dotenv`` reads it back unchanged. A NUL
    byte is refused: no ``.env`` line can carry one.
    """
    if "\x00" in value:
        raise ValueError("a value containing NUL cannot be written to a .env file")
    if _UNQUOTED_SAFE_RE.match(value):
        return value
    escaped = (
        value.replace("\\", "\\\\")
        .replace('"', '\\"')
        .replace("\n", "\\n")
        .replace("\r", "\\r")
        .replace("\t", "\\t")
    )
    return f'"{escaped}"'


def dotenv_path_for(config_path: str | os.PathLike) -> Path:
    """The ``.env`` read for a configuration: ``<directory of the config>/.env``."""
    return Path(config_path).expanduser().resolve().parent / DOTENV_NAME


def read_dotenv(dotenv_path: str | os.PathLike) -> dict[str, str]:
    """Parse ``dotenv_path``; ``{}`` when the file is absent or unreadable."""
    path = Path(dotenv_path)
    try:
        text = path.read_text(encoding="utf-8-sig")
    except FileNotFoundError:
        return {}
    except OSError as exc:
        log.warning("unreadable %s (%s): ignored", path, type(exc).__name__)
        return {}
    return parse_dotenv(text)


def shadowed_key_names(
    config_path: str | os.PathLike,
    dotenv_path: str | os.PathLike | None = None,
) -> list[str]:
    """Names whose ``.env`` value differs from a plaintext key that names them.

    Looks at the two files only, never at the environment, so the answer is the
    same before and after a host restart. Covers ``models[]``, ``embeddings``
    and ``qdrant`` entries that carry both ``api_key_env`` and a plaintext
    ``api_key``. Returns sorted names, never a value.
    """
    path = Path(dotenv_path) if dotenv_path is not None else dotenv_path_for(config_path)
    values = read_dotenv(path)
    if not values:
        return []
    try:
        raw = json.loads(Path(config_path).expanduser().read_text(encoding="utf-8-sig"))
    except (OSError, ValueError):
        return []
    if not isinstance(raw, dict):
        return []
    models = raw.get("models")
    entries = list(models) if isinstance(models, list) else []
    entries += [raw.get("embeddings"), raw.get("qdrant")]
    names: set[str] = set()
    for entry in entries:
        if not isinstance(entry, dict):
            continue
        name, plain = entry.get("api_key_env"), entry.get("api_key")
        if not isinstance(name, str) or not isinstance(plain, str):
            continue
        if plain in _NOT_A_KEY or _PLACEHOLDER_RE.match(plain):
            continue
        if name in values and values[name] != plain:
            names.add(name)
    return sorted(names)


def load_config_dotenv(
    config_path: str | os.PathLike,
    environ: MutableMapping[str, str] | None = None,
    dotenv_path: str | os.PathLike | None = None,
) -> list[str]:
    """Fill ``environ`` (default ``os.environ``) from the ``.env`` beside the config.

    Only the names absent from ``environ`` are set: an exported variable keeps
    its value (an empty exported value counts as set). Returns the names that
    were set, sorted; never a value. Without a ``.env`` file, returns ``[]``
    and changes nothing.

    A name whose ``.env`` value differs from the plaintext key of an entry that
    names it is warned about once per process: the variable takes priority, so
    a stale ``.env`` silently replaces a working key.
    """
    target = os.environ if environ is None else environ
    path = Path(dotenv_path) if dotenv_path is not None else dotenv_path_for(config_path)
    values = read_dotenv(path)
    loaded: list[str] = []
    for name, value in values.items():
        if name in target:
            continue
        target[name] = value
        loaded.append(name)
    if loaded:
        loaded.sort()
        log.info(
            "Loaded %d variable(s) from %s: %s",
            len(loaded),
            path.name,
            ", ".join(loaded),
        )
    for name in shadowed_key_names(config_path, path):
        key = (str(config_path), name)
        if key not in _warned:
            _warned.add(key)
            log.warning(
                "%s: the value in %s differs from the plaintext api_key of the "
                "configuration entry naming it; the variable takes priority",
                name,
                path.name,
            )
    return loaded
