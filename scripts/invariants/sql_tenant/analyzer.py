"""SQL tenant_id predicate and statement-level scoping analysis."""

from __future__ import annotations

import re

from .lexer import (
    SQL_TABLE_IDENT_PAT,
    _extract_parenthesized_subqueries,
    _normalize_sql_table_ident,
    _split_top_level,
    _split_top_level_char,
    _split_top_level_set_ops,
)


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
        r"""\b(FROM|JOIN|UPDATE(?:\s+OR\s+(?:ABORT|FAIL|IGNORE|REPLACE|ROLLBACK))?|INTO)\s+(?:["`[]?[a-zA-Z_][a-zA-Z0-9_]*["`\]]?\s*\.\s*)?["`[]?\$\{[^}]+\}""",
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
    for tm in re.finditer(
        rf"\b(?:FROM|JOIN|UPDATE(?:\s+OR\s+(?:ABORT|FAIL|IGNORE|REPLACE|ROLLBACK))?)\s+({SQL_TABLE_IDENT_PAT})",
        scan_target,
        re.IGNORECASE,
    ):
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

    # 9. Extract WHERE predicate text (stop at GROUP BY / ORDER BY / LIMIT / HAVING / ON CONFLICT / RETURNING)
    where_parts = _split_top_level(scan_target, "WHERE")
    if len(where_parts) < 2:
        errors.append(f"missing tenant_id predicate for table(s) {', '.join(sorted(set(tables)))}")
        return errors

    where_tail = re.split(
        r"\b(?:GROUP\s+BY|ORDER\s+BY|LIMIT|HAVING|ON\s+CONFLICT|RETURNING)\b",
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
