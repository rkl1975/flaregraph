"""TypeScript/JavaScript call-site SQL extraction helpers."""

from __future__ import annotations

import re

from .analyzer import _has_valid_tenant_predicate
from .lexer import _strip_sql_comments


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


def _verified_conditions_builders(text: str, clean_sql: str, before_pos: int) -> set[str]:
    """Return variable names interpolated as `${arr.join(" AND ")}` whose array literal has a valid tenant_id predicate."""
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
        for elem in _split_js_array_elements(arr_body):
            lit = _extract_single_string_literal(elem)
            if lit is None:
                continue
            elem_sql = _strip_sql_comments(lit).strip()
            elem_sql = re.sub(
                r"\b(IN|VALUES)\s*\(\s*\$\{[^}]+\}\s*\)",
                r"\1 (?)",
                elem_sql,
                flags=re.IGNORECASE,
            )
            ok, _ = _has_valid_tenant_predicate(elem_sql)
            if ok:
                verified.add(arr_name)
                break
    return verified


def _resolve_local_const_sql(text: str, var_name: str, before_pos: int) -> tuple[str | None, int]:
    r"""Resolve `const <var_name> = \`...\`` before call site. Returns (raw_sql, decl_pos)."""
    prefix = text[:before_pos]
    assign_re = re.compile(rf"\b(?:const|let)\s+{re.escape(var_name)}\s*=\s*([`\"'])")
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
