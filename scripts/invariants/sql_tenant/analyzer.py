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
        "tenant_usage_counters",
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

        if re.fullmatch(
            r"(?:[a-z_][a-z0-9_]*\.)?tenant_id\s*(?:=\s*(?:\?|'[^']+')|IN\s*\(\s*\?(?:\s*,\s*\?)*\s*\))",
            t,
            re.IGNORECASE,
        ):
            return (True, None)

    return (False, last_reason)


_SQL_NON_ALIAS_KEYWORDS = frozenset(
    {
        "on",
        "where",
        "set",
        "join",
        "inner",
        "left",
        "right",
        "full",
        "cross",
        "natural",
        "group",
        "order",
        "limit",
        "having",
        "using",
        "union",
        "except",
        "intersect",
        "values",
        "returning",
    }
)


def _strip_outer_parens(expr: str) -> str:
    s = expr.strip()
    while s.startswith("(") and s.endswith(")"):
        depth = 0
        wraps = True
        in_sq = False
        for idx, ch in enumerate(s):
            if ch == "'":
                in_sq = not in_sq
            elif not in_sq:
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


def _check_insert_on_conflict_guard(stripped_subs: str) -> list[str]:
    m_target = re.search(
        rf"^INSERT(?:\s+OR\s+(?:ABORT|FAIL|IGNORE|REPLACE|ROLLBACK))?\s+INTO\s+({SQL_TABLE_IDENT_PAT})",
        stripped_subs,
        re.IGNORECASE,
    )
    if not m_target:
        return []
    tname = _normalize_sql_table_ident(m_target.group(1))
    if tname not in ALL_SCOPED_TABLES:
        return []
    m_conflict = re.search(r"\bON\s+CONFLICT\s*(?:\(([^)]*)\))?\s+DO\s+UPDATE\b", stripped_subs, re.IGNORECASE)
    if not m_conflict:
        return []
    conflict_cols = m_conflict.group(1) or ""
    if re.search(r"\btenant_id\b", conflict_cols, re.IGNORECASE):
        return []
    do_update_tail = stripped_subs[m_conflict.end() :]
    where_parts = _split_top_level(do_update_tail, "WHERE")
    if len(where_parts) < 2:
        return [f"INSERT ... ON CONFLICT DO UPDATE on {tname} lacks tenant_id conflict target or WHERE guard"]
    guard_tail = re.split(r"\bRETURNING\b", where_parts[1], maxsplit=1, flags=re.IGNORECASE)[0].strip()
    for term in _split_top_level(guard_tail, "AND"):
        t = _strip_outer_parens(term)
        if re.fullmatch(
            r"(?:[a-z_][a-z0-9_]*\.)?tenant_id\s*=\s*excluded\.tenant_id|excluded\.tenant_id\s*=\s*(?:[a-z_][a-z0-9_]*\.)?tenant_id",
            t,
            re.IGNORECASE,
        ):
            return []
    ok, _ = _has_valid_tenant_predicate(guard_tail)
    if ok:
        return []
    return [f"INSERT ... ON CONFLICT DO UPDATE on {tname} lacks tenant_id conflict target or WHERE guard"]


def _check_joined_alias_scoping(
    table_refs: list[tuple[str, str]],
    on_clauses: list[str],
    where_tail: str,
) -> list[str]:
    scoped_refs = [(t, a) for t, a in table_refs if t in ALL_SCOPED_TABLES]
    if not scoped_refs:
        return []
    non_fts_refs = [(t, a) for t, a in scoped_refs if not t.endswith("_fts")]
    base_aliases = {a for _, a in non_fts_refs}
    direct_scoped: set[str] = set()
    tenant_links: dict[str, set[str]] = {}
    rowid_links: dict[str, set[str]] = {}
    errors: list[str] = []

    def _add_link(graph: dict[str, set[str]], a: str, b: str) -> None:
        graph.setdefault(a, set()).add(b)
        graph.setdefault(b, set()).add(a)

    for on_clause in on_clauses:
        if len(_split_top_level(on_clause, "OR")) > 1:
            errors.append("ungrouped OR in ON clause bypasses tenant_id predicate")
            return errors

    for clause in [where_tail, *on_clauses]:
        for term in _split_top_level(clause, "AND"):
            t = _strip_outer_parens(term)
            m_qual = re.fullmatch(
                r"([a-z_][a-z0-9_]*)\.tenant_id\s*(?:=\s*(?:\?|'[^']+')|IN\s*\(\s*\?(?:\s*,\s*\?)*\s*\))",
                t,
                re.IGNORECASE,
            )
            if m_qual:
                qual_alias = m_qual.group(1).lower()
                # Only base-table aliases (never CTEs) count as scoped anchors (SEC-010).
                if qual_alias in base_aliases:
                    direct_scoped.add(qual_alias)
                continue
            m_bare = re.fullmatch(
                r"tenant_id\s*(?:=\s*(?:\?|'[^']+')|IN\s*\(\s*\?(?:\s*,\s*\?)*\s*\))",
                t,
                re.IGNORECASE,
            )
            if m_bare and len(non_fts_refs) == 1:
                direct_scoped.add(non_fts_refs[0][1])
                continue
            m_eq = re.fullmatch(
                r"([a-z_][a-z0-9_]*)\.tenant_id\s*=\s*([a-z_][a-z0-9_]*)\.tenant_id",
                t,
                re.IGNORECASE,
            )
            if m_eq:
                lhs_a = m_eq.group(1).lower()
                rhs_a = m_eq.group(2).lower()
                if lhs_a in base_aliases and rhs_a in base_aliases:
                    _add_link(tenant_links, lhs_a, rhs_a)
                continue
            m_rowid = re.fullmatch(
                r"([a-z_][a-z0-9_]*)\.rowid\s*=\s*([a-z_][a-z0-9_]*)\.rowid",
                t,
                re.IGNORECASE,
            )
            if m_rowid:
                _add_link(rowid_links, m_rowid.group(1).lower(), m_rowid.group(2).lower())

    # Map table names as fallback aliases only if unique
    scoped_aliases = set(direct_scoped)
    queue = list(direct_scoped)
    while queue:
        cur = queue.pop()
        for nxt in tenant_links.get(cur, ()):
            if nxt not in scoped_aliases:
                scoped_aliases.add(nxt)
                queue.append(nxt)

    missing: list[str] = []
    for tname, alias in scoped_refs:
        if tname.endswith("_fts"):
            if alias in scoped_aliases or any(
                nb in scoped_aliases for nb in rowid_links.get(alias, ())
            ):
                continue
            missing.append(f"missing tenant_id predicate for joined table {tname} ({alias})")
        elif alias not in scoped_aliases:
            missing.append(f"missing tenant_id predicate for joined table {tname} ({alias})")
    return missing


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

    # Reject opaque `${...}` interpolations outside IN/VALUES lists and verified conditions builders (SEC-010).
    check_interp = stripped_subs
    if verified_builders:
        def _mask_verified_builder(match: re.Match[str]) -> str:
            return "tenant_id = ?" if match.group(1) in verified_builders else match.group(0)

        check_interp = re.sub(
            r"\$\{\s*([A-Za-z_][A-Za-z0-9_]*)\.join\(\s*['\"]\s*AND\s*['\"]\s*\)\s*\}",
            _mask_verified_builder,
            check_interp,
        )
    if "${" in check_interp:
        errors.append("unverified template interpolation '${...}' inside SQL statement")
        return errors

    # Unwrap parenthesized non-subquery table references such as `FROM (episodes)` (SEC-010).
    # Negative lookbehind (?<!\.) avoids matching JS `.join(" AND ")` inside template literals.
    while True:
        unwrapped = re.sub(
            r"(?<!\.)\b(FROM|JOIN)\s*\(\s*([^()]+?)\s*\)",
            r"\1 \2",
            stripped_subs,
            flags=re.IGNORECASE,
        )
        if unwrapped == stripped_subs:
            break
        stripped_subs = unwrapped

    # 6. INSERT always checks ON CONFLICT DO UPDATE guard; VALUES-only INSERT returns immediately
    if re.match(r"^INSERT\b", stripped_subs, re.IGNORECASE):
        errors.extend(_check_insert_on_conflict_guard(stripped_subs))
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

    # 8. Collect referenced tenant-owned and FTS5 tables + aliases (including quoted, schema-prefixed, and comma joins)
    tables: list[str] = []
    table_refs: list[tuple[str, str]] = []
    _alias_kw_guard = (
        r"(?!\b(?:on|where|set|join|inner|left|right|full|cross|natural|group|order|limit|having|using|union|except|intersect|values|returning)\b)"
    )
    for tm in re.finditer(
        rf"\b(?:FROM|JOIN|UPDATE(?:\s+OR\s+(?:ABORT|FAIL|IGNORE|REPLACE|ROLLBACK))?)\s+({SQL_TABLE_IDENT_PAT})(?:\s+(?:AS\s+)?{_alias_kw_guard}([a-zA-Z_][a-zA-Z0-9_]*))?",
        scan_target,
        re.IGNORECASE,
    ):
        raw_tident = tm.group(1)
        tname = _normalize_sql_table_ident(raw_tident)
        # Schema-qualified references (e.g. main.episodes) always hit the real table, never a CTE (SEC-010).
        if (tname in local_ctes and "." not in raw_tident) or tname == "__subquery__":
            continue
        raw_alias = (tm.group(2) or "").lower()
        alias = raw_alias if raw_alias and raw_alias not in _SQL_NON_ALIAS_KEYWORDS else tname
        if tname in ALL_SCOPED_TABLES:
            tables.append(tname)
            if (tname, alias) not in table_refs:
                table_refs.append((tname, alias))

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
            m_item = re.match(rf"^({SQL_TABLE_IDENT_PAT})(?:\s+(?:AS\s+)?([a-zA-Z_][a-zA-Z0-9_]*))?", item)
            if not m_item:
                continue
            raw_tident = m_item.group(1)
            tname = _normalize_sql_table_ident(raw_tident)
            if (tname in local_ctes and "." not in raw_tident) or tname == "__subquery__":
                continue
            raw_alias = (m_item.group(2) or "").lower()
            alias = raw_alias if raw_alias and raw_alias not in _SQL_NON_ALIAS_KEYWORDS else tname
            if tname in ALL_SCOPED_TABLES:
                if tname not in tables:
                    tables.append(tname)
                if (tname, alias) not in table_refs:
                    table_refs.append((tname, alias))

    if not tables:
        return errors

    on_clauses: list[str] = []
    for on_m in re.finditer(
        r"\bON\s+(.*?)(?=\b(?:WHERE|JOIN|INNER|LEFT|RIGHT|FULL|CROSS|NATURAL|GROUP\s+BY|ORDER\s+BY|LIMIT|HAVING|SET|VALUES|RETURNING)\b|$)",
        scan_target,
        re.IGNORECASE | re.DOTALL,
    ):
        on_clauses.append(on_m.group(1).strip())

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
    elif len(table_refs) > 1 or on_clauses:
        errors.extend(_check_joined_alias_scoping(table_refs, on_clauses, where_tail))

    return errors
