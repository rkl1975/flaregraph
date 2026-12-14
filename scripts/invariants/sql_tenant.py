"""Static D1 tenant_id scoping invariant checks."""

from __future__ import annotations

import hashlib
from pathlib import Path
import re

from .common import iter_dir_files


TENANT_OWNED_TABLES = frozenset(
    {
        "episodes",
        "entities",
        "edges",
        "episode_entities",
        "communities",
        "sagas",
        "groups",
        "api_keys",
        "confirm_tokens",
        "ingestion_dlq",
    }
)
FTS_TABLES = frozenset({"entities_fts", "edges_fts", "episodes_fts"})
ALL_SCOPED_TABLES = TENANT_OWNED_TABLES | FTS_TABLES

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


def load_tenant_allowlist(root: Path) -> tuple[set[str], list[str]]:
    allow_path = root / "scripts" / "tenant-global-allowlist.txt"
    if not allow_path.is_file():
        return (set(), [])
    hashes: set[str] = set()
    errors: list[str] = []
    for lineno, raw_line in enumerate(
        allow_path.read_text(encoding="utf-8").splitlines(), start=1
    ):
        line = raw_line.split("#", 1)[0].strip()
        if not line:
            continue
        if not re.fullmatch(r"[0-9a-f]{64}", line):
            errors.append(
                f"[tenant-scope] Malformed hash in scripts/tenant-global-allowlist.txt:{lineno} "
                "(expected 64-hex sha256(normalized_sql))"
            )
            continue
        hashes.add(line)
    return (hashes, errors)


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


def _has_valid_tenant_predicate(clause: str) -> tuple[bool, str | None]:
    """Verify a WHERE/ON clause has a top-level AND-ed tenant_id predicate without OR bypass or tautology."""
    if re.search(
        r"\b(?:[a-z_][a-z0-9_]*\.)?tenant_id\s*=\s*(?:[a-z_][a-z0-9_]*\.)?tenant_id\b",
        clause,
        re.IGNORECASE,
    ):
        # Allow cross-alias JOIN equality (e.g. c.tenant_id = e.tenant_id) ONLY if aliases differ
        for tm in re.finditer(
            r"\b([a-z_][a-z0-9_]*\.)?tenant_id\s*=\s*([a-z_][a-z0-9_]*\.)?tenant_id\b",
            clause,
            re.IGNORECASE,
        ):
            lhs, rhs = (tm.group(1) or "").lower(), (tm.group(2) or "").lower()
            if lhs == rhs:
                return (False, "tautology tenant_id = tenant_id is forbidden")

    # Split top-level OR: EVERY OR branch must be tenant-scoped (prevents `WHERE tenant_id = ? OR uuid = ?`)
    or_branches = _split_top_level(clause, "OR")
    if len(or_branches) > 1:
        for branch in or_branches:
            ok, reason = _has_valid_tenant_predicate(branch)
            if not ok:
                return (False, reason or "ungrouped top-level OR bypasses tenant_id predicate")
        return (True, None)

    and_terms = _split_top_level(clause, "AND")
    last_reason: str | None = None
    for term in and_terms:
        orig = term.strip()
        if re.match(r"^NOT\b", orig, re.IGNORECASE):
            continue

        t = orig
        unwrapped = False
        while t.startswith("(") and t.endswith(")"):
            depth = 0
            wraps_all = True
            for idx, ch in enumerate(t):
                if ch == "(":
                    depth += 1
                elif ch == ")":
                    depth -= 1
                    if depth == 0 and idx < len(t) - 1:
                        wraps_all = False
                        break
            if wraps_all:
                t = t[1:-1].strip()
                unwrapped = True
            else:
                break

        if unwrapped:
            ok, reason = _has_valid_tenant_predicate(t)
            if ok:
                return (True, None)
            if reason:
                if "tautology" in reason:
                    return (False, reason)
                last_reason = reason
            continue

        if re.fullmatch(r"\$\{\s*scope\.clause\s*\}", t):
            return (True, None)
        if re.fullmatch(
            r"(?:[a-z_][a-z0-9_]*\.)?tenant_id\s*(?:=\s*(?:\?(?:\s*\$\{\s*[A-Za-z0-9_]*groupClause\s*\})?|'[^']+')|IN\s*\(\s*\?(?:\s*,\s*\?)*\s*\))",
            t,
            re.IGNORECASE,
        ):
            return (True, None)

    return (False, last_reason)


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


def _analyze_sql_unit(
    sql: str,
    cte_names: set[str],
    verified_builders: set[str],
) -> list[str]:
    """Validate one or more semicolon-separated SQL statements/subqueries recursively."""
    errors: list[str] = []

    # 0. Split multi-statement SQL on top-level semicolons so trailing statements cannot bypass checks
    stmts = [s for s in _split_top_level_char(sql, ";") if s]
    if len(stmts) > 1:
        for stmt in stmts:
            errors.extend(_analyze_sql_unit(stmt, cte_names, verified_builders))
        return errors
    if not stmts:
        return errors
    sql = stmts[0]

    # 1. Normalize ${...} inside IN (...) or VALUES (...) lists to `?`
    norm = re.sub(
        r"\b(IN|VALUES)\s*\(\s*\$\{[^}]+\}\s*\)",
        r"\1 (?)",
        sql,
        flags=re.IGNORECASE,
    )

    # 2. Flag dynamic table/identifier interpolation after FROM/JOIN/UPDATE/INTO (including quoted/schema-prefixed)
    dyn_tbl = re.search(
        r"""\b(FROM|JOIN|UPDATE|INTO)\s+(?:["`[]?[a-zA-Z_][a-zA-Z0-9_]*["`\]]?\s*\.\s*)?["`[]?\$\{[^}]+\}""",
        norm,
        re.IGNORECASE,
    )
    if dyn_tbl:
        return [f"non-literal table/identifier in SQL ({dyn_tbl.group(0)})"]

    # 3. Handle WITH [RECURSIVE] cte AS (...)
    local_ctes = set(cte_names)
    body = norm.strip()
    if re.match(r"^WITH\b", body, re.IGNORECASE):
        pos = re.match(r"^WITH(?:\s+RECURSIVE)?\s+", body, re.IGNORECASE).end()  # type: ignore[union-attr]
        while pos < len(body):
            m_cte = re.match(r"([a-zA-Z_][a-zA-Z0-9_]*)\s*(?:\([^)]*\))?\s+AS\s*\(", body[pos:], re.IGNORECASE)
            if not m_cte:
                break
            cte_name = m_cte.group(1).lower()
            local_ctes.add(cte_name)
            open_idx = pos + m_cte.end() - 1
            depth = 1
            k = open_idx + 1
            in_sq = False
            while k < len(body) and depth > 0:
                c2 = body[k]
                if in_sq:
                    if c2 == "'" and k + 1 < len(body) and body[k + 1] == "'":
                        k += 2
                        continue
                    if c2 == "'":
                        in_sq = False
                else:
                    if c2 == "'":
                        in_sq = True
                    elif c2 == "(":
                        depth += 1
                    elif c2 == ")":
                        depth -= 1
                k += 1
            cte_sql = body[open_idx + 1 : k - 1].strip()
            errors.extend(_analyze_sql_unit(cte_sql, local_ctes, verified_builders))
            pos = k
            while pos < len(body) and body[pos].isspace():
                pos += 1
            if pos < len(body) and body[pos] == ",":
                pos += 1
                while pos < len(body) and body[pos].isspace():
                    pos += 1
            else:
                break
        body = body[pos:].strip()

    # 4. Handle UNION / UNION ALL / EXCEPT / INTERSECT branches separately
    set_parts = _split_top_level_set_ops(body)
    if len(set_parts) > 1:
        for part in set_parts:
            errors.extend(_analyze_sql_unit(part, local_ctes, verified_builders))
        return errors

    # 5. Extract parenthesized subqueries BEFORE stripping SELECT projection lists
    stripped_subs, subqueries = _extract_parenthesized_subqueries(body)
    for sub in subqueries:
        errors.extend(_analyze_sql_unit(sub, local_ctes, verified_builders))

    # 6. Plain INSERT ... VALUES (...) without SELECT does not need a WHERE tenant_id clause
    if re.match(r"^INSERT\b", stripped_subs, re.IGNORECASE):
        m_ins_sel = re.search(r"\bSELECT\b", stripped_subs, re.IGNORECASE)
        if not m_ins_sel:
            return errors
        stripped_subs = stripped_subs[m_ins_sel.start() :]

    # 7. Strip SELECT projection list (between SELECT and first top-level FROM)
    scan_target = stripped_subs
    if re.match(r"^SELECT\b", scan_target, re.IGNORECASE):
        from_parts = _split_top_level(scan_target, "FROM")
        if len(from_parts) < 2:
            return errors
        scan_target = "FROM " + " FROM ".join(from_parts[1:])

    # 8. Collect referenced tenant-owned and FTS5 tables (including quoted, schema-prefixed, and comma joins)
    tables: list[str] = []
    for tm in re.finditer(rf"\b(?:FROM|JOIN|UPDATE)\s+({SQL_TABLE_IDENT_PAT})", scan_target, re.IGNORECASE):
        tname = _normalize_sql_table_ident(tm.group(1))
        if tname in local_ctes or tname == "__subquery__":
            continue
        if tname in ALL_SCOPED_TABLES:
            tables.append(tname)

    # Also inspect comma-separated FROM table lists (`FROM tenants t, episodes e`)
    for fm in re.finditer(
        r"\bFROM\s+(.*?)(?=\b(?:WHERE|JOIN|INNER|LEFT|RIGHT|FULL|CROSS|NATURAL|GROUP\s+BY|ORDER\s+BY|LIMIT|HAVING|ON\s+CONFLICT|SET|VALUES)\b|$)",
        scan_target,
        re.IGNORECASE | re.DOTALL,
    ):
        from_items = _split_top_level_char(fm.group(1), ",")
        for item in from_items:
            if re.match(r"""^(?:["`[]?[a-zA-Z_][a-zA-Z0-9_]*["`\]]?\s*\.\s*)?["`[]?\$\{[^}]+\}""", item):
                return [f"non-literal table/identifier in SQL (FROM ..., {item})"]
            m_item = re.match(rf"^({SQL_TABLE_IDENT_PAT})", item)
            if not m_item:
                continue
            tname = _normalize_sql_table_ident(m_item.group(1))
            if tname in local_ctes or tname == "__subquery__":
                continue
            if tname in ALL_SCOPED_TABLES and tname not in tables:
                tables.append(tname)

    if not tables:
        return errors

    # 9. Extract WHERE predicate text (stop at GROUP BY / ORDER BY / LIMIT / HAVING / ON CONFLICT)
    where_parts = _split_top_level(scan_target, "WHERE")
    if len(where_parts) < 2:
        errors.append(f"missing tenant_id predicate for table(s) {', '.join(sorted(set(tables)))}")
        return errors

    where_tail = re.split(
        r"\b(?:GROUP\s+BY|ORDER\s+BY|LIMIT|HAVING|ON\s+CONFLICT)\b",
        where_parts[1],
        maxsplit=1,
        flags=re.IGNORECASE,
    )[0].strip()

    # Substitute ONLY `${<verifiedName>.join(" AND ")}` for verified local conditions builders
    if verified_builders:
        def _replace_verified_builder(match: re.Match[str]) -> str:
            return "tenant_id = ?" if match.group(1) in verified_builders else match.group(0)

        where_tail = re.sub(
            r"\$\{\s*([A-Za-z_][A-Za-z0-9_]*)\.join\(\s*['\"]\s*AND\s*['\"]\s*\)\s*\}",
            _replace_verified_builder,
            where_tail,
        )

    ok, reason = _has_valid_tenant_predicate(where_tail)
    if not ok:
        errors.append(reason or f"missing tenant_id predicate for table(s) {', '.join(sorted(set(tables)))}")

    return errors


def check_static_tenant_scoping(root: Path) -> list[str]:
    src_dir = root / "src"
    if not src_dir.is_dir():
        return []

    allowlist, errors = load_tenant_allowlist(root)
    used_allowlist: set[str] = set()

    call_re = re.compile(r"([A-Za-z0-9_.\])]+)\s*\.\s*(prepare|exec)\s*\(")

    for path in iter_dir_files(src_dir):
        if path.suffix not in {".ts", ".tsx", ".js", ".mjs"}:
            continue
        rel = path.relative_to(root).as_posix()
        text = path.read_text(encoding="utf-8", errors="ignore")

        for m in call_re.finditer(text):
            receiver = m.group(1)
            method = m.group(2)
            open_paren = m.end() - 1
            arg = _extract_balanced_call_arg(text, open_paren)
            if arg is None:
                continue
            lineno = text.count("\n", 0, m.start()) + 1

            raw_sql: str | None = _extract_single_string_literal(arg)
            decl_pos = m.start()
            if raw_sql is None and re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", arg):
                raw_sql, decl_pos = _resolve_local_const_sql(text, arg, m.start())

            # Distinguish D1 `.exec(sql)` from `RegExp.exec(str)` after resolving local const SQL
            if method == "exec":
                recv_lower = receiver.lower()
                is_db_recv = (
                    recv_lower.endswith("db")
                    or recv_lower.endswith(".db")
                    or recv_lower in {"d1", "database"}
                    or recv_lower.endswith(".d1")
                    or recv_lower.endswith(".database")
                )
                sql_probe = raw_sql if raw_sql is not None else arg
                is_sql_arg = bool(
                    re.search(r"\b(?:SELECT|UPDATE|DELETE|INSERT|WITH)\b", sql_probe, re.IGNORECASE)
                )
                if not (is_db_recv or is_sql_arg):
                    continue

            if raw_sql is None:
                # Non-literal dynamic SQL call
                expr_hash = sql_sha256(f"{method}:{arg}")
                if expr_hash in allowlist:
                    used_allowlist.add(expr_hash)
                    continue
                errors.append(
                    f"[tenant-scope] Non-literal .{method}({arg}) in {rel}:{lineno} "
                    f"(hash={expr_hash})"
                )
                continue

            digest = sql_sha256(raw_sql)
            if digest in allowlist:
                used_allowlist.add(digest)
                continue

            clean_sql = _strip_sql_comments(raw_sql)
            verified_builders = _verified_conditions_builders(text, clean_sql, decl_pos)
            sql_errors = _analyze_sql_unit(clean_sql, set(), verified_builders)
            for se in sql_errors:
                errors.append(
                    f"[tenant-scope] {rel}:{lineno}: {se} (sha256={digest})"
                )

    stale = sorted(allowlist - used_allowlist)
    for h in stale:
        errors.append(
            f"[tenant-scope] Stale unused entry in scripts/tenant-global-allowlist.txt: {h}"
        )

    return errors
