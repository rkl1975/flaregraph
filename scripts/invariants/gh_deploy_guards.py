"""Deploy workflow_run guard and YAML inline-comment stripping helpers."""

from __future__ import annotations

from pathlib import Path
import re


def decode_yaml_dq_escapes(text: str) -> str:
    """Decode YAML double-quoted unicode/hex escapes (e.g. \\u0075 -> u) so obfuscated keys cannot bypass checks."""
    def _repl_dq(match: re.Match[str]) -> str:
        inner = match.group(1)

        def _repl_esc(esc: re.Match[str]) -> str:
            code = esc.group(1)
            if code.startswith("U"):
                return chr(int(code[1:], 16))
            if code.startswith("u"):
                return chr(int(code[1:], 16))
            if code.startswith("x"):
                return chr(int(code[1:], 16))
            return esc.group(0)

        decoded = re.sub(
            r"\\(U[0-9a-fA-F]{8}|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2})",
            _repl_esc,
            inner,
        )
        return f'"{decoded}"'

    return re.sub(r'"((?:\\.|[^"\\])*)"', _repl_dq, text)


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


def _unwrap_parens(expr: str) -> str:
    s = expr.strip()
    while s.startswith("(") and s.endswith(")"):
        depth = 0
        wraps = True
        in_sq = False
        in_dq = False
        for idx, ch in enumerate(s):
            if ch == "'" and not in_dq:
                in_sq = not in_sq
            elif ch == '"' and not in_sq:
                in_dq = not in_dq
            elif not in_sq and not in_dq:
                if ch == "(":
                    depth += 1
                elif ch == ")":
                    depth -= 1
                    if depth == 0 and idx < len(s) - 1:
                        wraps = False
                        break
        if wraps:
            s = s[1:-1].strip()
        else:
            break
    return s


def _split_top_level_op(expr: str, op: str) -> list[str]:
    parts: list[str] = []
    depth = 0
    in_sq = False
    in_dq = False
    start = 0
    i = 0
    n = len(expr)
    op_len = len(op)
    while i < n:
        ch = expr[i]
        if ch == "'" and not in_dq:
            in_sq = not in_sq
        elif ch == '"' and not in_sq:
            in_dq = not in_dq
        elif not in_sq and not in_dq:
            if ch == "(":
                depth += 1
            elif ch == ")":
                depth = max(0, depth - 1)
            elif depth == 0 and expr[i : i + op_len] == op:
                parts.append(expr[start:i].strip())
                start = i + op_len
                i += op_len
                continue
        i += 1
    parts.append(expr[start:].strip())
    return parts


def check_deploy_workflow_guards(rel: Path, content: str) -> list[str]:
    """Enforce strict workflow_run security guards on deploy.yml without matching YAML comments."""
    errors: list[str] = []
    lines = content.splitlines()

    in_on = False
    in_on_flow = False
    on_flow_depth = 0
    in_workflow_run = False
    wf_run_indent = -1
    wf_run_list_key: str | None = None
    wf_run_list_indent = -1
    wf_run_workflows: list[str] = []
    wf_run_branches: list[str] = []
    on_indent = -1
    on_child_indent: int | None = None
    in_jobs = False
    jobs_child_indent: int | None = None
    current_job: str | None = None
    job_indent = -1
    job_child_indent: int | None = None
    has_workflow_run = False
    job_ifs: dict[str, str | None] = {}

    def _parse_yaml_list_items(raw_val: str) -> list[str]:
        s = raw_val.strip()
        if s.startswith("[") and s.endswith("]"):
            s = s[1:-1]
        out: list[str] = []
        for part in s.split(","):
            item = part.strip()
            if len(item) >= 2 and item[0] == item[-1] and item[0] in ("'", '"'):
                item = item[1:-1].strip()
            if item:
                out.append(item)
        return out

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
        clean = decode_yaml_dq_escapes(strip_yaml_inline_comment(raw))
        stripped = clean.strip()
        if not stripped:
            continue
        indent = len(raw) - len(raw.lstrip(" "))

        if in_on_flow:
            _check_on_tokens(stripped, idx)
            on_flow_depth += (
                stripped.count("[")
                + stripped.count("{")
                - stripped.count("]")
                - stripped.count("}")
            )
            if on_flow_depth <= 0:
                in_on_flow = False
                on_flow_depth = 0
                in_on = False
            continue

        if indent == 0:
            m_on = re.match(r"""^['"]?on['"]?\s*:(.*)$""", stripped)
            in_on = bool(m_on)
            in_on_flow = False
            on_flow_depth = 0
            on_indent = indent if in_on else -1
            on_child_indent = None
            if m_on:
                inline_val = m_on.group(1).strip()
                if inline_val:
                    _check_on_tokens(inline_val, idx)
                    delta = (
                        inline_val.count("[")
                        + inline_val.count("{")
                        - inline_val.count("]")
                        - inline_val.count("}")
                    )
                    if delta > 0:
                        in_on_flow = True
                        on_flow_depth = delta
            in_jobs = bool(re.match(r"""^['"]?jobs['"]?\s*:""", stripped))
            jobs_child_indent = None
            current_job = None
            job_indent = -1
            job_child_indent = None
            continue

        if in_on and indent > on_indent:
            if on_child_indent is None:
                on_child_indent = indent
                if stripped.startswith("{") or stripped.startswith("["):
                    _check_on_tokens(stripped, idx)
                    delta = (
                        stripped.count("[")
                        + stripped.count("{")
                        - stripped.count("]")
                        - stripped.count("}")
                    )
                    if delta > 0:
                        in_on_flow = True
                        on_flow_depth = delta
                    continue
            if indent == on_child_indent:
                in_workflow_run = False
                wf_run_list_key = None
                if re.match(r"""^['"]?push['"]?\s*:""", stripped):
                    errors.append(
                        f"[deploy-guard] Forbidden direct 'push:' trigger in {rel}:{idx} "
                        "(must gate on CI via workflow_run)"
                    )
                elif re.match(r"""^['"]?pull_request_target['"]?\s*:""", stripped):
                    errors.append(
                        f"[deploy-guard] Forbidden 'pull_request_target:' trigger in {rel}:{idx}"
                    )
                elif re.match(r"""^['"]?workflow_run['"]?\s*:""", stripped):
                    has_workflow_run = True
                    in_workflow_run = True
                    wf_run_indent = indent
                elif re.match(r"^-\s+", stripped):
                    _check_on_tokens(stripped[1:].strip(), idx)
            elif in_workflow_run and indent > wf_run_indent:
                if wf_run_list_key is not None and indent <= wf_run_list_indent:
                    wf_run_list_key = None
                m_wf_key = re.match(r"""^['"]?(workflows|branches)['"]?\s*:(.*)$""", stripped)
                if m_wf_key:
                    kname = m_wf_key.group(1)
                    kval = m_wf_key.group(2).strip()
                    if kval:
                        items = _parse_yaml_list_items(kval)
                        if kname == "workflows":
                            wf_run_workflows.extend(items)
                        else:
                            wf_run_branches.extend(items)
                        wf_run_list_key = None
                    else:
                        wf_run_list_key = kname
                        wf_run_list_indent = indent
                elif wf_run_list_key is not None and re.match(r"^-\s+", stripped):
                    items = _parse_yaml_list_items(stripped[1:].strip())
                    if wf_run_list_key == "workflows":
                        wf_run_workflows.extend(items)
                    else:
                        wf_run_branches.extend(items)

        if in_jobs:
            if jobs_child_indent is None:
                jobs_child_indent = indent
            if indent == jobs_child_indent:
                m_job = re.match(r"""^['"]?([A-Za-z0-9_-]+)['"]?\s*:""", stripped)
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
                    m_if = re.match(r"""^['"]?if['"]?\s*:\s*(.*)$""", stripped)
                    if m_if:
                        val = m_if.group(1).strip()
                        if re.fullmatch(r"[|>](?:[+-]\d?|\d[+-]?)?", val) or not val:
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

    if not has_workflow_run:
        errors.append(f"[deploy-guard] Missing required 'workflow_run' trigger in {rel}")
    else:
        if not wf_run_workflows or set(wf_run_workflows) != {"CI"}:
            errors.append(
                f"[deploy-guard] on.workflow_run.workflows in {rel} must be constrained to ['CI'] (got {wf_run_workflows})"
            )
        if not wf_run_branches or any("*" in b or "?" in b for b in wf_run_branches) or not set(wf_run_branches).issubset({"main", "staging"}):
            errors.append(
                f"[deploy-guard] on.workflow_run.branches in {rel} must explicitly restrict to main/staging without wildcards (got {wf_run_branches})"
            )
        if not job_ifs:
            errors.append(f"[deploy-guard] Missing jobs under workflow_run in {rel}")
        else:
            required_guards = (
                ("event == 'push'", re.compile(r"^github\.event\.workflow_run\.event\s*==\s*['\"]push['\"]$")),
                (
                    "head_repository.full_name == github.repository",
                    re.compile(r"^github\.event\.workflow_run\.head_repository\.full_name\s*==\s*github\.repository$"),
                ),
                (
                    "workflow_run.path == '.github/workflows/ci.yml'",
                    re.compile(r"^github\.event\.workflow_run\.path\s*==\s*['\"]\.github/workflows/ci\.yml['\"]$"),
                ),
                (
                    "workflow_run.conclusion == 'success'",
                    re.compile(r"^github\.event\.workflow_run\.conclusion\s*==\s*['\"]success['\"]$"),
                ),
            )
            dispatch_re = re.compile(r"^github\.event_name\s*==\s*['\"]workflow_dispatch['\"]$")
            for job_name, job_if_expr in job_ifs.items():
                if not job_if_expr:
                    errors.append(
                        f"[deploy-guard] Missing jobs.{job_name}.if expression in {rel} for workflow_run"
                    )
                    continue
                unwrapped_expr = _unwrap_parens(job_if_expr)
                branches = _split_top_level_op(unwrapped_expr, "||")
                for branch in branches:
                    b_clean = _unwrap_parens(branch)
                    if re.search(r"\balways\s*\(\s*\)", b_clean, re.IGNORECASE) or b_clean.lower() == "true":
                        errors.append(
                            f"[deploy-guard] jobs.{job_name}.if in {rel} contains unguarded branch: {b_clean}"
                        )
                        continue
                    and_terms = [_unwrap_parens(t) for t in _split_top_level_op(b_clean, "&&")]
                    if any(dispatch_re.match(t) for t in and_terms):
                        def _restricts_github_ref(expr: str) -> bool:
                            e = _unwrap_parens(expr)
                            if re.match(
                                r"^github\.ref\s*==\s*['\"]refs/heads/(?:main|staging)['\"]$",
                                e,
                            ):
                                return True
                            or_parts = _split_top_level_op(e, "||")
                            if len(or_parts) > 1:
                                return all(_restricts_github_ref(p) for p in or_parts)
                            and_parts = _split_top_level_op(e, "&&")
                            if len(and_parts) > 1:
                                return any(_restricts_github_ref(p) for p in and_parts)
                            return False

                        if not _restricts_github_ref(b_clean):
                            errors.append(
                                f"[deploy-guard] jobs.{job_name}.if workflow_dispatch branch in {rel} must restrict github.ref as a top-level AND term"
                            )
                        continue
                    for label, pattern in required_guards:
                        if not any(pattern.match(t) for t in and_terms):
                            errors.append(
                                f"[deploy-guard] jobs.{job_name}.if in {rel} missing required workflow_run guard: {label}"
                            )

    uncommented_lines = [
        strip_yaml_inline_comment(line)
        for line in content.splitlines()
        if not line.lstrip().startswith("#")
    ]
    if not any(re.search(r"gh\s+api[^\n]*git/ref/heads/", line) for line in uncommented_lines):
        errors.append(
            f"[deploy-guard] {rel} missing required gh api branch freshness check (git/ref/heads/)"
        )

    return errors
