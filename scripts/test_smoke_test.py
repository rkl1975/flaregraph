#!/usr/bin/env python3
"""Offline stdlib unittest suite for scripts/smoke-test.sh and .github/workflows/deploy.yml (S10.4)."""

from __future__ import annotations

from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import os
from pathlib import Path
import re
import subprocess
import threading
import unittest


ROOT = Path(__file__).resolve().parent.parent
SMOKE_SCRIPT = ROOT / "scripts" / "smoke-test.sh"
DEPLOY_YML = ROOT / ".github" / "workflows" / "deploy.yml"
TEST_SMOKE_KEY = "fg_" + "a" * 16 + "_smoke"


class SmokeStubServer:
    def __init__(
        self,
        *,
        require_access: bool = False,
        clear_status: int = 403,
        mcp_allow: str | None = "POST",
        mcp_tools: list[dict[str, str]] | None = None,
        mcp_mode: str = "json",
        dlq_pending: int = 0,
    ) -> None:
        self.require_access = require_access
        self.clear_status = clear_status
        self.mcp_allow = mcp_allow
        self.mcp_tools = [{"name": "get_status"}] if mcp_tools is None else mcp_tools
        self.mcp_mode = mcp_mode
        self.dlq_pending = dlq_pending
        self.requests_seen: list[tuple[str, str, dict[str, str]]] = []
        parent = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, format: str, *args: object) -> None:  # noqa: A002
                return

            def _record(self) -> dict[str, str]:
                hdrs = {k.lower(): v for k, v in self.headers.items()}
                parent.requests_seen.append((self.command, self.path, hdrs))
                return hdrs

            def _check_access(self, hdrs: dict[str, str]) -> bool:
                if not parent.require_access:
                    return True
                return (
                    hdrs.get("cf-access-client-id") == "cid-123"
                    and hdrs.get("cf-access-client-secret") == "csec-456"
                )

            def _send(
                self,
                code: int,
                body: dict[str, object],
                extra_headers: dict[str, str] | None = None,
            ) -> None:
                raw = json.dumps(body).encode("utf-8")
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                for k, v in (extra_headers or {}).items():
                    self.send_header(k, v)
                self.end_headers()
                self.wfile.write(raw)

            def _send_raw(self, code: int, content_type: str, text: str) -> None:
                raw = text.encode("utf-8")
                self.send_response(code)
                self.send_header("Content-Type", content_type)
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def do_GET(self) -> None:  # noqa: N802
                hdrs = self._record()
                if self.path == "/health":
                    self._send(200, {"status": "ok"})
                    return
                if not self._check_access(hdrs):
                    self._send(403, {"error": "access_denied"})
                    return
                if self.path.startswith("/v1/status"):
                    if hdrs.get("authorization") == f"Bearer {TEST_SMOKE_KEY}":
                        self._send(200, {"status": "ok", "counts": {"dlq_pending": parent.dlq_pending}})
                    else:
                        self._send(401, {"error": "unauthorized"})
                    return
                if self.path == "/mcp":
                    extra = {"Allow": parent.mcp_allow} if parent.mcp_allow is not None else None
                    self._send(405, {"error": "method_not_allowed"}, extra)
                    return
                self._send(404, {"error": "not_found"})

            def do_POST(self) -> None:  # noqa: N802
                hdrs = self._record()
                length = int(hdrs.get("content-length", "0"))
                if length > 0:
                    _ = self.rfile.read(length)
                if not self._check_access(hdrs):
                    self._send(403, {"error": "access_denied"})
                    return
                if self.path.startswith("/v1/graph/clear"):
                    self._send(parent.clear_status, {"error": "insufficient_scope"})
                    return
                if self.path == "/mcp":
                    accept = hdrs.get("accept", "")
                    if "application/json" not in accept or "text/event-stream" not in accept:
                        self._send(406, {"error": "not_acceptable"})
                        return
                    payload = {"jsonrpc": "2.0", "id": 1, "result": {"tools": parent.mcp_tools}}
                    if parent.mcp_mode == "sse":
                        self._send_raw(
                            200,
                            "text/event-stream",
                            f"event: message\ndata: {json.dumps(payload)}\n\n",
                        )
                    elif parent.mcp_mode == "sse_multi":
                        body = (
                            "event: endpoint\ndata: /mcp\n\n"
                            f"event: message\ndata: {json.dumps(payload)}\n\n"
                        )
                        self._send_raw(200, "text/event-stream", body)
                    else:
                        self._send(200, payload)
                    return
                self._send(404, {"error": "not_found"})

        self._server = HTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self._server.server_port}"
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)

    def __enter__(self) -> "SmokeStubServer":
        self._thread.start()
        return self

    def __exit__(self, *args: object) -> None:
        self._server.shutdown()
        self._server.server_close()


class SmokeTestAndDeployWorkflowTests(unittest.TestCase):
    def test_refuses_non_fg_api_key(self) -> None:
        res = subprocess.run(
            ["bash", str(SMOKE_SCRIPT), "--url", "http://127.0.0.1:9", "--api-key", "bootstrap-admin-secret"],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertNotEqual(res.returncode, 0)
        self.assertIn("fg_", res.stderr)

    def _clean_env(self) -> dict[str, str]:
        proxy_keys = {"HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"}
        env = {
            k: v
            for k, v in os.environ.items()
            if k not in proxy_keys and "ACCESS_CLIENT" not in k and k != "API_KEY"
        }
        env["NO_PROXY"] = "127.0.0.1,localhost"
        env["no_proxy"] = "127.0.0.1,localhost"
        return env

    def test_passes_all_six_probes_without_access_headers_and_via_env_api_key(self) -> None:
        env = self._clean_env()
        env["API_KEY"] = TEST_SMOKE_KEY
        with SmokeStubServer(require_access=False) as stub:
            res = subprocess.run(
                ["bash", str(SMOKE_SCRIPT), "--url", stub.url],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(res.returncode, 0, f"stdout={res.stdout}\nstderr={res.stderr}")
            self.assertIn("6/6 checks", res.stdout)
            # Confirm POST /mcp sent required Accept header
            mcp_posts = [h for m, p, h in stub.requests_seen if m == "POST" and p == "/mcp"]
            self.assertEqual(len(mcp_posts), 1)
            self.assertIn("application/json", mcp_posts[0].get("accept", ""))
            self.assertIn("text/event-stream", mcp_posts[0].get("accept", ""))

    def test_passes_with_sse_and_multi_event_sse_mcp_responses(self) -> None:
        for mode in ("sse", "sse_multi"):
            with self.subTest(mode=mode):
                env = self._clean_env()
                env["API_KEY"] = TEST_SMOKE_KEY
                with SmokeStubServer(mcp_mode=mode) as stub:
                    res = subprocess.run(
                        ["bash", str(SMOKE_SCRIPT), "--url", stub.url],
                        env=env,
                        capture_output=True,
                        text=True,
                        check=False,
                    )
                    self.assertEqual(res.returncode, 0, f"mode={mode}\nstdout={res.stdout}\nstderr={res.stderr}")
                    self.assertIn("6/6 checks", res.stdout)

    def test_negative_probes_fail_closed(self) -> None:
        # 1. Clear returning 200 fails read-only proof
        env = self._clean_env()
        env["API_KEY"] = TEST_SMOKE_KEY
        with SmokeStubServer(clear_status=200) as stub:
            res = subprocess.run(["bash", str(SMOKE_SCRIPT), "--url", stub.url], env=env, capture_output=True, text=True, check=False)
            self.assertNotEqual(res.returncode, 0)
            self.assertIn("FAIL [4/6]", res.stderr)

        # 2. Missing Allow: POST on GET /mcp fails
        with SmokeStubServer(mcp_allow=None) as stub:
            res = subprocess.run(["bash", str(SMOKE_SCRIPT), "--url", stub.url], env=env, capture_output=True, text=True, check=False)
            self.assertNotEqual(res.returncode, 0)
            self.assertIn("FAIL [5/6]", res.stderr)

        # 3. Empty tools list from POST /mcp fails
        with SmokeStubServer(mcp_tools=[]) as stub:
            res = subprocess.run(["bash", str(SMOKE_SCRIPT), "--url", stub.url], env=env, capture_output=True, text=True, check=False)
            self.assertNotEqual(res.returncode, 0)
            self.assertIn("FAIL [6/6]", res.stderr)

        # 4. Half-set Access env vars fail before sending probes
        half_env = self._clean_env()
        half_env["API_KEY"] = TEST_SMOKE_KEY
        half_env["SMOKE_CF_ACCESS_CLIENT_ID"] = "cid-only"
        res_half = subprocess.run(
            ["bash", str(SMOKE_SCRIPT), "--url", "http://127.0.0.1:9"],
            env=half_env,
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertNotEqual(res_half.returncode, 0)
        self.assertIn("CF_ACCESS_CLIENT_ID", res_half.stderr)

    def test_forwards_access_headers_on_non_health_probes(self) -> None:
        env = self._clean_env()
        env["SMOKE_CF_ACCESS_CLIENT_ID"] = "cid-123"
        env["SMOKE_CF_ACCESS_CLIENT_SECRET"] = "csec-456"
        with SmokeStubServer(require_access=True) as stub:
            res = subprocess.run(
                ["bash", str(SMOKE_SCRIPT), "--url", stub.url, "--api-key", TEST_SMOKE_KEY],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(res.returncode, 0, f"stdout={res.stdout}\nstderr={res.stderr}")
            non_health = [(m, p, h) for m, p, h in stub.requests_seen if p != "/health"]
            self.assertEqual(len(non_health), 5)
            for method, path, hdrs in non_health:
                self.assertEqual(hdrs.get("cf-access-client-id"), "cid-123", f"{method} {path}")
                self.assertEqual(hdrs.get("cf-access-client-secret"), "csec-456", f"{method} {path}")

    def test_dlq_pending_warns_and_enforces_max_dlq_threshold(self) -> None:
        env = self._clean_env()
        env["API_KEY"] = TEST_SMOKE_KEY

        # 1. Zero DLQ backlog passes cleanly with no warning
        with SmokeStubServer(dlq_pending=0) as stub:
            res = subprocess.run(
                ["bash", str(SMOKE_SCRIPT), "--url", stub.url, "--max-dlq", "0"],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(res.returncode, 0, f"stdout={res.stdout}\nstderr={res.stderr}")
            self.assertIn("dlq_pending=0", res.stdout)
            self.assertNotIn("WARN [3/6]", res.stderr)

        # 2. Non-zero DLQ backlog without --max-dlq warns on stderr
        with SmokeStubServer(dlq_pending=5) as stub:
            res = subprocess.run(
                ["bash", str(SMOKE_SCRIPT), "--url", stub.url],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(res.returncode, 0, f"stdout={res.stdout}\nstderr={res.stderr}")
            self.assertIn("WARN [3/6]", res.stderr)
            self.assertIn("dlq_pending=5", res.stderr)

        # 3. Non-zero DLQ backlog exceeding --max-dlq fails closed on check 3
        with SmokeStubServer(dlq_pending=5) as stub:
            res = subprocess.run(
                ["bash", str(SMOKE_SCRIPT), "--url", stub.url, "--max-dlq", "0"],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertNotEqual(res.returncode, 0)
            self.assertIn("FAIL [3/6]", res.stderr)
            self.assertIn("exceeds --max-dlq 0", res.stderr)

        # 4. Invalid --max-dlq value is rejected with exit code 2
        res_bad = subprocess.run(
            ["bash", str(SMOKE_SCRIPT), "--url", "http://127.0.0.1:9", "--max-dlq", "abc"],
            env=env,
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(res_bad.returncode, 2)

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
        # Ensure Node >=22.20.0 floor and hybrid PQC TLS probe run after /health and before rollback
        self.assertIn('node-version: ">=22.20.0 <23"', content)
        health_idx = content.find("Probe post-deploy /health endpoint")
        tls_probe_idx = content.find('node scripts/probe-tls-pqc.mjs --url "$WORKER_URL"')
        self.assertGreater(health_idx, 0)
        self.assertGreater(tls_probe_idx, health_idx)
        self.assertLess(tls_probe_idx, rollback_idx)
        # Ensure fragile wrangler stdout https:// grep fallback is gone
        self.assertIsNone(re.search(r"grep\s+-Eo\s+['\"]https://", content))


if __name__ == "__main__":
    unittest.main()
