#!/usr/bin/env python3
"""Deterministic invariant ratchet for FlareGraph (stdlib Python 3 only)."""

from __future__ import annotations

import argparse
import fnmatch
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time
from typing import Any


REQUIRED_GITIGNORE_GROUPS: tuple[tuple[str, ...], ...] = (
    ("*spec*.md",),
    ("SPEC.md",),
    (".dev.vars", ".dev.vars*"),
    (".env", ".env*"),
    ("wrangler.local.jsonc",),
    ("*.jsonl",),
    ("logs/",),
)

FORBIDDEN_SRC_DRIVERS_RE = re.compile(
    r"""(?:from\s+|import\s*\(?\s*|require\s*\(\s*)['"](?:neo4j-driver|ioredis|falkordb)(?:/[^'"]*)?['"]"""
)

DATETIME_NOW_RE = re.compile(r"\bdatetime\s*\(\s*['\"]now['\"]\s*\)", re.IGNORECASE)
INSERT_OR_REPLACE_RE = re.compile(r"\bINSERT\s+OR\s+REPLACE\b", re.IGNORECASE)
WITHOUT_ROWID_RE = re.compile(r"\bWITHOUT\s+ROWID\b", re.IGNORECASE)
MIGRATION_NAME_RE = re.compile(r"^(\d{4})_[a-z0-9_]+\.sql$")
CHECKSUM_LINE_RE = re.compile(r"^([0-9a-f]{64})  (migrations/\S+)$")
UUID_RE = re.compile(
    r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$",
    re.IGNORECASE,
)
PLACEHOLDER_D1_ID_RE = re.compile(r"^<REPLACE_WITH_[A-Z0-9_]+>$")

SHA_PIN_RE = re.compile(r"@[0-9a-f]{40}$")
YAML_USES_RE = re.compile(r"^\s*(?:-\s+)?uses:\s*['\"]?([^'\"\s#]+)['\"]?")
YAML_BLOCK_SCALAR_RE = re.compile(r":\s*[|>][+-]?\d*\s*(?:#.*)?$")

FORBIDDEN_TRACKED_WRANGLER_TOP_KEYS = (
    "account_id",
    "routes",
    "route",
    "zone_id",
    "preview_database_id",
)
FORBIDDEN_TRACKED_WRANGLER_STAGING_KEYS = (
    "account_id",
    "routes",
    "route",
    "zone_id",
    "preview_database_id",
)
LOCAL_WRANGLER_ALLOWED_EXTRA_KEYS = frozenset(
    {"account_id", "routes", "route", "zone_id", "workers_dev", "preview_urls"}
)
QUEUE_CONSUMER_TUNING_KEYS = (
    "max_batch_size",
    "max_batch_timeout",
    "max_concurrency",
    "max_retries",
)

TENANT_OWNED_TABLES = frozenset(
    {
        "episodes",
        "entities",
        "edges",
        "episode_entities",
        "communities",
        "sagas",
        "groups",
        "api_keys",
        "confirm_tokens",
        "ingestion_dlq",
    }
)
FTS_TABLES = frozenset({"entities_fts", "edges_fts", "episodes_fts"})
ALL_SCOPED_TABLES = TENANT_OWNED_TABLES | FTS_TABLES

EM_DASH = "\u2014"
EM_DASH_SKIP_FILES = frozenset({"worker-configuration.d.ts", "package-lock.json"})

INLINE_NPM_RUN_RE = re.compile(r"`npm\s+run\s+([A-Za-z0-9:._-]+)(?:\s[^`]*)?`")
FENCED_NPM_RUN_RE = re.compile(r"^\s*(?:\$\s*)?npm\s+run\s+([A-Za-z0-9:._-]+)\b")
FENCE_OPEN_RE = re.compile(r"^\s*(`{3,}|~{3,})\s*([A-Za-z0-9_-]*)")

# Build local-path matchers dynamically so this file never self-matches.
_FILE_USERS = "file://" + "/Users/"
_FILE_HOME = "file://" + "/home/"
_MAC_USERS = "/" + "Users/"
_WIN_USERS = "C:" + "\\" + "Users" + "\\"
LOCAL_PATH_RE = re.compile(
    re.escape(_FILE_USERS)
    + "|"
    + re.escape(_FILE_HOME)
    + "|"
    + r"(?<![A-Za-z0-9_.:])"
    + re.escape(_MAC_USERS)
    + r"[A-Za-z0-9._-]+"
    + "|"
    + re.escape(_WIN_USERS)
    + r"[A-Za-z0-9._-]+"
)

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
    res = run_git(root, "rev-parse", "--verify", "--quiet", f"{ref}^{{commit}}")
    return res.returncode == 0


def resolve_diff_base(root: Path) -> tuple[str | None, str | None]:
    """Return (base_ref_expr, error_message) for diff-based checks."""
    explicit = os.environ.get("FG_DIFF_BASE", "").strip()
    require_base = os.environ.get("FG_REQUIRE_DIFF_BASE", "").strip() == "1"

    # GitHub push events on brand-new branches pass all-zero before SHA.
    if explicit and set(explicit) == {"0"}:
        explicit = ""

    if explicit:
        if git_ref_exists(root, explicit):
            return (f"{explicit}...HEAD", None)
        if require_base:
            return (None, f"FG_DIFF_BASE '{explicit}' does not exist in local git history")
        return (None, None)

    if git_ref_exists(root, "origin/main"):
        mb = run_git(root, "merge-base", "origin/main", "HEAD")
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


def check_migration_immutability(root: Path) -> list[str]:
    errors: list[str] = []
    migrations_dir = root / "migrations"
    sql_files = sorted(migrations_dir.glob("*.sql")) if migrations_dir.is_dir() else []

    # 1. Sequential numbering & WITHOUT ROWID ban
    expected_num = 1
    for sql_file in sql_files:
        rel = sql_file.relative_to(root).as_posix()
        m = MIGRATION_NAME_RE.match(sql_file.name)
        if not m:
            errors.append(
                f"[migration-naming] Migration {rel} must match ^\\d{{4}}_[a-z0-9_]+\\.sql$"
            )
        else:
            num = int(m.group(1))
            if num != expected_num:
                errors.append(
                    f"[migration-naming] Expected migration sequence {expected_num:04d}, got {rel}"
                )
            expected_num = num + 1

        text = sql_file.read_text(encoding="utf-8", errors="ignore")
        for match in WITHOUT_ROWID_RE.finditer(text):
            lineno = text.count("\n", 0, match.start()) + 1
            errors.append(f"[no-without-rowid] Forbidden WITHOUT ROWID in {rel}:{lineno}")

    # 2. Depth-independent raw-byte SHA-256 CHECKSUMS lockfile
    checksums_path = migrations_dir / "CHECKSUMS"
    if not checksums_path.is_file():
        errors.append("[migration-checksums] Missing migrations/CHECKSUMS lockfile")
    else:
        recorded: dict[str, str] = {}
        for lineno, raw_line in enumerate(
            checksums_path.read_text(encoding="utf-8").splitlines(), start=1
        ):
            line = raw_line.strip()
            if not line or line.startswith("#"):
                continue
            m = CHECKSUM_LINE_RE.match(raw_line)
            if not m:
                errors.append(
                    f"[migration-checksums] Malformed entry in migrations/CHECKSUMS:{lineno}"
                )
                continue
            digest, rel_path = m.group(1), m.group(2)
            if rel_path in recorded:
                errors.append(
                    f"[migration-checksums] Duplicate entry in migrations/CHECKSUMS:{lineno}: {rel_path}"
                )
                continue
            recorded[rel_path] = digest

        actual_paths = {p.relative_to(root).as_posix() for p in sql_files}
        for sql_file in sql_files:
            rel_path = sql_file.relative_to(root).as_posix()
            actual_digest = hashlib.sha256(sql_file.read_bytes()).hexdigest()
            if rel_path not in recorded:
                errors.append(
                    f"[migration-checksums] Missing migrations/CHECKSUMS entry for {rel_path}"
                )
            elif recorded[rel_path] != actual_digest:
                errors.append(
                    f"[migration-checksums] Raw-byte SHA-256 mismatch for {rel_path} "
                    f"(applied migration was modified)"
                )
        for rel_path in sorted(recorded.keys() - actual_paths):
            errors.append(
                f"[migration-checksums] Recorded migration missing on disk: {rel_path}"
            )

    if not is_git_repo(root):
        return errors

    # 3. Git diff migration immutability & CHECKSUMS append-only enforcement
    diffs_to_check: list[tuple[str, list[str]]] = []
    has_head = git_ref_exists(root, "HEAD")
    diff_base, base_err = resolve_diff_base(root)
    if base_err:
        errors.append(f"[migration-checksums] {base_err}")

    if has_head:
        diffs_to_check.append(("HEAD", ["diff", "--name-status", "HEAD"]))
        if diff_base:
            diffs_to_check.append((diff_base, ["diff", "--name-status", diff_base]))
    else:
        diffs_to_check.append(("staged", ["diff", "--cached", "--name-status"]))

    seen: set[tuple[str, str, str]] = set()
    for label, cmd in diffs_to_check:
        res = run_git(root, *cmd)
        if res.returncode != 0:
            errors.append(
                f"[migration-immutability] git {' '.join(cmd)} failed: {res.stderr.strip()}"
            )
            continue
        for line in res.stdout.splitlines():
            if not line.strip():
                continue
            parts = line.split("\t")
            status = parts[0]
            paths = parts[1:]
            if not any(p.startswith("migrations/") and p.endswith(".sql") for p in paths):
                continue
            code = status[0]
            if code in {"M", "D", "R", "T"}:
                key = (label, status, " -> ".join(paths))
                if key not in seen:
                    seen.add(key)
                    errors.append(
                        f"[migration-immutability] Existing migration cannot be modified/deleted/renamed "
                        f"({label}): {status} {' -> '.join(paths)}"
                    )

    # Append-only check on migrations/CHECKSUMS
    checksum_diff_cmds: list[tuple[str, list[str]]] = []
    if has_head:
        checksum_diff_cmds.append(
            ("HEAD", ["diff", "--text", "--no-ext-diff", "--no-textconv", "-U0", "HEAD", "--", "migrations/CHECKSUMS"])
        )
        if diff_base:
            checksum_diff_cmds.append(
                (diff_base, ["diff", "--text", "--no-ext-diff", "--no-textconv", "-U0", diff_base, "--", "migrations/CHECKSUMS"])
            )
    for label, cmd in checksum_diff_cmds:
        res = run_git(root, *cmd)
        if res.returncode != 0:
            continue
        for line in res.stdout.splitlines():
            if line.startswith("-") and not line.startswith("---"):
                if line[1:].strip():
                    errors.append(
                        f"[migration-checksums] migrations/CHECKSUMS is append-only; "
                        f"existing entry modified or deleted ({label})"
                    )
                    break

    return errors


def check_shell_syntax(root: Path) -> list[str]:
    errors: list[str] = []
    sh_files: list[Path] = []
    for subdir in ("scripts", ".github"):
        base = root / subdir
        if base.is_dir():
            sh_files.extend(sorted(base.rglob("*.sh")))

    for sh_file in sh_files:
        res = subprocess.run(
            ["bash", "-n", str(sh_file)],
            capture_output=True,
            text=True,
            check=False,
        )
        if res.returncode != 0:
            rel = sh_file.relative_to(root)
            msg = res.stderr.strip() or res.stdout.strip() or f"exit {res.returncode}"
            errors.append(f"[shell-syntax] bash -n failed on {rel}: {msg}")
    return errors


def strip_yaml_inline_comment(line: str) -> str:
    in_single = False
    in_double = False
    for idx, ch in enumerate(line):
        if ch == "'" and not in_double:
            in_single = not in_single
        elif ch == '"' and not in_single:
            in_double = not in_double
        elif ch == "#" and not in_single and not in_double:
            if idx == 0 or line[idx - 1].isspace():
                return line[:idx].rstrip()
    return line.rstrip()


def check_deploy_workflow_guards(rel: Path, content: str) -> list[str]:
    """Enforce strict workflow_run security guards on deploy.yml without matching YAML comments."""
    errors: list[str] = []
    lines = content.splitlines()

    in_on = False
    in_on_flow = False
    on_indent = -1
    on_child_indent: int | None = None
    in_jobs = False
    jobs_child_indent: int | None = None
    current_job: str | None = None
    job_indent = -1
    job_child_indent: int | None = None
    has_workflow_run = False
    job_ifs: dict[str, str | None] = {}

    def _check_on_tokens(text_val: str, lineno: int) -> None:
        nonlocal has_workflow_run
        if re.search(r"\bpush\b", text_val):
            errors.append(
                f"[deploy-guard] Forbidden direct 'push' trigger in {rel}:{lineno} "
                "(must gate on CI via workflow_run)"
            )
        if re.search(r"\bpull_request_target\b", text_val):
            errors.append(
                f"[deploy-guard] Forbidden 'pull_request_target' trigger in {rel}:{lineno}"
            )
        if re.search(r"\bworkflow_run\b", text_val):
            has_workflow_run = True

    idx = 0
    while idx < len(lines):
        raw = lines[idx]
        idx += 1
        if not raw.strip() or raw.lstrip().startswith("#"):
            continue
        clean = strip_yaml_inline_comment(raw)
        stripped = clean.strip()
        if not stripped:
            continue
        indent = len(raw) - len(raw.lstrip(" "))

        if in_on_flow:
            _check_on_tokens(stripped, idx)
            if "]" in stripped:
                in_on_flow = False
                in_on = False
            continue

        if indent == 0:
            m_on = re.match(r"^on\s*:(.*)$", stripped)
            in_on = bool(m_on)
            in_on_flow = False
            on_indent = indent if in_on else -1
            on_child_indent = None
            if m_on:
                inline_val = m_on.group(1).strip()
                if inline_val:
                    _check_on_tokens(inline_val, idx)
                    if "[" in inline_val and "]" not in inline_val:
                        in_on_flow = True
            in_jobs = bool(re.match(r"^jobs\s*:", stripped))
            jobs_child_indent = None
            current_job = None
            job_indent = -1
            job_child_indent = None
            continue

        if in_on and indent > on_indent:
            if on_child_indent is None:
                on_child_indent = indent
            if indent == on_child_indent:
                if re.match(r"^push\s*:", stripped):
                    errors.append(
                        f"[deploy-guard] Forbidden direct 'push:' trigger in {rel}:{idx} "
                        "(must gate on CI via workflow_run)"
                    )
                elif re.match(r"^pull_request_target\s*:", stripped):
                    errors.append(
                        f"[deploy-guard] Forbidden 'pull_request_target:' trigger in {rel}:{idx}"
                    )
                elif re.match(r"^workflow_run\s*:", stripped):
                    has_workflow_run = True
                elif re.match(r"^-\s+", stripped):
                    _check_on_tokens(stripped[1:].strip(), idx)

        if in_jobs:
            if jobs_child_indent is None:
                jobs_child_indent = indent
            if indent == jobs_child_indent:
                m_job = re.match(r"^([A-Za-z0-9_-]+)\s*:", stripped)
                if m_job:
                    current_job = m_job.group(1)
                    job_ifs.setdefault(current_job, None)
                    job_indent = indent
                    job_child_indent = None
                    continue
                current_job = None
                job_indent = -1
                job_child_indent = None
            elif indent < jobs_child_indent:
                current_job = None
                job_indent = -1
                job_child_indent = None

            if current_job is not None and indent > job_indent:
                if job_child_indent is None:
                    job_child_indent = indent
                if indent == job_child_indent:
                    m_if = re.match(r"^if\s*:\s*(.*)$", stripped)
                    if m_if:
                        val = m_if.group(1).strip()
                        if re.fullmatch(r"[|>][+-]?\d*", val) or not val:
                            parts: list[str] = []
                            while idx < len(lines):
                                nxt = lines[idx]
                                if not nxt.strip():
                                    idx += 1
                                    continue
                                nxt_indent = len(nxt) - len(nxt.lstrip(" "))
                                if nxt_indent <= indent:
                                    break
                                nxt_clean = strip_yaml_inline_comment(nxt).strip()
                                if nxt_clean:
                                    parts.append(nxt_clean)
                                idx += 1
                            job_ifs[current_job] = " ".join(parts)
                        else:
                            job_ifs[current_job] = val

    if has_workflow_run:
        if not job_ifs:
            errors.append(
                f"[deploy-guard] Missing jobs under workflow_run in {rel}"
            )
        else:
            required_guards = (
                ("event == 'push'", re.compile(r"github\.event\.workflow_run\.event\s*==\s*['\"]push['\"]")),
                (
                    "head_repository.full_name == github.repository",
                    re.compile(r"github\.event\.workflow_run\.head_repository\.full_name\s*==\s*github\.repository"),
                ),
                (
                    "workflow_run.path == '.github/workflows/ci.yml'",
                    re.compile(r"github\.event\.workflow_run\.path\s*==\s*['\"]\.github/workflows/ci\.yml['\"]"),
                ),
            )
            for job_name, job_if_expr in job_ifs.items():
                if not job_if_expr:
                    errors.append(
                        f"[deploy-guard] Missing jobs.{job_name}.if expression in {rel} for workflow_run"
                    )
                    continue
                for label, pattern in required_guards:
                    if not pattern.search(job_if_expr):
                        errors.append(
                            f"[deploy-guard] jobs.{job_name}.if in {rel} missing required workflow_run guard: {label}"
                        )

    return errors


def check_github_actions(root: Path) -> list[str]:
    workflows_dir = root / ".github" / "workflows"
    if not workflows_dir.is_dir():
        return []

    workflow_files = sorted(
        [*workflows_dir.glob("*.yml"), *workflows_dir.glob("*.yaml")]
    )
    errors: list[str] = []

    for wf in workflow_files:
        rel = wf.relative_to(root)
        content = wf.read_text(encoding="utf-8")
        if "run-gemini-cli" in content.lower():
            errors.append(f"[gh-actions] Forbidden 'run-gemini-cli' reference in {rel}")

        if wf.name in {"deploy.yml", "deploy.yaml"}:
            errors.extend(check_deploy_workflow_guards(rel, content))

        has_top_permissions = False
        in_top_permissions = False
        in_permissions_block = False
        permissions_indent = -1
        block_scalar_indent: int | None = None

        for lineno, raw_line in enumerate(content.splitlines(), start=1):
            if not raw_line.strip():
                continue

            indent = len(raw_line) - len(raw_line.lstrip(" "))
            stripped = raw_line.strip()

            if block_scalar_indent is not None:
                if indent > block_scalar_indent:
                    continue
                block_scalar_indent = None

            if stripped.startswith("#"):
                continue

            clean = strip_yaml_inline_comment(raw_line)
            clean_stripped = clean.strip()
            if not clean_stripped:
                continue

            if indent == 0:
                in_top_permissions = False

            if in_permissions_block and indent <= permissions_indent:
                in_permissions_block = False

            if re.match(r"^permissions\s*:", clean_stripped):
                if indent == 0:
                    has_top_permissions = True
                    in_top_permissions = True
                in_permissions_block = True
                permissions_indent = indent
                after_colon = clean_stripped.split(":", 1)[1].strip()
                if after_colon == "write-all":
                    errors.append(
                        f"[gh-actions] Forbidden 'permissions: write-all' in {rel}:{lineno}"
                    )
                continue

            if in_permissions_block or in_top_permissions:
                if "write-all" in clean_stripped:
                    errors.append(
                        f"[gh-actions] Forbidden 'write-all' permission in {rel}:{lineno}"
                    )

            uses_match = YAML_USES_RE.match(clean)
            if uses_match:
                ref = uses_match.group(1)
                if not SHA_PIN_RE.search(ref):
                    errors.append(
                        f"[gh-actions] Unpinned 'uses:' reference in {rel}:{lineno}: {ref} "
                        "(must pin to 40-hex commit SHA)"
                    )

            if YAML_BLOCK_SCALAR_RE.search(raw_line):
                block_scalar_indent = indent

        if not has_top_permissions:
            errors.append(f"[gh-actions] Missing top-level 'permissions:' block in {rel}")

    return errors


def check_gitignore_and_specs(root: Path) -> list[str]:
    errors: list[str] = []
    gitignore = root / ".gitignore"
    if not gitignore.is_file():
        errors.append("[gitignore] Missing .gitignore")
    else:
        entries = {
            line.strip()
            for line in gitignore.read_text(encoding="utf-8").splitlines()
            if line.strip() and not line.strip().startswith("#")
        }
        for group in REQUIRED_GITIGNORE_GROUPS:
            if not any(pat in entries for pat in group):
                joined = " or ".join(f"'{p}'" for p in group)
                errors.append(f"[gitignore] Missing required ignore entry {joined} in .gitignore")

    tracked_files: list[str]
    if is_git_repo(root):
        res = run_git(root, "ls-files")
        if res.returncode != 0:
            errors.append(f"[gitignore] git ls-files failed: {res.stderr.strip()}")
            return errors
        tracked_files = [line for line in res.stdout.splitlines() if line.strip()]
    else:
        tracked_files = [
            p.relative_to(root).as_posix()
            for p in iter_repo_files(root)
        ]

    for rel_path in tracked_files:
        name_lower = Path(rel_path).name.lower()
        if name_lower == "spec.md" or fnmatch.fnmatch(name_lower, "*spec*.md"):
            errors.append(f"[gitignore] Tracked spec file is forbidden: {rel_path}")
        if rel_path == "wrangler.local.jsonc" or Path(rel_path).name == "wrangler.local.jsonc":
            errors.append(f"[gitignore] Tracked wrangler.local.jsonc is forbidden: {rel_path}")

    return errors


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


def check_sql_and_src_patterns(root: Path) -> list[str]:
    errors: list[str] = []
    scan_dirs = [root / "src", root / "migrations"]
    for base in scan_dirs:
        for path in iter_dir_files(base):
            rel = path.relative_to(root)
            text = path.read_text(encoding="utf-8", errors="ignore")

            for match in DATETIME_NOW_RE.finditer(text):
                lineno = text.count("\n", 0, match.start()) + 1
                errors.append(
                    f"[no-datetime-now] Forbidden datetime('now') in {rel}:{lineno}"
                )

            for match in INSERT_OR_REPLACE_RE.finditer(text):
                lineno = text.count("\n", 0, match.start()) + 1
                errors.append(
                    f"[no-insert-or-replace] Forbidden INSERT OR REPLACE in {rel}:{lineno}"
                )

            for match in WITHOUT_ROWID_RE.finditer(text):
                lineno = text.count("\n", 0, match.start()) + 1
                errors.append(
                    f"[no-without-rowid] Forbidden WITHOUT ROWID in {rel}:{lineno}"
                )
    return errors


def _check_access_lock_for_env(
    cfg: dict[str, Any], label: str, *, require_non_empty_access_vars: bool
) -> list[str]:
    errors: list[str] = []
    env_vars = cfg.get("vars") if isinstance(cfg.get("vars"), dict) else {}
    if str(env_vars.get("CF_ACCESS_ENABLED", "")).lower() == "true":
        if cfg.get("workers_dev") is not False:
            errors.append(
                f"[wrangler-access-lock] {label} CF_ACCESS_ENABLED='true' requires workers_dev: false"
            )
        if require_non_empty_access_vars:
            if not str(env_vars.get("CF_ACCESS_AUD", "")).strip():
                errors.append(
                    f"[wrangler-local-parity] {label}.vars.CF_ACCESS_AUD must be non-empty when CF_ACCESS_ENABLED='true'"
                )
            if not str(env_vars.get("CF_ACCESS_TEAM_DOMAIN", "")).strip():
                errors.append(
                    f"[wrangler-local-parity] {label}.vars.CF_ACCESS_TEAM_DOMAIN must be non-empty when CF_ACCESS_ENABLED='true'"
                )
    return errors


def check_wrangler_local_parity(root: Path, base_cfg: dict[str, Any]) -> list[str]:
    local_path = root / "wrangler.local.jsonc"
    if not local_path.is_file():
        return []

    errors: list[str] = []
    try:
        local_cfg = parse_wrangler_jsonc(local_path)
    except Exception:
        # Never print exception details that could include raw local config text.
        return ["[wrangler-local-parity] Failed to parse wrangler.local.jsonc (invalid JSONC syntax)"]

    try:
        base_top_keys = set(base_cfg.keys())
        local_top_keys = set(local_cfg.keys())
        disallowed_extra = sorted(local_top_keys - base_top_keys - LOCAL_WRANGLER_ALLOWED_EXTRA_KEYS)
        if disallowed_extra:
            errors.append(
                f"[wrangler-local-parity] Unexpected top-level keys in wrangler.local.jsonc: {', '.join(disallowed_extra)}"
            )

        # Access fail-closed checks on top-level and all envs (key paths only)
        errors.extend(
            _check_access_lock_for_env(local_cfg, "wrangler.local.jsonc", require_non_empty_access_vars=True)
        )
        local_envs = local_cfg.get("env") if isinstance(local_cfg.get("env"), dict) else {}
        for env_name, env_cfg in local_envs.items():
            if isinstance(env_cfg, dict):
                errors.extend(
                    _check_access_lock_for_env(
                        env_cfg,
                        f"wrangler.local.jsonc env.{env_name}",
                        require_non_empty_access_vars=True,
                    )
                )

        # Top-level vars keys parity
        base_vars = set((base_cfg.get("vars") or {}).keys()) if isinstance(base_cfg.get("vars"), dict) else set()
        local_vars = set((local_cfg.get("vars") or {}).keys()) if isinstance(local_cfg.get("vars"), dict) else set()
        if base_vars != local_vars:
            missing = sorted(base_vars - local_vars)
            extra = sorted(local_vars - base_vars)
            if missing:
                errors.append(
                    f"[wrangler-local-parity] wrangler.local.jsonc vars missing keys: {', '.join(missing)}"
                )
            if extra:
                errors.append(
                    f"[wrangler-local-parity] wrangler.local.jsonc vars has extra keys: {', '.join(extra)}"
                )

        local_staging = local_envs.get("staging")
        base_staging = (base_cfg.get("env") or {}).get("staging") if isinstance(base_cfg.get("env"), dict) else None
        if not isinstance(local_staging, dict):
            errors.append("[wrangler-local-parity] Missing env.staging in wrangler.local.jsonc")
            return errors

        if isinstance(base_staging, dict):
            stg_allowed_extra = LOCAL_WRANGLER_ALLOWED_EXTRA_KEYS
            stg_extra = sorted(set(local_staging.keys()) - set(base_staging.keys()) - stg_allowed_extra)
            if stg_extra:
                errors.append(
                    f"[wrangler-local-parity] Unexpected env.staging keys in wrangler.local.jsonc: {', '.join(stg_extra)}"
                )

        local_stg_vars = (
            set((local_staging.get("vars") or {}).keys())
            if isinstance(local_staging.get("vars"), dict)
            else set()
        )
        if base_vars != local_stg_vars:
            missing = sorted(base_vars - local_stg_vars)
            extra = sorted(local_stg_vars - base_vars)
            if missing:
                errors.append(
                    f"[wrangler-local-parity] wrangler.local.jsonc env.staging.vars missing keys: {', '.join(missing)}"
                )
            if extra:
                errors.append(
                    f"[wrangler-local-parity] wrangler.local.jsonc env.staging.vars has extra keys: {', '.join(extra)}"
                )

        # Binding names parity & D1 UUID distinctness (never print raw IDs)
        for section, name_key in (("d1_databases", "database_name"), ("vectorize", "index_name")):
            base_items = base_cfg.get(section) if isinstance(base_cfg.get(section), list) else []
            local_items = local_cfg.get(section) if isinstance(local_cfg.get(section), list) else []
            local_stg_items = local_staging.get(section) if isinstance(local_staging.get(section), list) else []

            base_bindings = sorted(str(i.get("binding", "")) for i in base_items if isinstance(i, dict))
            local_bindings = sorted(str(i.get("binding", "")) for i in local_items if isinstance(i, dict))
            local_stg_bindings = sorted(str(i.get("binding", "")) for i in local_stg_items if isinstance(i, dict))
            if base_bindings != local_bindings:
                errors.append(f"[wrangler-local-parity] wrangler.local.jsonc {section} bindings differ from wrangler.jsonc")
            if base_bindings != local_stg_bindings:
                errors.append(f"[wrangler-local-parity] wrangler.local.jsonc env.staging.{section} bindings differ from wrangler.jsonc")

            for idx, item in enumerate(local_stg_items):
                if isinstance(item, dict):
                    rname = str(item.get(name_key, ""))
                    if not rname.endswith("-staging"):
                        errors.append(
                            f"[wrangler-local-parity] wrangler.local.jsonc env.staging.{section}[{idx}].{name_key} must end with '-staging'"
                        )

        # AI, workflows, and queues parity in wrangler.local.jsonc (key paths only, never raw values)
        base_ai = base_cfg.get("ai", {}).get("binding") if isinstance(base_cfg.get("ai"), dict) else None
        local_ai = local_cfg.get("ai", {}).get("binding") if isinstance(local_cfg.get("ai"), dict) else None
        local_stg_ai = local_staging.get("ai", {}).get("binding") if isinstance(local_staging.get("ai"), dict) else None
        if base_ai != local_ai:
            errors.append("[wrangler-local-parity] wrangler.local.jsonc ai.binding differs from wrangler.jsonc")
        if base_ai != local_stg_ai:
            errors.append("[wrangler-local-parity] wrangler.local.jsonc env.staging.ai.binding differs from wrangler.jsonc")

        base_wf_bindings = sorted(
            str(w.get("binding", "")) for w in (base_cfg.get("workflows") or []) if isinstance(w, dict)
        )
        local_wf_bindings = sorted(
            str(w.get("binding", "")) for w in (local_cfg.get("workflows") or []) if isinstance(w, dict)
        )
        local_stg_wfs = local_staging.get("workflows") if isinstance(local_staging.get("workflows"), list) else []
        local_stg_wf_bindings = sorted(
            str(w.get("binding", "")) for w in local_stg_wfs if isinstance(w, dict)
        )
        if base_wf_bindings != local_wf_bindings:
            errors.append("[wrangler-local-parity] wrangler.local.jsonc workflows bindings differ from wrangler.jsonc")
        if base_wf_bindings != local_stg_wf_bindings:
            errors.append("[wrangler-local-parity] wrangler.local.jsonc env.staging.workflows bindings differ from wrangler.jsonc")
        for idx, wf in enumerate(local_stg_wfs):
            if isinstance(wf, dict) and not str(wf.get("name", "")).endswith("-staging"):
                errors.append(
                    f"[wrangler-local-parity] wrangler.local.jsonc env.staging.workflows[{idx}].name must end with '-staging'"
                )

        base_q = base_cfg.get("queues") if isinstance(base_cfg.get("queues"), dict) else {}
        local_q = local_cfg.get("queues") if isinstance(local_cfg.get("queues"), dict) else {}
        local_stg_q = local_staging.get("queues") if isinstance(local_staging.get("queues"), dict) else {}
        base_prod_b = sorted(str(p.get("binding", "")) for p in (base_q.get("producers") or []) if isinstance(p, dict))
        local_prod_b = sorted(str(p.get("binding", "")) for p in (local_q.get("producers") or []) if isinstance(p, dict))
        local_stg_prods = local_stg_q.get("producers") if isinstance(local_stg_q.get("producers"), list) else []
        local_stg_prod_b = sorted(str(p.get("binding", "")) for p in local_stg_prods if isinstance(p, dict))
        if base_prod_b != local_prod_b:
            errors.append("[wrangler-local-parity] wrangler.local.jsonc queues.producers bindings differ from wrangler.jsonc")
        if base_prod_b != local_stg_prod_b:
            errors.append("[wrangler-local-parity] wrangler.local.jsonc env.staging.queues.producers bindings differ from wrangler.jsonc")
        for idx, prod in enumerate(local_stg_prods):
            if isinstance(prod, dict) and not str(prod.get("queue", "")).endswith("-staging"):
                errors.append(
                    f"[wrangler-local-parity] wrangler.local.jsonc env.staging.queues.producers[{idx}].queue must end with '-staging'"
                )
        local_stg_cons = local_stg_q.get("consumers") if isinstance(local_stg_q.get("consumers"), list) else []
        for idx, cons in enumerate(local_stg_cons):
            if isinstance(cons, dict):
                if not str(cons.get("queue", "")).endswith("-staging"):
                    errors.append(
                        f"[wrangler-local-parity] wrangler.local.jsonc env.staging.queues.consumers[{idx}].queue must end with '-staging'"
                    )
                dlq_name = str(cons.get("dead_letter_queue", ""))
                if dlq_name and not dlq_name.endswith("-staging"):
                    errors.append(
                        f"[wrangler-local-parity] wrangler.local.jsonc env.staging.queues.consumers[{idx}].dead_letter_queue must end with '-staging'"
                    )

        top_d1_by_binding = {
            str(i.get("binding", "")): str(i.get("database_id", ""))
            for i in (local_cfg.get("d1_databases") or [])
            if isinstance(i, dict)
        }
        stg_d1_by_binding = {
            str(i.get("binding", "")): str(i.get("database_id", ""))
            for i in (local_staging.get("d1_databases") or [])
            if isinstance(i, dict)
        }
        for binding, top_id in sorted(top_d1_by_binding.items()):
            if not UUID_RE.match(top_id):
                errors.append(
                    f"[wrangler-local-parity] wrangler.local.jsonc d1_databases[{binding}].database_id must be a valid UUID"
                )
            stg_id = stg_d1_by_binding.get(binding, "")
            if not UUID_RE.match(stg_id):
                errors.append(
                    f"[wrangler-local-parity] wrangler.local.jsonc env.staging.d1_databases[{binding}].database_id must be a valid UUID"
                )
            elif stg_id.lower() == top_id.lower():
                errors.append(
                    f"[wrangler-local-parity] wrangler.local.jsonc env.staging.d1_databases[{binding}].database_id "
                    "must differ from top-level database_id"
                )
    except Exception:
        return ["[wrangler-local-parity] Unexpected structural error validating wrangler.local.jsonc"]

    return errors


def check_workflow_exports(root: Path, cfg: dict[str, Any]) -> list[str]:
    index_path = root / "src" / "index.ts"
    if not index_path.is_file():
        return []
    index_text = index_path.read_text(encoding="utf-8", errors="ignore")
    wfs = cfg.get("workflows") if isinstance(cfg.get("workflows"), list) else []
    errors: list[str] = []

    for wf in wfs:
        if not isinstance(wf, dict):
            continue
        cls = str(wf.get("class_name", "")).strip()
        if not cls:
            continue
        exported = bool(
            re.search(rf"\bexport\s+(?:class|const|function)\s+{re.escape(cls)}\b", index_text)
            or re.search(rf"\bexport\s*\{{[^}}]*\b{re.escape(cls)}\b[^}}]*\}}", index_text, re.DOTALL)
        )
        if not exported:
            errors.append(
                f"[workflow-exports] Workflow class_name '{cls}' declared in wrangler.jsonc is not exported from src/index.ts"
            )
    return errors


def check_wrangler_config(root: Path) -> list[str]:
    errors: list[str] = []
    wrangler_path = root / "wrangler.jsonc"
    try:
        cfg = parse_wrangler_jsonc(wrangler_path)
    except Exception as exc:
        return [f"[wrangler] Failed to parse wrangler.jsonc: {exc}"]

    # 1. Tracked wrangler.jsonc hygiene: forbidden keys & empty Access vars
    for key in FORBIDDEN_TRACKED_WRANGLER_TOP_KEYS:
        if key in cfg:
            errors.append(
                f"[wrangler-tracked-hygiene] Forbidden key '{key}' in tracked wrangler.jsonc "
                "(put real account/route config in gitignored wrangler.local.jsonc)"
            )

    top_vars = cfg.get("vars") if isinstance(cfg.get("vars"), dict) else {}
    for access_var in ("CF_ACCESS_AUD", "CF_ACCESS_TEAM_DOMAIN"):
        if str(top_vars.get(access_var, "")).strip():
            errors.append(
                f"[wrangler-tracked-hygiene] vars.{access_var} must be empty in tracked wrangler.jsonc"
            )

    # 2. Cloudflare Access workers_dev lock
    errors.extend(_check_access_lock_for_env(cfg, "Top-level", require_non_empty_access_vars=False))

    envs = cfg.get("env") if isinstance(cfg.get("env"), dict) else {}
    for env_name, env_cfg in envs.items():
        if not isinstance(env_cfg, dict):
            continue
        errors.extend(
            _check_access_lock_for_env(env_cfg, f"env.{env_name}", require_non_empty_access_vars=False)
        )

    # 3. env.staging binding-key, naming, tuning & hygiene parity
    staging = envs.get("staging")
    if not isinstance(staging, dict):
        errors.append("[wrangler-staging-parity] Missing env.staging object in wrangler.jsonc")
        return errors

    for key in FORBIDDEN_TRACKED_WRANGLER_STAGING_KEYS:
        if key in staging:
            errors.append(
                f"[wrangler-tracked-hygiene] Forbidden key 'env.staging.{key}' in tracked wrangler.jsonc"
            )

    stg_vars = staging.get("vars") if isinstance(staging.get("vars"), dict) else {}
    for access_var in ("CF_ACCESS_AUD", "CF_ACCESS_TEAM_DOMAIN"):
        if str(stg_vars.get(access_var, "")).strip():
            errors.append(
                f"[wrangler-tracked-hygiene] env.staging.vars.{access_var} must be empty in tracked wrangler.jsonc"
            )

    top_var_keys = set(top_vars.keys())
    stg_var_keys = set(stg_vars.keys())
    if top_var_keys != stg_var_keys:
        missing = sorted(top_var_keys - stg_var_keys)
        extra = sorted(stg_var_keys - top_var_keys)
        if missing:
            errors.append(
                f"[wrangler-staging-parity] env.staging.vars missing keys: {', '.join(missing)}"
            )
        if extra:
            errors.append(
                f"[wrangler-staging-parity] env.staging.vars has extra keys: {', '.join(extra)}"
            )

    for section, name_key in (("d1_databases", "database_name"), ("vectorize", "index_name")):
        top_items = cfg.get(section) if isinstance(cfg.get(section), list) else []
        stg_items = staging.get(section) if isinstance(staging.get(section), list) else []
        top_by_binding = {
            str(item.get("binding", "")): item for item in top_items if isinstance(item, dict)
        }
        stg_by_binding = {
            str(item.get("binding", "")): item for item in stg_items if isinstance(item, dict)
        }
        top_bindings = sorted(top_by_binding.keys())
        stg_bindings = sorted(stg_by_binding.keys())
        if not top_bindings:
            errors.append(f"[wrangler-staging-parity] Top-level {section} has no bindings")
        if top_bindings != stg_bindings:
            errors.append(
                f"[wrangler-staging-parity] {section} binding mismatch: top={top_bindings} staging={stg_bindings}"
            )
        else:
            for binding in top_bindings:
                top_item = top_by_binding[binding]
                stg_item = stg_by_binding[binding]
                top_name = str(top_item.get(name_key, ""))
                stg_name = str(stg_item.get(name_key, ""))
                expected_stg_name = f"{top_name}-staging"
                if not stg_name.endswith("-staging") or stg_name != expected_stg_name:
                    errors.append(
                        f"[wrangler-staging-parity] env.staging.{section}['{binding}'].{name_key} "
                        f"must be '{expected_stg_name}', got '{stg_name}'"
                    )
                if section == "d1_databases":
                    for env_label, item in (("d1_databases", top_item), ("env.staging.d1_databases", stg_item)):
                        if "preview_database_id" in item:
                            errors.append(
                                f"[wrangler-tracked-hygiene] Forbidden 'preview_database_id' in {env_label}['{binding}']"
                            )
                        db_id = str(item.get("database_id", ""))
                        if not PLACEHOLDER_D1_ID_RE.match(db_id):
                            errors.append(
                                f"[wrangler-tracked-hygiene] {env_label}['{binding}'].database_id must use "
                                "<REPLACE_WITH_*> placeholder in tracked wrangler.jsonc"
                            )

    top_ai = cfg.get("ai", {}).get("binding") if isinstance(cfg.get("ai"), dict) else None
    stg_ai = staging.get("ai", {}).get("binding") if isinstance(staging.get("ai"), dict) else None
    if not top_ai or top_ai != stg_ai:
        errors.append(
            f"[wrangler-staging-parity] ai.binding mismatch: top={top_ai!r} staging={stg_ai!r}"
        )

    top_wfs = cfg.get("workflows") if isinstance(cfg.get("workflows"), list) else []
    stg_wfs = staging.get("workflows") if isinstance(staging.get("workflows"), list) else []
    top_wf_map = {
        str(w.get("binding", "")): (str(w.get("name", "")), str(w.get("class_name", "")))
        for w in top_wfs
        if isinstance(w, dict)
    }
    stg_wf_map = {
        str(w.get("binding", "")): (str(w.get("name", "")), str(w.get("class_name", "")))
        for w in stg_wfs
        if isinstance(w, dict)
    }
    if not top_wf_map:
        errors.append("[wrangler-staging-parity] Top-level workflows has no bindings")
    if set(top_wf_map.keys()) != set(stg_wf_map.keys()):
        errors.append(
            f"[wrangler-staging-parity] workflows binding mismatch: "
            f"top={sorted(top_wf_map.keys())} staging={sorted(stg_wf_map.keys())}"
        )
    else:
        for binding, (top_name, top_class) in sorted(top_wf_map.items()):
            stg_name, stg_class = stg_wf_map[binding]
            if top_class != stg_class:
                errors.append(
                    f"[wrangler-staging-parity] Workflow '{binding}' class_name mismatch: "
                    f"top={top_class!r} staging={stg_class!r}"
                )
            expected_stg_name = f"{top_name}-staging"
            if not stg_name.endswith("-staging") or stg_name != expected_stg_name:
                errors.append(
                    f"[wrangler-staging-parity] Staging workflow '{binding}' name must be "
                    f"'{expected_stg_name}', got '{stg_name}'"
                )

    # 4. Queues & triggers parity (including consumer tuning keys)
    top_queues = cfg.get("queues") if isinstance(cfg.get("queues"), dict) else {}
    stg_queues = staging.get("queues") if isinstance(staging.get("queues"), dict) else {}
    top_producers = {
        str(p.get("binding", "")): str(p.get("queue", ""))
        for p in (top_queues.get("producers") or [])
        if isinstance(p, dict)
    }
    stg_producers = {
        str(p.get("binding", "")): str(p.get("queue", ""))
        for p in (stg_queues.get("producers") or [])
        if isinstance(p, dict)
    }
    if set(top_producers.keys()) != set(stg_producers.keys()):
        errors.append(
            f"[wrangler-staging-parity] queues.producers binding mismatch: "
            f"top={sorted(top_producers.keys())} staging={sorted(stg_producers.keys())}"
        )
    else:
        for binding, top_q in sorted(top_producers.items()):
            expected_stg_q = f"{top_q}-staging"
            if stg_producers[binding] != expected_stg_q:
                errors.append(
                    f"[wrangler-staging-parity] Staging queue producer '{binding}' must target "
                    f"'{expected_stg_q}', got '{stg_producers[binding]}'"
                )

    top_consumers = {
        str(c.get("queue", "")): c
        for c in (top_queues.get("consumers") or [])
        if isinstance(c, dict)
    }
    stg_consumers = {
        str(c.get("queue", "")): c
        for c in (stg_queues.get("consumers") or [])
        if isinstance(c, dict)
    }
    for top_q, top_c in sorted(top_consumers.items()):
        expected_stg_q = f"{top_q}-staging"
        if expected_stg_q not in stg_consumers:
            errors.append(
                f"[wrangler-staging-parity] Missing staging queue consumer for '{expected_stg_q}'"
            )
            continue
        stg_c = stg_consumers[expected_stg_q]
        top_dlq = str(top_c.get("dead_letter_queue", ""))
        stg_dlq = str(stg_c.get("dead_letter_queue", ""))
        if top_dlq:
            expected_stg_dlq = f"{top_dlq}-staging"
            if stg_dlq != expected_stg_dlq:
                errors.append(
                    f"[wrangler-staging-parity] Staging consumer '{expected_stg_q}' DLQ must be "
                    f"'{expected_stg_dlq}', got '{stg_dlq}'"
                )
        for tune_key in QUEUE_CONSUMER_TUNING_KEYS:
            if top_c.get(tune_key) != stg_c.get(tune_key):
                errors.append(
                    f"[wrangler-staging-parity] Queue consumer '{expected_stg_q}' tuning key "
                    f"'{tune_key}' mismatch: top={top_c.get(tune_key)!r} staging={stg_c.get(tune_key)!r}"
                )

    top_crons = (
        cfg.get("triggers", {}).get("crons", [])
        if isinstance(cfg.get("triggers"), dict)
        else []
    )
    stg_crons = (
        staging.get("triggers", {}).get("crons", [])
        if isinstance(staging.get("triggers"), dict)
        else []
    )
    if top_crons != stg_crons:
        errors.append(
            f"[wrangler-staging-parity] triggers.crons mismatch: top={top_crons} staging={stg_crons}"
        )

    errors.extend(check_workflow_exports(root, cfg))
    errors.extend(check_wrangler_local_parity(root, cfg))
    return errors


# ---------------------------------------------------------------------------
# Static D1 tenant_id scoping check (S10.1b)
# ---------------------------------------------------------------------------


def _strip_sql_comments(sql: str) -> str:
    out: list[str] = []
    i = 0
    n = len(sql)
    in_sq = False
    while i < n:
        ch = sql[i]
        if in_sq:
            out.append(ch)
            if ch == "'" and i + 1 < n and sql[i + 1] == "'":
                out.append("'")
                i += 2
                continue
            if ch == "'":
                in_sq = False
            i += 1
            continue
        if ch == "'":
            in_sq = True
            out.append(ch)
            i += 1
        elif ch == "-" and i + 1 < n and sql[i + 1] == "-":
            i += 2
            while i < n and sql[i] != "\n":
                i += 1
            out.append(" ")
        elif ch == "/" and i + 1 < n and sql[i + 1] == "*":
            i += 2
            while i + 1 < n and not (sql[i] == "*" and sql[i + 1] == "/"):
                i += 1
            i += 2
            out.append(" ")
        else:
            out.append(ch)
            i += 1
    return "".join(out)


def normalize_sql(sql: str) -> str:
    cleaned = _strip_sql_comments(sql)
    return re.sub(r"\s+", " ", cleaned).strip()


def sql_sha256(sql: str) -> str:
    return hashlib.sha256(normalize_sql(sql).encode("utf-8")).hexdigest()


def load_tenant_allowlist(root: Path) -> tuple[set[str], list[str]]:
    allow_path = root / "scripts" / "tenant-global-allowlist.txt"
    if not allow_path.is_file():
        return (set(), [])
    hashes: set[str] = set()
    errors: list[str] = []
    for lineno, raw_line in enumerate(
        allow_path.read_text(encoding="utf-8").splitlines(), start=1
    ):
        line = raw_line.split("#", 1)[0].strip()
        if not line:
            continue
        if not re.fullmatch(r"[0-9a-f]{64}", line):
            errors.append(
                f"[tenant-scope] Malformed hash in scripts/tenant-global-allowlist.txt:{lineno} "
                "(expected 64-hex sha256(normalized_sql))"
            )
            continue
        hashes.add(line)
    return (hashes, errors)


def _extract_balanced_call_arg(text: str, open_paren_idx: int) -> str | None:
    depth = 0
    i = open_paren_idx
    n = len(text)
    in_str: str | None = None
    while i < n:
        ch = text[i]
        if in_str:
            if ch == "\\" and i + 1 < n:
                i += 2
                continue
            if ch == in_str:
                in_str = None
            i += 1
            continue
        if ch in ("'", '"', "`"):
            in_str = ch
        elif ch == "(":
            depth += 1
        elif ch == ")":
            depth -= 1
            if depth == 0:
                return text[open_paren_idx + 1 : i].strip().rstrip(",").strip()
        i += 1
    return None


def _extract_single_string_literal(expr: str) -> str | None:
    """Return inner contents if expr is a single unbroken JS/TS string or template literal."""
    s = expr.strip()
    if len(s) < 2 or s[0] not in ("'", '"', "`") or s[-1] != s[0]:
        return None
    quote = s[0]
    i = 1
    n = len(s)
    while i < n:
        ch = s[i]
        if ch == "\\" and i + 1 < n:
            i += 2
            continue
        if quote == "`" and ch == "$" and i + 1 < n and s[i + 1] == "{":
            depth = 1
            i += 2
            inner_str: str | None = None
            while i < n and depth > 0:
                c2 = s[i]
                if inner_str:
                    if c2 == "\\" and i + 1 < n:
                        i += 2
                        continue
                    if c2 == inner_str:
                        inner_str = None
                else:
                    if c2 in ("'", '"', "`"):
                        inner_str = c2
                    elif c2 == "{":
                        depth += 1
                    elif c2 == "}":
                        depth -= 1
                i += 1
            if depth != 0:
                return None
            continue
        if ch == quote:
            return s[1:-1] if i == n - 1 else None
        i += 1
    return None


def _extract_balanced_bracket_content(text: str, open_bracket_idx: int) -> str | None:
    depth = 0
    i = open_bracket_idx
    n = len(text)
    in_str: str | None = None
    while i < n:
        ch = text[i]
        if in_str:
            if ch == "\\" and i + 1 < n:
                i += 2
                continue
            if ch == in_str:
                in_str = None
            i += 1
            continue
        if ch in ("'", '"', "`"):
            in_str = ch
        elif ch == "[":
            depth += 1
        elif ch == "]":
            depth -= 1
            if depth == 0:
                return text[open_bracket_idx + 1 : i]
        i += 1
    return None


def _split_js_array_elements(arr_body: str) -> list[str]:
    elems: list[str] = []
    depth = 0
    in_str: str | None = None
    start = 0
    i = 0
    n = len(arr_body)
    while i < n:
        ch = arr_body[i]
        if in_str:
            if ch == "\\" and i + 1 < n:
                i += 2
                continue
            if ch == in_str:
                in_str = None
            i += 1
            continue
        if ch in ("'", '"', "`"):
            in_str = ch
        elif ch in ("(", "[", "{"):
            depth += 1
        elif ch in (")", "]", "}"):
            depth = max(0, depth - 1)
        elif ch == "," and depth == 0:
            elem = arr_body[start:i].strip()
            if elem:
                elems.append(elem)
            start = i + 1
        i += 1
    tail = arr_body[start:].strip()
    if tail:
        elems.append(tail)
    return elems


def _verified_conditions_builders(text: str, clean_sql: str, before_pos: int) -> set[str]:
    """Return variable names interpolated as `${arr.join(" AND ")}` whose array literal has a valid tenant_id predicate."""
    verified: set[str] = set()
    prefix = text[:before_pos]
    for cond_m in re.finditer(
        r"\$\{\s*([A-Za-z_][A-Za-z0-9_]*)\.join\(\s*['\"]\s*AND\s*['\"]\s*\)\s*\}",
        clean_sql,
    ):
        arr_name = cond_m.group(1)
        if arr_name in verified:
            continue
        arr_matches = list(
            re.finditer(
                rf"\b(?:const|let)\s+{re.escape(arr_name)}(?:\s*:\s*[^=]+)?\s*=\s*\[",
                prefix,
            )
        )
        if not arr_matches:
            continue
        open_idx = arr_matches[-1].end() - 1
        arr_body = _extract_balanced_bracket_content(prefix, open_idx)
        if arr_body is None:
            continue
        for elem in _split_js_array_elements(arr_body):
            lit = _extract_single_string_literal(elem)
            if lit is None:
                continue
            elem_sql = _strip_sql_comments(lit).strip()
            elem_sql = re.sub(
                r"\b(IN|VALUES)\s*\(\s*\$\{[^}]+\}\s*\)",
                r"\1 (?)",
                elem_sql,
                flags=re.IGNORECASE,
            )
            ok, _ = _has_valid_tenant_predicate(elem_sql)
            if ok:
                verified.add(arr_name)
                break
    return verified


def _resolve_local_const_sql(text: str, var_name: str, before_pos: int) -> tuple[str | None, int]:
    """Resolve `const <var_name> = \`...\`` before call site. Returns (raw_sql, decl_pos)."""
    prefix = text[:before_pos]
    assign_re = re.compile(rf"\b(?:const|let)\s+{re.escape(var_name)}\s*=\s*([`\"'])")
    matches = list(assign_re.finditer(prefix))
    if not matches:
        return (None, before_pos)
    m = matches[-1]
    quote = m.group(1)
    start = m.end()
    i = start
    n = len(prefix)
    while i < n:
        ch = prefix[i]
        if ch == "\\" and i + 1 < n:
            i += 2
            continue
        if quote == "`" and ch == "$" and i + 1 < n and prefix[i + 1] == "{":
            depth = 1
            i += 2
            inner_str: str | None = None
            while i < n and depth > 0:
                c2 = prefix[i]
                if inner_str:
                    if c2 == "\\" and i + 1 < n:
                        i += 2
                        continue
                    if c2 == inner_str:
                        inner_str = None
                else:
                    if c2 in ("'", '"', "`"):
                        inner_str = c2
                    elif c2 == "{":
                        depth += 1
                    elif c2 == "}":
                        depth -= 1
                i += 1
            continue
        if ch == quote:
            # Verify no trailing concatenation (`+ ...`) before statement boundary
            tail_ws = i + 1
            while tail_ws < n and prefix[tail_ws] in (" ", "\t", "\r", "\n"):
                tail_ws += 1
            if tail_ws < n and prefix[tail_ws] == "+":
                return (None, m.start())
            return (prefix[start:i], m.start())
        i += 1
    return (None, before_pos)


def _split_top_level_char(expr: str, sep: str) -> list[str]:
    """Split SQL expression by a single top-level separator character (outside parens and quotes)."""
    parts: list[str] = []
    depth = 0
    in_sq = False
    in_dq = False
    i = 0
    n = len(expr)
    start = 0
    while i < n:
        ch = expr[i]
        if in_sq:
            if ch == "'" and i + 1 < n and expr[i + 1] == "'":
                i += 2
                continue
            if ch == "'":
                in_sq = False
            i += 1
            continue
        if in_dq:
            if ch == '"' and i + 1 < n and expr[i + 1] == '"':
                i += 2
                continue
            if ch == '"':
                in_dq = False
            i += 1
            continue
        if ch == "'":
            in_sq = True
        elif ch == '"':
            in_dq = True
        elif ch == "(":
            depth += 1
        elif ch == ")":
            depth = max(0, depth - 1)
        elif depth == 0 and ch == sep:
            parts.append(expr[start:i].strip())
            start = i + 1
        i += 1
    parts.append(expr[start:].strip())
    return parts


def _split_top_level_set_ops(expr: str) -> list[str]:
    """Split SQL expression on top-level UNION / UNION ALL / EXCEPT / INTERSECT."""
    parts: list[str] = []
    depth = 0
    in_sq = False
    i = 0
    n = len(expr)
    start = 0
    while i < n:
        ch = expr[i]
        if in_sq:
            if ch == "'" and i + 1 < n and expr[i + 1] == "'":
                i += 2
                continue
            if ch == "'":
                in_sq = False
            i += 1
            continue
        if ch == "'":
            in_sq = True
            i += 1
            continue
        if ch == "(":
            depth += 1
        elif ch == ")":
            depth = max(0, depth - 1)
        elif depth == 0 and (i == 0 or not (expr[i - 1].isalnum() or expr[i - 1] == "_")):
            m_op = re.match(r"(?:UNION(?:\s+ALL)?|EXCEPT|INTERSECT)\b", expr[i:], re.IGNORECASE)
            if m_op:
                parts.append(expr[start:i].strip())
                i += m_op.end()
                start = i
                continue
        i += 1
    parts.append(expr[start:].strip())
    return parts


def _normalize_sql_table_ident(raw: str) -> str:
    """Normalize optional schema prefix (main./temp.) and SQL quotes around a table identifier."""
    tok = raw.strip()
    if "." in tok:
        tok = tok.rsplit(".", 1)[-1].strip()
    if len(tok) >= 2 and (
        (tok[0] == '"' and tok[-1] == '"')
        or (tok[0] == "`" and tok[-1] == "`")
        or (tok[0] == "[" and tok[-1] == "]")
    ):
        tok = tok[1:-1]
    return tok.lower()


def _split_top_level(expr: str, keyword: str) -> list[str]:
    """Split SQL expression by a top-level keyword (outside parens and single quotes)."""
    parts: list[str] = []
    depth = 0
    in_sq = False
    i = 0
    n = len(expr)
    kw_len = len(keyword)
    start = 0
    while i < n:
        ch = expr[i]
        if in_sq:
            if ch == "'" and i + 1 < n and expr[i + 1] == "'":
                i += 2
                continue
            if ch == "'":
                in_sq = False
            i += 1
            continue
        if ch == "'":
            in_sq = True
            i += 1
            continue
        if ch == "(":
            depth += 1
        elif ch == ")":
            depth = max(0, depth - 1)
        elif depth == 0:
            if (
                expr[i : i + kw_len].upper() == keyword.upper()
                and (i == 0 or not (expr[i - 1].isalnum() or expr[i - 1] == "_"))
                and (i + kw_len == n or not (expr[i + kw_len].isalnum() or expr[i + kw_len] == "_"))
            ):
                parts.append(expr[start:i].strip())
                start = i + kw_len
                i += kw_len
                continue
        i += 1
    parts.append(expr[start:].strip())
    return parts


def _has_valid_tenant_predicate(clause: str) -> tuple[bool, str | None]:
    """Verify a WHERE/ON clause has a top-level AND-ed tenant_id predicate without OR bypass or tautology."""
    if re.search(
        r"\b(?:[a-z_][a-z0-9_]*\.)?tenant_id\s*=\s*(?:[a-z_][a-z0-9_]*\.)?tenant_id\b",
        clause,
        re.IGNORECASE,
    ):
        # Allow cross-alias JOIN equality (e.g. c.tenant_id = e.tenant_id) ONLY if aliases differ
        for tm in re.finditer(
            r"\b([a-z_][a-z0-9_]*\.)?tenant_id\s*=\s*([a-z_][a-z0-9_]*\.)?tenant_id\b",
            clause,
            re.IGNORECASE,
        ):
            lhs, rhs = (tm.group(1) or "").lower(), (tm.group(2) or "").lower()
            if lhs == rhs:
                return (False, "tautology tenant_id = tenant_id is forbidden")

    # Split top-level OR: EVERY OR branch must be tenant-scoped (prevents `WHERE tenant_id = ? OR uuid = ?`)
    or_branches = _split_top_level(clause, "OR")
    if len(or_branches) > 1:
        for branch in or_branches:
            ok, reason = _has_valid_tenant_predicate(branch)
            if not ok:
                return (False, reason or "ungrouped top-level OR bypasses tenant_id predicate")
        return (True, None)

    and_terms = _split_top_level(clause, "AND")
    last_reason: str | None = None
    for term in and_terms:
        orig = term.strip()
        if re.match(r"^NOT\b", orig, re.IGNORECASE):
            continue

        t = orig
        unwrapped = False
        while t.startswith("(") and t.endswith(")"):
            depth = 0
            wraps_all = True
            for idx, ch in enumerate(t):
                if ch == "(":
                    depth += 1
                elif ch == ")":
                    depth -= 1
                    if depth == 0 and idx < len(t) - 1:
                        wraps_all = False
                        break
            if wraps_all:
                t = t[1:-1].strip()
                unwrapped = True
            else:
                break

        if unwrapped:
            ok, reason = _has_valid_tenant_predicate(t)
            if ok:
                return (True, None)
            if reason:
                if "tautology" in reason:
                    return (False, reason)
                last_reason = reason
            continue

        if re.fullmatch(r"\$\{\s*scope\.clause\s*\}", t):
            return (True, None)
        if re.fullmatch(
            r"(?:[a-z_][a-z0-9_]*\.)?tenant_id\s*(?:=\s*(?:\?(?:\s*\$\{\s*[A-Za-z0-9_]*groupClause\s*\})?|'[^']+')|IN\s*\(\s*\?(?:\s*,\s*\?)*\s*\))",
            t,
            re.IGNORECASE,
        ):
            return (True, None)

    return (False, last_reason)


def _extract_parenthesized_subqueries(sql: str) -> tuple[str, list[str]]:
    """Extract parenthesized (SELECT ...) / (WITH ...) subqueries and replace with placeholder."""
    subqueries: list[str] = []
    out: list[str] = []
    i = 0
    n = len(sql)
    in_sq = False
    while i < n:
        ch = sql[i]
        if in_sq:
            out.append(ch)
            if ch == "'" and i + 1 < n and sql[i + 1] == "'":
                out.append("'")
                i += 2
                continue
            if ch == "'":
                in_sq = False
            i += 1
            continue
        if ch == "'":
            in_sq = True
            out.append(ch)
            i += 1
            continue
        if ch == "(":
            # Look ahead past whitespace for SELECT or WITH
            j = i + 1
            while j < n and sql[j].isspace():
                j += 1
            if re.match(r"(?:SELECT|WITH)\b", sql[j:], re.IGNORECASE):
                depth = 1
                k = i + 1
                inner_sq = False
                while k < n and depth > 0:
                    c2 = sql[k]
                    if inner_sq:
                        if c2 == "'" and k + 1 < n and sql[k + 1] == "'":
                            k += 2
                            continue
                        if c2 == "'":
                            inner_sq = False
                    else:
                        if c2 == "'":
                            inner_sq = True
                        elif c2 == "(":
                            depth += 1
                        elif c2 == ")":
                            depth -= 1
                    k += 1
                inner = sql[i + 1 : k - 1].strip()
                subqueries.append(inner)
                out.append("(__SUBQUERY__)")
                i = k
                continue
        out.append(ch)
        i += 1
    return ("".join(out), subqueries)


SQL_TABLE_IDENT_PAT = r"""(?:(?:["`[]?[a-zA-Z_][a-zA-Z0-9_]*["`\]]?\s*\.\s*)?(?:"[a-zA-Z_][a-zA-Z0-9_]*"|`[a-zA-Z_][a-zA-Z0-9_]*`|\[[a-zA-Z_][a-zA-Z0-9_]*\]|[a-zA-Z_][a-zA-Z0-9_]*))"""


def _analyze_sql_unit(
    sql: str,
    cte_names: set[str],
    verified_builders: set[str],
) -> list[str]:
    """Validate one or more semicolon-separated SQL statements/subqueries recursively."""
    errors: list[str] = []

    # 0. Split multi-statement SQL on top-level semicolons so trailing statements cannot bypass checks
    stmts = [s for s in _split_top_level_char(sql, ";") if s]
    if len(stmts) > 1:
        for stmt in stmts:
            errors.extend(_analyze_sql_unit(stmt, cte_names, verified_builders))
        return errors
    if not stmts:
        return errors
    sql = stmts[0]

    # 1. Normalize ${...} inside IN (...) or VALUES (...) lists to `?`
    norm = re.sub(
        r"\b(IN|VALUES)\s*\(\s*\$\{[^}]+\}\s*\)",
        r"\1 (?)",
        sql,
        flags=re.IGNORECASE,
    )

    # 2. Flag dynamic table/identifier interpolation after FROM/JOIN/UPDATE/INTO (including quoted/schema-prefixed)
    dyn_tbl = re.search(
        r"""\b(FROM|JOIN|UPDATE|INTO)\s+(?:["`[]?[a-zA-Z_][a-zA-Z0-9_]*["`\]]?\s*\.\s*)?["`[]?\$\{[^}]+\}""",
        norm,
        re.IGNORECASE,
    )
    if dyn_tbl:
        return [f"non-literal table/identifier in SQL ({dyn_tbl.group(0)})"]

    # 3. Handle WITH [RECURSIVE] cte AS (...)
    local_ctes = set(cte_names)
    body = norm.strip()
    if re.match(r"^WITH\b", body, re.IGNORECASE):
        pos = re.match(r"^WITH(?:\s+RECURSIVE)?\s+", body, re.IGNORECASE).end()  # type: ignore[union-attr]
        while pos < len(body):
            m_cte = re.match(r"([a-zA-Z_][a-zA-Z0-9_]*)\s*(?:\([^)]*\))?\s+AS\s*\(", body[pos:], re.IGNORECASE)
            if not m_cte:
                break
            cte_name = m_cte.group(1).lower()
            local_ctes.add(cte_name)
            open_idx = pos + m_cte.end() - 1
            depth = 1
            k = open_idx + 1
            in_sq = False
            while k < len(body) and depth > 0:
                c2 = body[k]
                if in_sq:
                    if c2 == "'" and k + 1 < len(body) and body[k + 1] == "'":
                        k += 2
                        continue
                    if c2 == "'":
                        in_sq = False
                else:
                    if c2 == "'":
                        in_sq = True
                    elif c2 == "(":
                        depth += 1
                    elif c2 == ")":
                        depth -= 1
                k += 1
            cte_sql = body[open_idx + 1 : k - 1].strip()
            errors.extend(_analyze_sql_unit(cte_sql, local_ctes, verified_builders))
            pos = k
            while pos < len(body) and body[pos].isspace():
                pos += 1
            if pos < len(body) and body[pos] == ",":
                pos += 1
                while pos < len(body) and body[pos].isspace():
                    pos += 1
            else:
                break
        body = body[pos:].strip()

    # 4. Handle UNION / UNION ALL / EXCEPT / INTERSECT branches separately
    set_parts = _split_top_level_set_ops(body)
    if len(set_parts) > 1:
        for part in set_parts:
            errors.extend(_analyze_sql_unit(part, local_ctes, verified_builders))
        return errors

    # 5. Extract parenthesized subqueries BEFORE stripping SELECT projection lists
    stripped_subs, subqueries = _extract_parenthesized_subqueries(body)
    for sub in subqueries:
        errors.extend(_analyze_sql_unit(sub, local_ctes, verified_builders))

    # 6. Plain INSERT ... VALUES (...) without SELECT does not need a WHERE tenant_id clause
    if re.match(r"^INSERT\b", stripped_subs, re.IGNORECASE):
        m_ins_sel = re.search(r"\bSELECT\b", stripped_subs, re.IGNORECASE)
        if not m_ins_sel:
            return errors
        stripped_subs = stripped_subs[m_ins_sel.start() :]

    # 7. Strip SELECT projection list (between SELECT and first top-level FROM)
    scan_target = stripped_subs
    if re.match(r"^SELECT\b", scan_target, re.IGNORECASE):
        from_parts = _split_top_level(scan_target, "FROM")
        if len(from_parts) < 2:
            return errors
        scan_target = "FROM " + " FROM ".join(from_parts[1:])

    # 8. Collect referenced tenant-owned and FTS5 tables (including quoted, schema-prefixed, and comma joins)
    tables: list[str] = []
    for tm in re.finditer(rf"\b(?:FROM|JOIN|UPDATE)\s+({SQL_TABLE_IDENT_PAT})", scan_target, re.IGNORECASE):
        tname = _normalize_sql_table_ident(tm.group(1))
        if tname in local_ctes or tname == "__subquery__":
            continue
        if tname in ALL_SCOPED_TABLES:
            tables.append(tname)

    # Also inspect comma-separated FROM table lists (`FROM tenants t, episodes e`)
    for fm in re.finditer(
        r"\bFROM\s+(.*?)(?=\b(?:WHERE|JOIN|INNER|LEFT|RIGHT|FULL|CROSS|NATURAL|GROUP\s+BY|ORDER\s+BY|LIMIT|HAVING|ON\s+CONFLICT|SET|VALUES)\b|$)",
        scan_target,
        re.IGNORECASE | re.DOTALL,
    ):
        from_items = _split_top_level_char(fm.group(1), ",")
        for item in from_items:
            if re.match(r"""^(?:["`[]?[a-zA-Z_][a-zA-Z0-9_]*["`\]]?\s*\.\s*)?["`[]?\$\{[^}]+\}""", item):
                return [f"non-literal table/identifier in SQL (FROM ..., {item})"]
            m_item = re.match(rf"^({SQL_TABLE_IDENT_PAT})", item)
            if not m_item:
                continue
            tname = _normalize_sql_table_ident(m_item.group(1))
            if tname in local_ctes or tname == "__subquery__":
                continue
            if tname in ALL_SCOPED_TABLES and tname not in tables:
                tables.append(tname)

    if not tables:
        return errors

    # 9. Extract WHERE predicate text (stop at GROUP BY / ORDER BY / LIMIT / HAVING / ON CONFLICT)
    where_parts = _split_top_level(scan_target, "WHERE")
    if len(where_parts) < 2:
        errors.append(f"missing tenant_id predicate for table(s) {', '.join(sorted(set(tables)))}")
        return errors

    where_tail = re.split(
        r"\b(?:GROUP\s+BY|ORDER\s+BY|LIMIT|HAVING|ON\s+CONFLICT)\b",
        where_parts[1],
        maxsplit=1,
        flags=re.IGNORECASE,
    )[0].strip()

    # Substitute ONLY `${<verifiedName>.join(" AND ")}` for verified local conditions builders
    if verified_builders:
        def _replace_verified_builder(match: re.Match[str]) -> str:
            return "tenant_id = ?" if match.group(1) in verified_builders else match.group(0)

        where_tail = re.sub(
            r"\$\{\s*([A-Za-z_][A-Za-z0-9_]*)\.join\(\s*['\"]\s*AND\s*['\"]\s*\)\s*\}",
            _replace_verified_builder,
            where_tail,
        )

    ok, reason = _has_valid_tenant_predicate(where_tail)
    if not ok:
        errors.append(reason or f"missing tenant_id predicate for table(s) {', '.join(sorted(set(tables)))}")

    return errors


def check_static_tenant_scoping(root: Path) -> list[str]:
    src_dir = root / "src"
    if not src_dir.is_dir():
        return []

    allowlist, errors = load_tenant_allowlist(root)
    used_allowlist: set[str] = set()

    call_re = re.compile(r"([A-Za-z0-9_.\])]+)\s*\.\s*(prepare|exec)\s*\(")

    for path in iter_dir_files(src_dir):
        if path.suffix not in {".ts", ".tsx", ".js", ".mjs"}:
            continue
        rel = path.relative_to(root).as_posix()
        text = path.read_text(encoding="utf-8", errors="ignore")

        for m in call_re.finditer(text):
            receiver = m.group(1)
            method = m.group(2)
            open_paren = m.end() - 1
            arg = _extract_balanced_call_arg(text, open_paren)
            if arg is None:
                continue
            lineno = text.count("\n", 0, m.start()) + 1

            raw_sql: str | None = _extract_single_string_literal(arg)
            decl_pos = m.start()
            if raw_sql is None and re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", arg):
                raw_sql, decl_pos = _resolve_local_const_sql(text, arg, m.start())

            # Distinguish D1 `.exec(sql)` from `RegExp.exec(str)` after resolving local const SQL
            if method == "exec":
                recv_lower = receiver.lower()
                is_db_recv = (
                    recv_lower.endswith("db")
                    or recv_lower.endswith(".db")
                    or recv_lower in {"d1", "database"}
                    or recv_lower.endswith(".d1")
                    or recv_lower.endswith(".database")
                )
                sql_probe = raw_sql if raw_sql is not None else arg
                is_sql_arg = bool(
                    re.search(r"\b(?:SELECT|UPDATE|DELETE|INSERT|WITH)\b", sql_probe, re.IGNORECASE)
                )
                if not (is_db_recv or is_sql_arg):
                    continue

            if raw_sql is None:
                # Non-literal dynamic SQL call
                expr_hash = sql_sha256(f"{method}:{arg}")
                if expr_hash in allowlist:
                    used_allowlist.add(expr_hash)
                    continue
                errors.append(
                    f"[tenant-scope] Non-literal .{method}({arg}) in {rel}:{lineno} "
                    f"(hash={expr_hash})"
                )
                continue

            digest = sql_sha256(raw_sql)
            if digest in allowlist:
                used_allowlist.add(digest)
                continue

            clean_sql = _strip_sql_comments(raw_sql)
            verified_builders = _verified_conditions_builders(text, clean_sql, decl_pos)
            sql_errors = _analyze_sql_unit(clean_sql, set(), verified_builders)
            for se in sql_errors:
                errors.append(
                    f"[tenant-scope] {rel}:{lineno}: {se} (sha256={digest})"
                )

    stale = sorted(allowlist - used_allowlist)
    for h in stale:
        errors.append(
            f"[tenant-scope] Stale unused entry in scripts/tenant-global-allowlist.txt: {h}"
        )

    return errors


# ---------------------------------------------------------------------------
# Doc & MCP parity, diff-only em-dash, and npm run <script> parity (S10.1b)
# ---------------------------------------------------------------------------


def check_doc_and_mcp_parity(root: Path) -> list[str]:
    errors: list[str] = []

    # 1. Every migrations/*.sql appears in docs/architecture-and-design.md
    arch_path = root / "docs" / "architecture-and-design.md"
    migrations_dir = root / "migrations"
    if arch_path.is_file() and migrations_dir.is_dir():
        arch_text = arch_path.read_text(encoding="utf-8", errors="ignore")
        for sql_file in sorted(migrations_dir.glob("*.sql")):
            if sql_file.name not in arch_text:
                errors.append(
                    f"[doc-parity] Migration {sql_file.name} is not referenced in docs/architecture-and-design.md"
                )

    # 2. Every GRAPHITI_MCP_TOOL_NAMES entry has literal server.registerTool(...) and appears in api-and-mcp.md
    tools_path = root / "src" / "mcp" / "tools.ts"
    api_doc_path = root / "docs" / "reference" / "api-and-mcp.md"
    if tools_path.is_file():
        tools_text = tools_path.read_text(encoding="utf-8", errors="ignore")
        m_arr = re.search(
            r"export\s+const\s+GRAPHITI_MCP_TOOL_NAMES\s*=\s*\[(.*?)\]\s*as\s+const",
            tools_text,
            re.DOTALL,
        )
        if m_arr:
            tool_names = re.findall(r"""['"]([a-z0-9_]+)['"]""", m_arr.group(1))
            api_text = api_doc_path.read_text(encoding="utf-8", errors="ignore") if api_doc_path.is_file() else ""
            for tool in tool_names:
                if not re.search(rf"""server\.registerTool\s*\(\s*['"]{re.escape(tool)}['"]""", tools_text):
                    errors.append(
                        f"[mcp-parity] Tool '{tool}' in GRAPHITI_MCP_TOOL_NAMES has no literal server.registerTool('{tool}', ...) call in src/mcp/tools.ts"
                    )
                if api_doc_path.is_file() and tool not in api_text:
                    errors.append(
                        f"[mcp-parity] Tool '{tool}' in GRAPHITI_MCP_TOOL_NAMES is missing from docs/reference/api-and-mcp.md"
                    )

    # 3. No legacy `graphiti-cf` in docs/ outside docs/adr/** unless line has `<!-- legacy-name-ok -->`
    docs_dir = root / "docs"
    if docs_dir.is_dir():
        for doc_file in iter_dir_files(docs_dir):
            rel = doc_file.relative_to(root).as_posix()
            if rel.startswith("docs/adr/"):
                continue
            for lineno, line in enumerate(
                doc_file.read_text(encoding="utf-8", errors="ignore").splitlines(), start=1
            ):
                if "graphiti-cf" in line.lower() and "<!-- legacy-name-ok -->" not in line:
                    errors.append(
                        f"[doc-parity] Legacy 'graphiti-cf' reference in {rel}:{lineno} "
                        "(use 'flaregraph' or mark line with <!-- legacy-name-ok -->)"
                    )

    # 4. Backticked and fenced-bash `npm run <script>` references match package.json scripts
    pkg_path = root / "package.json"
    if pkg_path.is_file():
        try:
            pkg = json.loads(pkg_path.read_text(encoding="utf-8"))
            valid_scripts = set((pkg.get("scripts") or {}).keys()) if isinstance(pkg.get("scripts"), dict) else set()
        except Exception as exc:
            errors.append(f"[doc-npm-scripts] Failed to parse package.json: {exc}")
            valid_scripts = set()

        if valid_scripts:
            doc_targets: list[Path] = []
            for top_doc in ("AGENTS.md", "README.md", "CONTRIBUTING.md"):
                p = root / top_doc
                if p.is_file():
                    doc_targets.append(p)
            if docs_dir.is_dir():
                for p in sorted(docs_dir.rglob("*.md")):
                    rel = p.relative_to(root).as_posix()
                    if not rel.startswith("docs/adr/"):
                        doc_targets.append(p)

            for doc_file in doc_targets:
                rel = doc_file.relative_to(root).as_posix()
                in_shell_fence = False
                fence_char = ""
                fence_len = 0
                for lineno, line in enumerate(
                    doc_file.read_text(encoding="utf-8", errors="ignore").splitlines(), start=1
                ):
                    if in_shell_fence:
                        stripped = line.lstrip()
                        if stripped.startswith(fence_char * fence_len) and stripped.strip(fence_char).strip() == "":
                            in_shell_fence = False
                            continue
                        m_f = FENCED_NPM_RUN_RE.match(line)
                        if m_f:
                            script_name = m_f.group(1)
                            if script_name not in valid_scripts:
                                errors.append(
                                    f"[doc-npm-scripts] Unknown 'npm run {script_name}' in {rel}:{lineno} "
                                    "(not defined in package.json scripts)"
                                )
                        continue

                    m_open = FENCE_OPEN_RE.match(line)
                    if m_open:
                        lang = m_open.group(2).lower()
                        if lang in {"bash", "sh", "shell"}:
                            in_shell_fence = True
                            fence_char = m_open.group(1)[0]
                            fence_len = len(m_open.group(1))
                        continue

                    for m_in in INLINE_NPM_RUN_RE.finditer(line):
                        script_name = m_in.group(1)
                        if script_name not in valid_scripts:
                            errors.append(
                                f"[doc-npm-scripts] Unknown 'npm run {script_name}' in {rel}:{lineno} "
                                "(not defined in package.json scripts)"
                            )

    return errors


def check_em_dash_diff(root: Path) -> list[str]:
    """Fail if any newly added line in git diffs or untracked files introduces U+2014."""
    if not is_git_repo(root):
        return []

    errors: list[str] = []
    seen: set[tuple[str, int]] = set()

    def should_skip(rel_path: str) -> bool:
        if rel_path in EM_DASH_SKIP_FILES or Path(rel_path).name in EM_DASH_SKIP_FILES:
            return True
        if rel_path.startswith("migrations/") and rel_path.endswith(".sql"):
            return True
        if Path(rel_path).suffix.lower() in BINARY_EXTENSIONS:
            return True
        return False

    diff_cmds: list[list[str]] = []
    if git_ref_exists(root, "HEAD"):
        diff_cmds.append(["diff", "--text", "--no-ext-diff", "--no-textconv", "-U0", "HEAD"])
        diff_base, base_err = resolve_diff_base(root)
        if base_err:
            errors.append(f"[no-em-dash] {base_err}")
        elif diff_base:
            diff_cmds.append(["diff", "--text", "--no-ext-diff", "--no-textconv", "-U0", diff_base])
    else:
        diff_cmds.append(["diff", "--cached", "--text", "--no-ext-diff", "--no-textconv", "-U0"])

    hunk_re = re.compile(r"^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@")
    for cmd in diff_cmds:
        res = run_git(root, *cmd)
        if res.returncode != 0:
            continue
        current_file: str | None = None
        current_line = 0
        for raw in res.stdout.splitlines():
            if raw.startswith("+++ b/"):
                current_file = raw[6:]
                continue
            if raw.startswith("+++ "):
                current_file = None
                continue
            hm = hunk_re.match(raw)
            if hm:
                current_line = int(hm.group(1))
                continue
            if current_file and raw.startswith("+") and not raw.startswith("+++"):
                if not should_skip(current_file) and EM_DASH in raw[1:]:
                    key = (current_file, current_line)
                    if key not in seen:
                        seen.add(key)
                        errors.append(
                            f"[no-em-dash] Newly added Unicode em dash (U+2014) in {current_file}:{current_line}"
                        )
                current_line += 1

    # Also scan untracked non-ignored files
    untracked = run_git(root, "ls-files", "--others", "--exclude-standard")
    if untracked.returncode == 0:
        for rel_path in untracked.stdout.splitlines():
            rel_path = rel_path.strip()
            if not rel_path or should_skip(rel_path):
                continue
            p = root / rel_path
            if not p.is_file():
                continue
            for lineno, line in enumerate(
                p.read_text(encoding="utf-8", errors="ignore").splitlines(), start=1
            ):
                if EM_DASH in line:
                    key = (rel_path, lineno)
                    if key not in seen:
                        seen.add(key)
                        errors.append(
                            f"[no-em-dash] Newly added Unicode em dash (U+2014) in {rel_path}:{lineno}"
                        )

    return errors


def check_local_paths_and_src_imports(root: Path) -> list[str]:
    errors: list[str] = []

    for path in iter_repo_files(root):
        rel = path.relative_to(root)
        text = path.read_text(encoding="utf-8", errors="ignore")
        for match in LOCAL_PATH_RE.finditer(text):
            lineno = text.count("\n", 0, match.start()) + 1
            errors.append(
                f"[no-local-paths] Local host path leak in {rel}:{lineno}: {match.group(0)}"
            )

    src_dir = root / "src"
    for path in iter_dir_files(src_dir):
        rel = path.relative_to(root)
        text = path.read_text(encoding="utf-8", errors="ignore")
        for match in FORBIDDEN_SRC_DRIVERS_RE.finditer(text):
            lineno = text.count("\n", 0, match.start()) + 1
            errors.append(
                f"[no-node-db-drivers] Forbidden Node DB driver import in {rel}:{lineno}: {match.group(0)}"
            )

    pkg_path = root / "package.json"
    if pkg_path.is_file():
        try:
            pkg_data = json.loads(pkg_path.read_text(encoding="utf-8"))
        except json.JSONDecodeError:
            pkg_data = {}
        deps = pkg_data.get("dependencies") if isinstance(pkg_data, dict) else None
        if isinstance(deps, dict):
            for drv in ("neo4j-driver", "ioredis", "falkordb"):
                if drv in deps:
                    errors.append(
                        f"[no-node-db-drivers] Forbidden Node DB driver '{drv}' in package.json dependencies "
                        "(allowed only in devDependencies/scripts)"
                    )

    return errors


def run_all_checks(root: Path) -> list[str]:
    errors: list[str] = []
    errors.extend(check_migration_immutability(root))
    errors.extend(check_shell_syntax(root))
    errors.extend(check_github_actions(root))
    errors.extend(check_gitignore_and_specs(root))
    errors.extend(check_sql_and_src_patterns(root))
    errors.extend(check_wrangler_config(root))
    errors.extend(check_static_tenant_scoping(root))
    errors.extend(check_doc_and_mcp_parity(root))
    errors.extend(check_em_dash_diff(root))
    errors.extend(check_local_paths_and_src_imports(root))
    return list(dict.fromkeys(errors))


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Run deterministic repository invariant checks.")
    parser.add_argument(
        "--root",
        type=Path,
        default=Path(__file__).resolve().parent.parent,
        help="Repository root directory (defaults to parent of scripts/).",
    )
    parser.add_argument("--quiet", action="store_true", help="Suppress success output.")
    args = parser.parse_args(argv)

    start = time.monotonic()
    root = args.root.resolve()
    errors = run_all_checks(root)
    elapsed_ms = (time.monotonic() - start) * 1000.0

    if errors:
        print(
            f"Invariant check FAILED ({len(errors)} violation(s)) in {elapsed_ms:.1f}ms:",
            file=sys.stderr,
        )
        for err in errors:
            print(f"  - {err}", file=sys.stderr)
        return 1

    if not args.quiet:
        print(f"All invariant checks passed in {elapsed_ms:.1f}ms.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
