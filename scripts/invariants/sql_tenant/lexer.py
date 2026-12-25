"""SQL comment stripping, hashing, identifier normalization, and top-level splitting."""

from __future__ import annotations

import hashlib
import re


SQL_TABLE_IDENT_PAT = r"""(?:(?:["`[]?[a-zA-Z_][a-zA-Z0-9_]*["`\]]?\s*\.\s*)?(?:"[a-zA-Z_][a-zA-Z0-9_]*"|`[a-zA-Z_][a-zA-Z0-9_]*`|\[[a-zA-Z_][a-zA-Z0-9_]*\]|[a-zA-Z_][a-zA-Z0-9_]*))"""


def _strip_sql_comments(sql: str) -> str:
    out: list[str] = []
    i = 0
    n = len(sql)
    in_sq = False
    while i < n:
        ch = sql[i]
        if in_sq:
            out.append(ch)
            if ch == "'" and i + 1 < n and sql[i + 1] == "'":
                out.append("'")
                i += 2
                continue
            if ch == "'":
                in_sq = False
            i += 1
            continue
        if ch == "'":
            in_sq = True
            out.append(ch)
            i += 1
        elif ch == "-" and i + 1 < n and sql[i + 1] == "-":
            i += 2
            while i < n and sql[i] != "\n":
                i += 1
            out.append(" ")
        elif ch == "/" and i + 1 < n and sql[i + 1] == "*":
            i += 2
            while i + 1 < n and not (sql[i] == "*" and sql[i + 1] == "/"):
                i += 1
            i += 2
            out.append(" ")
        else:
            out.append(ch)
            i += 1
    return "".join(out)


def normalize_sql(sql: str) -> str:
    cleaned = _strip_sql_comments(sql)
    return re.sub(r"\s+", " ", cleaned).strip()


def sql_sha256(sql: str) -> str:
    return hashlib.sha256(normalize_sql(sql).encode("utf-8")).hexdigest()


def _split_top_level_char(expr: str, sep: str) -> list[str]:
    """Split SQL expression by a single top-level separator character (outside parens and quotes)."""
    parts: list[str] = []
    depth = 0
    in_sq = False
    in_dq = False
    i = 0
    n = len(expr)
    start = 0
    while i < n:
        ch = expr[i]
        if in_sq:
            if ch == "'" and i + 1 < n and expr[i + 1] == "'":
                i += 2
                continue
            if ch == "'":
                in_sq = False
            i += 1
            continue
        if in_dq:
            if ch == '"' and i + 1 < n and expr[i + 1] == '"':
                i += 2
                continue
            if ch == '"':
                in_dq = False
            i += 1
            continue
        if ch == "'":
            in_sq = True
        elif ch == '"':
            in_dq = True
        elif ch == "(":
            depth += 1
        elif ch == ")":
            depth = max(0, depth - 1)
        elif depth == 0 and ch == sep:
            parts.append(expr[start:i].strip())
            start = i + 1
        i += 1
    parts.append(expr[start:].strip())
    return parts


def _split_top_level_set_ops(expr: str) -> list[str]:
    """Split SQL expression on top-level UNION / UNION ALL / EXCEPT / INTERSECT."""
    parts: list[str] = []
    depth = 0
    in_sq = False
    i = 0
    n = len(expr)
    start = 0
    while i < n:
        ch = expr[i]
        if in_sq:
            if ch == "'" and i + 1 < n and expr[i + 1] == "'":
                i += 2
                continue
            if ch == "'":
                in_sq = False
            i += 1
            continue
        if ch == "'":
            in_sq = True
            i += 1
            continue
        if ch == "(":
            depth += 1
        elif ch == ")":
            depth = max(0, depth - 1)
        elif depth == 0 and (i == 0 or not (expr[i - 1].isalnum() or expr[i - 1] == "_")):
            m_op = re.match(r"(?:UNION(?:\s+ALL)?|EXCEPT|INTERSECT)\b", expr[i:], re.IGNORECASE)
            if m_op:
                parts.append(expr[start:i].strip())
                i += m_op.end()
                start = i
                continue
        i += 1
    parts.append(expr[start:].strip())
    return parts


def _normalize_sql_table_ident(raw: str) -> str:
    """Normalize optional schema prefix (main./temp.) and SQL quotes around a table identifier."""
    tok = raw.strip()
    if "." in tok:
        tok = tok.rsplit(".", 1)[-1].strip()
    if len(tok) >= 2 and (
        (tok[0] == '"' and tok[-1] == '"')
        or (tok[0] == "`" and tok[-1] == "`")
        or (tok[0] == "[" and tok[-1] == "]")
    ):
        tok = tok[1:-1]
    return tok.lower()


def _split_top_level(expr: str, keyword: str) -> list[str]:
    """Split SQL expression by a top-level keyword (outside parens and single quotes)."""
    parts: list[str] = []
    depth = 0
    in_sq = False
    i = 0
    n = len(expr)
    kw_len = len(keyword)
    start = 0
    while i < n:
        ch = expr[i]
        if in_sq:
            if ch == "'" and i + 1 < n and expr[i + 1] == "'":
                i += 2
                continue
            if ch == "'":
                in_sq = False
            i += 1
            continue
        if ch == "'":
            in_sq = True
            i += 1
            continue
        if ch == "(":
            depth += 1
        elif ch == ")":
            depth = max(0, depth - 1)
        elif depth == 0:
            if (
                expr[i : i + kw_len].upper() == keyword.upper()
                and (i == 0 or not (expr[i - 1].isalnum() or expr[i - 1] == "_"))
                and (i + kw_len == n or not (expr[i + kw_len].isalnum() or expr[i + kw_len] == "_"))
            ):
                parts.append(expr[start:i].strip())
                start = i + kw_len
                i += kw_len
                continue
        i += 1
    parts.append(expr[start:].strip())
    return parts


def _extract_parenthesized_subqueries(sql: str) -> tuple[str, list[str]]:
    """Extract parenthesized (SELECT ...) / (WITH ...) subqueries and replace with placeholder."""
    subqueries: list[str] = []
    out: list[str] = []
    i = 0
    n = len(sql)
    in_sq = False
    while i < n:
        ch = sql[i]
        if in_sq:
            out.append(ch)
            if ch == "'" and i + 1 < n and sql[i + 1] == "'":
                out.append("'")
                i += 2
                continue
            if ch == "'":
                in_sq = False
            i += 1
            continue
        if ch == "'":
            in_sq = True
            out.append(ch)
            i += 1
            continue
        if ch == "(":
            # Look ahead past whitespace for SELECT or WITH
            j = i + 1
            while j < n and sql[j].isspace():
                j += 1
            if re.match(r"(?:SELECT|WITH)\b", sql[j:], re.IGNORECASE):
                depth = 1
                k = i + 1
                inner_sq = False
                while k < n and depth > 0:
                    c2 = sql[k]
                    if inner_sq:
                        if c2 == "'" and k + 1 < n and sql[k + 1] == "'":
                            k += 2
                            continue
                        if c2 == "'":
                            inner_sq = False
                    else:
                        if c2 == "'":
                            inner_sq = True
                        elif c2 == "(":
                            depth += 1
                        elif c2 == ")":
                            depth -= 1
                    k += 1
                inner = sql[i + 1 : k - 1].strip()
                subqueries.append(inner)
                out.append("(__SUBQUERY__)")
                i = k
                continue
        out.append(ch)
        i += 1
    return ("".join(out), subqueries)
