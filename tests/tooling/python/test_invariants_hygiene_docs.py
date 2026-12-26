#!/usr/bin/env python3
"""Unit tests for repository hygiene, docs/MCP parity, shell syntax, and em-dash invariants."""

from __future__ import annotations

import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

from _helpers import LINT, DiffBaseTestCase, commit_all, scaffold_minimal_repo


class HygieneAndDocsInvariantTests(DiffBaseTestCase):
    def test_clean_fixture_passes_all_checks(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            scaffold_minimal_repo(root, with_git=True)
            self.assertEqual(LINT.run_all_checks(root), [])

    def test_doc_mcp_and_npm_run_parity(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            scaffold_minimal_repo(root)

            # Unknown inline & fenced bash npm run fails; docs/adr/** exempt
            (root / "AGENTS.md").write_text(
                "Run `npm run ghost`.\n```bash\nnpm run phantom\n```\n", encoding="utf-8"
            )
            (root / "docs" / "adr" / "0009-future.md").write_text(
                "Future `npm run future_script` and graphiti-cf.\n", encoding="utf-8"
            )
            (root / "docs" / "guide.md").write_text(
                "Legacy graphiti-cf mention\nAllowed graphiti-cf <!-- legacy-name-ok -->\n",
                encoding="utf-8",
            )
            errs = LINT.check_doc_and_mcp_parity(root)
            joined = "\n".join(errs)
            self.assertIn("npm run ghost", joined)
            self.assertIn("npm run phantom", joined)
            self.assertNotIn("future_script", joined)
            self.assertIn("docs/guide.md:1", joined)
            self.assertNotIn("docs/guide.md:2", joined)

    def test_em_dash_diff_only_and_untracked_files(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            scaffold_minimal_repo(root, with_git=True)

            # Pre-existing em dash committed in base must NOT fail when untouched
            (root / "docs" / "legacy.md").write_text(f"Legacy line {chr(0x2014)} untouched\n", encoding="utf-8")
            base_sha = commit_all(root, "legacy em dash")
            old_base = os.environ.get("FG_DIFF_BASE")
            try:
                os.environ["FG_DIFF_BASE"] = base_sha
                self.assertEqual(LINT.check_em_dash_diff(root), [])

                # Newly added line with em dash fails
                (root / "docs" / "legacy.md").write_text(
                    f"Legacy line {chr(0x2014)} untouched\nNew line {chr(0x2014)} bad\n",
                    encoding="utf-8",
                )
                errs = LINT.check_em_dash_diff(root)
                self.assertTrue(any("docs/legacy.md:2" in e for e in errs), errs)

                # Untracked file with em dash fails
                subprocess.run(["git", "-C", str(root), "checkout", "--", "docs/legacy.md"], check=True)
                (root / "docs" / "brand-new.md").write_text(f"Untracked {chr(0x2014)} bad\n", encoding="utf-8")
                errs_untracked = LINT.check_em_dash_diff(root)
                self.assertTrue(any("docs/brand-new.md:1" in e for e in errs_untracked), errs_untracked)
            finally:
                if old_base is None:
                    os.environ.pop("FG_DIFF_BASE", None)
                else:
                    os.environ["FG_DIFF_BASE"] = old_base

    def test_gitignore_sql_patterns_and_mcp_doc_gaps(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            scaffold_minimal_repo(root)

            # Missing .gitignore entries
            (root / ".gitignore").write_text(".env\n", encoding="utf-8")
            gi_errs = LINT.check_gitignore_and_specs(root)
            self.assertTrue(any("wrangler.local.jsonc" in e for e in gi_errs), gi_errs)
            self.assertTrue(any("*spec*.md" in e for e in gi_errs), gi_errs)

            # Forbidden datetime('now'), INSERT OR REPLACE, REPLACE INTO, and WITHOUT ROWID in src/
            (root / "src" / "bad_sql.ts").write_text(
                "const a = \"INSERT OR REPLACE INTO entities VALUES (datetime('now'))\";\n"
                "const c = 'REPLACE INTO episodes VALUES (1)';\n"
                "const b = 'CREATE TABLE t (id TEXT) WITHOUT ROWID';\n",
                encoding="utf-8",
            )
            sql_errs = LINT.check_sql_and_src_patterns(root)
            self.assertTrue(any("no-datetime-now" in e for e in sql_errs), sql_errs)
            self.assertEqual(sum(1 for e in sql_errs if "no-insert-or-replace" in e), 2, sql_errs)
            self.assertTrue(any("no-without-rowid" in e for e in sql_errs), sql_errs)

            # Missing MCP tool in docs, missing literal registerTool, & missing migration in architecture doc
            (root / "src" / "mcp" / "tools.ts").write_text(
                "export const GRAPHITI_MCP_TOOL_NAMES = ['get_status'] as const;\n",
                encoding="utf-8",
            )
            (root / "docs" / "reference" / "api-and-mcp.md").write_text("# API\n", encoding="utf-8")
            (root / "docs" / "architecture-and-design.md").write_text("# Arch\n", encoding="utf-8")
            doc_errs = "\n".join(LINT.check_doc_and_mcp_parity(root))
            self.assertIn("no literal server.registerTool", doc_errs)
            self.assertIn("missing from docs/reference/api-and-mcp.md", doc_errs)
            self.assertIn("0001_initial.sql", doc_errs)

    def test_shell_syntax_local_paths_drivers_and_tracked_forbidden_files(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            scaffold_minimal_repo(root)

            # Invalid shell syntax
            (root / "scripts" / "broken.sh").write_text("if [ 1 -eq 1 ; then\n", encoding="utf-8")
            self.assertTrue(any("shell-syntax" in e for e in LINT.check_shell_syntax(root)))

            # Local host path, forbidden Node DB driver in src/, & forbidden runtime dependency in package.json
            leaked_path = "/" + "Users/" + "alice/secret"
            (root / "src" / "leak.ts").write_text(
                f"import neo4j from 'neo4j-driver';\nconst p = '{leaked_path}';\n",
                encoding="utf-8",
            )
            (root / "package.json").write_text(
                json.dumps(
                    {
                        "scripts": {"typecheck": "tsc --noEmit"},
                        "dependencies": {"ioredis": "^6.0.0"},
                        "devDependencies": {"neo4j-driver": "^6.0.0"},
                    }
                ),
                encoding="utf-8",
            )
            lp_errs = "\n".join(LINT.check_local_paths_and_src_imports(root))
            self.assertIn("no-local-paths", lp_errs)
            self.assertIn("no-node-db-drivers", lp_errs)
            self.assertIn("package.json dependencies", lp_errs)
            self.assertNotIn("devDependencies", lp_errs.replace("(allowed only in devDependencies/scripts)", ""))

            # Tracked SPEC.md & wrangler.local.jsonc forbidden (with_git=True gitignored vs git add -f)
            with tempfile.TemporaryDirectory() as td_git:
                groot = Path(td_git)
                scaffold_minimal_repo(groot, with_git=True)
                # Gitignored wrangler.local.jsonc must NOT fail check_gitignore_and_specs
                (groot / "wrangler.local.jsonc").write_text("{}\n", encoding="utf-8")
                self.assertEqual(LINT.check_gitignore_and_specs(groot), [])

                # Force-tracked wrangler.local.jsonc and SPEC.md MUST fail
                (groot / "SPEC.md").write_text("# forbidden\n", encoding="utf-8")
                subprocess.run(
                    ["git", "-C", str(groot), "add", "-f", "wrangler.local.jsonc", "SPEC.md"],
                    check=True,
                    capture_output=True,
                )
                gi_errs = "\n".join(LINT.check_gitignore_and_specs(groot))
                self.assertIn("SPEC.md", gi_errs)
                self.assertIn("Tracked wrangler.local.jsonc", gi_errs)

    def test_em_dash_diff_requires_base_when_configured(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            scaffold_minimal_repo(root, with_git=True)
            os.environ["FG_DIFF_BASE"] = "deadbeef" * 5
            os.environ["FG_REQUIRE_DIFF_BASE"] = "1"
            errs = LINT.check_em_dash_diff(root)
            self.assertTrue(any("[no-em-dash]" in e and "does not exist" in e for e in errs), errs)


    def test_check_lockfile_allow_scripts_catches_unpinned_and_nested_entries(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            scaffold_minimal_repo(root)
            (root / "package.json").write_text(
                json.dumps({"allowScripts": {"esbuild@0.28.2": True}}),
                encoding="utf-8",
            )
            (root / "package-lock.json").write_text(
                json.dumps(
                    {
                        "packages": {
                            "": {"name": "flaregraph"},
                            "node_modules/esbuild": {"version": "0.28.2", "hasInstallScript": True},
                        }
                    }
                ),
                encoding="utf-8",
            )
            self.assertEqual(LINT.check_lockfile_allow_scripts(root), [])

            # Nested version mismatch fails
            (root / "package-lock.json").write_text(
                json.dumps(
                    {
                        "packages": {
                            "": {"name": "flaregraph"},
                            "node_modules/esbuild": {"version": "0.28.2", "hasInstallScript": True},
                            "node_modules/vite/node_modules/esbuild": {
                                "version": "0.28.9",
                                "hasInstallScript": True,
                            },
                        }
                    }
                ),
                encoding="utf-8",
            )
            errs = LINT.check_lockfile_allow_scripts(root)
            self.assertTrue(any("vite/node_modules/esbuild" in e for e in errs), errs)

            # Unpinned top-level install script fails
            (root / "package-lock.json").write_text(
                json.dumps(
                    {
                        "packages": {
                            "": {"name": "flaregraph"},
                            "node_modules/evil-pkg": {"version": "1.0.0", "hasInstallScript": True},
                        }
                    }
                ),
                encoding="utf-8",
            )
            errs2 = LINT.check_lockfile_allow_scripts(root)
            self.assertTrue(any("evil-pkg@1.0.0" in e for e in errs2), errs2)


if __name__ == "__main__":
    unittest.main()
