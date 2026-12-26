"""GitHub Actions workflow security invariant checks."""

from __future__ import annotations

from pathlib import Path
import re

from .gh_deploy_guards import (
    check_deploy_workflow_guards,
    decode_yaml_dq_escapes,
    strip_yaml_inline_comment,
)


SHA_PIN_RE = re.compile(r"@[0-9a-f]{40}$")
YAML_USES_RE = re.compile(
    r"""^\s*(?:-\s+(?:\{\s*)?)?(?:['"]?uses['"]?\s*:\s*['"]?([^'"\s#,}]+)['"]?)"""
)
YAML_FLOW_USES_RE = re.compile(r"""[{,]\s*['"]?uses['"]?\s*:\s*['"]?([^'"\s#,}]+)['"]?""")
YAML_FLOW_RUN_RE = re.compile(r"""[{,]\s*['"]?run['"]?\s*:\s*(.*)$""")
YAML_PERM_RE = re.compile(r"""^['"]?permissions['"]?\s*:""")
YAML_FLOW_PERM_RE = re.compile(r"""[{,]\s*['"]?permissions['"]?\s*:\s*['"]?([^'"\s,}]+)['"]?""")
YAML_BLOCK_SCALAR_RE = re.compile(r":\s*[|>](?:[+-]\d?|\d[+-]?)?\s*$")


def _scalar_closes_quote(text: str, quote: str) -> bool:
    """Return True if a YAML quoted scalar segment closes the given quote."""
    i = 0
    while i < len(text):
        ch = text[i]
        if quote == '"' and ch == "\\":
            i += 2
            continue
        if quote == "'" and ch == "'" and i + 1 < len(text) and text[i + 1] == "'":
            i += 2
            continue
        if ch == quote:
            return True
        i += 1
    return False


def check_github_actions(root: Path) -> list[str]:
    workflows_dir = root / ".github" / "workflows"
    if not workflows_dir.is_dir():
        return []

    workflow_files = sorted(
        [*workflows_dir.glob("*.yml"), *workflows_dir.glob("*.yaml")]
    )
    errors: list[str] = []

    for wf in workflow_files:
        rel = wf.relative_to(root)
        content = wf.read_text(encoding="utf-8")
        if "run-gemini-cli" in content.lower():
            errors.append(f"[gh-actions] Forbidden 'run-gemini-cli' reference in {rel}")

        has_top_permissions = False
        in_top_permissions = False
        in_permissions_block = False
        permissions_indent = -1
        block_scalar_indent: int | None = None
        in_run_block_scalar = False
        in_run_plain_scalar = False
        run_scalar_indent = -1
        run_scalar_quote: str | None = None
        in_on = False
        in_on_flow = False
        on_flow_depth = 0
        on_indent = -1
        on_child_indent: int | None = None
        has_workflow_run_trigger = False
        checkout_line: int | None = None
        checkout_step_indent = -1
        checkout_has_persist_false = False
        in_checkout_with = False
        checkout_with_indent = -1
        pending_uses_indent: int | None = None
        pending_uses_line: int | None = None
        in_github_script = False
        github_script_step_indent = -1
        in_github_script_with = False
        github_script_with_indent = -1
        in_github_script_script_block = False
        github_script_script_indent = -1
        in_env_block = False
        environment_indent = -1
        pending_wrangler_line = False
        in_github_script_script_plain = False
        github_script_scalar_indent = -1
        github_script_scalar_quote: str | None = None
        is_deploy_workflow = wf.name in {"deploy.yml", "deploy.yaml"}

        def _flush_checkout() -> None:
            nonlocal checkout_line, checkout_step_indent, checkout_has_persist_false, in_checkout_with, checkout_with_indent
            if checkout_line is not None and not checkout_has_persist_false:
                errors.append(
                    f"[gh-actions] actions/checkout in {rel}:{checkout_line} must set 'with: persist-credentials: false'"
                )
            checkout_line = None
            checkout_step_indent = -1
            checkout_has_persist_false = False
            in_checkout_with = False
            checkout_with_indent = -1

        for lineno, raw_line in enumerate(content.splitlines(), start=1):
            if not raw_line.strip():
                continue

            indent = len(raw_line) - len(raw_line.lstrip(" "))
            stripped = raw_line.strip()

            if block_scalar_indent is not None:
                if indent > block_scalar_indent:
                    if in_run_block_scalar and "${{" in raw_line:
                        errors.append(
                            f"[gh-actions] Direct '${{{{ ... }}}}' expression interpolation inside run: block in {rel}:{lineno} (use env: indirection)"
                        )
                    if in_github_script_script_block and "${{" in raw_line:
                        errors.append(
                            f"[gh-actions] Direct '${{{{ ... }}}}' expression interpolation inside github-script with.script in {rel}:{lineno} (use env: indirection)"
                        )
                    if not is_deploy_workflow:
                        blk_clean = raw_line.strip()
                        if (
                            re.search(r"\bwrangler\s+deploy\b", blk_clean, re.IGNORECASE)
                            or (
                                pending_wrangler_line
                                and re.search(r"\bdeploy\b", blk_clean, re.IGNORECASE)
                            )
                            or re.search(r"\bsecrets\.CLOUDFLARE_(?:API_TOKEN|ACCOUNT_ID)\b", blk_clean)
                            or re.search(
                                r"\bsecrets\[\s*['\"]CLOUDFLARE_(?:API_TOKEN|ACCOUNT_ID)['\"]\s*\]",
                                blk_clean,
                            )
                        ):
                            errors.append(
                                f"[gh-actions] Non-deploy workflow {rel}:{lineno} must not invoke wrangler deploy or reference Cloudflare deploy secrets"
                            )
                        pending_wrangler_line = bool(
                            re.search(r"\bwrangler\b", blk_clean, re.IGNORECASE)
                            and blk_clean.rstrip().endswith("\\")
                        )
                    continue
                block_scalar_indent = None
                in_run_block_scalar = False
                in_github_script_script_block = False

            if stripped.startswith("#"):
                continue

            clean = decode_yaml_dq_escapes(strip_yaml_inline_comment(raw_line))
            clean_stripped = clean.strip()
            if not clean_stripped:
                continue

            # Reject explicit YAML mapping key indicator (`? uses` or `- ? uses`) (SEC-025).
            if re.match(r"^(?:-\s+)?\?(?:\s|$)", clean_stripped):
                errors.append(
                    f"[gh-actions] Unsupported explicit YAML key '?' in {rel}:{lineno} (use standard key: value syntax)"
                )
                continue

            # Handle multiline `uses:` where the ref is placed on the following line (SEC-025).
            if pending_uses_indent is not None:
                if indent > pending_uses_indent:
                    ref_cand = clean_stripped.strip("'\"")
                    if not SHA_PIN_RE.search(ref_cand):
                        errors.append(
                            f"[gh-actions] Unpinned 'uses:' reference in {rel}:{pending_uses_line}: {ref_cand} "
                            "(must pin to 40-hex commit SHA)"
                        )
                    if ref_cand.lower().startswith("actions/checkout@"):
                        _flush_checkout()
                        checkout_line = pending_uses_line
                        checkout_step_indent = pending_uses_indent
                    if ref_cand.lower().startswith("actions/github-script@"):
                        in_github_script = True
                        github_script_step_indent = pending_uses_indent
                        in_github_script_with = False
                        in_github_script_script_block = False
                    pending_uses_indent = None
                    pending_uses_line = None
                    continue
                errors.append(
                    f"[gh-actions] Empty or unparseable 'uses:' key in {rel}:{pending_uses_line}"
                )
                pending_uses_indent = None
                pending_uses_line = None

            # Reject non-deploy workflows referencing production environment or Cloudflare deploy credentials (SEC-025).
            if not is_deploy_workflow:
                is_wrangler_deploy = bool(
                    re.search(r"\bwrangler\s+deploy\b", clean_stripped, re.IGNORECASE)
                    or (
                        pending_wrangler_line
                        and re.search(r"\bdeploy\b", clean_stripped, re.IGNORECASE)
                    )
                )
                pending_wrangler_line = bool(
                    re.search(r"\bwrangler\b", clean_stripped, re.IGNORECASE)
                    and clean_stripped.rstrip().endswith("\\")
                )
                if (
                    is_wrangler_deploy
                    or re.search(r"\bsecrets\.CLOUDFLARE_API_TOKEN\b", clean_stripped)
                    or re.search(r"\bsecrets\.CLOUDFLARE_ACCOUNT_ID\b", clean_stripped)
                    or re.search(
                        r"\bsecrets\[\s*['\"]CLOUDFLARE_(?:API_TOKEN|ACCOUNT_ID)['\"]\s*\]",
                        clean_stripped,
                    )
                ):
                    errors.append(
                        f"[gh-actions] Non-deploy workflow {rel}:{lineno} must not invoke wrangler deploy or reference Cloudflare deploy secrets"
                    )
                if in_env_block and indent <= environment_indent:
                    in_env_block = False
                m_environment = re.match(r"""^['"]?environment['"]?\s*:\s*(.*)$""", clean_stripped)
                if m_environment:
                    raw_env_val = m_environment.group(1).strip()
                    env_val = raw_env_val.strip("'\"").lower()
                    if env_val == "production" or re.search(
                        r"""\bname['"]?\s*:\s*['"]?production['"]?(?:\s*[,}]|$)""",
                        raw_env_val,
                        re.IGNORECASE,
                    ):
                        errors.append(
                            f"[gh-actions] Non-deploy workflow {rel}:{lineno} must not target environment: production"
                        )
                    elif not env_val:
                        in_env_block = True
                        environment_indent = indent
                elif in_env_block and re.match(r"""^['"]?name['"]?\s*:\s*['"]?production['"]?$""", clean_stripped, re.IGNORECASE):
                    errors.append(
                        f"[gh-actions] Non-deploy workflow {rel}:{lineno} must not target environment: production"
                    )

            if checkout_line is not None:
                if indent < checkout_step_indent or (
                    indent == checkout_step_indent and clean_stripped.startswith("-")
                ):
                    _flush_checkout()
                elif in_checkout_with and indent <= checkout_with_indent:
                    in_checkout_with = False

            if in_github_script:
                if indent < github_script_step_indent or (
                    indent == github_script_step_indent and clean_stripped.startswith("-")
                ):
                    in_github_script = False
                    in_github_script_with = False
                    in_github_script_script_block = False
                    in_github_script_script_plain = False
                    github_script_scalar_quote = None
                elif in_github_script_with and indent <= github_script_with_indent:
                    in_github_script_with = False
                    in_github_script_script_block = False
                    in_github_script_script_plain = False
                    github_script_scalar_quote = None

            if in_github_script_script_plain:
                if github_script_scalar_quote is not None:
                    if "${{" in raw_line:
                        errors.append(
                            f"[gh-actions] Direct '${{{{ ... }}}}' expression interpolation inside github-script with.script in {rel}:{lineno} (use env: indirection)"
                        )
                    if _scalar_closes_quote(clean_stripped, github_script_scalar_quote):
                        in_github_script_script_plain = False
                        github_script_scalar_quote = None
                    continue
                if indent > github_script_scalar_indent:
                    if "${{" in raw_line:
                        errors.append(
                            f"[gh-actions] Direct '${{{{ ... }}}}' expression interpolation inside github-script with.script in {rel}:{lineno} (use env: indirection)"
                        )
                    continue
                in_github_script_script_plain = False

            if in_run_plain_scalar:
                if run_scalar_quote is not None:
                    if "${{" in raw_line:
                        errors.append(
                            f"[gh-actions] Direct '${{{{ ... }}}}' expression interpolation inside run: scalar in {rel}:{lineno} (use env: indirection)"
                        )
                    if _scalar_closes_quote(clean_stripped, run_scalar_quote):
                        in_run_plain_scalar = False
                        run_scalar_quote = None
                    continue
                if indent > run_scalar_indent:
                    if "${{" in raw_line:
                        errors.append(
                            f"[gh-actions] Direct '${{{{ ... }}}}' expression interpolation inside run: scalar in {rel}:{lineno} (use env: indirection)"
                        )
                    continue
                in_run_plain_scalar = False

            if in_on_flow:
                if re.search(r"\bpull_request_target\b", clean_stripped):
                    errors.append(
                        f"[gh-actions] Forbidden 'pull_request_target' trigger in {rel}:{lineno}"
                    )
                if re.search(r"\bworkflow_run\b", clean_stripped):
                    has_workflow_run_trigger = True
                on_flow_depth += (
                    clean_stripped.count("[")
                    + clean_stripped.count("{")
                    - clean_stripped.count("]")
                    - clean_stripped.count("}")
                )
                if on_flow_depth <= 0:
                    in_on_flow = False
                    on_flow_depth = 0
                    in_on = False

            if indent == 0:
                in_top_permissions = False
                m_on = re.match(r"""^['"]?on['"]?\s*:(.*)$""", clean_stripped)
                in_on = bool(m_on)
                in_on_flow = False
                on_flow_depth = 0
                on_indent = indent if in_on else -1
                on_child_indent = None
                if m_on:
                    inline_on = m_on.group(1).strip()
                    if re.search(r"\bpull_request_target\b", inline_on):
                        errors.append(
                            f"[gh-actions] Forbidden 'pull_request_target' trigger in {rel}:{lineno}"
                        )
                    if re.search(r"\bworkflow_run\b", inline_on):
                        has_workflow_run_trigger = True
                    flow_delta = (
                        inline_on.count("[")
                        + inline_on.count("{")
                        - inline_on.count("]")
                        - inline_on.count("}")
                    )
                    if flow_delta > 0:
                        in_on_flow = True
                        on_flow_depth = flow_delta
            elif in_on and indent > on_indent:
                if clean_stripped.startswith("{") or clean_stripped.startswith("["):
                    if re.search(r"\bpull_request_target\b", clean_stripped):
                        errors.append(
                            f"[gh-actions] Forbidden 'pull_request_target' trigger in {rel}:{lineno}"
                        )
                    if re.search(r"\bworkflow_run\b", clean_stripped):
                        has_workflow_run_trigger = True
                    flow_delta = (
                        clean_stripped.count("[")
                        + clean_stripped.count("{")
                        - clean_stripped.count("]")
                        - clean_stripped.count("}")
                    )
                    if flow_delta > 0:
                        in_on_flow = True
                        on_flow_depth = flow_delta
                else:
                    if on_child_indent is None:
                        on_child_indent = indent
                    if indent == on_child_indent:
                        if re.match(r"""^['"]?pull_request_target['"]?\s*:""", clean_stripped) or re.match(
                            r"^-\s+['\"]?pull_request_target['\"]?\b", clean_stripped
                        ):
                            errors.append(
                                f"[gh-actions] Forbidden 'pull_request_target' trigger in {rel}:{lineno}"
                            )
                        if re.match(r"""^['"]?workflow_run['"]?\s*:""", clean_stripped) or re.match(
                            r"^-\s+['\"]?workflow_run['\"]?\b", clean_stripped
                        ):
                            has_workflow_run_trigger = True

            if in_permissions_block and indent <= permissions_indent:
                in_permissions_block = False

            if YAML_PERM_RE.match(clean_stripped):
                if indent == 0:
                    has_top_permissions = True
                    in_top_permissions = True
                in_permissions_block = True
                permissions_indent = indent
                after_colon = clean_stripped.split(":", 1)[1].strip()
                if (
                    len(after_colon) >= 2
                    and after_colon[0] == after_colon[-1]
                    and after_colon[0] in ("'", '"')
                ):
                    after_colon = after_colon[1:-1]
                if after_colon == "write-all":
                    errors.append(
                        f"[gh-actions] Forbidden 'permissions: write-all' in {rel}:{lineno}"
                    )
                continue

            for flow_perm in YAML_FLOW_PERM_RE.finditer(clean_stripped):
                if flow_perm.group(1) == "write-all":
                    errors.append(
                        f"[gh-actions] Forbidden 'permissions: write-all' in {rel}:{lineno}"
                    )

            if in_permissions_block or in_top_permissions:
                if "write-all" in clean_stripped:
                    errors.append(
                        f"[gh-actions] Forbidden 'write-all' permission in {rel}:{lineno}"
                    )

            if checkout_line is not None:
                if re.match(r"""^['"]?with['"]?\s*:""", clean_stripped):
                    in_checkout_with = True
                    checkout_with_indent = indent
                elif in_checkout_with and indent > checkout_with_indent:
                    if re.match(
                        r"""^['"]?persist-credentials['"]?\s*:\s*['"]?false['"]?$""",
                        clean_stripped,
                        re.IGNORECASE,
                    ):
                        checkout_has_persist_false = True

            if in_github_script:
                m_with = re.match(r"""^['"]?with['"]?\s*:\s*(.*)$""", clean_stripped)
                if m_with:
                    in_github_script_with = True
                    github_script_with_indent = indent
                    inline_with = m_with.group(1).strip()
                    if inline_with and re.search(r"""[{,]\s*['"]?script['"]?\s*:""", inline_with) and "${{" in inline_with:
                        errors.append(
                            f"[gh-actions] Direct '${{{{ ... }}}}' expression interpolation inside github-script with.script in {rel}:{lineno} (use env: indirection)"
                        )
                elif in_github_script_with and indent > github_script_with_indent:
                    m_script_inline = re.match(r"""^['"]?script['"]?\s*:\s*(.*)$""", clean_stripped)
                    if m_script_inline:
                        s_val = m_script_inline.group(1).strip()
                        if YAML_BLOCK_SCALAR_RE.search(clean):
                            in_github_script_script_block = True
                            github_script_script_indent = indent
                        elif "${{" in s_val:
                            errors.append(
                                f"[gh-actions] Direct '${{{{ ... }}}}' expression interpolation inside github-script with.script in {rel}:{lineno} (use env: indirection)"
                            )
                        else:
                            github_script_scalar_indent = indent
                            if s_val and s_val[0] in ("'", '"'):
                                if not _scalar_closes_quote(s_val[1:], s_val[0]):
                                    in_github_script_script_plain = True
                                    github_script_scalar_quote = s_val[0]
                            else:
                                in_github_script_script_plain = True
                                github_script_scalar_quote = None

            if re.match(r"""^(?:-\s+)?['"]?uses['"]?\s*:\s*$""", clean_stripped):
                seq_m = re.match(r"^(\s*)-\s+", clean)
                pending_uses_indent = len(seq_m.group(1)) if seq_m else indent
                pending_uses_line = lineno
                continue

            uses_refs: list[str] = []
            uses_match = YAML_USES_RE.match(clean)
            if uses_match:
                uses_refs.append(uses_match.group(1))
            for flow_m in YAML_FLOW_USES_RE.finditer(clean):
                ref = flow_m.group(1)
                if ref not in uses_refs:
                    uses_refs.append(ref)
            for ref in uses_refs:
                if not SHA_PIN_RE.search(ref):
                    errors.append(
                        f"[gh-actions] Unpinned 'uses:' reference in {rel}:{lineno}: {ref} "
                        "(must pin to 40-hex commit SHA)"
                    )
                if ref.lower().startswith("actions/checkout@"):
                    _flush_checkout()
                    checkout_line = lineno
                    seq_m = re.match(r"^(\s*)-\s+", clean)
                    checkout_step_indent = len(seq_m.group(1)) if seq_m else indent
                    if re.search(
                        r"""persist-credentials\s*:\s*['"]?false['"]?""",
                        clean_stripped,
                        re.IGNORECASE,
                    ):
                        checkout_has_persist_false = True
                if ref.lower().startswith("actions/github-script@"):
                    in_github_script = True
                    seq_m = re.match(r"^(\s*)-\s+", clean)
                    github_script_step_indent = len(seq_m.group(1)) if seq_m else indent
                    in_github_script_with = False
                    in_github_script_script_block = False

            m_run_inline = re.match(r"""^(?:-\s+)?['"]?run['"]?\s*:\s*(.*)$""", clean_stripped)
            if m_run_inline:
                run_val = m_run_inline.group(1).strip()
                if not YAML_BLOCK_SCALAR_RE.search(clean):
                    if "${{" in run_val:
                        errors.append(
                            f"[gh-actions] Direct '${{{{ ... }}}}' expression interpolation inside run: in {rel}:{lineno} (use env: indirection)"
                        )
                    seq_m = re.match(r"^(\s*-\s+)", clean)
                    run_scalar_indent = seq_m.end() if seq_m else indent
                    if run_val and run_val[0] in ("'", '"'):
                        if not _scalar_closes_quote(run_val[1:], run_val[0]):
                            in_run_plain_scalar = True
                            run_scalar_quote = run_val[0]
                    else:
                        in_run_plain_scalar = True
                        run_scalar_quote = None
            else:
                for flow_run in YAML_FLOW_RUN_RE.finditer(clean):
                    if "${{" in flow_run.group(1):
                        errors.append(
                            f"[gh-actions] Direct '${{{{ ... }}}}' expression interpolation inside flow run: in {rel}:{lineno} (use env: indirection)"
                        )

            if YAML_BLOCK_SCALAR_RE.search(clean):
                seq_m = re.match(r"^(\s*-\s+)", clean)
                block_scalar_indent = seq_m.end() if seq_m else indent
                in_run_block_scalar = bool(re.match(r"""^(?:-\s+)?['"]?run['"]?\s*:""", clean_stripped))
                if in_github_script_script_block:
                    block_scalar_indent = github_script_script_indent

        _flush_checkout()

        if wf.name in {"deploy.yml", "deploy.yaml"} or has_workflow_run_trigger:
            errors.extend(check_deploy_workflow_guards(rel, content))

        if not has_top_permissions:
            errors.append(f"[gh-actions] Missing top-level 'permissions:' block in {rel}")

    return errors
