"""Forward-only D1 migration naming, checksum, and git-diff immutability checks."""

from __future__ import annotations

import hashlib
from pathlib import Path
import re

from .common import WITHOUT_ROWID_RE, git_ref_exists, is_git_repo, resolve_diff_base, run_git


MIGRATION_NAME_RE = re.compile(r"^(\d{4})_[a-z0-9_]+\.sql$")
CHECKSUM_LINE_RE = re.compile(r"^([0-9a-f]{64})  (migrations/\S+)$")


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
        diffs_to_check.append(("HEAD", ["diff", "--name-status", "--end-of-options", "HEAD"]))
        if diff_base:
            diffs_to_check.append((diff_base, ["diff", "--name-status", "--end-of-options", diff_base]))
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
            ("HEAD", ["diff", "--text", "--no-ext-diff", "--no-textconv", "-U0", "--end-of-options", "HEAD", "--", "migrations/CHECKSUMS"])
        )
        if diff_base:
            checksum_diff_cmds.append(
                (diff_base, ["diff", "--text", "--no-ext-diff", "--no-textconv", "-U0", "--end-of-options", diff_base, "--", "migrations/CHECKSUMS"])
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
