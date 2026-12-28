"""Tracked Wrangler config parity, Access fail-closed, and workflow export checks."""

from __future__ import annotations

from pathlib import Path
import re
from typing import Any

from .common import parse_wrangler_jsonc
from .wrangler_common import (
    FORBIDDEN_TRACKED_WRANGLER_STAGING_KEYS,
    FORBIDDEN_TRACKED_WRANGLER_TOP_KEYS,
    PLACEHOLDER_D1_ID_RE,
    QUEUE_CONSUMER_TUNING_KEYS,
    _check_access_lock_for_env,
    check_ratelimit_section,
    check_security_var_values,
    diff_key_sets,
    diff_ratelimits,
    extract_binding_map,
)
from .wrangler_local import check_wrangler_local_parity


def check_workflow_exports(root: Path, cfg: dict[str, Any]) -> list[str]:
    index_path = root / "src" / "index.ts"
    if not index_path.is_file():
        return []
    index_text = index_path.read_text(encoding="utf-8", errors="ignore")
    wfs = cfg.get("workflows") if isinstance(cfg.get("workflows"), list) else []
    errors: list[str] = []

    for wf in wfs:
        if not isinstance(wf, dict):
            continue
        cls = str(wf.get("class_name", "")).strip()
        if not cls:
            continue
        exported = bool(
            re.search(rf"\bexport\s+(?:class|const|function)\s+{re.escape(cls)}\b", index_text)
            or re.search(rf"\bexport\s*\{{[^}}]*\b{re.escape(cls)}\b[^}}]*\}}", index_text, re.DOTALL)
        )
        if not exported:
            errors.append(
                f"[workflow-exports] Workflow class_name '{cls}' declared in wrangler.jsonc is not exported from src/index.ts"
            )
    return errors


def check_wrangler_config(root: Path) -> list[str]:
    errors: list[str] = []
    wrangler_path = root / "wrangler.jsonc"
    try:
        cfg = parse_wrangler_jsonc(wrangler_path)
    except Exception as exc:
        return [f"[wrangler] Failed to parse wrangler.jsonc: {exc}"]

    # 1. Tracked wrangler.jsonc hygiene: forbidden keys & empty Access vars
    for key in FORBIDDEN_TRACKED_WRANGLER_TOP_KEYS:
        if key in cfg:
            errors.append(
                f"[wrangler-tracked-hygiene] Forbidden key '{key}' in tracked wrangler.jsonc "
                "(put real account/route config in gitignored wrangler.local.jsonc)"
            )

    top_vars = cfg.get("vars") if isinstance(cfg.get("vars"), dict) else {}
    for access_var in ("CF_ACCESS_AUD", "CF_ACCESS_TEAM_DOMAIN"):
        if str(top_vars.get(access_var, "")).strip():
            errors.append(
                f"[wrangler-tracked-hygiene] vars.{access_var} must be empty in tracked wrangler.jsonc"
            )

    # 2. Cloudflare Access workers_dev lock
    errors.extend(_check_access_lock_for_env(cfg, "Top-level", require_non_empty_access_vars=False))

    envs = cfg.get("env") if isinstance(cfg.get("env"), dict) else {}
    for env_name, env_cfg in envs.items():
        if not isinstance(env_cfg, dict):
            continue
        errors.extend(
            _check_access_lock_for_env(env_cfg, f"env.{env_name}", require_non_empty_access_vars=False)
        )

    # 3. env.staging binding-key, naming, tuning & hygiene parity
    staging = envs.get("staging")
    if not isinstance(staging, dict):
        errors.append("[wrangler-staging-parity] Missing env.staging object in wrangler.jsonc")
        return errors

    top_worker_name = str(cfg.get("name", "")).strip()
    stg_worker_name = str(staging.get("name", "")).strip()
    if top_worker_name and stg_worker_name != f"{top_worker_name}-staging":
        errors.append(
            f"[wrangler-staging-parity] env.staging.name must be '{top_worker_name}-staging', got '{stg_worker_name}'"
        )

    for key in FORBIDDEN_TRACKED_WRANGLER_STAGING_KEYS:
        if key in staging:
            errors.append(
                f"[wrangler-tracked-hygiene] Forbidden key 'env.staging.{key}' in tracked wrangler.jsonc"
            )

    # Staging must not be publicly reachable on workers.dev or preview URLs (SEC-005).
    for exposure_key in ("workers_dev", "preview_urls"):
        if staging.get(exposure_key) is not False:
            errors.append(
                f"[wrangler-staging-exposure] env.staging.{exposure_key} must be false in tracked wrangler.jsonc"
            )

    # Workers Rate Limiting bindings and security var values (SEC-001)
    errors.extend(check_ratelimit_section(cfg, "Top-level", "wrangler-ratelimits"))
    errors.extend(check_ratelimit_section(staging, "env.staging", "wrangler-ratelimits"))
    errors.extend(
        diff_ratelimits(cfg, staging, "env.staging", "wrangler-staging-parity", distinct_namespaces=True)
    )
    errors.extend(check_security_var_values(cfg, "Top-level", "wrangler-security-vars"))
    errors.extend(check_security_var_values(staging, "env.staging", "wrangler-security-vars"))

    stg_vars = staging.get("vars") if isinstance(staging.get("vars"), dict) else {}
    for access_var in ("CF_ACCESS_AUD", "CF_ACCESS_TEAM_DOMAIN"):
        if str(stg_vars.get(access_var, "")).strip():
            errors.append(
                f"[wrangler-tracked-hygiene] env.staging.vars.{access_var} must be empty in tracked wrangler.jsonc"
            )

    missing_vars, extra_vars = diff_key_sets(set(top_vars.keys()), set(stg_vars.keys()))
    if missing_vars:
        errors.append(
            f"[wrangler-staging-parity] env.staging.vars missing keys: {', '.join(missing_vars)}"
        )
    if extra_vars:
        errors.append(
            f"[wrangler-staging-parity] env.staging.vars has extra keys: {', '.join(extra_vars)}"
        )

    for section, name_key in (("d1_databases", "database_name"), ("vectorize", "index_name")):
        top_by_binding = extract_binding_map(cfg.get(section))
        stg_by_binding = extract_binding_map(staging.get(section))
        top_bindings = sorted(top_by_binding.keys())
        stg_bindings = sorted(stg_by_binding.keys())
        if not top_bindings:
            errors.append(f"[wrangler-staging-parity] Top-level {section} has no bindings")
        if top_bindings != stg_bindings:
            errors.append(
                f"[wrangler-staging-parity] {section} binding mismatch: top={top_bindings} staging={stg_bindings}"
            )
        else:
            for binding in top_bindings:
                top_item = top_by_binding[binding]
                stg_item = stg_by_binding[binding]
                top_name = str(top_item.get(name_key, ""))
                stg_name = str(stg_item.get(name_key, ""))
                expected_stg_name = f"{top_name}-staging"
                if not stg_name.endswith("-staging") or stg_name != expected_stg_name:
                    errors.append(
                        f"[wrangler-staging-parity] env.staging.{section}['{binding}'].{name_key} "
                        f"must be '{expected_stg_name}', got '{stg_name}'"
                    )
                if section == "d1_databases":
                    for env_label, item in (("d1_databases", top_item), ("env.staging.d1_databases", stg_item)):
                        if "preview_database_id" in item:
                            errors.append(
                                f"[wrangler-tracked-hygiene] Forbidden 'preview_database_id' in {env_label}['{binding}']"
                            )
                        db_id = str(item.get("database_id", ""))
                        if not PLACEHOLDER_D1_ID_RE.match(db_id):
                            errors.append(
                                f"[wrangler-tracked-hygiene] {env_label}['{binding}'].database_id must use "
                                "<REPLACE_WITH_*> placeholder in tracked wrangler.jsonc"
                            )

    top_ai = cfg.get("ai", {}).get("binding") if isinstance(cfg.get("ai"), dict) else None
    stg_ai = staging.get("ai", {}).get("binding") if isinstance(staging.get("ai"), dict) else None
    if not top_ai or top_ai != stg_ai:
        errors.append(
            f"[wrangler-staging-parity] ai.binding mismatch: top={top_ai!r} staging={stg_ai!r}"
        )

    top_wf_entries = extract_binding_map(cfg.get("workflows"))
    stg_wf_entries = extract_binding_map(staging.get("workflows"))
    top_wf_map = {
        binding: (str(w.get("name", "")), str(w.get("class_name", "")))
        for binding, w in top_wf_entries.items()
    }
    stg_wf_map = {
        binding: (str(w.get("name", "")), str(w.get("class_name", "")))
        for binding, w in stg_wf_entries.items()
    }
    if not top_wf_map:
        errors.append("[wrangler-staging-parity] Top-level workflows has no bindings")
    if set(top_wf_map.keys()) != set(stg_wf_map.keys()):
        errors.append(
            f"[wrangler-staging-parity] workflows binding mismatch: "
            f"top={sorted(top_wf_map.keys())} staging={sorted(stg_wf_map.keys())}"
        )
    else:
        for binding, (top_name, top_class) in sorted(top_wf_map.items()):
            stg_name, stg_class = stg_wf_map[binding]
            if top_class != stg_class:
                errors.append(
                    f"[wrangler-staging-parity] Workflow '{binding}' class_name mismatch: "
                    f"top={top_class!r} staging={stg_class!r}"
                )
            expected_stg_name = f"{top_name}-staging"
            if not stg_name.endswith("-staging") or stg_name != expected_stg_name:
                errors.append(
                    f"[wrangler-staging-parity] Staging workflow '{binding}' name must be "
                    f"'{expected_stg_name}', got '{stg_name}'"
                )

    # 4. Queues & triggers parity (including consumer tuning keys)
    top_queues = cfg.get("queues") if isinstance(cfg.get("queues"), dict) else {}
    stg_queues = staging.get("queues") if isinstance(staging.get("queues"), dict) else {}
    top_producers = {
        binding: str(p.get("queue", ""))
        for binding, p in extract_binding_map(top_queues.get("producers")).items()
    }
    stg_producers = {
        binding: str(p.get("queue", ""))
        for binding, p in extract_binding_map(stg_queues.get("producers")).items()
    }
    if set(top_producers.keys()) != set(stg_producers.keys()):
        errors.append(
            f"[wrangler-staging-parity] queues.producers binding mismatch: "
            f"top={sorted(top_producers.keys())} staging={sorted(stg_producers.keys())}"
        )
    else:
        for binding, top_q in sorted(top_producers.items()):
            expected_stg_q = f"{top_q}-staging"
            if stg_producers[binding] != expected_stg_q:
                errors.append(
                    f"[wrangler-staging-parity] Staging queue producer '{binding}' must target "
                    f"'{expected_stg_q}', got '{stg_producers[binding]}'"
                )

    top_consumers = {
        str(c.get("queue", "")): c
        for c in (top_queues.get("consumers") or [])
        if isinstance(c, dict)
    }
    stg_consumers = {
        str(c.get("queue", "")): c
        for c in (stg_queues.get("consumers") or [])
        if isinstance(c, dict)
    }
    for top_q, top_c in sorted(top_consumers.items()):
        expected_stg_q = f"{top_q}-staging"
        if expected_stg_q not in stg_consumers:
            errors.append(
                f"[wrangler-staging-parity] Missing staging queue consumer for '{expected_stg_q}'"
            )
            continue
        stg_c = stg_consumers[expected_stg_q]
        top_dlq = str(top_c.get("dead_letter_queue", ""))
        stg_dlq = str(stg_c.get("dead_letter_queue", ""))
        if top_dlq:
            expected_stg_dlq = f"{top_dlq}-staging"
            if stg_dlq != expected_stg_dlq:
                errors.append(
                    f"[wrangler-staging-parity] Staging consumer '{expected_stg_q}' DLQ must be "
                    f"'{expected_stg_dlq}', got '{stg_dlq}'"
                )
        for tune_key in QUEUE_CONSUMER_TUNING_KEYS:
            if top_c.get(tune_key) != stg_c.get(tune_key):
                errors.append(
                    f"[wrangler-staging-parity] Queue consumer '{expected_stg_q}' tuning key "
                    f"'{tune_key}' mismatch: top={top_c.get(tune_key)!r} staging={stg_c.get(tune_key)!r}"
                )

    top_crons = (
        cfg.get("triggers", {}).get("crons", [])
        if isinstance(cfg.get("triggers"), dict)
        else []
    )
    stg_crons = (
        staging.get("triggers", {}).get("crons", [])
        if isinstance(staging.get("triggers"), dict)
        else []
    )
    if top_crons != stg_crons:
        errors.append(
            f"[wrangler-staging-parity] triggers.crons mismatch: top={top_crons} staging={stg_crons}"
        )

    errors.extend(check_workflow_exports(root, cfg))
    errors.extend(check_wrangler_local_parity(root, cfg))
    return errors
