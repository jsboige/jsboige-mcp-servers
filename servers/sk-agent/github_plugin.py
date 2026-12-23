"""
Native Semantic Kernel plugin for GitHub PR operations via `gh` CLI.

Provides structured access to PR diffs, metadata, and review posting
for multi-tier automated code reviews (Issue #1587).

Read/write split (#4725, extends the #3408 capability gate): ``GitHubPlugin``
carries the READ surface only — an agent granted ``github_read`` never sees a
write function in its kernel function list. ``GitHubWritePlugin`` adds
``post_review_comment`` and is only instantiated when the agent declares
``github_write``. The old behaviour kept the write function registered and
refused it at call time; a read-only agent could thus see (and burn a turn
on) a tool it was never allowed to use.

Usage in sk-agent:
    from github_plugin import GitHubPlugin, GitHubWritePlugin
    plugin = GitHubPlugin()            # read-only surface
    plugin = GitHubWritePlugin()       # read + governed write surface
    agent_plugins.append(plugin)
    # SK auto-discovers @kernel_function decorated methods.
"""

from __future__ import annotations

import json
import logging
import subprocess
from typing import Any

from semantic_kernel.functions import kernel_function

log = logging.getLogger("sk-agent.github")


class GitHubPlugin:
    """Read-only GitHub operations via `gh` CLI for automated code reviews.

    Write functions live on ``GitHubWritePlugin`` (#4725): a read-only
    agent's kernel function list must not advertise what it may not call.
    """

    def __init__(self, default_repo: str = "", allow_write: bool = True):
        self._default_repo = default_repo
        # Kept on the base class: the write subclass (and any seat-local
        # subclass reaching for it) reads this as its belt-and-braces guard.
        self._allow_write = allow_write

    def _run_gh(self, args: list[str], timeout: int = 30) -> str:
        """Run a gh CLI command and return stdout."""
        cmd = ["gh"] + args
        try:
            # stdin=DEVNULL: inheriting the stdio MCP server's JSON-RPC pipe
            # hangs gh on Windows until the timeout (measured on the real
            # server, #1587; same class as the capacity gate, #4712).
            result = subprocess.run(
                cmd,
                stdin=subprocess.DEVNULL,
                capture_output=True,
                text=True,
                timeout=timeout,
                encoding="utf-8",
            )
            if result.returncode != 0:
                error = result.stderr.strip() or result.stdout.strip()
                log.warning("gh %s failed (rc=%d): %s", args[0], result.returncode, error[:200])
                return json.dumps({"error": error[:500]})
            return result.stdout
        except subprocess.TimeoutExpired:
            log.warning("gh %s timed out after %ds", args[0], timeout)
            return json.dumps({"error": f"Command timed out after {timeout}s"})
        except FileNotFoundError:
            return json.dumps({"error": "gh CLI not found. Install GitHub CLI."})

    @kernel_function(
        description="Get the diff of a GitHub pull request. Returns unified diff text.",
        name="get_pr_diff",
    )
    def get_pr_diff(
        self,
        pr_number: int,
        repo: str = "",
    ) -> str:
        """Get the diff of a pull request.

        Args:
            pr_number: PR number (e.g. 1234)
            repo: Repository in owner/repo format. Uses default if empty.
        """
        repo = repo or self._default_repo
        args = ["pr", "diff", str(pr_number)]
        if repo:
            args.extend(["--repo", repo])
        return self._run_gh(args, timeout=60)

    @kernel_function(
        description="Get the list of files changed in a pull request. Returns JSON array.",
        name="get_pr_files",
    )
    def get_pr_files(
        self,
        pr_number: int,
        repo: str = "",
    ) -> str:
        """Get the list of files changed in a pull request.

        Args:
            pr_number: PR number
            repo: Repository in owner/repo format
        """
        repo = repo or self._default_repo
        args = ["pr", "diff", str(pr_number), "--name-only"]
        if repo:
            args.extend(["--repo", repo])
        output = self._run_gh(args, timeout=30)
        if output.startswith('{"error"'):
            return output
        files = [f.strip() for f in output.strip().split("\n") if f.strip()]
        return json.dumps(files)

    @kernel_function(
        description="Get pull request metadata as JSON (title, body, labels, state, additions, deletions, files count).",
        name="get_pr_metadata",
    )
    def get_pr_metadata(
        self,
        pr_number: int,
        repo: str = "",
    ) -> str:
        """Get PR metadata as JSON.

        Args:
            pr_number: PR number
            repo: Repository in owner/repo format
        """
        repo = repo or self._default_repo
        fields = "title,body,labels,state,additions,deletions,changedFiles,author,createdAt,updatedAt,headRefName,baseRefName"
        args = ["pr", "view", str(pr_number), "--json", fields]
        if repo:
            args.extend(["--repo", repo])
        output = self._run_gh(args, timeout=15)
        if output.startswith('{"error"'):
            return output
        try:
            data = json.loads(output)
            if "labels" in data:
                data["labels"] = [l.get("name", str(l)) for l in data["labels"]]
            if "author" in data and isinstance(data["author"], dict):
                data["author"] = data["author"].get("login", str(data["author"]))
            return json.dumps(data, indent=2)
        except json.JSONDecodeError:
            return output

    @kernel_function(
        description="List existing review comments on a pull request. Returns JSON array.",
        name="list_pr_comments",
    )
    def list_pr_comments(
        self,
        pr_number: int,
        repo: str = "",
    ) -> str:
        """List review comments on a PR.

        Args:
            pr_number: PR number
            repo: Repository in owner/repo format
        """
        repo = repo or self._default_repo
        args = ["pr", "view", str(pr_number), "--comments", "--json", "comments"]
        if repo:
            args.extend(["--repo", repo])
        output = self._run_gh(args, timeout=15)
        if output.startswith('{"error"'):
            return output
        try:
            data = json.loads(output)
            comments = data.get("comments", [])
            simplified = []
            for c in comments[:20]:
                simplified.append({
                    "author": c.get("author", {}).get("login", "unknown") if isinstance(c.get("author"), dict) else str(c.get("author", "")),
                    "body": c.get("body", "")[:500],
                    "createdAt": c.get("createdAt", ""),
                })
            return json.dumps(simplified, indent=2)
        except json.JSONDecodeError:
            return output

    @kernel_function(
        description="Get the content of a file at a specific branch/tag/commit. Returns file content or error.",
        name="read_file",
    )
    def read_file(
        self,
        path: str,
        ref: str = "HEAD",
        repo: str = "",
    ) -> str:
        """Read a file from the repository at a specific ref.

        Args:
            path: File path in the repository
            ref: Git ref (branch, tag, commit SHA). Default: HEAD
            repo: Repository in owner/repo format
        """
        repo = repo or self._default_repo
        args = ["api", f"repos/{repo}/contents/{path}?ref={ref}", "--jq", ".content"]
        if repo:
            pass  # repo already in URL
        else:
            return json.dumps({"error": "repo is required for read_file"})
        output = self._run_gh(args, timeout=15)
        if output.startswith('{"error"'):
            # roo-extensions#5514: a 404 on a path/ref is final for the model —
            # the tier-2 measurement (19/12) spent two full completions
            # retrying one. Say so in the payload it reads.
            if "(HTTP 404)" in output:
                return json.dumps({
                    "error": (
                        f"file not found: '{path}' at ref '{ref}' — the path "
                        "or ref does not exist in this repository. Do not "
                        "retry this call; continue with the context you have."
                    ),
                    "not_found": True,
                })
            return output
        import base64
        try:
            content = base64.b64decode(output.strip()).decode("utf-8", errors="replace")
            if len(content) > 50000:
                return content[:50000] + "\n... [truncated at 50KB]"
            return content
        except Exception as e:
            return json.dumps({"error": f"Failed to decode file: {e}"})

    @kernel_function(
        description="Get recent commit history for a file. Returns last N commits with SHA, author, date, message.",
        name="get_file_history",
    )
    def get_file_history(
        self,
        path: str,
        repo: str = "",
        limit: int = 10,
        branch: str = "main",
    ) -> str:
        """Get commit history for a file in a repository.

        Args:
            path: File path in the repository
            repo: Repository in owner/repo format
            limit: Number of recent commits to return (max 20). Default: 10
            branch: Branch to check. Default: main
        """
        repo = repo or self._default_repo
        if not repo:
            return json.dumps({"error": "repo is required"})
        limit = max(1, min(20, limit))
        args = [
            "api", f"repos/{repo}/commits",
            "--jq", f".[:{limit}] | .[] | {{sha: .sha[:12], author: .commit.author.name, date: .commit.author.date[:10], message: .commit.message[:120]}}",
            "-f", f"path={path}",
            "-f", f"sha={branch}",
        ]
        output = self._run_gh(args, timeout=20)
        if output.startswith('{"error"'):
            return output
        try:
            # The --jq output is one JSON object per line, wrap in array
            lines = [l.strip() for l in output.strip().split("\n") if l.strip()]
            commits = [json.loads(l) for l in lines]
            return json.dumps(commits, indent=2, ensure_ascii=False)
        except (json.JSONDecodeError, ValueError):
            return output

    @kernel_function(
        # roo-extensions#5650: this is GitHub code search, not grep. A model that
        # read "grep pattern" passed a regex, got nothing, and could take that
        # for "absent from the pull request".
        description=(
            "Search a repository with GitHub code search: keywords, not a regex, "
            "and the default branch only. Returns matching file paths and text "
            "fragments. No match does not mean the code is absent from a pull "
            "request branch."
        ),
        name="grep_code",
    )
    def grep_code(
        self,
        pattern: str,
        repo: str = "",
        path: str = "",
    ) -> str:
        """Search code in a repository.

        Args:
            pattern: Search keywords (GitHub code search, no regex)
            repo: Repository in owner/repo format
            path: Optional path prefix to limit search
        """
        repo = repo or self._default_repo
        query = pattern
        if path:
            query = f"{pattern} path:{path}"
        args = ["search", "code", query, "--repo", repo, "--json", "path,textMatches"]
        output = self._run_gh(args, timeout=30)
        if output.startswith('{"error"'):
            return output
        try:
            results = json.loads(output)
            simplified = []
            for r in results[:20]:
                simplified.append({
                    "path": r.get("path", ""),
                    "matches": [m.get("fragment", "")[:200] for m in r.get("textMatches", [])[:3]],
                })
            return json.dumps(simplified, indent=2)
        except json.JSONDecodeError:
            return output


class GitHubWritePlugin(GitHubPlugin):
    """Adds the governed write surface (#3408) on top of the read plugin.

    Only instantiated by sk-agent when the agent declares ``github_write``
    (#4725). ``allow_write`` is kept as a second, in-process guard: a caller
    that constructs this class without the grant still gets a refusal rather
    than a posted comment.
    """

    @kernel_function(
        description="Post a review comment on a pull request. Returns confirmation or error.",
        name="post_review_comment",
    )
    def post_review_comment(
        self,
        pr_number: int,
        body: str,
        repo: str = "",
    ) -> str:
        """Post a review comment on a PR.

        Args:
            pr_number: PR number
            body: Comment body (markdown)
            repo: Repository in owner/repo format
        """
        if not self._allow_write:
            raise ValueError(
                "post_review_comment refused: capability 'github_write' not "
                "granted (issue #3408 — gh stays read-only outside a "
                "governed profile)"
            )
        repo = repo or self._default_repo
        args = ["pr", "comment", str(pr_number), "--body", body]
        if repo:
            args.extend(["--repo", repo])
        output = self._run_gh(args, timeout=15)
        if output.startswith('{"error"'):
            return output
        return json.dumps({"status": "posted", "pr": pr_number})
