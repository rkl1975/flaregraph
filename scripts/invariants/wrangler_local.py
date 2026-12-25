"""Gitignored wrangler.local.jsonc parity checks with secret-safe error formatting."""

from __future__ import annotations

from pathlib import Path
from typing import Any

from .common import parse_wrangler_jsonc
from .wrangler_common import (
    LOCAL_WRANGLER_ALLOWED_EXTRA_KEYS,
    UUID_RE,
    _check_access_lock_for_env,
    diff_key_sets,
    extract_binding_map,
    extract_binding_names,
)


def _format_local_error(detail: str) -> str:
    """Format a wrangler.local.jsonc finding using only key paths and static descriptions."""
    return f"[wrangler-local-parity] {detail}"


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
        errors.extend(
            _check_access_lock_for_env(local_cfg, "wrangler.local.jsonc", require_non_empty_access_vars=True)
        )
        local_envs = local_cfg.get("env") if isinstance(local_cfg.get("env"), dict) else {}
        for env_name, env_cfg in local_envs.items():
            if isinstance(env_cfg, dict):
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

        # Binding names parity & D1 UUID distinctness (never print raw IDs)
        for section, name_key in (("d1_databases", "database_name"), ("vectorize", "index_name")):
            base_bindings = extract_binding_names(base_cfg.get(section))
            local_bindings = extract_binding_names(local_cfg.get(section))
            local_stg_items = local_staging.get(section) if isinstance(local_staging.get(section), list) else []
            local_stg_bindings = extract_binding_names(local_stg_items)
            if base_bindings != local_bindings:
                errors.append(_format_local_error(f"wrangler.local.jsonc {section} bindings differ from wrangler.jsonc"))
            if base_bindings != local_stg_bindings:
                errors.append(_format_local_error(f"wrangler.local.jsonc env.staging.{section} bindings differ from wrangler.jsonc"))

            for idx, item in enumerate(local_stg_items):
                if isinstance(item, dict):
                    rname = str(item.get(name_key, ""))
                    if not rname.endswith("-staging"):
                        errors.append(
                            _format_local_error(
                                f"wrangler.local.jsonc env.staging.{section}[{idx}].{name_key} must end with '-staging'"
                            )
                        )

        # AI, workflows, and queues parity in wrangler.local.jsonc (key paths only, never raw values)
        base_ai = base_cfg.get("ai", {}).get("binding") if isinstance(base_cfg.get("ai"), dict) else None
        local_ai = local_cfg.get("ai", {}).get("binding") if isinstance(local_cfg.get("ai"), dict) else None
        local_stg_ai = local_staging.get("ai", {}).get("binding") if isinstance(local_staging.get("ai"), dict) else None
        if base_ai != local_ai:
            errors.append(_format_local_error("wrangler.local.jsonc ai.binding differs from wrangler.jsonc"))
        if base_ai != local_stg_ai:
            errors.append(_format_local_error("wrangler.local.jsonc env.staging.ai.binding differs from wrangler.jsonc"))

        base_wf_bindings = extract_binding_names(base_cfg.get("workflows"))
        local_wf_bindings = extract_binding_names(local_cfg.get("workflows"))
        local_stg_wfs = local_staging.get("workflows") if isinstance(local_staging.get("workflows"), list) else []
        local_stg_wf_bindings = extract_binding_names(local_stg_wfs)
        if base_wf_bindings != local_wf_bindings:
            errors.append(_format_local_error("wrangler.local.jsonc workflows bindings differ from wrangler.jsonc"))
        if base_wf_bindings != local_stg_wf_bindings:
            errors.append(_format_local_error("wrangler.local.jsonc env.staging.workflows bindings differ from wrangler.jsonc"))
        for idx, wf in enumerate(local_stg_wfs):
            if isinstance(wf, dict) and not str(wf.get("name", "")).endswith("-staging"):
                errors.append(
                    _format_local_error(
                        f"wrangler.local.jsonc env.staging.workflows[{idx}].name must end with '-staging'"
                    )
                )

        base_q = base_cfg.get("queues") if isinstance(base_cfg.get("queues"), dict) else {}
        local_q = local_cfg.get("queues") if isinstance(local_cfg.get("queues"), dict) else {}
        local_stg_q = local_staging.get("queues") if isinstance(local_staging.get("queues"), dict) else {}
        base_prod_b = extract_binding_names(base_q.get("producers"))
        local_prod_b = extract_binding_names(local_q.get("producers"))
        local_stg_prods = local_stg_q.get("producers") if isinstance(local_stg_q.get("producers"), list) else []
        local_stg_prod_b = extract_binding_names(local_stg_prods)
        if base_prod_b != local_prod_b:
            errors.append(_format_local_error("wrangler.local.jsonc queues.producers bindings differ from wrangler.jsonc"))
        if base_prod_b != local_stg_prod_b:
            errors.append(_format_local_error("wrangler.local.jsonc env.staging.queues.producers bindings differ from wrangler.jsonc"))
        for idx, prod in enumerate(local_stg_prods):
            if isinstance(prod, dict) and not str(prod.get("queue", "")).endswith("-staging"):
                errors.append(
                    _format_local_error(
                        f"wrangler.local.jsonc env.staging.queues.producers[{idx}].queue must end with '-staging'"
                    )
                )
        local_stg_cons = local_stg_q.get("consumers") if isinstance(local_stg_q.get("consumers"), list) else []
        for idx, cons in enumerate(local_stg_cons):
            if isinstance(cons, dict):
                if not str(cons.get("queue", "")).endswith("-staging"):
                    errors.append(
                        _format_local_error(
                            f"wrangler.local.jsonc env.staging.queues.consumers[{idx}].queue must end with '-staging'"
                        )
                    )
                dlq_name = str(cons.get("dead_letter_queue", ""))
                if dlq_name and not dlq_name.endswith("-staging"):
                    errors.append(
                        _format_local_error(
                            f"wrangler.local.jsonc env.staging.queues.consumers[{idx}].dead_letter_queue must end with '-staging'"
                        )
                    )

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
