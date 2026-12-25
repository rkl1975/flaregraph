#!/usr/bin/env python3
"""Stdlib unittest suite for scripts/verify.mjs plan resolution (S10.3)."""

from __future__ import annotations

import json
from pathlib import Path
import subprocess
import tempfile
import unittest

from _helpers import SCRIPTS_DIR


VERIFY_SCRIPT = SCRIPTS_DIR / "verify.mjs"


class VerifyRunnerTests(unittest.TestCase):
    def _run_plan(self, pkg_scripts: dict[str, str], extra_args: list[str]) -> list[str]:
        with tempfile.TemporaryDirectory() as td:
            pkg_path = Path(td) / "package.json"
            pkg_path.write_text(json.dumps({"scripts": pkg_scripts}), encoding="utf-8")
            res = subprocess.run(
                ["node", str(VERIFY_SCRIPT), "--print-plan", "--package-json", str(pkg_path), *extra_args],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(res.returncode, 0, res.stderr)
            return json.loads(res.stdout)

    def test_fast_plan_without_test_unit(self) -> None:
        plan = self._run_plan({"typecheck": "tsc", "test": "vitest run"}, ["--fast"])
        self.assertEqual(
            plan,
            ["typecheck", "lint", "types:check", "invariants", "invariants:test"],
        )

    def test_fast_plan_auto_includes_test_unit_when_defined(self) -> None:
        plan = self._run_plan(
            {"typecheck": "tsc", "test:unit": "vitest run --project unit", "test": "vitest run"},
            ["--fast"],
        )
        self.assertEqual(
            plan,
            ["typecheck", "lint", "types:check", "invariants", "invariants:test", "test:unit"],
        )

    def test_full_plan_never_double_runs_test_unit(self) -> None:
        plan = self._run_plan(
            {"typecheck": "tsc", "test:unit": "vitest run --project unit", "test": "vitest run"},
            [],
        )
        self.assertEqual(
            plan,
            ["typecheck", "lint", "types:check", "invariants", "invariants:test", "check:licenses", "test"],
        )
        self.assertNotIn("test:unit", plan)


if __name__ == "__main__":
    unittest.main()
