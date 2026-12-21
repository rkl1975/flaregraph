"""Wrangler tracked/local config parity, Access fail-closed, and workflow export checks."""

from __future__ import annotations

from pathlib import Path
import re
from typing import Any

from .common import parse_wrangler_jsonc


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


def check_wrangler_local_parity(root: Path, base_cfg: dict[str, Any]) -> list[str]:
    local_path = root / "wrangler.local.jsonc"
    if not local_path.is_file():
        return []

    errors: list[str] = []
    try:
        local_cfg = parse_wrangler_jsonc(local_path)
    except Exception:
        # Never print exception details that could include raw local config text.
        return ["[wrangler-local-parity] Failed to parse wrangler.local.jsonc (invalid JSONC syntax)"]

    try:
        base_top_keys = set(base_cfg.keys())
        local_top_keys = set(local_cfg.keys())
        disallowed_extra = sorted(local_top_keys - base_top_keys - LOCAL_WRANGLER_ALLOWED_EXTRA_KEYS)
        if disallowed_extra:
            errors.append(
                f"[wrangler-local-parity] Unexpected top-level keys in wrangler.local.jsonc: {', '.join(disallowed_extra)}"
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
        local_vars = set((local_cfg.get("vars") or {}).keys()) if isinstance(local_cfg.get("vars"), dict) else set()
        if base_vars != local_vars:
            missing = sorted(base_vars - local_vars)
            extra = sorted(local_vars - base_vars)
            if missing:
                errors.append(
                    f"[wrangler-local-parity] wrangler.local.jsonc vars missing keys: {', '.join(missing)}"
                )
            if extra:
                errors.append(
                    f"[wrangler-local-parity] wrangler.local.jsonc vars has extra keys: {', '.join(extra)}"
                )

        local_staging = local_envs.get("staging")
        base_staging = (base_cfg.get("env") or {}).get("staging") if isinstance(base_cfg.get("env"), dict) else None
        if not isinstance(local_staging, dict):
            errors.append("[wrangler-local-parity] Missing env.staging in wrangler.local.jsonc")
            return errors

        if isinstance(base_staging, dict):
            stg_allowed_extra = LOCAL_WRANGLER_ALLOWED_EXTRA_KEYS
            stg_extra = sorted(set(local_staging.keys()) - set(base_staging.keys()) - stg_allowed_extra)
            if stg_extra:
                errors.append(
                    f"[wrangler-local-parity] Unexpected env.staging keys in wrangler.local.jsonc: {', '.join(stg_extra)}"
                )

        local_stg_vars = (
            set((local_staging.get("vars") or {}).keys())
            if isinstance(local_staging.get("vars"), dict)
            else set()
        )
        if base_vars != local_stg_vars:
            missing = sorted(base_vars - local_stg_vars)
            extra = sorted(local_stg_vars - base_vars)
            if missing:
                errors.append(
                    f"[wrangler-local-parity] wrangler.local.jsonc env.staging.vars missing keys: {', '.join(missing)}"
                )
            if extra:
                errors.append(
                    f"[wrangler-local-parity] wrangler.local.jsonc env.staging.vars has extra keys: {', '.join(extra)}"
                )

        # Binding names parity & D1 UUID distinctness (never print raw IDs)
        for section, name_key in (("d1_databases", "database_name"), ("vectorize", "index_name")):
            base_items = base_cfg.get(section) if isinstance(base_cfg.get(section), list) else []
            local_items = local_cfg.get(section) if isinstance(local_cfg.get(section), list) else []
            local_stg_items = local_staging.get(section) if isinstance(local_staging.get(section), list) else []

            base_bindings = sorted(str(i.get("binding", "")) for i in base_items if isinstance(i, dict))
            local_bindings = sorted(str(i.get("binding", "")) for i in local_items if isinstance(i, dict))
            local_stg_bindings = sorted(str(i.get("binding", "")) for i in local_stg_items if isinstance(i, dict))
            if base_bindings != local_bindings:
                errors.append(f"[wrangler-local-parity] wrangler.local.jsonc {section} bindings differ from wrangler.jsonc")
            if base_bindings != local_stg_bindings:
                errors.append(f"[wrangler-local-parity] wrangler.local.jsonc env.staging.{section} bindings differ from wrangler.jsonc")

            for idx, item in enumerate(local_stg_items):
                if isinstance(item, dict):
                    rname = str(item.get(name_key, ""))
                    if not rname.endswith("-staging"):
                        errors.append(
                            f"[wrangler-local-parity] wrangler.local.jsonc env.staging.{section}[{idx}].{name_key} must end with '-staging'"
                        )

        # AI, workflows, and queues parity in wrangler.local.jsonc (key paths only, never raw values)
        base_ai = base_cfg.get("ai", {}).get("binding") if isinstance(base_cfg.get("ai"), dict) else None
        local_ai = local_cfg.get("ai", {}).get("binding") if isinstance(local_cfg.get("ai"), dict) else None
        local_stg_ai = local_staging.get("ai", {}).get("binding") if isinstance(local_staging.get("ai"), dict) else None
        if base_ai != local_ai:
            errors.append("[wrangler-local-parity] wrangler.local.jsonc ai.binding differs from wrangler.jsonc")
        if base_ai != local_stg_ai:
            errors.append("[wrangler-local-parity] wrangler.local.jsonc env.staging.ai.binding differs from wrangler.jsonc")

        base_wf_bindings = sorted(
            str(w.get("binding", "")) for w in (base_cfg.get("workflows") or []) if isinstance(w, dict)
        )
        local_wf_bindings = sorted(
            str(w.get("binding", "")) for w in (local_cfg.get("workflows") or []) if isinstance(w, dict)
        )
        local_stg_wfs = local_staging.get("workflows") if isinstance(local_staging.get("workflows"), list) else []
        local_stg_wf_bindings = sorted(
            str(w.get("binding", "")) for w in local_stg_wfs if isinstance(w, dict)
        )
        if base_wf_bindings != local_wf_bindings:
            errors.append("[wrangler-local-parity] wrangler.local.jsonc workflows bindings differ from wrangler.jsonc")
        if base_wf_bindings != local_stg_wf_bindings:
            errors.append("[wrangler-local-parity] wrangler.local.jsonc env.staging.workflows bindings differ from wrangler.jsonc")
        for idx, wf in enumerate(local_stg_wfs):
            if isinstance(wf, dict) and not str(wf.get("name", "")).endswith("-staging"):
                errors.append(
                    f"[wrangler-local-parity] wrangler.local.jsonc env.staging.workflows[{idx}].name must end with '-staging'"
                )

        base_q = base_cfg.get("queues") if isinstance(base_cfg.get("queues"), dict) else {}
        local_q = local_cfg.get("queues") if isinstance(local_cfg.get("queues"), dict) else {}
        local_stg_q = local_staging.get("queues") if isinstance(local_staging.get("queues"), dict) else {}
        base_prod_b = sorted(str(p.get("binding", "")) for p in (base_q.get("producers") or []) if isinstance(p, dict))
        local_prod_b = sorted(str(p.get("binding", "")) for p in (local_q.get("producers") or []) if isinstance(p, dict))
        local_stg_prods = local_stg_q.get("producers") if isinstance(local_stg_q.get("producers"), list) else []
        local_stg_prod_b = sorted(str(p.get("binding", "")) for p in local_stg_prods if isinstance(p, dict))
        if base_prod_b != local_prod_b:
            errors.append("[wrangler-local-parity] wrangler.local.jsonc queues.producers bindings differ from wrangler.jsonc")
        if base_prod_b != local_stg_prod_b:
            errors.append("[wrangler-local-parity] wrangler.local.jsonc env.staging.queues.producers bindings differ from wrangler.jsonc")
        for idx, prod in enumerate(local_stg_prods):
            if isinstance(prod, dict) and not str(prod.get("queue", "")).endswith("-staging"):
                errors.append(
                    f"[wrangler-local-parity] wrangler.local.jsonc env.staging.queues.producers[{idx}].queue must end with '-staging'"
                )
        local_stg_cons = local_stg_q.get("consumers") if isinstance(local_stg_q.get("consumers"), list) else []
        for idx, cons in enumerate(local_stg_cons):
            if isinstance(cons, dict):
                if not str(cons.get("queue", "")).endswith("-staging"):
                    errors.append(
                        f"[wrangler-local-parity] wrangler.local.jsonc env.staging.queues.consumers[{idx}].queue must end with '-staging'"
                    )
                dlq_name = str(cons.get("dead_letter_queue", ""))
                if dlq_name and not dlq_name.endswith("-staging"):
                    errors.append(
                        f"[wrangler-local-parity] wrangler.local.jsonc env.staging.queues.consumers[{idx}].dead_letter_queue must end with '-staging'"
                    )

        top_d1_by_binding = {
            str(i.get("binding", "")): str(i.get("database_id", ""))
            for i in (local_cfg.get("d1_databases") or [])
            if isinstance(i, dict)
        }
        stg_d1_by_binding = {
            str(i.get("binding", "")): str(i.get("database_id", ""))
            for i in (local_staging.get("d1_databases") or [])
            if isinstance(i, dict)
        }
        for binding, top_id in sorted(top_d1_by_binding.items()):
            if not UUID_RE.match(top_id):
                errors.append(
                    f"[wrangler-local-parity] wrangler.local.jsonc d1_databases[{binding}].database_id must be a valid UUID"
                )
            stg_id = stg_d1_by_binding.get(binding, "")
            if not UUID_RE.match(stg_id):
                errors.append(
                    f"[wrangler-local-parity] wrangler.local.jsonc env.staging.d1_databases[{binding}].database_id must be a valid UUID"
                )
            elif stg_id.lower() == top_id.lower():
                errors.append(
                    f"[wrangler-local-parity] wrangler.local.jsonc env.staging.d1_databases[{binding}].database_id "
                    "must differ from top-level database_id"
                )
    except Exception:
        return ["[wrangler-local-parity] Unexpected structural error validating wrangler.local.jsonc"]

    return errors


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

    for key in FORBIDDEN_TRACKED_WRANGLER_STAGING_KEYS:
        if key in staging:
            errors.append(
                f"[wrangler-tracked-hygiene] Forbidden key 'env.staging.{key}' in tracked wrangler.jsonc"
            )

    stg_vars = staging.get("vars") if isinstance(staging.get("vars"), dict) else {}
    for access_var in ("CF_ACCESS_AUD", "CF_ACCESS_TEAM_DOMAIN"):
        if str(stg_vars.get(access_var, "")).strip():
            errors.append(
                f"[wrangler-tracked-hygiene] env.staging.vars.{access_var} must be empty in tracked wrangler.jsonc"
            )

    top_var_keys = set(top_vars.keys())
    stg_var_keys = set(stg_vars.keys())
    if top_var_keys != stg_var_keys:
        missing = sorted(top_var_keys - stg_var_keys)
        extra = sorted(stg_var_keys - top_var_keys)
        if missing:
            errors.append(
                f"[wrangler-staging-parity] env.staging.vars missing keys: {', '.join(missing)}"
            )
        if extra:
            errors.append(
                f"[wrangler-staging-parity] env.staging.vars has extra keys: {', '.join(extra)}"
            )

    for section, name_key in (("d1_databases", "database_name"), ("vectorize", "index_name")):
        top_items = cfg.get(section) if isinstance(cfg.get(section), list) else []
        stg_items = staging.get(section) if isinstance(staging.get(section), list) else []
        top_by_binding = {
            str(item.get("binding", "")): item for item in top_items if isinstance(item, dict)
        }
        stg_by_binding = {
            str(item.get("binding", "")): item for item in stg_items if isinstance(item, dict)
        }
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

    top_wfs = cfg.get("workflows") if isinstance(cfg.get("workflows"), list) else []
    stg_wfs = staging.get("workflows") if isinstance(staging.get("workflows"), list) else []
    top_wf_map = {
        str(w.get("binding", "")): (str(w.get("name", "")), str(w.get("class_name", "")))
        for w in top_wfs
        if isinstance(w, dict)
    }
    stg_wf_map = {
        str(w.get("binding", "")): (str(w.get("name", "")), str(w.get("class_name", "")))
        for w in stg_wfs
        if isinstance(w, dict)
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
        str(p.get("binding", "")): str(p.get("queue", ""))
        for p in (top_queues.get("producers") or [])
        if isinstance(p, dict)
    }
    stg_producers = {
        str(p.get("binding", "")): str(p.get("queue", ""))
        for p in (stg_queues.get("producers") or [])
        if isinstance(p, dict)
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
