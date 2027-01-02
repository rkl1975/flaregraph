"""Modularity and UI view-boundary invariant checks for FlareGraph."""

from __future__ import annotations

import fnmatch
import os
import pathlib
import re
import subprocess

from .common import is_git_repo

MAX_NEW_PROD_FILE_LINES = 500
MAX_EXISTING_PROD_FILE_ADDED_LINES = 350
PROD_CODE_EXTS: frozenset[str] = frozenset(
    {".swift", ".py", ".rs", ".ts", ".tsx", ".js", ".jsx", ".go", ".kt", ".java"}
)
_MODULARITY_EXEMPT_DIRS: frozenset[str] = frozenset(
    {"tests", "__tests__", "migrations", "generated", "fixtures", "vendor", "node_modules"}
)
_MODULARITY_EXEMPT_NAME_GLOBS: tuple[str, ...] = (
    "test_*.py",
    "*_test.py",
    "*_test.go",
    "*_test.rs",
    "*tests.swift",
    "*test.swift",
    "*.test.*",
    "*.spec.*",
    "*.generated.*",
    "*.gen.*",
    "*.pb.*",
    "*.min.*",
)
_HEX_SHA_RE = re.compile(r"^[0-9a-f]{40,64}$")
_UI_VIEW_FILE_RE = re.compile(r"(?:^|[A-Za-z0-9_])View\.(?:swift|tsx|jsx|vue|svelte)$")
_SWIFT_VIEW_IMPORT_RE = re.compile(
    r"^\s*(?:@[A-Za-z_][A-Za-z0-9_]*(?:\([^)]*\))?\s+)*"
    r"(?:(?:public|package|internal|fileprivate|private)\s+)?"
    r"import\s+(?:(?:typealias|struct|class|enum|protocol|let|var|func)\s+)?"
    r"(?:Network|Security|XPC|SQLite3|Darwin)\b"
)
_SWIFT_VIEW_TYPE_RE = re.compile(
    r"^\s*(?:(?:@[A-Za-z_][A-Za-z0-9_]*(?:\([^)]*\))?|"
    r"public|package|internal|private|fileprivate|open|final|nonisolated|distributed)\s+)*"
    r"(?:class|actor)\s+[A-Za-z0-9_]+"
    r"(?:Controller|Coordinator|Service|Manager|Store|Client|Adapter|Repository|Runner|Executor)\b"
)
_JS_VIEW_IMPORT_RE = re.compile(
    r"""(?:from\s+|\brequire\s*\(\s*|\bimport\s*(?:\(\s*)?)["']"""
    r"""(?:(?:node:)?(?:child_process|fs|net|tls|dgram|dns|worker_threads)(?:/[^"']*)?|"""
    r"""(?:pg|sqlite3|better-sqlite3)(?:/[^"']*)?)["']"""
)
_COMMENT_PREFIXES = ("//", "/*", "*", "<!--")


def is_modularity_exempt(rel: str) -> bool:
    if rel == "scripts/lint-invariants.py":
        return True
    parts = [p.lower() for p in rel.split("/")]
    if any(part in _MODULARITY_EXEMPT_DIRS for part in parts[:-1]):
        return True
    name_lower = parts[-1]
    return any(fnmatch.fnmatch(name_lower, pat) for pat in _MODULARITY_EXEMPT_NAME_GLOBS)


def has_file_marker(lines: list[str], marker: str, max_lines: int = 25) -> bool:
    pat = re.compile(rf"^\s*(?://|#|/\*|\*|<!--)\s*{re.escape(marker)}\s*:\s*\S")
    return any(pat.search(line) for line in lines[:max_lines])


def has_inline_or_file_marker(lines: list[str], lineno: int, marker: str) -> bool:
    if has_file_marker(lines, marker):
        return True
    pat = re.compile(rf"^\s*(?://|#|/\*|\*|<!--)\s*{re.escape(marker)}\s*:\s*\S")
    start = max(1, lineno - 2)
    return any(
        1 <= ln <= len(lines) and pat.search(lines[ln - 1]) for ln in range(start, lineno + 1)
    )


def git_rev_parse(root: pathlib.Path, ref: str) -> str | None:
    if not ref:
        return None
    try:
        res = subprocess.run(
            ["git", "rev-parse", "--verify", "--end-of-options", f"{ref}^{{commit}}"],
            cwd=str(root),
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=15,
        )
    except (OSError, subprocess.TimeoutExpired):
        return None
    if res.returncode != 0:
        return None
    sha = res.stdout.strip()
    return sha if _HEX_SHA_RE.fullmatch(sha) else None


def resolve_diff_base(root: pathlib.Path) -> str | None:
    head_sha = git_rev_parse(root, "HEAD")
    if not head_sha:
        return None
    candidates: list[str] = []
    env_base = os.environ.get("SFA_BASE_SHA", "").strip()
    if env_base:
        candidates.append(env_base)
    gh_base = os.environ.get("GITHUB_BASE_REF", "").strip()
    if gh_base:
        candidates.extend([f"origin/{gh_base}", gh_base])
    try:
        branch_res = subprocess.run(
            ["git", "rev-parse", "--abbrev-ref", "HEAD"],
            cwd=str(root),
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=15,
        )
        branch = branch_res.stdout.strip() if branch_res.returncode == 0 else ""
    except (OSError, subprocess.TimeoutExpired):
        branch = ""
    if branch not in {"main", "master"}:
        candidates.extend(["origin/main", "main", "origin/master", "master"])
    for ref in candidates:
        resolved = git_rev_parse(root, ref)
        if not resolved:
            continue
        try:
            mb = subprocess.run(
                ["git", "merge-base", resolved, head_sha],
                cwd=str(root),
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=15,
            )
        except (OSError, subprocess.TimeoutExpired):
            continue
        sha = mb.stdout.strip()
        if mb.returncode == 0 and _HEX_SHA_RE.fullmatch(sha):
            return sha
    return None


def diff_target_args(
    root: pathlib.Path,
    base_sha: str | None,
) -> tuple[list[list[str]], str | None]:
    head_sha = git_rev_parse(root, "HEAD")
    safe_base = git_rev_parse(root, base_sha) if base_sha else None
    if safe_base and head_sha and safe_base != head_sha:
        return [[safe_base]], safe_base
    if head_sha:
        return [["HEAD"], ["--cached"]], head_sha
    return [["--cached"]], None


def collect_diff_file_stats(
    root: pathlib.Path,
    base_sha: str | None,
) -> tuple[set[str], dict[str, int], str | None]:
    targets, base_ref = diff_target_args(root, base_sha)
    new_files: set[str] = set()
    added_counts: dict[str, int] = {}
    for target in targets:
        try:
            add_res = subprocess.run(
                [
                    "git",
                    "-c",
                    "core.quotePath=false",
                    "diff",
                    "--no-color",
                    "--no-renames",
                    "--diff-filter=A",
                    "--name-only",
                    "-z",
                    *target,
                ],
                cwd=str(root),
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=15,
            )
        except (OSError, subprocess.TimeoutExpired):
            add_res = None
        if add_res is not None and add_res.returncode == 0:
            for rel in add_res.stdout.split("\x00"):
                if rel:
                    new_files.add(rel)

        try:
            stat_res = subprocess.run(
                [
                    "git",
                    "-c",
                    "core.quotePath=false",
                    "diff",
                    "--no-color",
                    "--no-renames",
                    "--numstat",
                    "-z",
                    *target,
                ],
                cwd=str(root),
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=15,
            )
        except (OSError, subprocess.TimeoutExpired):
            stat_res = None
        if stat_res is not None and stat_res.returncode == 0:
            for rec in stat_res.stdout.split("\x00"):
                if not rec:
                    continue
                cols = rec.split("\t", 2)
                if len(cols) != 3 or cols[0] == "-":
                    continue
                try:
                    added = int(cols[0])
                except ValueError:
                    continue
                rel = cols[2]
                if rel:
                    added_counts[rel] = max(added_counts.get(rel, 0), added)
    return new_files, added_counts, base_ref


def base_line_count(root: pathlib.Path, base_ref: str | None, rel: str) -> int | None:
    if base_ref is None or not _HEX_SHA_RE.fullmatch(base_ref):
        return None
    try:
        res = subprocess.run(
            ["git", "show", f"{base_ref}:{rel}"],
            cwd=str(root),
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=15,
        )
    except (OSError, subprocess.TimeoutExpired):
        return None
    if res.returncode != 0:
        return None
    return len(res.stdout.splitlines())


def check_modularity_invariants(
    root: pathlib.Path,
    files: list[pathlib.Path],
    base_sha: str | None,
    legacy_large_file_baselines: dict[str, int],
    errors: list[str],
) -> None:
    new_files, added_counts, base_ref = collect_diff_file_stats(root, base_sha)
    for path in files:
        if path.suffix.lower() not in PROD_CODE_EXTS or not path.is_file():
            continue
        rel = path.relative_to(root).as_posix()
        if is_modularity_exempt(rel):
            continue
        in_legacy = rel in legacy_large_file_baselines
        in_new = rel in new_files
        in_modified = rel in added_counts
        if not (in_legacy or in_new or in_modified):
            continue
        try:
            lines = path.read_text(encoding="utf-8").splitlines()
        except (OSError, UnicodeDecodeError):
            continue
        cur_len = len(lines)
        prev_len = (
            base_line_count(root, base_ref, rel)
            if (in_legacy and base_ref is not None)
            or (in_modified and not in_new and cur_len > MAX_NEW_PROD_FILE_LINES)
            else None
        )
        if in_legacy and not in_modified and prev_len is not None and cur_len <= prev_len:
            continue
        still_oversized_legacy = in_legacy and (
            prev_len is None or prev_len > MAX_NEW_PROD_FILE_LINES
        )
        if still_oversized_legacy:
            baseline = legacy_large_file_baselines[rel]
            effective_cap = min(baseline, prev_len) if prev_len is not None else baseline
            if cur_len > effective_cap:
                errors.append(
                    f"{rel}: legacy large file grew from baseline {effective_cap} to {cur_len} "
                    "lines; shrink or split into focused modules"
                )
        if has_file_marker(lines, "allow-large-file"):
            continue
        if in_new and cur_len > MAX_NEW_PROD_FILE_LINES:
            errors.append(
                f"{rel}: new production file has {cur_len} lines "
                f"(limit {MAX_NEW_PROD_FILE_LINES}); split into focused modules "
                "or add `allow-large-file: <reason>` at top of file"
            )
        elif in_modified and not in_new:
            added = added_counts.get(rel, 0)
            if added > MAX_EXISTING_PROD_FILE_ADDED_LINES:
                errors.append(
                    f"{rel}: added {added} lines in one diff "
                    f"(limit {MAX_EXISTING_PROD_FILE_ADDED_LINES}); extract a focused module "
                    "or add `allow-large-file: <reason>` at top of file"
                )
            if (
                not still_oversized_legacy
                and prev_len is not None
                and prev_len <= MAX_NEW_PROD_FILE_LINES
                and cur_len > MAX_NEW_PROD_FILE_LINES
            ):
                errors.append(
                    f"{rel}: grew from {prev_len} to {cur_len} lines, crossing "
                    f"limit {MAX_NEW_PROD_FILE_LINES}; extract a focused module "
                    "or add `allow-large-file: <reason>` at top of file"
                )


def _read_lines_for_view(
    root: pathlib.Path,
    cache: dict[str, list[str]],
    rel: str,
) -> list[str]:
    if rel not in cache:
        p = root / rel
        try:
            cache[rel] = p.read_text(encoding="utf-8").splitlines() if p.is_file() else []
        except (OSError, UnicodeDecodeError):
            cache[rel] = []
    return cache[rel]


def check_added_ui_view_boundaries(
    root: pathlib.Path,
    added_lines: list[tuple[str, int, str]],
    errors: list[str],
) -> None:
    file_cache: dict[str, list[str]] = {}
    for rel, lineno, text_line in added_lines:
        filename = pathlib.Path(rel).name
        if not _UI_VIEW_FILE_RE.search(filename) or is_modularity_exempt(rel):
            continue
        stripped = text_line.lstrip()
        if stripped.startswith(_COMMENT_PREFIXES):
            continue
        file_lines = _read_lines_for_view(root, file_cache, rel)
        if has_inline_or_file_marker(file_lines, lineno, "allow-view-logic"):
            continue
        if filename.endswith(".swift"):
            if _SWIFT_VIEW_IMPORT_RE.match(text_line):
                errors.append(
                    f"{rel}:{lineno}: UI view file must not import low-level I/O/security module; "
                    "move to a service/adapter or annotate `// allow-view-logic: <reason>`"
                )
            elif _SWIFT_VIEW_TYPE_RE.match(text_line):
                errors.append(
                    f"{rel}:{lineno}: UI view file must not declare controller/coordinator/store "
                    "types; move to a dedicated file or annotate `// allow-view-logic: <reason>`"
                )
        elif _JS_VIEW_IMPORT_RE.search(text_line):
            errors.append(
                f"{rel}:{lineno}: UI view file must not import server/DB/process modules; "
                "move to a service module or annotate `// allow-view-logic: <reason>`"
            )


def _git_tracked_files(root: pathlib.Path) -> list[pathlib.Path]:
    try:
        res = subprocess.run(
            ["git", "ls-files", "-z"],
            cwd=str(root),
            capture_output=True,
            timeout=15,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired):
        return []
    if res.returncode != 0:
        return []
    return [root / p for p in res.stdout.decode("utf-8", errors="replace").split("\x00") if p]


def _collect_added_diff_lines(root: pathlib.Path, base_sha: str | None) -> list[tuple[str, int, str]]:
    hunk_re = re.compile(r"^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@")
    seen: set[tuple[str, int, str]] = set()
    added: list[tuple[str, int, str]] = []
    targets, _ = diff_target_args(root, base_sha)
    for target in targets:
        try:
            res = subprocess.run(
                ["git", "-c", "core.quotePath=false", "diff", "--no-color", "--no-renames", "--unified=0", *target],
                cwd=str(root),
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=15,
            )
        except (OSError, subprocess.TimeoutExpired):
            continue
        if res.returncode != 0:
            continue
        cur_file = ""
        new_lineno = 0
        for line in res.stdout.splitlines():
            if line.startswith("+++ b/"):
                cur_file = line[6:]
            elif line.startswith("+++ /dev/null"):
                cur_file = ""
            elif line.startswith("@@ "):
                hm = hunk_re.match(line)
                new_lineno = int(hm.group(1)) if hm else 0
            elif line.startswith("+") and not line.startswith("+++") and cur_file:
                entry = (cur_file, new_lineno, line[1:])
                if entry not in seen:
                    seen.add(entry)
                    added.append(entry)
                new_lineno += 1
    return added


def check_modularity_and_view_boundaries(
    root: pathlib.Path,
    legacy_large_file_baselines: dict[str, int] | None = None,
) -> list[str]:
    """Run brownfield modularity and UI view-boundary checks inside git repos."""
    if not is_git_repo(root):
        return []
    errors: list[str] = []
    base_sha = resolve_diff_base(root)
    files = _git_tracked_files(root)
    baselines = legacy_large_file_baselines or {}
    check_modularity_invariants(root, files, base_sha, baselines, errors)
    check_added_ui_view_boundaries(root, _collect_added_diff_lines(root, base_sha), errors)
    return [f"[modularity] {err}" for err in errors]
