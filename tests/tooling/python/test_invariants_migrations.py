#!/usr/bin/env python3
"""Unit tests for migration immutability and CHECKSUMS invariants."""

from __future__ import annotations

import os
from pathlib import Path
import subprocess
import tempfile
import unittest

from _helpers import LINT, DiffBaseTestCase, commit_all, scaffold_minimal_repo


class MigrationInvariantTests(DiffBaseTestCase):
    def test_migration_checksums_and_naming_and_without_rowid(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            scaffold_minimal_repo(root, with_git=False)

            # Tamper applied migration without git history (shallow-clone scenario)
            (root / "migrations" / "0001_initial.sql").write_text(
                "CREATE TABLE episodes (tenant_id TEXT, uuid TEXT) WITHOUT ROWID;\n",
                encoding="utf-8",
            )
            errs = LINT.check_migration_immutability(root)
            self.assertTrue(any("SHA-256 mismatch" in e for e in errs), errs)
            self.assertTrue(any("WITHOUT ROWID" in e for e in errs), errs)

            # Non-sequential migration missing checksum + malformed filename
            (root / "migrations" / "0003_skip.sql").write_text("SELECT 1;\n", encoding="utf-8")
            (root / "migrations" / "0002-bad.sql").write_text("SELECT 1;\n", encoding="utf-8")
            errs2 = LINT.check_migration_immutability(root)
            self.assertTrue(any("Expected migration sequence" in e for e in errs2), errs2)
            self.assertTrue(
                any("[migration-naming]" in e and "0002-bad.sql" in e for e in errs2),
                errs2,
            )
            self.assertTrue(any("Missing migrations/CHECKSUMS entry" in e for e in errs2), errs2)

    def test_checksums_append_only_and_require_diff_base(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            scaffold_minimal_repo(root, with_git=True)
            base_sha = subprocess.check_output(["git", "-C", str(root), "rev-parse", "HEAD"], text=True).strip()

            # Modifying an existing CHECKSUMS line fails append-only check
            cs = root / "migrations" / "CHECKSUMS"
            cs.write_text("0" * 64 + "  migrations/0001_initial.sql\n", encoding="utf-8")
            errs = LINT.check_migration_immutability(root)
            self.assertTrue(any("append-only" in e for e in errs), errs)

            # Reset and verify FG_REQUIRE_DIFF_BASE=1 fails closed when base is missing
            subprocess.run(["git", "-C", str(root), "checkout", "--", "migrations/CHECKSUMS"], check=True)
            old_base = os.environ.get("FG_DIFF_BASE")
            old_req = os.environ.get("FG_REQUIRE_DIFF_BASE")
            try:
                os.environ["FG_DIFF_BASE"] = "--output=/tmp/should-not-exist"
                errs_dash = LINT.check_migration_immutability(root)
                self.assertTrue(any("Invalid FG_DIFF_BASE" in e for e in errs_dash), errs_dash)

                os.environ["FG_DIFF_BASE"] = "--default=HEAD"
                errs_dash2 = LINT.check_migration_immutability(root)
                self.assertTrue(any("Invalid FG_DIFF_BASE" in e for e in errs_dash2), errs_dash2)

                os.environ["FG_DIFF_BASE"] = "deadbeef" * 5
                os.environ["FG_REQUIRE_DIFF_BASE"] = "1"
                errs_missing = LINT.check_migration_immutability(root)
                self.assertTrue(any("does not exist" in e for e in errs_missing), errs_missing)

                os.environ["FG_DIFF_BASE"] = base_sha
                self.assertEqual(LINT.check_migration_immutability(root), [])

                # Committed modification to CHECKSUMS and migration M/D caught via FG_DIFF_BASE
                cs.write_text("0" * 64 + "  migrations/0001_initial.sql\n", encoding="utf-8")
                (root / "migrations" / "0001_initial.sql").write_text(
                    "CREATE TABLE episodes (tenant_id TEXT, uuid TEXT, extra TEXT);\n",
                    encoding="utf-8",
                )
                commit_all(root, "tamper committed migration and checksums")
                errs_committed = LINT.check_migration_immutability(root)
                self.assertTrue(any("append-only" in e for e in errs_committed), errs_committed)
                self.assertTrue(
                    any("[migration-immutability]" in e and "M " in e for e in errs_committed),
                    errs_committed,
                )

                # Committed deletion of existing migration caught via FG_DIFF_BASE
                (root / "migrations" / "0001_initial.sql").unlink()
                commit_all(root, "delete committed migration")
                errs_deleted = LINT.check_migration_immutability(root)
                self.assertTrue(
                    any("[migration-immutability]" in e and "D " in e for e in errs_deleted),
                    errs_deleted,
                )
            finally:
                if old_base is None:
                    os.environ.pop("FG_DIFF_BASE", None)
                else:
                    os.environ["FG_DIFF_BASE"] = old_base
                if old_req is None:
                    os.environ.pop("FG_REQUIRE_DIFF_BASE", None)
                else:
                    os.environ["FG_REQUIRE_DIFF_BASE"] = old_req


if __name__ == "__main__":
    unittest.main()
