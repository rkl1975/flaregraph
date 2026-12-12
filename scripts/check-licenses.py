#!/usr/bin/env python3
"""Verify dependency licenses in package-lock.json against the FlareGraph SPDX allowlist."""

from __future__ import annotations

import argparse
import json
from pathlib import Path
import re
import sys
from typing import Any


ALLOWED_LICENSES = {
    "MIT",
    "Apache-2.0",
    "BSD-2-Clause",
    "BSD-3-Clause",
    "ISC",
    "0BSD",
    "CC0-1.0",
    "CC-BY-4.0",
    "BlueOak-1.0.0",
    "Unlicense",
    "Python-2.0",
    "MPL-2.0",
    "Zlib",
    "WTFPL",
}

# Wrangler's optional sharp dependency pulls prebuilt libvips binaries (dev + optional only).
SHARP_DEV_OPTIONAL_LICENSES = ALLOWED_LICENSES | {"LGPL-3.0-or-later"}

TOKEN_RE = re.compile(r"\(|\)|AND|OR|[^\s()]+")


def eval_spdx(expr: str, allowed: set[str]) -> bool:
    tokens = TOKEN_RE.findall(expr.strip())
    if not tokens:
        return False
    pos = 0

    def parse_or() -> bool:
        nonlocal pos
        val = parse_and()
        while pos < len(tokens) and tokens[pos] == "OR":
            pos += 1
            rhs = parse_and()
            val = val or rhs
        return val

    def parse_and() -> bool:
        nonlocal pos
        val = parse_atom()
        while pos < len(tokens) and tokens[pos] == "AND":
            pos += 1
            rhs = parse_atom()
            val = val and rhs
        return val

    def parse_atom() -> bool:
        nonlocal pos
        if pos >= len(tokens):
            return False
        tok = tokens[pos]
        if tok == "(":
            pos += 1
            val = parse_or()
            if pos < len(tokens) and tokens[pos] == ")":
                pos += 1
                return val
            return False
        pos += 1
        return tok in allowed

    result = parse_or()
    return result and pos == len(tokens)


def extract_license(meta: dict[str, Any]) -> str | None:
    lic = meta.get("license")
    if isinstance(lic, str) and lic.strip():
        return lic.strip()
    if isinstance(lic, dict) and isinstance(lic.get("type"), str):
        return lic["type"].strip()
    lics = meta.get("licenses")
    if isinstance(lics, list) and lics:
        parts: list[str] = []
        for item in lics:
            if isinstance(item, str) and item.strip():
                parts.append(item.strip())
            elif isinstance(item, dict) and isinstance(item.get("type"), str):
                parts.append(item["type"].strip())
        if parts:
            return " OR ".join(parts)
    return None


def check_licenses(root: Path) -> tuple[int, list[tuple[str, str]]]:
    lock_path = root / "package-lock.json"
    if not lock_path.is_file():
        raise FileNotFoundError(f"package-lock.json is required for license audit ({lock_path})")

    lock_data = json.loads(lock_path.read_text(encoding="utf-8"))
    packages = lock_data.get("packages", {})
    violations: list[tuple[str, str]] = []
    checked = 0

    for pkg_path, meta in packages.items():
        if not isinstance(meta, dict):
            continue
        if pkg_path == "" or meta.get("link") is True:
            continue
        checked += 1
        lic_expr = extract_license(meta)
        if lic_expr is None:
            pkg_json = root / pkg_path / "package.json"
            if pkg_json.is_file():
                pkg_meta = json.loads(pkg_json.read_text(encoding="utf-8"))
                if isinstance(pkg_meta, dict):
                    lic_expr = extract_license(pkg_meta)

        pkg_name = pkg_path.split("node_modules/")[-1]
        allowed = (
            SHARP_DEV_OPTIONAL_LICENSES
            if pkg_name.startswith("@img/sharp-")
            and meta.get("dev") is True
            and meta.get("optional") is True
            else ALLOWED_LICENSES
        )

        if lic_expr is None or not eval_spdx(lic_expr, allowed):
            violations.append((pkg_path, lic_expr or "<MISSING>"))

    return (checked, violations)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Verify npm dependency license allowlist.")
    parser.add_argument(
        "--root",
        type=Path,
        default=Path(__file__).resolve().parent.parent,
        help="Repository root containing package-lock.json.",
    )
    args = parser.parse_args(argv)

    try:
        checked, violations = check_licenses(args.root.resolve())
    except FileNotFoundError as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 1

    if violations:
        print("Disallowed or missing dependency licenses detected:", file=sys.stderr)
        for pkg_path, lic in violations:
            print(f"  - {pkg_path}: {lic}", file=sys.stderr)
        return 1

    print(f"License allowlist passed across {checked} locked packages.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
