"""Modular invariant checks for FlareGraph."""

from __future__ import annotations

from pathlib import Path

from .common import strip_jsonc
from .docs_mcp import check_doc_and_mcp_parity
from .github_actions import check_github_actions
from .migrations import check_migration_immutability
from .modularity import check_modularity_and_view_boundaries
from .repo_hygiene import (
    check_em_dash_diff,
    check_gitignore_and_specs,
    check_local_paths,
    check_lockfile_allow_scripts,
)
from .sql_tenant import check_static_tenant_scoping, sql_sha256
from .src_patterns import (
    check_node_db_drivers,
    check_shell_syntax,
    check_sql_and_src_patterns,
)
from .wrangler import check_wrangler_config


def check_local_paths_and_src_imports(root: Path) -> list[str]:
    """Composite check combining local-path leak and Node DB driver checks."""
    return [*check_local_paths(root), *check_node_db_drivers(root)]


def run_all_checks(
    root: Path,
    legacy_large_file_baselines: dict[str, int] | None = None,
) -> list[str]:
    errors: list[str] = []
    errors.extend(check_migration_immutability(root))
    errors.extend(check_shell_syntax(root))
    errors.extend(check_github_actions(root))
    errors.extend(check_gitignore_and_specs(root))
    errors.extend(check_sql_and_src_patterns(root))
    errors.extend(check_wrangler_config(root))
    errors.extend(check_static_tenant_scoping(root))
    errors.extend(check_doc_and_mcp_parity(root))
    errors.extend(check_lockfile_allow_scripts(root))
    errors.extend(check_em_dash_diff(root))
    errors.extend(check_local_paths_and_src_imports(root))
    errors.extend(check_modularity_and_view_boundaries(root, legacy_large_file_baselines))
    return list(dict.fromkeys(errors))


__all__ = [
    "check_doc_and_mcp_parity",
    "check_em_dash_diff",
    "check_github_actions",
    "check_gitignore_and_specs",
    "check_local_paths_and_src_imports",
    "check_lockfile_allow_scripts",
    "check_migration_immutability",
    "check_modularity_and_view_boundaries",
    "check_shell_syntax",
    "check_sql_and_src_patterns",
    "check_static_tenant_scoping",
    "check_wrangler_config",
    "run_all_checks",
    "sql_sha256",
    "strip_jsonc",
]
