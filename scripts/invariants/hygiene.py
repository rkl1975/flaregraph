"""Shell syntax, gitignore/spec hygiene, SQL pattern, em-dash, and local-path checks."""

from __future__ import annotations

import fnmatch
import json
from pathlib import Path
import re
import subprocess

from .common import (
    BINARY_EXTENSIONS,
    WITHOUT_ROWID_RE,
    git_ref_exists,
    is_git_repo,
    iter_dir_files,
    iter_repo_files,
    resolve_diff_base,
    run_git,
)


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

EM_DASH = "\u2014"
EM_DASH_SKIP_FILES = frozenset({"worker-configuration.d.ts", "package-lock.json"})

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
