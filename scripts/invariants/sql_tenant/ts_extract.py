"""TypeScript/JavaScript call-site SQL extraction helpers."""

from __future__ import annotations

import re

from .analyzer import _has_valid_tenant_predicate
from .lexer import _split_top_level, _strip_sql_comments


def _extract_balanced_call_arg(text: str, open_paren_idx: int) -> str | None:
    depth = 0
    i = open_paren_idx
    n = len(text)
    in_str: str | None = None
    while i < n:
        ch = text[i]
        if in_str:
            if ch == "\\" and i + 1 < n:
                i += 2
                continue
            if ch == in_str:
                in_str = None
            i += 1
            continue
        if ch in ("'", '"', "`"):
            in_str = ch
        elif ch == "(":
            depth += 1
        elif ch == ")":
            depth -= 1
            if depth == 0:
                return text[open_paren_idx + 1 : i].strip().rstrip(",").strip()
        i += 1
    return None


def _extract_single_string_literal(expr: str) -> str | None:
    """Return inner contents if expr is a single unbroken JS/TS string or template literal."""
    s = expr.strip()
    if len(s) < 2 or s[0] not in ("'", '"', "`") or s[-1] != s[0]:
        return None
    quote = s[0]
    i = 1
    n = len(s)
    while i < n:
        ch = s[i]
        if ch == "\\" and i + 1 < n:
            i += 2
            continue
        if quote == "`" and ch == "$" and i + 1 < n and s[i + 1] == "{":
            depth = 1
            i += 2
            inner_str: str | None = None
            while i < n and depth > 0:
                c2 = s[i]
                if inner_str:
                    if c2 == "\\" and i + 1 < n:
                        i += 2
                        continue
                    if c2 == inner_str:
                        inner_str = None
                else:
                    if c2 in ("'", '"', "`"):
                        inner_str = c2
                    elif c2 == "{":
                        depth += 1
                    elif c2 == "}":
                        depth -= 1
                i += 1
            if depth != 0:
                return None
            continue
        if ch == quote:
            return s[1:-1] if i == n - 1 else None
        i += 1
    return None


def _extract_balanced_bracket_content(text: str, open_bracket_idx: int) -> str | None:
    depth = 0
    i = open_bracket_idx
    n = len(text)
    in_str: str | None = None
    while i < n:
        ch = text[i]
        if in_str:
            if ch == "\\" and i + 1 < n:
                i += 2
                continue
            if ch == in_str:
                in_str = None
            i += 1
            continue
        if ch in ("'", '"', "`"):
            in_str = ch
        elif ch == "[":
            depth += 1
        elif ch == "]":
            depth -= 1
            if depth == 0:
                return text[open_bracket_idx + 1 : i]
        i += 1
    return None


def _split_js_array_elements(arr_body: str) -> list[str]:
    elems: list[str] = []
    depth = 0
    in_str: str | None = None
    start = 0
    i = 0
    n = len(arr_body)
    while i < n:
        ch = arr_body[i]
        if in_str:
            if ch == "\\" and i + 1 < n:
                i += 2
                continue
            if ch == in_str:
                in_str = None
            i += 1
            continue
        if ch in ("'", '"', "`"):
            in_str = ch
        elif ch in ("(", "[", "{"):
            depth += 1
        elif ch in (")", "]", "}"):
            depth = max(0, depth - 1)
        elif ch == "," and depth == 0:
            elem = arr_body[start:i].strip()
            if elem:
                elems.append(elem)
            start = i + 1
        i += 1
    tail = arr_body[start:].strip()
    if tail:
        elems.append(tail)
    return elems


def _has_balanced_sql_parens(sql: str) -> bool:
    depth = 0
    in_sq = False
    i = 0
    n = len(sql)
    while i < n:
        ch = sql[i]
        if in_sq:
            if ch == "'" and i + 1 < n and sql[i + 1] == "'":
                i += 2
                continue
            if ch == "'":
                in_sq = False
        elif ch == "'":
            in_sq = True
        elif ch == "(":
            depth += 1
        elif ch == ")":
            depth -= 1
            if depth < 0:
                return False
        i += 1
    return depth == 0


def _validate_condition_elem(elem: str) -> tuple[bool, bool]:
    """Return (is_safe, has_valid_tenant_predicate) for a conditions element or push argument."""
    lit = _extract_single_string_literal(elem)
    if lit is None:
        return (False, False)
    elem_sql = _strip_sql_comments(lit).strip()
    if not elem_sql:
        return (False, False)
    elem_sql = re.sub(
        r"\b(IN|VALUES)\s*\(\s*\$\{\s*[A-Za-z_][A-Za-z0-9_]*\s*\}\s*\)",
        r"\1 (?)",
        elem_sql,
        flags=re.IGNORECASE,
    )
    if "${" in elem_sql:
        return (False, False)
    if not _has_balanced_sql_parens(elem_sql):
        return (False, False)
    if len(_split_top_level(elem_sql, "OR")) > 1:
        return (False, False)
    ok, reason = _has_valid_tenant_predicate(elem_sql)
    if reason and "tautology" in reason:
        return (False, False)
    return (True, ok)


def _verified_conditions_builders(text: str, clean_sql: str, before_pos: int) -> set[str]:
    """Return variable names interpolated as `${arr.join(" AND ")}` whose elements and pushes are safe and include a valid tenant_id predicate."""
    verified: set[str] = set()
    prefix = text[:before_pos]
    for cond_m in re.finditer(
        r"\$\{\s*([A-Za-z_][A-Za-z0-9_]*)\.join\(\s*['\"]\s*AND\s*['\"]\s*\)\s*\}",
        clean_sql,
    ):
        arr_name = cond_m.group(1)
        if arr_name in verified:
            continue
        arr_matches = list(
            re.finditer(
                rf"\b(?:const|let)\s+{re.escape(arr_name)}(?:\s*:\s*[^=]+)?\s*=\s*\[",
                prefix,
            )
        )
        if not arr_matches:
            continue
        open_idx = arr_matches[-1].end() - 1
        arr_body = _extract_balanced_bracket_content(prefix, open_idx)
        if arr_body is None:
            continue
        all_safe = True
        has_tenant = False
        for elem in _split_js_array_elements(arr_body):
            safe, ok_tenant = _validate_condition_elem(elem)
            if not safe:
                all_safe = False
                break
            if ok_tenant:
                has_tenant = True
        if not all_safe or not has_tenant:
            continue
        after_decl = prefix[open_idx + len(arr_body) + 2 :]
        for push_m in re.finditer(rf"\b{re.escape(arr_name)}\s*\.\s*push\s*\(", after_decl):
            push_arg = _extract_balanced_call_arg(after_decl, push_m.end() - 1)
            if push_arg is None or not push_arg.strip():
                all_safe = False
                break
            for arg_elem in _split_js_array_elements(push_arg):
                safe, _ = _validate_condition_elem(arg_elem)
                if not safe:
                    all_safe = False
                    break
            if not all_safe:
                break
        if all_safe and has_tenant:
            verified.add(arr_name)
    return verified


def _resolve_local_const_sql(text: str, var_name: str, before_pos: int) -> tuple[str | None, int]:
    r"""Resolve `const <var_name> = \`...\`` before call site. Returns (raw_sql, decl_pos)."""
    prefix = text[:before_pos]
    assign_re = re.compile(rf"\bconst\s+{re.escape(var_name)}\s*=\s*([`\"'])")
    matches = list(assign_re.finditer(prefix))
    if not matches:
        return (None, before_pos)
    m = matches[-1]
    quote = m.group(1)
    start = m.end()
    i = start
    n = len(prefix)
    while i < n:
        ch = prefix[i]
        if ch == "\\" and i + 1 < n:
            i += 2
            continue
        if quote == "`" and ch == "$" and i + 1 < n and prefix[i + 1] == "{":
            depth = 1
            i += 2
            inner_str: str | None = None
            while i < n and depth > 0:
                c2 = prefix[i]
                if inner_str:
                    if c2 == "\\" and i + 1 < n:
                        i += 2
                        continue
                    if c2 == inner_str:
                        inner_str = None
                else:
                    if c2 in ("'", '"', "`"):
                        inner_str = c2
                    elif c2 == "{":
                        depth += 1
                    elif c2 == "}":
                        depth -= 1
                i += 1
            continue
        if ch == quote:
            # Verify no trailing concatenation (`+ ...`) before statement boundary
            tail_ws = i + 1
            while tail_ws < n and prefix[tail_ws] in (" ", "\t", "\r", "\n"):
                tail_ws += 1
            if tail_ws < n and prefix[tail_ws] == "+":
                return (None, m.start())
            return (prefix[start:i], m.start())
        i += 1
    return (None, before_pos)
