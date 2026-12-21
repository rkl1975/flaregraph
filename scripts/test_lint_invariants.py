#!/usr/bin/env python3
"""Stdlib unittest suite for scripts/lint-invariants.py (S10.1a, S10.1b, S10.2)."""

from __future__ import annotations

import hashlib
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from typing import Any


SCRIPT_PATH = Path(__file__).resolve().parent / "lint-invariants.py"
SPEC = importlib.util.spec_from_file_location("lint_invariants", SCRIPT_PATH)
assert SPEC is not None and SPEC.loader is not None
LINT = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(LINT)

VALID_SHA = "3d3c42e5aac5ba805825da76410c181273ba90b1"
PROD_UUID = "11111111-2222-4333-8444-555555555555"
STAGING_UUID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"


def make_valid_wrangler() -> dict[str, Any]:
    vars_block = {
        "DEFAULT_EXTRACTION_PROVIDER": "gemini",
        "CF_ACCESS_ENABLED": "false",
        "CF_ACCESS_TEAM_DOMAIN": "",
        "CF_ACCESS_AUD": "",
    }
    return {
        "name": "flaregraph",
        "main": "src/index.ts",
        "workers_dev": False,
        "vars": dict(vars_block),
        "d1_databases": [
            {
                "binding": "DB",
                "database_name": "flaregraph-db",
                "database_id": "<REPLACE_WITH_D1_ID>",
                "migrations_dir": "migrations",
            }
        ],
        "vectorize": [{"binding": "VECTORIZE", "index_name": "flaregraph-vec"}],
        "ai": {"binding": "AI"},
        "workflows": [
            {
                "name": "add-episode-workflow",
                "binding": "ADD_EPISODE_WORKFLOW",
                "class_name": "AddEpisodeWorkflow",
            }
        ],
        "triggers": {"crons": ["0 3 * * *"]},
        "queues": {
            "producers": [{"binding": "INGEST_QUEUE", "queue": "flaregraph-ingest"}],
            "consumers": [
                {
                    "queue": "flaregraph-ingest",
                    "max_batch_size": 10,
                    "max_batch_timeout": 5,
                    "max_concurrency": 3,
                    "max_retries": 5,
                    "dead_letter_queue": "flaregraph-ingest-dlq",
                }
            ],
        },
        "env": {
            "staging": {
                "name": "flaregraph-staging",
                "workers_dev": True,
                "vars": dict(vars_block),
                "d1_databases": [
                    {
                        "binding": "DB",
                        "database_name": "flaregraph-db-staging",
                        "database_id": "<REPLACE_WITH_STAGING_D1_ID>",
                        "migrations_dir": "migrations",
                    }
                ],
                "vectorize": [{"binding": "VECTORIZE", "index_name": "flaregraph-vec-staging"}],
                "ai": {"binding": "AI"},
                "workflows": [
                    {
                        "name": "add-episode-workflow-staging",
                        "binding": "ADD_EPISODE_WORKFLOW",
                        "class_name": "AddEpisodeWorkflow",
                    }
                ],
                "triggers": {"crons": ["0 3 * * *"]},
                "queues": {
                    "producers": [{"binding": "INGEST_QUEUE", "queue": "flaregraph-ingest-staging"}],
                    "consumers": [
                        {
                            "queue": "flaregraph-ingest-staging",
                            "max_batch_size": 10,
                            "max_batch_timeout": 5,
                            "max_concurrency": 3,
                            "max_retries": 5,
                            "dead_letter_queue": "flaregraph-ingest-dlq-staging",
                        }
                    ],
                },
            }
        },
    }


def make_valid_deploy_yml() -> str:
    return (
        "name: Deploy\n"
        "on:\n"
        "  workflow_run:\n"
        "    workflows: [\"CI\"]\n"
        "    types: [completed]\n"
        "    branches: [staging, main]\n"
        "  workflow_dispatch:\n"
        "permissions:\n"
        "  contents: read\n"
        "jobs:\n"
        "  deploy:\n"
        "    if: >-\n"
        "      github.event_name == 'workflow_dispatch' || (\n"
        "        github.event_name == 'workflow_run' &&\n"
        "        github.event.workflow_run.event == 'push' &&\n"
        "        github.event.workflow_run.head_repository.full_name == github.repository &&\n"
        "        github.event.workflow_run.path == '.github/workflows/ci.yml' &&\n"
        "        github.event.workflow_run.conclusion == 'success' &&\n"
        "        vars.CF_DEPLOY_ENABLED == 'true'\n"
        "      )\n"
        "    runs-on: ubuntu-latest\n"
        "    steps:\n"
        f"      - uses: actions/checkout@{VALID_SHA}\n"
    )


def init_git_repo(root: Path) -> None:
    subprocess.run(["git", "-C", str(root), "init", "-b", "main"], check=True, capture_output=True)
    subprocess.run(["git", "-C", str(root), "config", "user.email", "test@example.com"], check=True, capture_output=True)
    subprocess.run(["git", "-C", str(root), "config", "user.name", "Test User"], check=True, capture_output=True)


def commit_all(root: Path, message: str = "init") -> str:
    subprocess.run(["git", "-C", str(root), "add", "."], check=True, capture_output=True)
    subprocess.run(["git", "-C", str(root), "commit", "-m", message], check=True, capture_output=True)
    return subprocess.check_output(["git", "-C", str(root), "rev-parse", "HEAD"], text=True).strip()


def scaffold_minimal_repo(root: Path, *, with_git: bool = False) -> None:
    (root / "migrations").mkdir(parents=True, exist_ok=True)
    mig1 = root / "migrations" / "0001_initial.sql"
    mig1.write_text("CREATE TABLE episodes (tenant_id TEXT, uuid TEXT);\n", encoding="utf-8")
    digest1 = hashlib.sha256(mig1.read_bytes()).hexdigest()
    (root / "migrations" / "CHECKSUMS").write_text(
        f"{digest1}  migrations/0001_initial.sql\n", encoding="utf-8"
    )

    (root / "src" / "mcp").mkdir(parents=True, exist_ok=True)
    (root / "src" / "index.ts").write_text(
        "export class AddEpisodeWorkflow {}\n", encoding="utf-8"
    )
    (root / "src" / "mcp" / "tools.ts").write_text(
        "export const GRAPHITI_MCP_TOOL_NAMES = ['get_status'] as const;\n"
        "server.registerTool('get_status', {}, async () => ({}));\n",
        encoding="utf-8",
    )

    (root / "docs" / "reference").mkdir(parents=True, exist_ok=True)
    (root / "docs" / "adr").mkdir(parents=True, exist_ok=True)
    (root / "docs" / "architecture-and-design.md").write_text(
        "# Architecture\n- `0001_initial.sql`\n", encoding="utf-8"
    )
    (root / "docs" / "reference" / "api-and-mcp.md").write_text(
        "# API\n- `get_status`\n", encoding="utf-8"
    )
    (root / "AGENTS.md").write_text(
        "# Agents\nRun `npm run typecheck`.\n```bash\nnpm run invariants\n```\n",
        encoding="utf-8",
    )
    (root / "package.json").write_text(
        json.dumps({"scripts": {"typecheck": "tsc --noEmit", "invariants": "python3 scripts/lint-invariants.py"}}),
        encoding="utf-8",
    )
    (root / ".gitignore").write_text(
        "*spec*.md\nSPEC.md\n.dev.vars\n.env\nwrangler.local.jsonc\n*.jsonl\nlogs/\n",
        encoding="utf-8",
    )
    (root / "wrangler.jsonc").write_text(
        json.dumps(make_valid_wrangler(), indent=2), encoding="utf-8"
    )
    (root / ".github" / "workflows").mkdir(parents=True, exist_ok=True)
    (root / ".github" / "workflows" / "deploy.yml").write_text(
        make_valid_deploy_yml(), encoding="utf-8"
    )
    (root / "scripts").mkdir(parents=True, exist_ok=True)
    (root / "scripts" / "ok.sh").write_text("#!/usr/bin/env bash\necho ok\n", encoding="utf-8")
    (root / "scripts" / "tenant-global-allowlist.txt").write_text("# empty\n", encoding="utf-8")

    if with_git:
        init_git_repo(root)
        commit_all(root, "initial")


class LintInvariantsTests(unittest.TestCase):
    def setUp(self) -> None:
        self._saved_diff_base = os.environ.pop("FG_DIFF_BASE", None)
        self._saved_require_base = os.environ.pop("FG_REQUIRE_DIFF_BASE", None)

    def tearDown(self) -> None:
        if self._saved_diff_base is None:
            os.environ.pop("FG_DIFF_BASE", None)
        else:
            os.environ["FG_DIFF_BASE"] = self._saved_diff_base
        if self._saved_require_base is None:
            os.environ.pop("FG_REQUIRE_DIFF_BASE", None)
        else:
            os.environ["FG_REQUIRE_DIFF_BASE"] = self._saved_require_base

    def test_clean_fixture_passes_all_checks(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            scaffold_minimal_repo(root, with_git=True)
            self.assertEqual(LINT.run_all_checks(root), [])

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

    def test_wrangler_tracked_hygiene_and_staging_parity(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            scaffold_minimal_repo(root)
            cfg = make_valid_wrangler()
            cfg["account_id"] = "abc123"
            cfg["vars"]["CF_ACCESS_AUD"] = "aud-leak"
            cfg["d1_databases"][0]["database_id"] = PROD_UUID
            cfg["env"]["staging"]["d1_databases"][0]["database_name"] = "flaregraph-db"
            cfg["env"]["staging"]["queues"]["consumers"][0]["max_retries"] = 99
            cfg["env"]["staging"]["triggers"]["crons"] = ["0 4 * * *"]
            (root / "wrangler.jsonc").write_text(json.dumps(cfg), encoding="utf-8")
            errs = LINT.check_wrangler_config(root)
            self.assertTrue(any("Forbidden key 'account_id'" in e for e in errs), errs)
            self.assertTrue(any("CF_ACCESS_AUD must be empty" in e for e in errs), errs)
            self.assertTrue(any("<REPLACE_WITH_*>" in e for e in errs), errs)
            self.assertTrue(any("flaregraph-db-staging" in e for e in errs), errs)
            self.assertTrue(any("max_retries" in e for e in errs), errs)
            self.assertTrue(any("triggers.crons" in e for e in errs), errs)

    def test_wrangler_local_parity_allowed_extras_and_zero_secret_leak(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            scaffold_minimal_repo(root)

            # Valid local config with allowed extra keys passes
            local_cfg = make_valid_wrangler()
            local_cfg["account_id"] = "acct-secret-123"
            local_cfg["routes"] = [{"pattern": "mem.example.com", "custom_domain": True}]
            local_cfg["preview_urls"] = False
            local_cfg["d1_databases"][0]["database_id"] = PROD_UUID
            local_cfg["env"]["staging"]["d1_databases"][0]["database_id"] = STAGING_UUID
            local_cfg["vars"]["CF_ACCESS_ENABLED"] = "true"
            local_cfg["vars"]["CF_ACCESS_AUD"] = "secret-aud-value-999"
            local_cfg["vars"]["CF_ACCESS_TEAM_DOMAIN"] = "team.cloudflareaccess.com"
            (root / "wrangler.local.jsonc").write_text(json.dumps(local_cfg), encoding="utf-8")
            self.assertEqual(LINT.check_wrangler_config(root), [])

            # Reusing prod UUID in staging + missing staging Access AUD fails WITHOUT printing secret values
            bad_local = json.loads(json.dumps(local_cfg))
            bad_local["env"]["staging"]["d1_databases"][0]["database_id"] = PROD_UUID
            bad_local["env"]["staging"]["vars"]["CF_ACCESS_ENABLED"] = "true"
            bad_local["env"]["staging"]["vars"]["CF_ACCESS_AUD"] = ""
            bad_local["env"]["staging"]["workers_dev"] = True
            (root / "wrangler.local.jsonc").write_text(json.dumps(bad_local), encoding="utf-8")
            errs = LINT.check_wrangler_config(root)
            joined = "\n".join(errs)
            self.assertIn("must differ from top-level database_id", joined)
            self.assertIn("CF_ACCESS_AUD must be non-empty", joined)
            self.assertIn("workers_dev: false", joined)
            self.assertNotIn(PROD_UUID, joined)
            self.assertNotIn("secret-aud-value-999", joined)

            # Malformed JSONC in wrangler.local.jsonc fails without leaking raw text
            (root / "wrangler.local.jsonc").write_text("{ broken-secret-token-xyz", encoding="utf-8")
            errs_bad_json = LINT.check_wrangler_config(root)
            self.assertTrue(errs_bad_json)
            self.assertNotIn("broken-secret-token-xyz", "\n".join(errs_bad_json))

            # Staging workflows/queues/ai drift in wrangler.local.jsonc fails
            bad_res = json.loads(json.dumps(local_cfg))
            bad_res["env"]["staging"]["ai"]["binding"] = "WRONG_AI"
            bad_res["env"]["staging"]["workflows"][0]["name"] = "add-episode-workflow"
            bad_res["env"]["staging"]["queues"]["producers"][0]["queue"] = "flaregraph-ingest"
            bad_res["env"]["staging"]["queues"]["consumers"][0]["dead_letter_queue"] = "flaregraph-ingest-dlq"
            (root / "wrangler.local.jsonc").write_text(json.dumps(bad_res), encoding="utf-8")
            errs_res = "\n".join(LINT.check_wrangler_config(root))
            self.assertIn("env.staging.ai.binding", errs_res)
            self.assertIn("env.staging.workflows[0].name", errs_res)
            self.assertIn("env.staging.queues.producers[0].queue", errs_res)
            self.assertIn("env.staging.queues.consumers[0].dead_letter_queue", errs_res)

    def test_wrangler_access_lock_trims_whitespace(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            scaffold_minimal_repo(root)
            local_cfg = make_valid_wrangler()
            local_cfg["d1_databases"][0]["database_id"] = PROD_UUID
            local_cfg["env"]["staging"]["d1_databases"][0]["database_id"] = STAGING_UUID
            local_cfg["vars"]["CF_ACCESS_ENABLED"] = " true "
            local_cfg["vars"]["CF_ACCESS_AUD"] = ""
            local_cfg["vars"]["CF_ACCESS_TEAM_DOMAIN"] = ""
            local_cfg["workers_dev"] = True
            (root / "wrangler.local.jsonc").write_text(json.dumps(local_cfg), encoding="utf-8")
            errs = "\n".join(LINT.check_wrangler_config(root))
            self.assertIn("workers_dev: false", errs)
            self.assertIn("CF_ACCESS_AUD must be non-empty", errs)
            self.assertIn("CF_ACCESS_TEAM_DOMAIN must be non-empty", errs)

    def test_workflow_export_parity(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            scaffold_minimal_repo(root)
            (root / "src" / "index.ts").write_text("export const x = 1;\n", encoding="utf-8")
            errs = LINT.check_wrangler_config(root)
            self.assertTrue(any("AddEpisodeWorkflow" in e for e in errs), errs)

    def test_deploy_workflow_guards_reject_comments_and_direct_push(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            scaffold_minimal_repo(root)

            # Comment-only guard must fail
            comment_only = (
                "name: Deploy\n"
                "on:\n"
                "  workflow_run:\n"
                "    workflows: [\"CI\"]\n"
                "    types: [completed]\n"
                "permissions:\n"
                "  contents: read\n"
                "jobs:\n"
                "  deploy:\n"
                "    # github.event.workflow_run.event == 'push' && github.event.workflow_run.head_repository.full_name == github.repository && github.event.workflow_run.path == '.github/workflows/ci.yml'\n"
                "    if: vars.CF_DEPLOY_ENABLED == 'true'\n"
                "    runs-on: ubuntu-latest\n"
                "    steps:\n"
                f"      - uses: actions/checkout@{VALID_SHA}\n"
            )
            (root / ".github" / "workflows" / "deploy.yml").write_text(comment_only, encoding="utf-8")
            errs = LINT.check_github_actions(root)
            self.assertTrue(any("event == 'push'" in e for e in errs), errs)
            self.assertTrue(any("workflow_run.path" in e for e in errs), errs)

            # Unpinned action tag & direct push trigger must fail
            unpinned = (
                "name: Deploy\n"
                "on:\n"
                "  push:\n"
                "    branches: [main]\n"
                "permissions:\n"
                "  contents: read\n"
                "jobs:\n"
                "  deploy:\n"
                "    runs-on: ubuntu-latest\n"
                "    steps:\n"
                "      - uses: actions/checkout@v4\n"
            )
            (root / ".github" / "workflows" / "deploy.yml").write_text(unpinned, encoding="utf-8")
            errs2 = LINT.check_github_actions(root)
            self.assertTrue(any("Forbidden direct 'push:'" in e for e in errs2), errs2)
            self.assertTrue(any("Unpinned 'uses:'" in e for e in errs2), errs2)

            # Inline flow-style `on: [push, pull_request_target]`, 4-space indent, run-gemini-cli, write-all, missing permissions
            flow_bad = (
                "name: Deploy\n"
                "on: [push, pull_request_target]\n"
                "permissions: write-all\n"
                "jobs:\n"
                "  deploy:\n"
                "    runs-on: ubuntu-latest\n"
                "    steps:\n"
                f"      - uses: google-github-actions/run-gemini-cli@{VALID_SHA}\n"
            )
            (root / ".github" / "workflows" / "deploy.yml").write_text(flow_bad, encoding="utf-8")
            errs3 = "\n".join(LINT.check_github_actions(root))
            self.assertIn("Forbidden direct 'push'", errs3)
            self.assertIn("pull_request_target", errs3)
            self.assertIn("write-all", errs3)
            self.assertIn("run-gemini-cli", errs3)

            indent4_bad = (
                "name: Deploy\n"
                "on:\n"
                "    push:\n"
                "        branches: [main]\n"
                "jobs:\n"
                "    deploy:\n"
                "        runs-on: ubuntu-latest\n"
            )
            (root / ".github" / "workflows" / "deploy.yml").write_text(indent4_bad, encoding="utf-8")
            errs4 = "\n".join(LINT.check_github_actions(root))
            self.assertIn("Forbidden direct 'push:'", errs4)
            self.assertIn("Missing top-level 'permissions:'", errs4)

            # Block sequence `on:\n  - push`, multi-line flow `on: [\n  push\n]`, missing jobs.deploy.if, unguarded second job, and `>+` scalar
            block_seq_bad = (
                "name: Deploy\n"
                "on:\n"
                "  - push\n"
                "  - workflow_run\n"
                "permissions:\n"
                "  contents: read\n"
                "jobs:\n"
                "  deploy:\n"
                "    runs-on: ubuntu-latest\n"
            )
            (root / ".github" / "workflows" / "deploy.yml").write_text(block_seq_bad, encoding="utf-8")
            errs5 = "\n".join(LINT.check_github_actions(root))
            self.assertIn("Forbidden direct 'push'", errs5)
            self.assertIn("Missing jobs.deploy.if", errs5)

            multiline_flow_bad = (
                "name: Deploy\n"
                "on: [\n"
                "  push,\n"
                "  workflow_run\n"
                "]\n"
                "permissions:\n"
                "  contents: read\n"
                "jobs:\n"
                "  deploy:\n"
                "    if: >+\n"
                "      github.event.workflow_run.event == 'push' &&\n"
                "      github.event.workflow_run.head_repository.full_name == github.repository &&\n"
                "      github.event.workflow_run.path == '.github/workflows/ci.yml'\n"
                "    runs-on: ubuntu-latest\n"
                "  second_job:\n"
                "    runs-on: ubuntu-latest\n"
            )
            (root / ".github" / "workflows" / "deploy.yml").write_text(multiline_flow_bad, encoding="utf-8")
            errs6 = "\n".join(LINT.check_github_actions(root))
            self.assertIn("Forbidden direct 'push'", errs6)
            self.assertNotIn("jobs.deploy.if", errs6)
            self.assertIn("Missing jobs.second_job.if", errs6)

    def test_static_tenant_sql_parser_and_hash_only_allowlist(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            scaffold_minimal_repo(root)

            # 1. Passing scoped queries, conditions builder, parenthesized OR + AND tenant_id, IN (${placeholders})
            (root / "src" / "good.ts").write_text(
                "db.prepare(`SELECT uuid FROM episodes WHERE tenant_id = ? AND uuid IN (${placeholders})`);\n"
                "db.prepare(`DELETE FROM entities WHERE ${scope.clause}`);\n"
                "db.prepare('SELECT uuid FROM episodes WHERE (group_id = ? OR group_id IS NULL) AND tenant_id = ?');\n"
                "const conditions = ['tenant_id = ?', 'group_id = ?'];\n"
                "db.prepare(`SELECT uuid FROM episodes WHERE ${conditions.join(' AND ')}`);\n"
                "const rx = /abc/g; rx.exec(str);\n",
                encoding="utf-8",
            )
            self.assertEqual(LINT.check_static_tenant_scoping(root), [])

            # 2. Bad queries: assert every single line is caught individually
            bad_lines = [
                "db.prepare('SELECT tenant_id FROM episodes WHERE uuid = ?');",
                "db.prepare('DELETE FROM episodes /* tenant_id = ? */ WHERE uuid = ?');",
                "db.prepare('SELECT (SELECT COUNT(*) FROM edges) AS c FROM episodes WHERE tenant_id = ?');",
                "db.prepare('SELECT uuid FROM episodes WHERE tenant_id = ? OR uuid = ?');",
                "db.prepare('SELECT uuid FROM episodes WHERE (tenant_id = ? OR uuid = ?)');",
                "db.prepare('SELECT uuid FROM episodes WHERE active = 1 AND (tenant_id = ? OR uuid = ?)');",
                "db.prepare('SELECT uuid FROM episodes WHERE NOT (tenant_id = ?)');",
                "db.prepare('SELECT * FROM episodes e LEFT JOIN entities n ON n.tenant_id = ? WHERE e.uuid = ?');",
                "db.prepare('SELECT uuid FROM episodes WHERE tenant_id = tenant_id');",
                "db.prepare('SELECT uuid FROM episodes WHERE (tenant_id = tenant_id) AND tenant_id = ?');",
                "db.prepare('SELECT rowid FROM entities_fts WHERE entities_fts MATCH ?');",
                "db.exec('DELETE FROM episodes WHERE uuid = ?');",
                "db.prepare('INSERT INTO episodes SELECT * FROM edges');",
                "db.prepare(dynamicSqlVar);",
                "db.prepare(`SELECT uuid FROM ${tbl} WHERE tenant_id = ?`);",
                "db.prepare('WITH c AS (SELECT uuid FROM episodes) SELECT uuid FROM c WHERE tenant_id = ?');",
                "db.prepare('SELECT uuid FROM episodes WHERE tenant_id = ? UNION SELECT uuid FROM edges');",
                "db.prepare('SELECT uuid FROM episodes WHERE tenant_id = ? EXCEPT SELECT uuid FROM edges');",
                "db.prepare('SELECT uuid FROM episodes WHERE tenant_id = ? INTERSECT SELECT uuid FROM edges');",
                "db.exec('SELECT uuid FROM episodes WHERE tenant_id = ? LIMIT 1; DELETE FROM episodes');",
                "db.prepare('SELECT t.id FROM tenants t, episodes e WHERE t.id = ?');",
                "db.prepare('SELECT uuid FROM \"episodes\" WHERE uuid = ?');",
                "db.prepare('SELECT uuid FROM main.episodes WHERE uuid = ?');",
                "db.prepare('SELECT uuid FROM episodes WHERE tenant_id IN (tenant_id)');",
                "db.prepare(`SELECT uuid FROM episodes WHERE tenant_id = ${rawExpr}`);",
                "db.prepare('SELECT uuid FROM episodes WHERE tenant_id = ?' + evil + '');",
                "const badExec = 'DELETE FROM episodes'; d1.exec(badExec);",
                "const okConds = ['tenant_id = ?']; const otherConds = ['uuid = ?']; db.prepare(`SELECT uuid FROM episodes WHERE ${okConds.join(' OR ')}`);",
                "const ok2 = ['tenant_id = ?']; db.prepare(`WITH c AS (SELECT uuid FROM edges) SELECT uuid FROM episodes WHERE ${ok2.join(' AND ')}`);",
                "const commentConds = ['/* tenant_id = ? */ uuid = ?']; db.prepare(`SELECT uuid FROM episodes WHERE ${commentConds.join(' AND ')}`);",
            ]
            (root / "src" / "bad.ts").write_text("\n".join(bad_lines) + "\n", encoding="utf-8")
            errs = LINT.check_static_tenant_scoping(root)
            for idx in range(1, len(bad_lines) + 1):
                self.assertTrue(
                    any(f"src/bad.ts:{idx}:" in e or f"src/bad.ts:{idx} " in e for e in errs),
                    f"Missing error for src/bad.ts:{idx} ({bad_lines[idx - 1]}). All errs: {errs}",
                )

            # 3. Hash-only allowlist survives file move & detects stale entries
            (root / "src" / "bad.ts").unlink()
            global_sql = "SELECT id, tenant_id FROM api_keys WHERE id = ? LIMIT 1"
            h = LINT.sql_sha256(global_sql)
            (root / "scripts" / "tenant-global-allowlist.txt").write_text(
                f"# src/a.ts: bootstrap lookup\n{h}\n", encoding="utf-8"
            )
            (root / "src" / "a.ts").write_text(f"db.prepare('{global_sql}');\n", encoding="utf-8")
            self.assertEqual(LINT.check_static_tenant_scoping(root), [])

            # Move query to src/b.ts -> still passes without editing allowlist!
            (root / "src" / "a.ts").unlink()
            (root / "src" / "b.ts").write_text(f"db.prepare('{global_sql}');\n", encoding="utf-8")
            self.assertEqual(LINT.check_static_tenant_scoping(root), [])

            # Remove query -> stale allowlist entry fails!
            (root / "src" / "b.ts").unlink()
            errs_stale = LINT.check_static_tenant_scoping(root)
            self.assertTrue(any("Stale unused entry" in e for e in errs_stale), errs_stale)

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

            # Forbidden datetime('now'), INSERT OR REPLACE, and WITHOUT ROWID in src/
            (root / "src" / "bad_sql.ts").write_text(
                "const a = \"INSERT OR REPLACE INTO entities VALUES (datetime('now'))\";\n"
                "const b = 'CREATE TABLE t (id TEXT) WITHOUT ROWID';\n",
                encoding="utf-8",
            )
            sql_errs = LINT.check_sql_and_src_patterns(root)
            self.assertTrue(any("no-datetime-now" in e for e in sql_errs), sql_errs)
            self.assertTrue(any("no-insert-or-replace" in e for e in sql_errs), sql_errs)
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

    def test_strip_jsonc_handles_comments_urls_and_trailing_commas(self) -> None:
        raw = """
        {
          // single-line comment
          "url": "https://example.com/a//b/*not-a-comment*/",
          /* multi-line
             block comment */
          "items": [1, 2,],
        }
        """
        parsed = json.loads(LINT.strip_jsonc(raw))
        self.assertEqual(parsed["url"], "https://example.com/a//b/*not-a-comment*/")
        self.assertEqual(parsed["items"], [1, 2])

        # Unterminated block comment raises ValueError cleanly
        unterminated = '{"a": 1 /* unterminated'
        with self.assertRaises(ValueError):
            LINT.strip_jsonc(unterminated)

    def test_em_dash_diff_requires_base_when_configured(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            scaffold_minimal_repo(root, with_git=True)
            os.environ["FG_DIFF_BASE"] = "deadbeef" * 5
            os.environ["FG_REQUIRE_DIFF_BASE"] = "1"
            errs = LINT.check_em_dash_diff(root)
            self.assertTrue(any("[no-em-dash]" in e and "does not exist" in e for e in errs), errs)


if __name__ == "__main__":
    unittest.main()
