"""Shared git, file-walking, and JSONC helpers for invariant checks."""

from __future__ import annotations

import json
import os
from pathlib import Path
import re
import subprocess
from typing import Any


WITHOUT_ROWID_RE = re.compile(r"\bWITHOUT\s+ROWID\b", re.IGNORECASE)

SKIP_WALK_DIRS = {".git", "node_modules", ".wrangler", "dist", "coverage", "__pycache__", ".tools"}
BINARY_EXTENSIONS = {
    ".png",
    ".jpg",
    ".jpeg",
    ".gif",
    ".webp",
    ".ico",
    ".woff",
    ".woff2",
    ".wasm",
    ".db",
    ".sqlite",
    ".zip",
    ".gz",
    ".pyc",
    ".pyo",
    ".pyd",
}


def run_git(root: Path, *args: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["git", "-C", str(root), *args],
        capture_output=True,
        text=True,
        check=False,
    )


def is_git_repo(root: Path) -> bool:
    res = run_git(root, "rev-parse", "--is-inside-work-tree")
    return res.returncode == 0 and res.stdout.strip() == "true"


def git_ref_exists(root: Path, ref: str) -> bool:
    if not ref or ref.startswith("-") or any(ch.isspace() for ch in ref):
        return False
    res = run_git(root, "rev-parse", "--verify", "--quiet", "--end-of-options", f"{ref}^{{commit}}")
    return res.returncode == 0


def resolve_diff_base(root: Path) -> tuple[str | None, str | None]:
    """Return (base_ref_expr, error_message) for diff-based checks."""
    explicit = os.environ.get("FG_DIFF_BASE", "").strip()
    require_base = os.environ.get("FG_REQUIRE_DIFF_BASE", "").strip() == "1"

    # GitHub push events on brand-new branches pass all-zero before SHA.
    if explicit and set(explicit) == {"0"}:
        explicit = ""

    if explicit:
        if explicit.startswith("-") or any(ch.isspace() for ch in explicit):
            return (None, f"Invalid FG_DIFF_BASE '{explicit}': must not start with '-' or contain whitespace")
        if git_ref_exists(root, explicit):
            return (f"{explicit}...HEAD", None)
        if require_base:
            return (None, f"FG_DIFF_BASE '{explicit}' does not exist in local git history")
        return (None, None)

    if git_ref_exists(root, "origin/main"):
        mb = run_git(root, "merge-base", "--end-of-options", "origin/main", "HEAD")
        if mb.returncode == 0 and mb.stdout.strip():
            return ("origin/main...HEAD", None)
        if require_base:
            return (None, "origin/main exists but has no merge-base with HEAD (shallow clone?)")
        return (None, None)

    if require_base:
        return (None, "FG_REQUIRE_DIFF_BASE=1 but neither FG_DIFF_BASE nor origin/main is available")
    return (None, None)


def strip_jsonc(raw: str) -> str:
    """Strip // comments, /* */ comments, and trailing commas without altering strings."""
    out: list[str] = []
    i = 0
    n = len(raw)
    in_string = False

    while i < n:
        ch = raw[i]
        if in_string:
            out.append(ch)
            if ch == "\\" and i + 1 < n:
                out.append(raw[i + 1])
                i += 2
                continue
            if ch == '"':
                in_string = False
            i += 1
            continue

        if ch == '"':
            in_string = True
            out.append(ch)
            i += 1
        elif ch == "/" and i + 1 < n and raw[i + 1] == "/":
            i += 2
            while i < n and raw[i] != "\n":
                i += 1
        elif ch == "/" and i + 1 < n and raw[i + 1] == "*":
            i += 2
            closed = False
            while i + 1 < n:
                if raw[i] == "*" and raw[i + 1] == "/":
                    i += 2
                    closed = True
                    break
                if raw[i] == "\n":
                    out.append("\n")
                i += 1
            if not closed:
                raise ValueError("Unterminated /* */ comment in JSONC")
        else:
            out.append(ch)
            i += 1

    no_comments = "".join(out)
    cleaned: list[str] = []
    i = 0
    m = len(no_comments)
    in_string = False
    while i < m:
        ch = no_comments[i]
        if in_string:
            cleaned.append(ch)
            if ch == "\\" and i + 1 < m:
                cleaned.append(no_comments[i + 1])
                i += 2
                continue
            if ch == '"':
                in_string = False
            i += 1
            continue

        if ch == '"':
            in_string = True
            cleaned.append(ch)
            i += 1
        elif ch == ",":
            j = i + 1
            while j < m and no_comments[j] in " \t\r\n":
                j += 1
            if j < m and no_comments[j] in "}]":
                i += 1
                continue
            cleaned.append(ch)
            i += 1
        else:
            cleaned.append(ch)
            i += 1

    return "".join(cleaned)


def parse_wrangler_jsonc(path: Path) -> dict[str, Any]:
    if not path.exists():
        raise FileNotFoundError(f"Missing {path.name}")
    stripped = strip_jsonc(path.read_text(encoding="utf-8"))
    parsed = json.loads(stripped)
    if not isinstance(parsed, dict):
        raise ValueError(f"{path.name} root must be a JSON object")
    return parsed


def iter_dir_files(base: Path) -> list[Path]:
    if not base.is_dir():
        return []
    files: list[Path] = []
    for dirpath, dirnames, filenames in os.walk(base):
        dirnames[:] = sorted(d for d in dirnames if d not in SKIP_WALK_DIRS)
        for fname in sorted(filenames):
            p = Path(dirpath) / fname
            if p.suffix.lower() not in BINARY_EXTENSIONS:
                files.append(p)
    return files


def iter_repo_files(root: Path) -> list[Path]:
    if is_git_repo(root):
        tracked = run_git(root, "ls-files")
        untracked = run_git(root, "ls-files", "--others", "--exclude-standard")
        rels: set[str] = set()
        for res in (tracked, untracked):
            if res.returncode == 0:
                for line in res.stdout.splitlines():
                    if line.strip():
                        rels.add(line.strip())
        files: list[Path] = []
        for rel in sorted(rels):
            p = root / rel
            if (
                p.is_file()
                and p.suffix.lower() not in BINARY_EXTENSIONS
                and not any(part in SKIP_WALK_DIRS for part in p.parts)
            ):
                files.append(p)
        return files

    return iter_dir_files(root)
