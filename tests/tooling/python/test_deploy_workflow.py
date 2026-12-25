#!/usr/bin/env python3
"""Static security invariant tests for .github/workflows/deploy.yml."""

from __future__ import annotations

import re
import unittest

from _helpers import REPO_ROOT


DEPLOY_YML = REPO_ROOT / ".github" / "workflows" / "deploy.yml"


class DeployWorkflowTests(unittest.TestCase):
    def test_deploy_yml_static_security_invariants(self) -> None:
        content = DEPLOY_YML.read_text(encoding="utf-8")
        # Never resolve concurrency/environment/job-name using github.ref under workflow_run
        for line in content.splitlines():
            if any(line.strip().startswith(p) for p in ("group:", "name:")):
                self.assertNotIn("github.ref", line)
        # Early workflow_dispatch production main-branch guard in jobs.deploy.if
        self.assertIn("inputs.environment != 'production' || github.ref == 'refs/heads/main'", content)
        # Do not set environment.url alongside ::add-mask:: (avoids secret-skip warning)
        self.assertNotIn("url: ${{ steps.target.outputs.worker_url }}", content)
        # Pass smoke API key via env var rather than CLI argv
        self.assertIn('API_KEY="$SMOKE_TEST_API_KEY" bash scripts/smoke-test.sh', content)
        self.assertNotIn('--api-key "$SMOKE_TEST_API_KEY"', content)
        self.assertIn("SRC_BRANCH:", content)
        self.assertIn("github.event.workflow_run.head_branch", content)
        self.assertIn("github.event.workflow_run.path == '.github/workflows/ci.yml'", content)
        self.assertIn("persist-credentials: false", content)
        self.assertIn("umask 077", content)
        self.assertIn("base64 -d", content)
        self.assertIn("shell: bash", content)
        self.assertIn("git/ref/heads/${SRC_BRANCH}", content)
        self.assertIn("::add-mask::", content)
        # Ensure final if: always() cleanup step appears AFTER rollback step
        rollback_idx = content.find("wrangler rollback")
        cleanup_step_idx = content.find("Cleanup transient wrangler.local.jsonc")
        cleanup_idx = content.rfind("rm -f wrangler.local.jsonc")
        self.assertGreater(rollback_idx, 0)
        self.assertGreater(cleanup_step_idx, rollback_idx)
        self.assertGreater(cleanup_idx, cleanup_step_idx)
        self.assertIn("if: always()", content[cleanup_step_idx:])
        # Ensure wrangler.local.jsonc materialization happens AFTER npm ci
        npm_ci_idx = content.find("run: npm ci")
        mat_idx = content.find("base64 -d > wrangler.local.jsonc")
        self.assertGreater(npm_ci_idx, 0)
        self.assertGreater(mat_idx, npm_ci_idx)
        # Ensure Node >=24.19.0 floor and hybrid PQC TLS probe run after /health and before rollback
        self.assertIn('node-version: ">=24.19.0 <25"', content)
        health_idx = content.find("Probe post-deploy /health endpoint")
        tls_probe_idx = content.find('node scripts/probe-tls-pqc.mjs --url "$WORKER_URL"')
        self.assertGreater(health_idx, 0)
        self.assertGreater(tls_probe_idx, health_idx)
        self.assertLess(tls_probe_idx, rollback_idx)
        # Ensure fragile wrangler stdout https:// grep fallback is gone
        self.assertIsNone(re.search(r"grep\s+-Eo\s+['\"]https://", content))
        # Ineligible runs use a unique noop concurrency group so they cannot cancel waiting deploys
        self.assertIn("format('deploy-noop-{0}', github.run_id)", content)
        # Pending remote D1 migrations gate runs before wrangler deploy
        mig_idx = content.find("wrangler d1 migrations list DB --remote")
        deploy_idx = content.find("npx wrangler deploy -c wrangler.local.jsonc")
        self.assertGreater(mig_idx, 0)
        self.assertLess(mig_idx, deploy_idx)
        # SMOKE_ACCESS_REQUIRED is checked BEFORE early exit when SMOKE_TEST_API_KEY is empty
        smoke_req_idx = content.find('if [ "$SMOKE_ACCESS_REQUIRED" = "true" ]; then')
        smoke_skip_idx = content.find('elif [ -z "$SMOKE_TEST_API_KEY" ]; then')
        self.assertGreater(smoke_req_idx, 0)
        self.assertLess(smoke_req_idx, smoke_skip_idx)


if __name__ == "__main__":
    unittest.main()
