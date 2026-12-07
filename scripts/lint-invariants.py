#!/usr/bin/env python3
"""Deterministic invariant ratchet for FlareGraph (stdlib Python 3 only)."""

from __future__ import annotations

import argparse
import fnmatch
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time
from typing import Any


REQUIRED_GITIGNORE_ENTRIES = (
    "*spec*.md",
    "SPEC.md",
    ".dev.vars",
    ".env",
    "*.jsonl",
    "logs/",
)

FORBIDDEN_SRC_DRIVERS_RE = re.compile(
    r"""(?:from\s+|import\s*\(?\s*|require\s*\(\s*)['"](?:neo4j-driver|ioredis|falkordb)(?:/[^'"]*)?['"]"""
)

DATETIME_NOW_RE = re.compile(r"\bdatetime\s*\(\s*['\"]now['\"]\s*\)", re.IGNORECASE)
INSERT_OR_REPLACE_RE = re.compile(r"\bINSERT\s+OR\s+REPLACE\b", re.IGNORECASE)
SHA_PIN_RE = re.compile(r"@[0-9a-f]{40}$")
YAML_USES_RE = re.compile(r"^\s*(?:-\s+)?uses:\s*['\"]?([^'\"\s#]+)['\"]?")
YAML_BLOCK_SCALAR_RE = re.compile(r":\s*[|>][+-]?\d*\s*(?:#.*)?$")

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

SKIP_WALK_DIRS = {".git", "node_modules", ".wrangler", "dist", "coverage", "__pycache__"}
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
    res = run_git(root, "rev-parse", "--verify", "--quiet", ref)
    return res.returncode == 0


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
        raise FileNotFoundError(f"Missing {path}")
    stripped = strip_jsonc(path.read_text(encoding="utf-8"))
    parsed = json.loads(stripped)
    if not isinstance(parsed, dict):
        raise ValueError("wrangler.jsonc root must be a JSON object")
    return parsed


def check_migration_immutability(root: Path) -> list[str]:
    if not is_git_repo(root):
        return []

    diffs_to_check: list[tuple[str, list[str]]] = []
    has_head = git_ref_exists(root, "HEAD")
    if has_head:
        diffs_to_check.append(("HEAD", ["diff", "--name-status", "HEAD"]))
        if git_ref_exists(root, "origin/main"):
            diffs_to_check.append(("origin/main...HEAD", ["diff", "--name-status", "origin/main...HEAD"]))
    else:
        diffs_to_check.append(("staged", ["diff", "--cached", "--name-status"]))

    errors: list[str] = []
    seen: set[tuple[str, str, str]] = set()
    for label, cmd in diffs_to_check:
        res = run_git(root, *cmd)
        if res.returncode != 0:
            errors.append(f"[migration-immutability] git {' '.join(cmd)} failed: {res.stderr.strip()}")
            continue
        for line in res.stdout.splitlines():
            if not line.strip():
                continue
            parts = line.split("\t")
            status = parts[0]
            paths = parts[1:]
            if not any(p.startswith("migrations/") for p in paths):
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
        for req in REQUIRED_GITIGNORE_ENTRIES:
            if req not in entries:
                errors.append(f"[gitignore] Missing required ignore entry '{req}' in .gitignore")

    tracked_files: list[str]
    if is_git_repo(root):
        res = run_git(root, "ls-files")
        if res.returncode != 0:
            errors.append(f"[gitignore] git ls-files failed: {res.stderr.strip()}")
            return errors
        tracked_files = [line for line in res.stdout.splitlines() if line.strip()]
    else:
        tracked_files = [
            str(p.relative_to(root))
            for p in iter_repo_files(root)
        ]

    for rel_path in tracked_files:
        name_lower = Path(rel_path).name.lower()
        if name_lower == "spec.md" or fnmatch.fnmatch(name_lower, "*spec*.md"):
            errors.append(f"[gitignore] Tracked spec file is forbidden: {rel_path}")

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
    return errors


def check_wrangler_config(root: Path) -> list[str]:
    errors: list[str] = []
    wrangler_path = root / "wrangler.jsonc"
    try:
        cfg = parse_wrangler_jsonc(wrangler_path)
    except Exception as exc:
        return [f"[wrangler] Failed to parse wrangler.jsonc: {exc}"]

    # 1. Cloudflare Access workers_dev lock
    top_vars = cfg.get("vars") if isinstance(cfg.get("vars"), dict) else {}
    if str(top_vars.get("CF_ACCESS_ENABLED", "")).lower() == "true":
        if cfg.get("workers_dev") is not False:
            errors.append(
                "[wrangler-access-lock] Top-level CF_ACCESS_ENABLED='true' requires workers_dev: false"
            )

    envs = cfg.get("env") if isinstance(cfg.get("env"), dict) else {}
    for env_name, env_cfg in envs.items():
        if not isinstance(env_cfg, dict):
            continue
        env_vars = env_cfg.get("vars") if isinstance(env_cfg.get("vars"), dict) else {}
        if str(env_vars.get("CF_ACCESS_ENABLED", "")).lower() == "true":
            if env_cfg.get("workers_dev") is not False:
                errors.append(
                    f"[wrangler-access-lock] env.{env_name} CF_ACCESS_ENABLED='true' requires workers_dev: false"
                )

    # 2. env.staging binding-key parity
    staging = envs.get("staging")
    if not isinstance(staging, dict):
        errors.append("[wrangler-staging-parity] Missing env.staging object in wrangler.jsonc")
        return errors

    stg_vars = staging.get("vars") if isinstance(staging.get("vars"), dict) else {}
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

    for section in ("d1_databases", "vectorize"):
        top_items = cfg.get(section) if isinstance(cfg.get(section), list) else []
        stg_items = staging.get(section) if isinstance(staging.get(section), list) else []
        top_bindings = sorted(
            str(item.get("binding", "")) for item in top_items if isinstance(item, dict)
        )
        stg_bindings = sorted(
            str(item.get("binding", "")) for item in stg_items if isinstance(item, dict)
        )
        if not top_bindings:
            errors.append(f"[wrangler-staging-parity] Top-level {section} has no bindings")
        if top_bindings != stg_bindings:
            errors.append(
                f"[wrangler-staging-parity] {section} binding mismatch: top={top_bindings} staging={stg_bindings}"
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

    # 3. Queues & triggers parity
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
        str(c.get("queue", "")): str(c.get("dead_letter_queue", ""))
        for c in (top_queues.get("consumers") or [])
        if isinstance(c, dict)
    }
    stg_consumers = {
        str(c.get("queue", "")): str(c.get("dead_letter_queue", ""))
        for c in (stg_queues.get("consumers") or [])
        if isinstance(c, dict)
    }
    for top_q, top_dlq in sorted(top_consumers.items()):
        expected_stg_q = f"{top_q}-staging"
        if expected_stg_q not in stg_consumers:
            errors.append(
                f"[wrangler-staging-parity] Missing staging queue consumer for '{expected_stg_q}'"
            )
        elif top_dlq:
            expected_stg_dlq = f"{top_dlq}-staging"
            if stg_consumers[expected_stg_q] != expected_stg_dlq:
                errors.append(
                    f"[wrangler-staging-parity] Staging consumer '{expected_stg_q}' DLQ must be "
                    f"'{expected_stg_dlq}', got '{stg_consumers[expected_stg_q]}'"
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

    return errors


def run_all_checks(root: Path) -> list[str]:
    errors: list[str] = []
    errors.extend(check_migration_immutability(root))
    errors.extend(check_shell_syntax(root))
    errors.extend(check_github_actions(root))
    errors.extend(check_gitignore_and_specs(root))
    errors.extend(check_sql_and_src_patterns(root))
    errors.extend(check_wrangler_config(root))
    errors.extend(check_local_paths_and_src_imports(root))
    return errors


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
