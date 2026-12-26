"""Static D1 tenant_id scoping invariant checks."""

from __future__ import annotations

from pathlib import Path
import re

from ..common import iter_dir_files
from .analyzer import _analyze_sql_unit
from .lexer import _strip_sql_comments, sql_sha256
from .ts_extract import (
    _decode_js_escapes,
    _extract_balanced_call_arg,
    _extract_single_string_literal,
    _resolve_local_const_sql,
    _strip_js_comments_preserve_newlines,
    _verified_conditions_builders,
)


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


def check_static_tenant_scoping(root: Path) -> list[str]:
    src_dir = root / "src"
    if not src_dir.is_dir():
        return []

    allowlist, errors = load_tenant_allowlist(root)
    used_allowlist: set[str] = set()

    call_re = re.compile(
        r"([A-Za-z0-9_.\])]+)\s*(?:!\s*)?(?:\?\.\s*(prepare|exec)|\.\s*(prepare|exec)|(?:\?\.)?\[\s*['\"`](prepare|exec)['\"`]\s*\])\s*(?:<[^()]*>\s*)?(?:\?\.\s*)?\("
    )

    for path in iter_dir_files(src_dir):
        if path.suffix not in {".ts", ".tsx", ".js", ".mjs"}:
            continue
        rel = path.relative_to(root).as_posix()
        text = path.read_text(encoding="utf-8", errors="ignore")
        scan_text = _strip_js_comments_preserve_newlines(text)

        # Reject indirect destructured prepare/exec references (SEC-010).
        for dm in re.finditer(r"\{[^}]*\b(prepare|exec)\b[^}]*\}\s*=", scan_text):
            d_lineno = scan_text.count("\n", 0, dm.start()) + 1
            if dm.group(1) == "prepare" or re.search(
                r"\b(?:db|d1|database)\b", scan_text[dm.end() : dm.end() + 40], re.IGNORECASE
            ):
                errors.append(
                    f"[tenant-scope] {rel}:{d_lineno}: Indirect destructured {dm.group(1)} reference"
                )

        # Reject non-call property references to .prepare / .exec (e.g. db.prepare.bind(db)) (SEC-010).
        for pm in re.finditer(
            r"([A-Za-z0-9_.\])]+)\s*(?:!\s*)?(?:\?\.\s*(prepare|exec)\b|\.\s*(prepare|exec)\b|(?:\?\.)?\[\s*['\"`](prepare|exec)['\"`]\s*\])(?!\s*(?:<[^()]*>\s*)?(?:\?\.\s*)?\()",
            scan_text,
        ):
            recv = pm.group(1).lower()
            meth = pm.group(2) or pm.group(3) or pm.group(4)
            is_db = (
                recv.endswith("db")
                or recv.endswith(".db")
                or recv in {"d1", "database"}
                or recv.endswith(".d1")
                or recv.endswith(".database")
            )
            if meth == "prepare" or is_db:
                p_lineno = scan_text.count("\n", 0, pm.start()) + 1
                errors.append(
                    f"[tenant-scope] {rel}:{p_lineno}: Indirect .{meth} reference"
                )

        for m in call_re.finditer(scan_text):
            receiver = m.group(1)
            method = m.group(2) or m.group(3) or m.group(4)
            assert method is not None
            open_paren = m.end() - 1
            arg = _extract_balanced_call_arg(scan_text, open_paren)
            lineno = scan_text.count("\n", 0, m.start()) + 1
            recv_lower = receiver.lower()
            is_db_recv = (
                recv_lower.endswith("db")
                or recv_lower.endswith(".db")
                or recv_lower in {"d1", "database"}
                or recv_lower.endswith(".d1")
                or recv_lower.endswith(".database")
            )
            if arg is None:
                if method == "prepare" or is_db_recv:
                    errors.append(
                        f"[tenant-scope] Unparseable .{method}(...) call in {rel}:{lineno}"
                    )
                continue

            raw_sql: str | None = _extract_single_string_literal(arg)
            decl_pos = m.start()
            if raw_sql is None and re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", arg):
                raw_sql, decl_pos = _resolve_local_const_sql(scan_text, arg, m.start())

            # Distinguish D1 `.exec(sql)` from `RegExp.exec(str)` after resolving local const SQL
            if method == "exec":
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

            decoded_sql = _decode_js_escapes(raw_sql)
            clean_sql = _strip_sql_comments(decoded_sql)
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


__all__ = [
    "check_static_tenant_scoping",
    "load_tenant_allowlist",
    "sql_sha256",
]
