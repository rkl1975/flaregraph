"""GitHub Actions workflow security invariant checks."""

from __future__ import annotations

from pathlib import Path
import re

from .gh_deploy_guards import check_deploy_workflow_guards, strip_yaml_inline_comment


SHA_PIN_RE = re.compile(r"@[0-9a-f]{40}$")
YAML_USES_RE = re.compile(
    r"""^\s*(?:-\s+(?:\{\s*)?)?(?:['"]?uses['"]?\s*:\s*['"]?([^'"\s#,}]+)['"]?)"""
)
YAML_FLOW_USES_RE = re.compile(r"""[{,]\s*['"]?uses['"]?\s*:\s*['"]?([^'"\s#,}]+)['"]?""")
YAML_PERM_RE = re.compile(r"""^['"]?permissions['"]?\s*:""")
YAML_FLOW_PERM_RE = re.compile(r"""[{,]\s*['"]?permissions['"]?\s*:\s*['"]?([^'"\s,}]+)['"]?""")
YAML_BLOCK_SCALAR_RE = re.compile(r":\s*[|>](?:[+-]\d?|\d[+-]?)?\s*$")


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

        if wf.name in {"deploy.yml", "deploy.yaml"}:
            errors.extend(check_deploy_workflow_guards(rel, content))

        has_top_permissions = False
        in_top_permissions = False
        in_permissions_block = False
        permissions_indent = -1
        block_scalar_indent: int | None = None

        for lineno, raw_line in enumerate(content.splitlines(), start=1):
            if not raw_line.strip():
                continue

            indent = len(raw_line) - len(raw_line.lstrip(" "))
            stripped = raw_line.strip()

            if block_scalar_indent is not None:
                if indent > block_scalar_indent:
                    continue
                block_scalar_indent = None

            if stripped.startswith("#"):
                continue

            clean = strip_yaml_inline_comment(raw_line)
            clean_stripped = clean.strip()
            if not clean_stripped:
                continue

            if indent == 0:
                in_top_permissions = False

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

            if YAML_BLOCK_SCALAR_RE.search(clean):
                seq_m = re.match(r"^(\s*-\s+)", clean)
                block_scalar_indent = seq_m.end() if seq_m else indent

        if not has_top_permissions:
            errors.append(f"[gh-actions] Missing top-level 'permissions:' block in {rel}")

    return errors
