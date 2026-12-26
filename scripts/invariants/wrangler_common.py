"""Shared constants, Access-lock validation, and binding-diff helpers for Wrangler checks."""

from __future__ import annotations

import re
from typing import Any


UUID_RE = re.compile(
    r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$",
    re.IGNORECASE,
)
PLACEHOLDER_D1_ID_RE = re.compile(r"^<REPLACE_WITH_[A-Z0-9_]+>$")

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


def diff_key_sets(expected: set[str], actual: set[str]) -> tuple[list[str], list[str]]:
    """Return sorted (missing, extra) keys comparing actual against expected."""
    return (sorted(expected - actual), sorted(actual - expected))


def extract_binding_names(items: Any) -> list[str]:
    """Return sorted binding names from a list of binding dicts."""
    if not isinstance(items, list):
        return []
    return sorted(str(item.get("binding", "")) for item in items if isinstance(item, dict))


def extract_binding_map(items: Any) -> dict[str, dict[str, Any]]:
    """Return a binding-name to entry-dict map for valid dict entries."""
    if not isinstance(items, list):
        return {}
    return {
        str(item.get("binding", "")): item
        for item in items
        if isinstance(item, dict)
    }


def _check_access_lock_for_env(
    cfg: dict[str, Any], label: str, *, require_non_empty_access_vars: bool
) -> list[str]:
    errors: list[str] = []
    env_vars = cfg.get("vars") if isinstance(cfg.get("vars"), dict) else {}
    if str(env_vars.get("CF_ACCESS_ENABLED", "")).strip().lower() == "true":
        if cfg.get("workers_dev") is not False:
            errors.append(
                f"[wrangler-access-lock] {label} CF_ACCESS_ENABLED='true' requires workers_dev: false"
            )
        if cfg.get("preview_urls") is not False:
            errors.append(
                f"[wrangler-access-lock] {label} CF_ACCESS_ENABLED='true' requires preview_urls: false"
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
