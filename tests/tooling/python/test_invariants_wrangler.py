#!/usr/bin/env python3
"""Unit tests for wrangler.jsonc / wrangler.local.jsonc and JSONC stripping invariants."""

from __future__ import annotations

import json
from pathlib import Path
import tempfile
import unittest

from _helpers import (
    LINT,
    PROD_UUID,
    STAGING_UUID,
    DiffBaseTestCase,
    make_valid_local_wrangler,
    make_valid_wrangler,
    scaffold_minimal_repo,
)


class WranglerInvariantTests(DiffBaseTestCase):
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
        aud_marker = "aud-" + "val-" + "999"
        bad_json_marker = "broken-" + "tok-" + "xyz"
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            scaffold_minimal_repo(root)

            # Valid local config with allowed extra keys and explicit empty staging routes passes
            local_cfg = make_valid_local_wrangler()
            local_cfg["account_id"] = "acct-" + "123"
            local_cfg["routes"] = [{"pattern": "mem.example.com", "custom_domain": True}]
            local_cfg["env"]["staging"]["routes"] = []
            local_cfg["vars"]["CF_ACCESS_AUD"] = aud_marker
            local_cfg["vars"]["CF_ACCESS_TEAM_DOMAIN"] = "team.cloudflareaccess.com"
            (root / "wrangler.local.jsonc").write_text(json.dumps(local_cfg), encoding="utf-8")
            self.assertEqual(LINT.check_wrangler_config(root), [])

            # Omitting staging routes when top-level routes exist, overlapping route patterns, or reusing prod Worker name fail (SEC-009)
            bad_route_inherit = json.loads(json.dumps(local_cfg))
            del bad_route_inherit["env"]["staging"]["routes"]
            bad_route_inherit["env"]["staging"]["name"] = "flaregraph"
            (root / "wrangler.local.jsonc").write_text(json.dumps(bad_route_inherit), encoding="utf-8")
            errs_inherit = "\n".join(LINT.check_wrangler_config(root))
            self.assertIn("must explicitly set 'routes'", errs_inherit)
            self.assertIn("env.staging.name must be 'flaregraph-staging'", errs_inherit)

            bad_route_overlap = json.loads(json.dumps(local_cfg))
            bad_route_overlap["env"]["staging"]["routes"] = [{"pattern": "mem.example.com/*", "custom_domain": True}]
            bad_route_overlap["routes"] = [{"pattern": "mem.example.com/api/*", "custom_domain": True}]
            (root / "wrangler.local.jsonc").write_text(json.dumps(bad_route_overlap), encoding="utf-8")
            errs_overlap = "\n".join(LINT.check_wrangler_config(root))
            self.assertIn("must not overlap top-level production routes", errs_overlap)

            # Distinct staging route pattern passes
            ok_distinct_routes = json.loads(json.dumps(local_cfg))
            ok_distinct_routes["env"]["staging"]["routes"] = [{"pattern": "staging.example.com/*", "custom_domain": True}]
            (root / "wrangler.local.jsonc").write_text(json.dumps(ok_distinct_routes), encoding="utf-8")
            self.assertEqual(LINT.check_wrangler_config(root), [])

            # Singular route inheritance fails
            bad_singular = json.loads(json.dumps(local_cfg))
            del bad_singular["routes"]
            bad_singular["route"] = "mem.example.com/*"
            del bad_singular["env"]["staging"]["routes"]
            (root / "wrangler.local.jsonc").write_text(json.dumps(bad_singular), encoding="utf-8")
            self.assertIn("must explicitly set 'routes'", "\n".join(LINT.check_wrangler_config(root)))

            # Reusing prod UUID in staging + missing staging Access AUD fails WITHOUT printing sensitive values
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
            self.assertNotIn(aud_marker, joined)

            # Malformed JSONC in wrangler.local.jsonc fails without leaking raw text
            (root / "wrangler.local.jsonc").write_text("{ " + bad_json_marker, encoding="utf-8")
            errs_bad_json = LINT.check_wrangler_config(root)
            self.assertTrue(errs_bad_json)
            self.assertNotIn(bad_json_marker, "\n".join(errs_bad_json))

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

            # Prod pointing to staging resources, wrong class_name, missing consumers, missing triggers
            bad_prod = json.loads(json.dumps(local_cfg))
            bad_prod["vectorize"][0]["index_name"] = "flaregraph-vec-staging"
            bad_prod["workflows"][0]["class_name"] = "WrongWorkflowClass"
            bad_prod["queues"]["consumers"] = []
            del bad_prod["triggers"]
            (root / "wrangler.local.jsonc").write_text(json.dumps(bad_prod), encoding="utf-8")
            errs_prod = "\n".join(LINT.check_wrangler_config(root))
            self.assertIn("vectorize[VECTORIZE].index_name", errs_prod)
            self.assertIn("workflows[ADD_EPISODE_WORKFLOW].class_name", errs_prod)
            self.assertIn("queues.consumers queues differ", errs_prod)
            self.assertIn("triggers missing", errs_prod)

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

    def test_wrangler_local_enforces_preview_urls_and_prod_workers_dev(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            scaffold_minimal_repo(root)
            cfg = make_valid_wrangler()
            cfg["d1_databases"][0]["database_id"] = PROD_UUID
            cfg["env"]["staging"]["d1_databases"][0]["database_id"] = STAGING_UUID
            cfg["workers_dev"] = True
            cfg["preview_urls"] = True
            cfg["vars"]["CF_ACCESS_ENABLED"] = "false"
            cfg["env"]["staging"]["workers_dev"] = True
            cfg["env"]["staging"]["preview_urls"] = False
            cfg["env"]["staging"]["vars"]["CF_ACCESS_ENABLED"] = "false"
            (root / "wrangler.local.jsonc").write_text(json.dumps(cfg), encoding="utf-8")
            errs = "\n".join(LINT.check_wrangler_config(root))
            self.assertIn("top-level production requires workers_dev: false", errs)
            self.assertIn("top-level production requires preview_urls: false", errs)

            # Prod locked down but Access disabled on prod and public staging must fail (SEC-005)
            cfg["workers_dev"] = False
            cfg["preview_urls"] = False
            (root / "wrangler.local.jsonc").write_text(json.dumps(cfg), encoding="utf-8")
            errs_access_off = "\n".join(LINT.check_wrangler_config(root))
            self.assertIn(
                "wrangler.local.jsonc.vars.CF_ACCESS_ENABLED must be 'true'", errs_access_off
            )
            self.assertIn(
                "wrangler.local.jsonc env.staging.vars.CF_ACCESS_ENABLED must be 'true'",
                errs_access_off,
            )

            # Access enabled on prod and staging with locked-down staging passes
            cfg = make_valid_local_wrangler()
            (root / "wrangler.local.jsonc").write_text(json.dumps(cfg), encoding="utf-8")
            self.assertEqual(LINT.check_wrangler_config(root), [])

            # Access enabled with preview_urls: true must fail
            cfg["preview_urls"] = True
            (root / "wrangler.local.jsonc").write_text(json.dumps(cfg), encoding="utf-8")
            errs_acc = "\n".join(LINT.check_wrangler_config(root))
            self.assertIn("CF_ACCESS_ENABLED='true' requires preview_urls: false", errs_acc)

            # Null routes, empty route string, bare host vs path wildcard, and default :443 port overlap (SEC-009)
            cfg["preview_urls"] = False
            cfg["routes"] = [{"pattern": "api.example.com"}]
            cfg["env"]["staging"]["routes"] = None
            (root / "wrangler.local.jsonc").write_text(json.dumps(cfg), encoding="utf-8")
            self.assertIn("must explicitly set 'routes'", "\n".join(LINT.check_wrangler_config(root)))

            del cfg["env"]["staging"]["routes"]
            cfg["env"]["staging"]["route"] = ""
            (root / "wrangler.local.jsonc").write_text(json.dumps(cfg), encoding="utf-8")
            self.assertIn("must explicitly set 'routes'", "\n".join(LINT.check_wrangler_config(root)))

            del cfg["env"]["staging"]["route"]
            cfg["env"]["staging"]["routes"] = [{"pattern": "api.example.com/v1/*"}]
            (root / "wrangler.local.jsonc").write_text(json.dumps(cfg), encoding="utf-8")
            self.assertIn("must not overlap", "\n".join(LINT.check_wrangler_config(root)))

            cfg["routes"] = [{"pattern": "api.example.com:443/*"}]
            cfg["env"]["staging"]["routes"] = [{"pattern": "api.example.com/*"}]
            (root / "wrangler.local.jsonc").write_text(json.dumps(cfg), encoding="utf-8")
            self.assertIn("must not overlap", "\n".join(LINT.check_wrangler_config(root)))

    def test_tracked_staging_exposure_ratelimits_and_security_vars(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            scaffold_minimal_repo(root)
            self.assertEqual(LINT.check_wrangler_config(root), [])

            cfg = make_valid_wrangler()
            cfg["env"]["staging"]["workers_dev"] = True
            del cfg["env"]["staging"]["preview_urls"]
            cfg["env"]["staging"]["ratelimits"][0]["namespace_id"] = "1001"
            cfg["env"]["staging"]["ratelimits"][1]["simple"]["limit"] = 999
            cfg["ratelimits"] = cfg["ratelimits"][:1]
            cfg["vars"]["TENANT_DAILY_AI_CALL_LIMIT"] = "unlimited"
            (root / "wrangler.jsonc").write_text(json.dumps(cfg), encoding="utf-8")
            errs = "\n".join(LINT.check_wrangler_config(root))
            self.assertIn("env.staging.workers_dev must be false", errs)
            self.assertIn("env.staging.preview_urls must be false", errs)
            self.assertIn("Top-level.ratelimits missing bindings: TENANT_RATE_LIMITER", errs)
            self.assertIn("env.staging.ratelimits bindings differ", errs)
            self.assertIn("Top-level.vars.TENANT_DAILY_AI_CALL_LIMIT must be a non-negative integer", errs)

            cfg = make_valid_wrangler()
            cfg["env"]["staging"]["ratelimits"][0]["namespace_id"] = "1001"
            cfg["env"]["staging"]["ratelimits"][1]["simple"]["period"] = 30
            (root / "wrangler.jsonc").write_text(json.dumps(cfg), encoding="utf-8")
            errs = "\n".join(LINT.check_wrangler_config(root))
            self.assertIn("namespace_id values must differ from production", errs)
            self.assertIn("ratelimits[TENANT_RATE_LIMITER].simple.period must be 10 or 60", errs)
            self.assertIn("ratelimits[TENANT_RATE_LIMITER].simple does not match", errs)

    def test_wrangler_local_ratelimit_and_security_var_parity(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            scaffold_minimal_repo(root)
            cfg = make_valid_local_wrangler()
            cfg["env"]["staging"]["ratelimits"] = make_valid_local_wrangler()["ratelimits"]
            cfg["ratelimits"][0]["simple"]["limit"] = 100000
            cfg["env"]["staging"]["vars"]["TENANT_DAILY_WORKFLOW_LIMIT"] = "-1"
            (root / "wrangler.local.jsonc").write_text(json.dumps(cfg), encoding="utf-8")
            errs = "\n".join(LINT.check_wrangler_config(root))
            self.assertIn(
                "wrangler.local.jsonc env.staging.ratelimits namespace_id values must differ from production",
                errs,
            )
            self.assertIn("wrangler.local.jsonc.ratelimits[ANON_RATE_LIMITER].simple does not match", errs)
            self.assertIn(
                "wrangler.local.jsonc env.staging.vars.TENANT_DAILY_WORKFLOW_LIMIT must be a non-negative integer",
                errs,
            )

            del cfg["env"]["staging"]["ratelimits"]
            (root / "wrangler.local.jsonc").write_text(json.dumps(cfg), encoding="utf-8")
            errs = "\n".join(LINT.check_wrangler_config(root))
            self.assertIn("wrangler.local.jsonc env.staging.ratelimits missing bindings", errs)

    def test_workflow_export_parity(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            scaffold_minimal_repo(root)
            (root / "src" / "index.ts").write_text("export const x = 1;\n", encoding="utf-8")
            errs = LINT.check_wrangler_config(root)
            self.assertTrue(any("AddEpisodeWorkflow" in e for e in errs), errs)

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


if __name__ == "__main__":
    unittest.main()
