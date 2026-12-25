"""Source-pattern, forbidden Node DB driver, and shell syntax invariant checks."""

from __future__ import annotations

import json
from pathlib import Path
import re
import subprocess

from .common import WITHOUT_ROWID_RE, iter_dir_files


FORBIDDEN_SRC_DRIVERS_RE = re.compile(
    r"""(?:from\s+|import\s*\(?\s*|require\s*\(\s*)['"](?:neo4j-driver|ioredis|falkordb)(?:/[^'"]*)?['"]"""
)

DATETIME_NOW_RE = re.compile(r"\bdatetime\s*\(\s*['\"]now['\"]\s*\)", re.IGNORECASE)
INSERT_OR_REPLACE_RE = re.compile(r"\b(?:INSERT\s+OR\s+REPLACE|REPLACE\s+INTO)\b", re.IGNORECASE)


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


def check_node_db_drivers(root: Path) -> list[str]:
    errors: list[str] = []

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
