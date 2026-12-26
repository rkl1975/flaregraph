"""Repository hygiene checks: gitignore/spec rules, em-dash diffs, and local host paths."""

from __future__ import annotations

import fnmatch
import json
from pathlib import Path
import re

from .common import (
    BINARY_EXTENSIONS,
    git_ref_exists,
    is_git_repo,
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
        diff_cmds.append(["diff", "--text", "--no-ext-diff", "--no-textconv", "-U0", "--end-of-options", "HEAD"])
        diff_base, base_err = resolve_diff_base(root)
        if base_err:
            errors.append(f"[no-em-dash] {base_err}")
        elif diff_base:
            diff_cmds.append(["diff", "--text", "--no-ext-diff", "--no-textconv", "-U0", "--end-of-options", diff_base])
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


def check_local_paths(root: Path) -> list[str]:
    errors: list[str] = []
    for path in iter_repo_files(root):
        rel = path.relative_to(root)
        text = path.read_text(encoding="utf-8", errors="ignore")
        for match in LOCAL_PATH_RE.finditer(text):
            lineno = text.count("\n", 0, match.start()) + 1
            errors.append(
                f"[no-local-paths] Local host path leak in {rel}:{lineno}: {match.group(0)}"
            )
    return errors


def check_lockfile_allow_scripts(root: Path) -> list[str]:
    """Fail if any package-lock.json entry with hasInstallScript lacks an exact allowScripts pin (SEC-023)."""
    pkg_path = root / "package.json"
    lock_path = root / "package-lock.json"
    if not pkg_path.is_file() or not lock_path.is_file():
        return []

    errors: list[str] = []
    try:
        pkg = json.loads(pkg_path.read_text(encoding="utf-8"))
        lock = json.loads(lock_path.read_text(encoding="utf-8"))
    except Exception as exc:
        return [f"[allow-scripts] Failed to parse package.json/package-lock.json: {exc}"]

    allow_scripts = pkg.get("allowScripts")
    if not isinstance(allow_scripts, dict):
        allow_scripts = {}

    packages = lock.get("packages")
    if not isinstance(packages, dict):
        return []

    for rel_pkg, entry in sorted(packages.items()):
        if not rel_pkg or not isinstance(entry, dict):
            continue
        if entry.get("hasInstallScript") is not True:
            continue
        version = entry.get("version")
        if not isinstance(version, str) or not version:
            errors.append(
                f"[allow-scripts] Lockfile entry '{rel_pkg}' has hasInstallScript=true without version"
            )
            continue
        if "node_modules/" not in rel_pkg:
            continue
        name = rel_pkg.rsplit("node_modules/", 1)[-1]
        pin = f"{name}@{version}"
        if allow_scripts.get(pin) is not True:
            errors.append(
                f"[allow-scripts] Unpinned install script entry '{rel_pkg}' ({pin}) missing from package.json allowScripts"
            )

    return errors
