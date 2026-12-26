#!/usr/bin/env python3
"""Stdlib unittest suite for scripts/check-licenses.py (S10.3)."""

from __future__ import annotations

import contextlib
import io
import json
from pathlib import Path
import tempfile
import unittest

from _helpers import SCRIPTS_DIR, load_script_module


LIC = load_script_module("check_licenses", SCRIPTS_DIR / "check-licenses.py")


class CheckLicensesTests(unittest.TestCase):
    def test_allowed_licenses_and_spdx_expressions_pass(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            lock = {
                "packages": {
                    "": {"name": "flaregraph", "license": "Apache-2.0"},
                    "node_modules/hono": {"license": "MIT"},
                    "node_modules/dual": {"license": "(MIT OR GPL-3.0-only)"},
                    "node_modules/compound": {"license": "(Apache-2.0 AND BSD-3-Clause)"},
                    "node_modules/@img/sharp-linux-x64": {
                        "license": "Apache-2.0 AND LGPL-3.0-or-later",
                        "dev": True,
                        "optional": True,
                    },
                }
            }
            (root / "package-lock.json").write_text(json.dumps(lock), encoding="utf-8")
            checked, violations = LIC.check_licenses(root)
            self.assertEqual(checked, 4)
            self.assertEqual(violations, [])

    def test_disallowed_missing_and_non_optional_lgpl_fail(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            lock = {
                "packages": {
                    "": {"name": "flaregraph"},
                    "node_modules/gpl-pkg": {"license": "GPL-3.0-only"},
                    "node_modules/missing-lic": {},
                    "node_modules/@img/sharp-runtime": {
                        "license": "LGPL-3.0-or-later",
                        "dev": False,
                        "optional": False,
                    },
                }
            }
            (root / "package-lock.json").write_text(json.dumps(lock), encoding="utf-8")
            checked, violations = LIC.check_licenses(root)
            self.assertEqual(checked, 3)
            bad_pkgs = {pkg for pkg, _ in violations}
            self.assertEqual(
                bad_pkgs,
                {
                    "node_modules/gpl-pkg",
                    "node_modules/missing-lic",
                    "node_modules/@img/sharp-runtime",
                },
            )

    def test_spdx_malformed_expressions_and_sharp_dev_non_optional_fail_closed(self) -> None:
        for bad_expr in ("MIT ORMIT", "MIT OR", "MIT OR (GPL-3.0-only", "(MIT))", "OR MIT", "()"):
            with self.subTest(expr=bad_expr):
                self.assertFalse(LIC.eval_spdx(bad_expr, LIC.ALLOWED_LICENSES))

        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            # node_modules/<pkg>/package.json fallback + sharp dev=True, optional=False violation
            fallback_dir = root / "node_modules" / "fallback-pkg"
            fallback_dir.mkdir(parents=True)
            (fallback_dir / "package.json").write_text(json.dumps({"license": "ISC"}), encoding="utf-8")
            lock = {
                "packages": {
                    "": {"name": "flaregraph"},
                    "node_modules/fallback-pkg": {},
                    "node_modules/@img/sharp-dev-required": {
                        "license": "LGPL-3.0-or-later",
                        "dev": True,
                        "optional": False,
                    },
                }
            }
            (root / "package-lock.json").write_text(json.dumps(lock), encoding="utf-8")
            checked, violations = LIC.check_licenses(root)
            self.assertEqual(checked, 2)
            self.assertEqual(violations, [("node_modules/@img/sharp-dev-required", "LGPL-3.0-or-later")])
            with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
                self.assertEqual(LIC.main(["--root", str(root)]), 1)

    def test_empty_or_missing_packages_and_cli_exit_codes(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            # Missing lockfile -> exit 1
            with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
                self.assertEqual(LIC.main(["--root", str(root)]), 1)

            # Empty packages -> ValueError / exit 1
            (root / "package-lock.json").write_text(json.dumps({"packages": {"": {"name": "root"}}}), encoding="utf-8")
            with self.assertRaises(ValueError):
                LIC.check_licenses(root)
            with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
                self.assertEqual(LIC.main(["--root", str(root)]), 1)

            # Valid lockfile -> exit 0
            (root / "package-lock.json").write_text(
                json.dumps({"packages": {"": {"name": "root"}, "node_modules/hono": {"license": "MIT"}}}),
                encoding="utf-8",
            )
            with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
                self.assertEqual(LIC.main(["--root", str(root)]), 0)

    def test_lockfile_path_traversal_and_absolute_paths_fail_closed(self) -> None:
        with tempfile.TemporaryDirectory() as outer_td:
            outer = Path(outer_td)
            outside_pkg = outer / "outside"
            outside_pkg.mkdir()
            (outside_pkg / "package.json").write_text(json.dumps({"license": "MIT"}), encoding="utf-8")

            root = outer / "repo"
            root.mkdir()
            lock = {
                "packages": {
                    "": {"name": "flaregraph", "license": "MIT"},
                    "../outside": {},
                    str(outside_pkg): {},
                }
            }
            (root / "package-lock.json").write_text(json.dumps(lock), encoding="utf-8")
            checked, violations = LIC.check_licenses(root)
            self.assertEqual(checked, 2)
            self.assertEqual(
                violations,
                [
                    ("../outside", "<PATH_OUTSIDE_ROOT>"),
                    (str(outside_pkg), "<PATH_OUTSIDE_ROOT>"),
                ],
            )


if __name__ == "__main__":
    unittest.main()
