"""Gitignored wrangler.local.jsonc parity checks with secret-safe error formatting."""

from __future__ import annotations

from fnmatch import fnmatchcase
from pathlib import Path
import re
from typing import Any

from .common import parse_wrangler_jsonc
from .wrangler_common import (
    LOCAL_WRANGLER_ALLOWED_EXTRA_KEYS,
    QUEUE_CONSUMER_TUNING_KEYS,
    UUID_RE,
    _check_access_lock_for_env,
    check_access_required,
    check_ratelimit_section,
    check_security_var_values,
    diff_key_sets,
    diff_ratelimits,
    extract_binding_map,
)


def _format_local_error(detail: str) -> str:
    """Format a wrangler.local.jsonc finding using only key paths and static descriptions."""
    return f"[wrangler-local-parity] {detail}"


def _extract_route_patterns(cfg: dict[str, Any]) -> list[str]:
    patterns: list[str] = []
    single = cfg.get("route")
    if isinstance(single, str) and single.strip():
        patterns.append(single.strip())
    elif isinstance(single, dict):
        pat = single.get("pattern")
        if isinstance(pat, str) and pat.strip():
            patterns.append(pat.strip())
    multi = cfg.get("routes")
    if isinstance(multi, list):
        for entry in multi:
            if isinstance(entry, str) and entry.strip():
                patterns.append(entry.strip())
            elif isinstance(entry, dict):
                pat = entry.get("pattern")
                if isinstance(pat, str) and pat.strip():
                    patterns.append(pat.strip())
    return patterns


def _normalize_route_pattern(raw: str) -> str:
    s = re.sub(r"^https?://", "", raw.strip().lower()).rstrip("/")
    return re.sub(r"^([^/:]+):(?:443|80)(?=/|$)", r"\1", s)


def _routes_overlap(pat_a: str, pat_b: str) -> bool:
    a = _normalize_route_pattern(pat_a)
    b = _normalize_route_pattern(pat_b)
    if not a or not b:
        return False
    if a == b or fnmatchcase(a, b) or fnmatchcase(b, a):
        return True
    # Treat bare custom domain host (e.g. api.example.com) as overlapping same-host path patterns.
    if "/" not in a and "*" not in a and b.startswith(f"{a}/"):
        return True
    if "/" not in b and "*" not in b and a.startswith(f"{b}/"):
        return True
    if a.endswith("*"):
        prefix = a[:-1].rstrip("/")
        if prefix and (b == prefix or b.startswith(f"{prefix}/")):
            return True
    if b.endswith("*"):
        prefix = b[:-1].rstrip("/")
        if prefix and (a == prefix or a.startswith(f"{prefix}/")):
            return True
    return False


def _check_local_vars_parity(
    base_vars: set[str],
    local_cfg_section: dict[str, Any],
    label: str,
) -> list[str]:
    errors: list[str] = []
    local_vars = (
        set((local_cfg_section.get("vars") or {}).keys())
        if isinstance(local_cfg_section.get("vars"), dict)
        else set()
    )
    missing, extra = diff_key_sets(base_vars, local_vars)
    if missing:
        errors.append(_format_local_error(f"{label}.vars missing keys: {', '.join(missing)}" if label.endswith("staging") else f"{label} vars missing keys: {', '.join(missing)}"))
    if extra:
        errors.append(_format_local_error(f"{label}.vars has extra keys: {', '.join(extra)}" if label.endswith("staging") else f"{label} vars has extra keys: {', '.join(extra)}"))
    return errors


def _check_local_env_parity(
    base_env: dict[str, Any],
    local_env: dict[str, Any],
    label: str,
    *,
    is_staging: bool,
) -> list[str]:
    """Compare local resource names, workflow classes, queue consumers/tuning, and crons against tracked wrangler.jsonc."""
    errors: list[str] = []

    for section, name_key in (("d1_databases", "database_name"), ("vectorize", "index_name")):
        base_map = extract_binding_map(base_env.get(section))
        local_items = local_env.get(section) if isinstance(local_env.get(section), list) else []
        local_map = extract_binding_map(local_items)
        if sorted(base_map.keys()) != sorted(local_map.keys()):
            errors.append(_format_local_error(f"{label} {section} bindings differ from wrangler.jsonc"))
        else:
            for binding, base_item in sorted(base_map.items()):
                expected_name = str(base_item.get(name_key, ""))
                actual_name = str(local_map[binding].get(name_key, ""))
                if actual_name != expected_name:
                    errors.append(
                        _format_local_error(
                            f"{label}.{section}[{binding}].{name_key} does not match wrangler.jsonc"
                        )
                    )
        if is_staging:
            for idx, item in enumerate(local_items):
                if isinstance(item, dict) and not str(item.get(name_key, "")).endswith("-staging"):
                    errors.append(
                        _format_local_error(
                            f"{label}.{section}[{idx}].{name_key} must end with '-staging'"
                        )
                    )

    base_ai = base_env.get("ai", {}).get("binding") if isinstance(base_env.get("ai"), dict) else None
    local_ai = local_env.get("ai", {}).get("binding") if isinstance(local_env.get("ai"), dict) else None
    if base_ai != local_ai:
        errors.append(_format_local_error(f"{label}.ai.binding differs from wrangler.jsonc"))

    base_wf_map = extract_binding_map(base_env.get("workflows"))
    local_wfs = local_env.get("workflows") if isinstance(local_env.get("workflows"), list) else []
    local_wf_map = extract_binding_map(local_wfs)
    if sorted(base_wf_map.keys()) != sorted(local_wf_map.keys()):
        errors.append(_format_local_error(f"{label} workflows bindings differ from wrangler.jsonc"))
    else:
        for binding, base_wf in sorted(base_wf_map.items()):
            local_wf = local_wf_map[binding]
            if str(local_wf.get("name", "")) != str(base_wf.get("name", "")):
                errors.append(
                    _format_local_error(
                        f"{label}.workflows[{binding}].name does not match wrangler.jsonc"
                    )
                )
            if str(local_wf.get("class_name", "")) != str(base_wf.get("class_name", "")):
                errors.append(
                    _format_local_error(
                        f"{label}.workflows[{binding}].class_name does not match wrangler.jsonc"
                    )
                )
    if is_staging:
        for idx, wf in enumerate(local_wfs):
            if isinstance(wf, dict) and not str(wf.get("name", "")).endswith("-staging"):
                errors.append(
                    _format_local_error(
                        f"{label}.workflows[{idx}].name must end with '-staging'"
                    )
                )

    base_q = base_env.get("queues") if isinstance(base_env.get("queues"), dict) else {}
    local_q = local_env.get("queues") if isinstance(local_env.get("queues"), dict) else {}
    base_prod_map = extract_binding_map(base_q.get("producers"))
    local_prods = local_q.get("producers") if isinstance(local_q.get("producers"), list) else []
    local_prod_map = extract_binding_map(local_prods)
    if sorted(base_prod_map.keys()) != sorted(local_prod_map.keys()):
        errors.append(_format_local_error(f"{label} queues.producers bindings differ from wrangler.jsonc"))
    else:
        for binding, base_prod in sorted(base_prod_map.items()):
            if str(local_prod_map[binding].get("queue", "")) != str(base_prod.get("queue", "")):
                errors.append(
                    _format_local_error(
                        f"{label}.queues.producers[{binding}].queue does not match wrangler.jsonc"
                    )
                )
    if is_staging:
        for idx, prod in enumerate(local_prods):
            if isinstance(prod, dict) and not str(prod.get("queue", "")).endswith("-staging"):
                errors.append(
                    _format_local_error(
                        f"{label}.queues.producers[{idx}].queue must end with '-staging'"
                    )
                )

    base_cons_list = base_q.get("consumers") if isinstance(base_q.get("consumers"), list) else []
    local_cons_list = local_q.get("consumers") if isinstance(local_q.get("consumers"), list) else []
    base_cons_map = {str(c.get("queue", "")): c for c in base_cons_list if isinstance(c, dict)}
    local_cons_map = {str(c.get("queue", "")): c for c in local_cons_list if isinstance(c, dict)}
    if sorted(base_cons_map.keys()) != sorted(local_cons_map.keys()):
        errors.append(_format_local_error(f"{label}.queues.consumers queues differ from wrangler.jsonc"))
    else:
        for qname, base_c in sorted(base_cons_map.items()):
            local_c = local_cons_map[qname]
            if str(local_c.get("dead_letter_queue", "")) != str(base_c.get("dead_letter_queue", "")):
                errors.append(
                    _format_local_error(
                        f"{label}.queues.consumers[{qname}].dead_letter_queue does not match wrangler.jsonc"
                    )
                )
            for tune_key in QUEUE_CONSUMER_TUNING_KEYS:
                if local_c.get(tune_key) != base_c.get(tune_key):
                    errors.append(
                        _format_local_error(
                            f"{label}.queues.consumers[{qname}].{tune_key} does not match wrangler.jsonc"
                        )
                    )
    if is_staging:
        for idx, cons in enumerate(local_cons_list):
            if isinstance(cons, dict):
                if not str(cons.get("queue", "")).endswith("-staging"):
                    errors.append(
                        _format_local_error(
                            f"{label}.queues.consumers[{idx}].queue must end with '-staging'"
                        )
                    )
                dlq_name = str(cons.get("dead_letter_queue", ""))
                if dlq_name and not dlq_name.endswith("-staging"):
                    errors.append(
                        _format_local_error(
                            f"{label}.queues.consumers[{idx}].dead_letter_queue must end with '-staging'"
                        )
                    )

    base_crons = (
        base_env.get("triggers", {}).get("crons", [])
        if isinstance(base_env.get("triggers"), dict)
        else []
    )
    local_crons = (
        local_env.get("triggers", {}).get("crons", [])
        if isinstance(local_env.get("triggers"), dict)
        else []
    )
    if not isinstance(local_env.get("triggers"), dict) and base_crons:
        errors.append(_format_local_error(f"{label}.triggers missing from wrangler.local.jsonc"))
    elif local_crons != base_crons:
        errors.append(_format_local_error(f"{label}.triggers.crons differs from wrangler.jsonc"))

    return errors


def check_wrangler_local_parity(root: Path, base_cfg: dict[str, Any]) -> list[str]:
    local_path = root / "wrangler.local.jsonc"
    if not local_path.is_file():
        return []

    errors: list[str] = []
    try:
        local_cfg = parse_wrangler_jsonc(local_path)
    except Exception:
        # Never print exception details that could include raw local config text.
        return [_format_local_error("Failed to parse wrangler.local.jsonc (invalid JSONC syntax)")]

    try:
        _, disallowed_extra = diff_key_sets(
            set(base_cfg.keys()) | LOCAL_WRANGLER_ALLOWED_EXTRA_KEYS,
            set(local_cfg.keys()),
        )
        if disallowed_extra:
            errors.append(
                _format_local_error(
                    f"Unexpected top-level keys in wrangler.local.jsonc: {', '.join(disallowed_extra)}"
                )
            )

        # Access fail-closed checks on top-level and all envs (key paths only)
        if local_cfg.get("workers_dev") is not False:
            errors.append(
                _format_local_error("wrangler.local.jsonc top-level production requires workers_dev: false")
            )
        if local_cfg.get("preview_urls") is not False:
            errors.append(
                _format_local_error("wrangler.local.jsonc top-level production requires preview_urls: false")
            )
        errors.extend(check_access_required(local_cfg, "wrangler.local.jsonc"))
        errors.extend(
            _check_access_lock_for_env(local_cfg, "wrangler.local.jsonc", require_non_empty_access_vars=True)
        )
        local_envs = local_cfg.get("env") if isinstance(local_cfg.get("env"), dict) else {}
        for env_name, env_cfg in local_envs.items():
            if isinstance(env_cfg, dict):
                if env_cfg.get("preview_urls") is True:
                    errors.append(
                        _format_local_error(
                            f"wrangler.local.jsonc env.{env_name} must not enable preview_urls: true"
                        )
                    )
                errors.extend(
                    _check_access_lock_for_env(
                        env_cfg,
                        f"wrangler.local.jsonc env.{env_name}",
                        require_non_empty_access_vars=True,
                    )
                )

        # Top-level vars keys parity
        base_vars = set((base_cfg.get("vars") or {}).keys()) if isinstance(base_cfg.get("vars"), dict) else set()
        errors.extend(_check_local_vars_parity(base_vars, local_cfg, "wrangler.local.jsonc"))

        local_staging = local_envs.get("staging")
        base_staging = (base_cfg.get("env") or {}).get("staging") if isinstance(base_cfg.get("env"), dict) else None
        if not isinstance(local_staging, dict):
            errors.append(_format_local_error("Missing env.staging in wrangler.local.jsonc"))
            return errors

        # Enforce distinct staging Worker name so staging never overwrites production (SEC-009).
        top_name = str(local_cfg.get("name", "")).strip()
        stg_name = str(local_staging.get("name", "")).strip()
        if top_name and stg_name != f"{top_name}-staging":
            errors.append(
                _format_local_error(
                    f"wrangler.local.jsonc env.staging.name must be '{top_name}-staging'"
                )
            )

        # Prevent Wrangler route/routes inheritance and route overlap between prod and staging (SEC-009).
        top_routes = _extract_route_patterns(local_cfg)
        if top_routes:
            raw_stg_routes = local_staging.get("routes")
            raw_stg_route = local_staging.get("route")
            has_explicit_stg_routes = isinstance(raw_stg_routes, list) or (
                isinstance(raw_stg_route, str) and bool(raw_stg_route.strip())
            ) or (
                isinstance(raw_stg_route, dict)
                and isinstance(raw_stg_route.get("pattern"), str)
                and bool(raw_stg_route["pattern"].strip())
            )
            if not has_explicit_stg_routes:
                errors.append(
                    _format_local_error(
                        "wrangler.local.jsonc env.staging must explicitly set 'routes' (list, may be []) "
                        "or a non-empty 'route' when top-level defines route/routes to prevent route inheritance"
                    )
                )
            else:
                stg_routes = _extract_route_patterns(local_staging)
                if any(_routes_overlap(tr, sr) for tr in top_routes for sr in stg_routes):
                    errors.append(
                        _format_local_error(
                            "wrangler.local.jsonc env.staging route/routes must not overlap top-level production routes"
                        )
                    )

        if isinstance(base_staging, dict):
            _, stg_extra = diff_key_sets(
                set(base_staging.keys()) | LOCAL_WRANGLER_ALLOWED_EXTRA_KEYS,
                set(local_staging.keys()),
            )
            if stg_extra:
                errors.append(
                    _format_local_error(
                        f"Unexpected env.staging keys in wrangler.local.jsonc: {', '.join(stg_extra)}"
                    )
                )

        errors.extend(
            _check_local_vars_parity(base_vars, local_staging, "wrangler.local.jsonc env.staging")
        )
        errors.extend(check_access_required(local_staging, "wrangler.local.jsonc env.staging"))

        # Rate limiting bindings, simple-limit parity, distinct staging namespaces, and security var values
        local_tag = "wrangler-local-parity"
        errors.extend(check_ratelimit_section(local_cfg, "wrangler.local.jsonc", local_tag))
        errors.extend(check_ratelimit_section(local_staging, "wrangler.local.jsonc env.staging", local_tag))
        errors.extend(
            diff_ratelimits(base_cfg, local_cfg, "wrangler.local.jsonc", local_tag, distinct_namespaces=False)
        )
        if isinstance(base_staging, dict):
            errors.extend(
                diff_ratelimits(
                    base_staging,
                    local_staging,
                    "wrangler.local.jsonc env.staging",
                    local_tag,
                    distinct_namespaces=False,
                )
            )
        errors.extend(
            diff_ratelimits(
                local_cfg, local_staging, "wrangler.local.jsonc env.staging", local_tag, distinct_namespaces=True
            )
        )
        errors.extend(check_security_var_values(local_cfg, "wrangler.local.jsonc", local_tag))
        errors.extend(check_security_var_values(local_staging, "wrangler.local.jsonc env.staging", local_tag))

        # Full resource, workflow, queue consumer/tuning, and cron parity for top-level and env.staging
        errors.extend(_check_local_env_parity(base_cfg, local_cfg, "wrangler.local.jsonc", is_staging=False))
        if isinstance(base_staging, dict):
            errors.extend(
                _check_local_env_parity(
                    base_staging,
                    local_staging,
                    "wrangler.local.jsonc env.staging",
                    is_staging=True,
                )
            )

        # D1 UUID format and distinctness (never print raw IDs)
        top_d1_map = extract_binding_map(local_cfg.get("d1_databases"))
        stg_d1_map = extract_binding_map(local_staging.get("d1_databases"))
        for binding, top_item in sorted(top_d1_map.items()):
            top_id = str(top_item.get("database_id", ""))
            if not UUID_RE.match(top_id):
                errors.append(
                    _format_local_error(
                        f"wrangler.local.jsonc d1_databases[{binding}].database_id must be a valid UUID"
                    )
                )
            stg_item = stg_d1_map.get(binding, {})
            stg_id = str(stg_item.get("database_id", ""))
            if not UUID_RE.match(stg_id):
                errors.append(
                    _format_local_error(
                        f"wrangler.local.jsonc env.staging.d1_databases[{binding}].database_id must be a valid UUID"
                    )
                )
            elif stg_id.lower() == top_id.lower():
                errors.append(
                    _format_local_error(
                        f"wrangler.local.jsonc env.staging.d1_databases[{binding}].database_id "
                        "must differ from top-level database_id"
                    )
                )
    except Exception:
        return [_format_local_error("Unexpected structural error validating wrangler.local.jsonc")]

    return errors
