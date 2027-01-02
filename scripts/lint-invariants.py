#!/usr/bin/env python3
"""Deterministic invariant ratchet for FlareGraph (stdlib Python 3 only)."""

from __future__ import annotations

import argparse
from pathlib import Path
import sys
import time

_SCRIPTS_DIR = str(Path(__file__).resolve().parent)
if _SCRIPTS_DIR not in sys.path:
    sys.path.insert(0, _SCRIPTS_DIR)

from invariants import (  # noqa: E402
    check_doc_and_mcp_parity,
    check_em_dash_diff,
    check_github_actions,
    check_gitignore_and_specs,
    check_local_paths_and_src_imports,
    check_lockfile_allow_scripts,
    check_migration_immutability,
    check_modularity_and_view_boundaries,
    check_shell_syntax,
    check_sql_and_src_patterns,
    check_static_tenant_scoping,
    check_wrangler_config,
    run_all_checks,
    sql_sha256,
    strip_jsonc,
)


DEFAULT_ROOT = Path(__file__).resolve().parent.parent
LEGACY_LARGE_FILE_BASELINES: dict[str, int] = {
    "scripts/invariants/github_actions.py": 527,
    "scripts/invariants/sql_tenant/analyzer.py": 505,
    "scripts/invariants/sql_tenant/ts_extract.py": 693,
}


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
    baselines = LEGACY_LARGE_FILE_BASELINES if root == DEFAULT_ROOT.resolve() else None
    errors = run_all_checks(root, legacy_large_file_baselines=baselines)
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
