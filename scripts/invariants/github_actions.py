"""GitHub Actions workflow security & deploy-guard invariant checks."""

from __future__ import annotations

from pathlib import Path
import re


SHA_PIN_RE = re.compile(r"@[0-9a-f]{40}$")
YAML_USES_RE = re.compile(r"^\s*(?:-\s+)?uses:\s*['\"]?([^'\"\s#]+)['\"]?")
YAML_BLOCK_SCALAR_RE = re.compile(r":\s*[|>][+-]?\d*\s*(?:#.*)?$")


def strip_yaml_inline_comment(line: str) -> str:
    in_single = False
    in_double = False
    for idx, ch in enumerate(line):
        if ch == "'" and not in_double:
            in_single = not in_single
        elif ch == '"' and not in_single:
            in_double = not in_double
        elif ch == "#" and not in_single and not in_double:
            if idx == 0 or line[idx - 1].isspace():
                return line[:idx].rstrip()
    return line.rstrip()


def check_deploy_workflow_guards(rel: Path, content: str) -> list[str]:
    """Enforce strict workflow_run security guards on deploy.yml without matching YAML comments."""
    errors: list[str] = []
    lines = content.splitlines()

    in_on = False
    in_on_flow = False
    on_indent = -1
    on_child_indent: int | None = None
    in_jobs = False
    jobs_child_indent: int | None = None
    current_job: str | None = None
    job_indent = -1
    job_child_indent: int | None = None
    has_workflow_run = False
    job_ifs: dict[str, str | None] = {}

    def _check_on_tokens(text_val: str, lineno: int) -> None:
        nonlocal has_workflow_run
        if re.search(r"\bpush\b", text_val):
            errors.append(
                f"[deploy-guard] Forbidden direct 'push' trigger in {rel}:{lineno} "
                "(must gate on CI via workflow_run)"
            )
        if re.search(r"\bpull_request_target\b", text_val):
            errors.append(
                f"[deploy-guard] Forbidden 'pull_request_target' trigger in {rel}:{lineno}"
            )
        if re.search(r"\bworkflow_run\b", text_val):
            has_workflow_run = True

    idx = 0
    while idx < len(lines):
        raw = lines[idx]
        idx += 1
        if not raw.strip() or raw.lstrip().startswith("#"):
            continue
        clean = strip_yaml_inline_comment(raw)
        stripped = clean.strip()
        if not stripped:
            continue
        indent = len(raw) - len(raw.lstrip(" "))

        if in_on_flow:
            _check_on_tokens(stripped, idx)
            if "]" in stripped:
                in_on_flow = False
                in_on = False
            continue

        if indent == 0:
            m_on = re.match(r"^on\s*:(.*)$", stripped)
            in_on = bool(m_on)
            in_on_flow = False
            on_indent = indent if in_on else -1
            on_child_indent = None
            if m_on:
                inline_val = m_on.group(1).strip()
                if inline_val:
                    _check_on_tokens(inline_val, idx)
                    if "[" in inline_val and "]" not in inline_val:
                        in_on_flow = True
            in_jobs = bool(re.match(r"^jobs\s*:", stripped))
            jobs_child_indent = None
            current_job = None
            job_indent = -1
            job_child_indent = None
            continue

        if in_on and indent > on_indent:
            if on_child_indent is None:
                on_child_indent = indent
            if indent == on_child_indent:
                if re.match(r"^push\s*:", stripped):
                    errors.append(
                        f"[deploy-guard] Forbidden direct 'push:' trigger in {rel}:{idx} "
                        "(must gate on CI via workflow_run)"
                    )
                elif re.match(r"^pull_request_target\s*:", stripped):
                    errors.append(
                        f"[deploy-guard] Forbidden 'pull_request_target:' trigger in {rel}:{idx}"
                    )
                elif re.match(r"^workflow_run\s*:", stripped):
                    has_workflow_run = True
                elif re.match(r"^-\s+", stripped):
                    _check_on_tokens(stripped[1:].strip(), idx)

        if in_jobs:
            if jobs_child_indent is None:
                jobs_child_indent = indent
            if indent == jobs_child_indent:
                m_job = re.match(r"^([A-Za-z0-9_-]+)\s*:", stripped)
                if m_job:
                    current_job = m_job.group(1)
                    job_ifs.setdefault(current_job, None)
                    job_indent = indent
                    job_child_indent = None
                    continue
                current_job = None
                job_indent = -1
                job_child_indent = None
            elif indent < jobs_child_indent:
                current_job = None
                job_indent = -1
                job_child_indent = None

            if current_job is not None and indent > job_indent:
                if job_child_indent is None:
                    job_child_indent = indent
                if indent == job_child_indent:
                    m_if = re.match(r"^if\s*:\s*(.*)$", stripped)
                    if m_if:
                        val = m_if.group(1).strip()
                        if re.fullmatch(r"[|>][+-]?\d*", val) or not val:
                            parts: list[str] = []
                            while idx < len(lines):
                                nxt = lines[idx]
                                if not nxt.strip():
                                    idx += 1
                                    continue
                                nxt_indent = len(nxt) - len(nxt.lstrip(" "))
                                if nxt_indent <= indent:
                                    break
                                nxt_clean = strip_yaml_inline_comment(nxt).strip()
                                if nxt_clean:
                                    parts.append(nxt_clean)
                                idx += 1
                            job_ifs[current_job] = " ".join(parts)
                        else:
                            job_ifs[current_job] = val

    if has_workflow_run:
        if not job_ifs:
            errors.append(
                f"[deploy-guard] Missing jobs under workflow_run in {rel}"
            )
        else:
            required_guards = (
                ("event == 'push'", re.compile(r"github\.event\.workflow_run\.event\s*==\s*['\"]push['\"]")),
                (
                    "head_repository.full_name == github.repository",
                    re.compile(r"github\.event\.workflow_run\.head_repository\.full_name\s*==\s*github\.repository"),
                ),
                (
                    "workflow_run.path == '.github/workflows/ci.yml'",
                    re.compile(r"github\.event\.workflow_run\.path\s*==\s*['\"]\.github/workflows/ci\.yml['\"]"),
                ),
            )
            for job_name, job_if_expr in job_ifs.items():
                if not job_if_expr:
                    errors.append(
                        f"[deploy-guard] Missing jobs.{job_name}.if expression in {rel} for workflow_run"
                    )
                    continue
                for label, pattern in required_guards:
                    if not pattern.search(job_if_expr):
                        errors.append(
                            f"[deploy-guard] jobs.{job_name}.if in {rel} missing required workflow_run guard: {label}"
                        )

    return errors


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

            if re.match(r"^permissions\s*:", clean_stripped):
                if indent == 0:
                    has_top_permissions = True
                    in_top_permissions = True
                in_permissions_block = True
                permissions_indent = indent
                after_colon = clean_stripped.split(":", 1)[1].strip()
                if after_colon == "write-all":
                    errors.append(
                        f"[gh-actions] Forbidden 'permissions: write-all' in {rel}:{lineno}"
                    )
                continue

            if in_permissions_block or in_top_permissions:
                if "write-all" in clean_stripped:
                    errors.append(
                        f"[gh-actions] Forbidden 'write-all' permission in {rel}:{lineno}"
                    )

            uses_match = YAML_USES_RE.match(clean)
            if uses_match:
                ref = uses_match.group(1)
                if not SHA_PIN_RE.search(ref):
                    errors.append(
                        f"[gh-actions] Unpinned 'uses:' reference in {rel}:{lineno}: {ref} "
                        "(must pin to 40-hex commit SHA)"
                    )

            if YAML_BLOCK_SCALAR_RE.search(raw_line):
                block_scalar_indent = indent

        if not has_top_permissions:
            errors.append(f"[gh-actions] Missing top-level 'permissions:' block in {rel}")

    return errors
