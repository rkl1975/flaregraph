"""TypeScript/JavaScript call-site SQL extraction helpers."""

from __future__ import annotations

import re

from .analyzer import _has_valid_tenant_predicate
from .lexer import _split_top_level, _strip_sql_comments


_CTRL_PARAM_KEYWORDS = frozenset({"if", "for", "while", "switch", "with"})
_PARAM_IDENT_RE = re.compile(r"[A-Za-z_$][A-Za-z0-9_$]*")


def _skip_js_comment(text: str, idx: int) -> int:
    """If text[idx:] starts a JS // or /* */ comment, return the index right after it; else idx."""
    n = len(text)
    if idx + 1 >= n or text[idx] != "/":
        return idx
    nxt = text[idx + 1]
    if nxt == "/":
        j = idx + 2
        while j < n and text[j] != "\n":
            j += 1
        return j
    if nxt == "*":
        j = idx + 2
        while j + 1 < n and not (text[j] == "*" and text[j + 1] == "/"):
            j += 1
        return min(n, j + 2)
    return idx


def _strip_js_comments_outer(expr: str) -> str:
    """Remove leading and trailing JS comments and whitespace from an argument expression."""
    s = expr
    while True:
        s = s.lstrip()
        if s.startswith("//"):
            nl = s.find("\n")
            s = "" if nl < 0 else s[nl + 1 :]
            continue
        if s.startswith("/*"):
            end = s.find("*/", 2)
            if end < 0:
                return s
            s = s[end + 2 :]
            continue
        break
    while True:
        s = s.rstrip()
        if s.endswith("*/"):
            start = s.rfind("/*")
            if start < 0:
                break
            # Ensure the opening /* is not inside a string earlier on the tail
            s = s[:start]
            continue
        break
    return s.strip()


def _skip_js_string(text: str, start: int) -> int:
    """Advance past a JS single-, double-, or template-literal string starting at start."""
    n = len(text)
    quote = text[start]
    i = start + 1
    while i < n:
        ch = text[i]
        if ch == "\\" and i + 1 < n:
            i += 2
            continue
        if quote == "`" and ch == "$" and i + 1 < n and text[i + 1] == "{":
            depth = 1
            i += 2
            while i < n and depth > 0:
                after_c = _skip_js_comment(text, i)
                if after_c != i:
                    i = after_c
                    continue
                c2 = text[i]
                if c2 in ("'", '"', "`"):
                    i = _skip_js_string(text, i)
                    continue
                if c2 == "{":
                    depth += 1
                elif c2 == "}":
                    depth -= 1
                i += 1
            continue
        if ch == quote:
            return i + 1
        i += 1
    return n


def _extract_balanced_call_arg(text: str, open_paren_idx: int) -> str | None:
    depth = 0
    i = open_paren_idx
    n = len(text)
    while i < n:
        after_c = _skip_js_comment(text, i)
        if after_c != i:
            i = after_c
            continue
        ch = text[i]
        if ch in ("'", '"', "`"):
            end_str = _skip_js_string(text, i)
            if end_str >= n and text[n - 1] != ch:
                return None
            i = end_str
            continue
        if ch == "(":
            depth += 1
        elif ch == ")":
            depth -= 1
            if depth == 0:
                inner = _strip_js_comments_outer(text[open_paren_idx + 1 : i])
                return inner.rstrip(",").strip()
        i += 1
    return None


def _extract_single_string_literal(expr: str) -> str | None:
    """Return inner contents if expr is a single unbroken JS/TS string or template literal."""
    s = _strip_js_comments_outer(expr)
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
            while i < n and depth > 0:
                after_c = _skip_js_comment(s, i)
                if after_c != i:
                    i = after_c
                    continue
                c2 = s[i]
                if c2 in ("'", '"', "`"):
                    i = _skip_js_string(s, i)
                    continue
                if c2 == "{":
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
    while i < n:
        after_c = _skip_js_comment(text, i)
        if after_c != i:
            i = after_c
            continue
        ch = text[i]
        if ch in ("'", '"', "`"):
            end_str = _skip_js_string(text, i)
            if end_str >= n and text[n - 1] != ch:
                return None
            i = end_str
            continue
        if ch == "[":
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
    start = 0
    i = 0
    n = len(arr_body)
    while i < n:
        after_c = _skip_js_comment(arr_body, i)
        if after_c != i:
            i = after_c
            continue
        ch = arr_body[i]
        if ch in ("'", '"', "`"):
            i = _skip_js_string(arr_body, i)
            continue
        if ch in ("(", "[", "{"):
            depth += 1
        elif ch in (")", "]", "}"):
            depth = max(0, depth - 1)
        elif ch == "," and depth == 0:
            elem = _strip_js_comments_outer(arr_body[start:i])
            if elem:
                elems.append(elem)
            start = i + 1
        i += 1
    tail = _strip_js_comments_outer(arr_body[start:])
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


def _strip_js_comments_preserve_newlines(source: str) -> str:
    """Replace JS/TS comment characters outside strings with spaces, preserving 1:1 offsets."""
    out: list[str] = []
    i = 0
    n = len(source)
    while i < n:
        ch = source[i]
        if ch in ("'", '"', "`"):
            end = _skip_js_string(source, i)
            out.append(source[i:end])
            i = end
            continue
        if ch == "/" and i + 1 < n and source[i + 1] == "/":
            out.append("  ")
            i += 2
            while i < n and source[i] not in ("\n", "\r"):
                out.append(" ")
                i += 1
            continue
        if ch == "/" and i + 1 < n and source[i + 1] == "*":
            end = source.find("*/", i + 2)
            if end == -1:
                segment = source[i:]
                out.append("".join(c if c in ("\n", "\r") else " " for c in segment))
                break
            segment = source[i : end + 2]
            out.append("".join(c if c in ("\n", "\r") else " " for c in segment))
            i = end + 2
            continue
        out.append(ch)
        i += 1
    return "".join(out)


def _decode_js_escapes(raw: str) -> str:
    """Decode JS string escape sequences (e.g. \\n, \\t, \\xHH, \\uHHHH, \\u{H+}) before SQL analysis."""
    _simple = {
        "n": "\n",
        "r": "\r",
        "t": "\t",
        "b": "\b",
        "f": "\f",
        "v": "\v",
        "0": "\0",
        "'": "'",
        '"': '"',
        "`": "`",
        "\\": "\\",
    }

    def _repl(match: re.Match[str]) -> str:
        seq = match.group(1)
        if seq in _simple:
            return _simple[seq]
        if seq.startswith("\r") or seq.startswith("\n"):
            return ""
        if seq.startswith("x") and len(seq) == 3:
            return chr(int(seq[1:], 16))
        if seq.startswith("u{") and seq.endswith("}"):
            code = int(seq[2:-1], 16)
            return chr(code) if 0 <= code <= 0x10FFFF else match.group(0)
        if seq.startswith("u") and len(seq) == 5:
            return chr(int(seq[1:], 16))
        return match.group(0)

    return re.sub(
        r"\\(u\{[0-9a-fA-F]+\}|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|\r\n|\n|\r|[nrtbfv0'\"`\\])",
        _repl,
        raw,
    )


def _has_balanced_sql_quotes(sql: str) -> bool:
    in_sq = False
    in_dq = False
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
        elif in_dq:
            if ch == '"' and i + 1 < n and sql[i + 1] == '"':
                i += 2
                continue
            if ch == '"':
                in_dq = False
        elif ch == "'":
            in_sq = True
        elif ch == '"':
            in_dq = True
        i += 1
    return not in_sq and not in_dq


def _validate_condition_elem(elem: str) -> tuple[bool, bool]:
    """Return (is_safe, has_valid_tenant_predicate) for a conditions element or push argument."""
    lit = _extract_single_string_literal(elem)
    if lit is None:
        return (False, False)
    decoded = _decode_js_escapes(lit)
    if not _has_balanced_sql_quotes(decoded):
        return (False, False)
    elem_sql = _strip_sql_comments(decoded).strip()
    if elem_sql != decoded.strip():
        return (False, False)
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


def _extract_param_names(param_list: str) -> set[str]:
    """Extract top-level bound identifier names from a JS/TS parameter list."""
    names: set[str] = set()
    for raw_param in _split_js_array_elements(param_list):
        p = raw_param.strip()
        if not p:
            continue
        if p.startswith("..."):
            p = p[3:].strip()
        # Strip default value (`= ...`) at top level
        depth = 0
        eq_idx = -1
        i = 0
        while i < len(p):
            ch = p[i]
            if ch in ("'", '"', "`"):
                i = _skip_js_string(p, i)
                continue
            if ch in ("(", "[", "{", "<"):
                depth += 1
            elif ch in (")", "]", "}", ">"):
                depth = max(0, depth - 1)
            elif ch == "=" and depth == 0 and (i + 1 >= len(p) or p[i + 1] != ">"):
                eq_idx = i
                break
            i += 1
        if eq_idx >= 0:
            p = p[:eq_idx].strip()
        # Strip TS type annotation (`: ...`) at top level
        depth = 0
        colon_idx = -1
        i = 0
        while i < len(p):
            ch = p[i]
            if ch in ("(", "[", "{", "<"):
                depth += 1
            elif ch in (")", "]", "}", ">"):
                depth = max(0, depth - 1)
            elif ch == ":" and depth == 0:
                colon_idx = i
                break
            i += 1
        if colon_idx >= 0:
            p = p[:colon_idx].strip()
        p = p.rstrip("?").strip()
        if re.fullmatch(r"[A-Za-z_$][A-Za-z0-9_$]*", p):
            names.add(p)
        elif (p.startswith("{") and p.endswith("}")) or (p.startswith("[") and p.endswith("]")):
            for inner_m in _PARAM_IDENT_RE.finditer(p):
                names.add(inner_m.group(0))
    return names


def _params_before_open_brace(text: str, brace_idx: int) -> set[str]:
    """Best-effort extraction of parameter names introducing a `{` block."""
    # Look back up to 600 chars for the header before `{`
    look_start = max(0, brace_idx - 600)
    header = text[look_start:brace_idx].rstrip()
    if not header:
        return set()
    # Skip TS return type annotations after `)`: find matching `)` before `{`
    # Arrow function: `(params) [: ret] => {` or `ident => {`
    if header.endswith("=>"):
        before_arrow = header[:-2].rstrip()
        m_single = re.search(r"([A-Za-z_$][A-Za-z0-9_$]*)$", before_arrow)
        if m_single and before_arrow[-len(m_single.group(1)) - 1 : -len(m_single.group(1))] != ".":
            return {m_single.group(1)}
        # Walk backwards over balanced `)`
        close_idx = before_arrow.rfind(")")
        if close_idx >= 0:
            depth = 0
            k = close_idx
            while k >= 0:
                if before_arrow[k] == ")":
                    depth += 1
                elif before_arrow[k] == "(":
                    depth -= 1
                    if depth == 0:
                        return _extract_param_names(before_arrow[k + 1 : close_idx])
                k -= 1
        return set()

    # function / method / catch header: find matching `(...)` ignoring simple trailing return type
    m_close = re.search(r"\)\s*(?::[^{;=]*)?$", header)
    if not m_close:
        return set()
    close_idx = m_close.start()
    depth = 0
    k = close_idx
    open_idx = -1
    while k >= 0:
        if header[k] == ")":
            depth += 1
        elif header[k] == "(":
            depth -= 1
            if depth == 0:
                open_idx = k
                break
        k -= 1
    if open_idx < 0:
        return set()
    before_open = header[:open_idx].rstrip()
    m_prev = re.search(r"([A-Za-z_$][A-Za-z0-9_$]*)$", before_open)
    if m_prev and m_prev.group(1) in _CTRL_PARAM_KEYWORDS:
        return set()
    return _extract_param_names(header[open_idx + 1 : close_idx])


def _find_visible_var_decl(
    text: str, var_name: str, before_pos: int
) -> tuple[str | None, int | None]:
    """Return (decl_kind, decl_start_pos) for the innermost lexically visible binding of var_name."""
    n = min(before_pos, len(text))
    # Each stack frame: (params_set, decls_list[(kind, start_pos)])
    scopes: list[tuple[set[str], list[tuple[str, int]]]] = [(set(), [])]
    decl_re = re.compile(rf"\b(const|let|var)\s+{re.escape(var_name)}\b")
    param_arrow_check_start = 0

    i = 0
    while i < n:
        after_c = _skip_js_comment(text, i)
        if after_c != i:
            i = after_c
            continue
        ch = text[i]
        if ch in ("'", '"', "`"):
            i = _skip_js_string(text, i)
            continue
        if ch == "{":
            scopes.append((_params_before_open_brace(text, i), []))
            param_arrow_check_start = i + 1
            i += 1
            continue
        if ch == "}":
            if len(scopes) > 1:
                scopes.pop()
            param_arrow_check_start = i + 1
            i += 1
            continue
        if ch == ";":
            param_arrow_check_start = i + 1
            i += 1
            continue
        if ch == "c" or ch == "l" or ch == "v":
            # Avoid matching property access like `obj.const`
            if i == 0 or not (text[i - 1].isalnum() or text[i - 1] in ("_", "$", ".")):
                dm = decl_re.match(text, i, n)
                if dm:
                    scopes[-1][1].append((dm.group(1), dm.start()))
                    i = dm.end()
                    continue
        i += 1

    # Check inline concise arrow function without braces: `(var_name) => db.prepare(var_name)`
    tail = text[param_arrow_check_start:n]
    arrow_m = re.search(r"(\([^)]*\)|[A-Za-z_$][A-Za-z0-9_$]*)\s*=>", tail)
    if arrow_m:
        raw_params = arrow_m.group(1)
        inner_params = raw_params[1:-1] if raw_params.startswith("(") else raw_params
        if var_name in _extract_param_names(inner_params):
            return ("param", None)

    for params, decls in reversed(scopes):
        if decls:
            kind, pos = decls[-1]
            return (kind, pos)
        if var_name in params:
            return ("param", None)
    return (None, None)


def _all_builder_uses_safe(after_decl: str, arr_name: str) -> bool:
    """Ensure every reference to arr_name in after_decl is a validated .push(...) or .join(' AND ')."""
    n = len(after_decl)
    ident_re = re.compile(rf"\b{re.escape(arr_name)}\b")
    push_re = re.compile(r"\s*\.\s*push\s*\(")
    join_re = re.compile(r"""\s*\.\s*join\s*\(\s*(['"])\s*AND\s*\1\s*\)""")

    i = 0
    while i < n:
        after_c = _skip_js_comment(after_decl, i)
        if after_c != i:
            i = after_c
            continue
        ch = after_decl[i]
        if ch in ("'", '"', "`"):
            # Inspect `${...}` interpolations inside template literals, skip ordinary strings
            if ch == "`":
                j = i + 1
                while j < n:
                    cj = after_decl[j]
                    if cj == "\\" and j + 1 < n:
                        j += 2
                        continue
                    if cj == "$" and j + 1 < n and after_decl[j + 1] == "{":
                        depth = 1
                        k = j + 2
                        while k < n and depth > 0:
                            after_ck = _skip_js_comment(after_decl, k)
                            if after_ck != k:
                                k = after_ck
                                continue
                            ck = after_decl[k]
                            if ck in ("'", '"', "`"):
                                k = _skip_js_string(after_decl, k)
                                continue
                            if ck == "{":
                                depth += 1
                            elif ck == "}":
                                depth -= 1
                            k += 1
                        if not _all_builder_uses_safe(after_decl[j + 2 : k - 1], arr_name):
                            return False
                        j = k
                        continue
                    if cj == "`":
                        j += 1
                        break
                    j += 1
                i = j
                continue
            i = _skip_js_string(after_decl, i)
            continue

        if ch == arr_name[0] and ident_re.match(after_decl, i):
            # Ignore property access like `foo.conditions`
            prev_idx = i - 1
            while prev_idx >= 0 and after_decl[prev_idx].isspace():
                prev_idx -= 1
            if prev_idx >= 0 and after_decl[prev_idx] == ".":
                i += len(arr_name)
                continue
            # Reject binding re-check of `const conditions = ...` inside inner blocks or property keys
            end_ident = i + len(arr_name)
            # Check for `.push(...)` (rejects optional chaining `?.push`, `[0]=`, `.splice`, `.unshift`, `.length=`, reassignment)
            pm = push_re.match(after_decl, end_ident)
            if pm:
                open_paren = pm.end() - 1
                push_arg = _extract_balanced_call_arg(after_decl, open_paren)
                if push_arg is None or not push_arg.strip():
                    return False
                for arg_elem in _split_js_array_elements(push_arg):
                    safe, _ = _validate_condition_elem(arg_elem)
                    if not safe:
                        return False
                # Jump to true matching closing paren
                depth = 1
                k = open_paren + 1
                while k < n and depth > 0:
                    after_ck = _skip_js_comment(after_decl, k)
                    if after_ck != k:
                        k = after_ck
                        continue
                    ck = after_decl[k]
                    if ck in ("'", '"', "`"):
                        k = _skip_js_string(after_decl, k)
                        continue
                    if ck == "(":
                        depth += 1
                    elif ck == ")":
                        depth -= 1
                    k += 1
                i = k
                continue

            jm = join_re.match(after_decl, end_ident)
            if jm:
                i = jm.end()
                continue

            return False
        i += 1
    return True


def _verified_conditions_builders(text: str, clean_sql: str, before_pos: int) -> set[str]:
    """Return variable names interpolated as `${arr.join(" AND ")}` whose lexical const binding and uses are safe and include a valid tenant_id predicate."""
    verified: set[str] = set()
    for cond_m in re.finditer(
        r"\$\{\s*([A-Za-z_][A-Za-z0-9_]*)\.join\(\s*['\"]\s*AND\s*['\"]\s*\)\s*\}",
        clean_sql,
    ):
        arr_name = cond_m.group(1)
        if arr_name in verified:
            continue
        decl_kind, decl_pos = _find_visible_var_decl(text, arr_name, before_pos)
        if decl_kind != "const" or decl_pos is None:
            continue
        decl_m = re.match(
            rf"\bconst\s+{re.escape(arr_name)}(?:\s*:\s*[^=]+)?\s*=\s*\[",
            text[decl_pos:before_pos],
        )
        if not decl_m:
            continue
        open_idx = decl_pos + decl_m.end() - 1
        arr_body = _extract_balanced_bracket_content(text, open_idx)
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
        after_decl = text[open_idx + len(arr_body) + 2 : before_pos]
        if not _all_builder_uses_safe(after_decl, arr_name):
            continue
        verified.add(arr_name)
    return verified


def _resolve_local_const_sql(text: str, var_name: str, before_pos: int) -> tuple[str | None, int]:
    r"""Resolve lexically visible `const <var_name> = \`...\`` before call site. Returns (raw_sql, decl_pos)."""
    decl_kind, decl_pos = _find_visible_var_decl(text, var_name, before_pos)
    if decl_kind != "const" or decl_pos is None:
        return (None, before_pos)
    assign_re = re.compile(rf"\bconst\s+{re.escape(var_name)}\s*=\s*([`\"'])")
    m = assign_re.match(text, decl_pos, before_pos)
    if not m:
        return (None, before_pos)
    quote = m.group(1)
    start = m.end()
    i = start
    n = min(before_pos, len(text))
    while i < n:
        ch = text[i]
        if ch == "\\" and i + 1 < n:
            i += 2
            continue
        if quote == "`" and ch == "$" and i + 1 < n and text[i + 1] == "{":
            depth = 1
            i += 2
            while i < n and depth > 0:
                after_c = _skip_js_comment(text, i)
                if after_c != i:
                    i = after_c
                    continue
                c2 = text[i]
                if c2 in ("'", '"', "`"):
                    i = _skip_js_string(text, i)
                    continue
                if c2 == "{":
                    depth += 1
                elif c2 == "}":
                    depth -= 1
                i += 1
            continue
        if ch == quote:
            # Verify no trailing concatenation (`+ ...`) before statement boundary
            tail_ws = i + 1
            while tail_ws < n:
                after_c = _skip_js_comment(text, tail_ws)
                if after_c != tail_ws:
                    tail_ws = after_c
                    continue
                if text[tail_ws] in (" ", "\t", "\r", "\n"):
                    tail_ws += 1
                    continue
                break
            if tail_ws < n and text[tail_ws] in ("+", ".", "["):
                return (None, m.start())
            return (text[start:i], m.start())
        i += 1
    return (None, before_pos)
