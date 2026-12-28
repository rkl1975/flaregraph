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


REQUIRED_RATELIMIT_BINDINGS = ("ANON_RATE_LIMITER", "TENANT_RATE_LIMITER")
RATELIMIT_PERIODS = (10, 60)
NAMESPACE_ID_RE = re.compile(r"^[1-9][0-9]{0,9}$")
NON_NEGATIVE_INT_VARS = ("TENANT_DAILY_AI_CALL_LIMIT", "TENANT_DAILY_WORKFLOW_LIMIT")
NON_NEGATIVE_INT_RE = re.compile(r"^[0-9]{1,12}$")


def extract_ratelimit_map(items: Any) -> dict[str, dict[str, Any]]:
    """Return a ratelimit binding-name to entry-dict map (ratelimits use `name`, not `binding`)."""
    if not isinstance(items, list):
        return {}
    return {str(item.get("name", "")): item for item in items if isinstance(item, dict)}


def check_ratelimit_section(cfg: dict[str, Any], label: str, tag: str) -> list[str]:
    """Validate required Workers Rate Limiting bindings, namespace ids, and simple limits."""
    errors: list[str] = []
    by_name = extract_ratelimit_map(cfg.get("ratelimits"))
    missing = sorted(set(REQUIRED_RATELIMIT_BINDINGS) - set(by_name))
    if missing:
        errors.append(f"[{tag}] {label}.ratelimits missing bindings: {', '.join(missing)}")
    namespace_ids = [str(item.get("namespace_id", "")) for item in by_name.values()]
    if len(set(namespace_ids)) != len(namespace_ids):
        errors.append(f"[{tag}] {label}.ratelimits namespace_id values must be unique")
    for name, item in sorted(by_name.items()):
        if not NAMESPACE_ID_RE.match(str(item.get("namespace_id", ""))):
            errors.append(f"[{tag}] {label}.ratelimits[{name}].namespace_id must be a positive integer string")
        simple = item.get("simple") if isinstance(item.get("simple"), dict) else {}
        limit = simple.get("limit")
        if not isinstance(limit, int) or isinstance(limit, bool) or limit < 1:
            errors.append(f"[{tag}] {label}.ratelimits[{name}].simple.limit must be a positive integer")
        if simple.get("period") not in RATELIMIT_PERIODS:
            errors.append(f"[{tag}] {label}.ratelimits[{name}].simple.period must be 10 or 60")
    return errors


def diff_ratelimits(
    base_cfg: dict[str, Any], other_cfg: dict[str, Any], label: str, tag: str, *, distinct_namespaces: bool
) -> list[str]:
    """Compare ratelimit names and simple limits; optionally require disjoint namespace ids."""
    errors: list[str] = []
    base_map = extract_ratelimit_map(base_cfg.get("ratelimits"))
    other_map = extract_ratelimit_map(other_cfg.get("ratelimits"))
    if sorted(base_map) != sorted(other_map):
        errors.append(f"[{tag}] {label}.ratelimits bindings differ: expected {sorted(base_map)}, got {sorted(other_map)}")
        return errors
    for name, base_item in sorted(base_map.items()):
        if base_item.get("simple") != other_map[name].get("simple"):
            errors.append(f"[{tag}] {label}.ratelimits[{name}].simple does not match")
    if distinct_namespaces:
        base_ids = {str(item.get("namespace_id", "")) for item in base_map.values()}
        other_ids = {str(item.get("namespace_id", "")) for item in other_map.values()}
        if base_ids & other_ids:
            errors.append(f"[{tag}] {label}.ratelimits namespace_id values must differ from production")
    return errors


def check_security_var_values(cfg: dict[str, Any], label: str, tag: str) -> list[str]:
    """Validate security-relevant var values (not just key presence)."""
    env_vars = cfg.get("vars") if isinstance(cfg.get("vars"), dict) else {}
    errors: list[str] = []
    for key in NON_NEGATIVE_INT_VARS:
        if not NON_NEGATIVE_INT_RE.match(str(env_vars.get(key, "")).strip()):
            errors.append(f"[{tag}] {label}.vars.{key} must be a non-negative integer string")
    return errors


def check_access_required(cfg: dict[str, Any], label: str) -> list[str]:
    """Deployed configs must enable Cloudflare Access (SEC-005); there is no opt-out."""
    env_vars = cfg.get("vars") if isinstance(cfg.get("vars"), dict) else {}
    if str(env_vars.get("CF_ACCESS_ENABLED", "")).strip().lower() != "true":
        return [f"[wrangler-local-parity] {label}.vars.CF_ACCESS_ENABLED must be 'true' for deployed Workers"]
    return []
